// Connects to an MCP server the way an AI tool would: initialize, then list
// its tools. Never calls a tool, so it cannot read or change any data.
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";

const PROTOCOL_VERSION = "2025-06-18";
const MAX_DETAIL_LENGTH = 300;
const MAX_BUFFER_LENGTH = 20000;
export const DEFAULT_TIMEOUT_MS = 60000;

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "bi-agent-kit", version: "1" },
  },
};
const INITIALIZED = { jsonrpc: "2.0", method: "notifications/initialized" };
const LIST_TOOLS = { jsonrpc: "2.0", id: 2, method: "tools/list" };

const PACKAGE_NAME = /^@[\w.-]+\/[\w.-]+(@[\w.-]+)?$/;
// Greedy on purpose, for error output only: hiding too much there is harmless.
const URL_CREDENTIALS = /:\/\/\S*@/g;
// One argument that is a single address, optionally as --flag=address. Anything
// that could chain or substitute a shell command does not match.
const SINGLE_ADDRESS = /^((?:-{1,2}[\w-]+=)?[a-z][a-z\d+.-]*:\/\/)([^\s"'`;&|<>(){}\\]*)$/i;

/** The whole value, plus the parts of a URL or connection string a server may print on their own. */
function secretParts(value) {
  const parts = [value];
  for (const match of value.matchAll(/(?:^|[;&?\s])[^=;&?\s]+=("[^"]*"|'[^']*'|[^;&\s]+)/g)) {
    parts.push(match[1].replace(/^["']|["']$/g, ""));
  }
  const userinfo = value.match(/:\/\/(\S*)@/);
  if (userinfo) parts.push(userinfo[1], userinfo[1].slice(userinfo[1].indexOf(":") + 1));
  for (const part of [...parts]) {
    try {
      parts.push(decodeURIComponent(part));
    } catch {
      // not URL-encoded
    }
  }
  return parts;
}

/** Every configured value that could be sensitive, wherever it sits in the entry. */
function secretsIn(config) {
  const values = Object.values(config.env || {}).map(String);
  for (const header of Object.values(config.headers || config.http_headers || {})) {
    values.push(String(header), String(header).replace(/^\S+\s+/, ""));
  }
  const args = (config.args || []).map(String);
  args.forEach((arg, i) => {
    const isFlagValue = i > 0 && args[i - 1].startsWith("-") && !arg.startsWith("-");
    if (PACKAGE_NAME.test(arg)) return;
    if (isFlagValue || arg.includes("=") || arg.includes("://")) values.push(arg);
  });
  const url = addressOf(config);
  if (url && /[?@]/.test(url)) values.push(url);
  return values.flatMap(secretParts);
}

function addressOf(config) {
  return config.url || config.httpUrl || config.serverUrl;
}

/** Servers often echo their settings when they fail, so strip every configured value before printing. */
function redact(text, secrets) {
  let clean = text;
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret.length >= 4) clean = clean.split(secret).join("[redacted]");
  }
  return clean.replace(URL_CREDENTIALS, "://[redacted]@");
}

const INVALID_ADDRESS = "an invalid address";

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return INVALID_ADDRESS;
  }
}

/** Replaces characters that could move the cursor, reorder text, or start a new line. */
export function printable(text) {
  return text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "?");
}

/**
 * Hides the password in one address for the approval prompt. The user name and
 * the host stay visible, so it cannot hide where a server really is, and text
 * that could hold a shell command is returned unchanged.
 */
function maskPassword(text) {
  const match = text.match(SINGLE_ADDRESS);
  if (!match) return text;
  const [, scheme, rest] = match;
  // Normally the login ends before the first / ? or #. An address that does not
  // parse may have those characters unescaped in its password.
  const authority = hostOf(scheme.replace(/^-.*?=/, "") + rest) === INVALID_ADDRESS ? rest : rest.split(/[/?#]/)[0];
  const at = authority.lastIndexOf("@");
  if (at === -1) return text;
  const colon = authority.slice(0, at).indexOf(":");
  const user = colon === -1 ? "" : authority.slice(0, colon + 1);
  return scheme + user + "[redacted]" + rest.slice(at);
}

/**
 * One line saying what checkServer will run or contact, for the user to
 * approve. Arguments are shown apart from passwords in addresses, and
 * environment variables by name because some can change what a command does.
 */
export function describeServer(config) {
  const url = addressOf(config);
  const names = Object.keys(config.env || {});
  const line = url
    ? "contacts " + hostOf(url) + " (" + maskPassword(String(url)) + ")"
    : "runs " + [config.command, ...(config.args || []).map((arg) => maskPassword(String(arg)))].join(" ") + (names.length > 0 ? " (sets " + names.join(", ") + ")" : "");
  return printable(line);
}

function summarize(text, secrets) {
  // Redact before truncating, or a secret cut in half would no longer match.
  const lines = redact(text, secrets).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const telling = lines.filter((l) => /error|not found|failed|invalid|required|must|denied/i.test(l));
  return (telling.length > 0 ? telling : lines).slice(-2).join(" ").slice(0, MAX_DETAIL_LENGTH);
}

function toolCount(message) {
  const tools = message.result && message.result.tools;
  return Array.isArray(tools) ? tools.length : 0;
}

function isFile(file) {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function envValue(env, name) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key ? env[key] : undefined;
}

// Windows looks in the current directory before PATH, which would let a project
// plant its own npx.cmd. Resolve the command here, from PATH alone.
function resolveWindowsCommand(command, { cwd, env }) {
  const extensions = (envValue(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const folders = /[\\/]/.test(command)
    ? [cwd]
    : (envValue(env, "PATH") || "").split(";").map((f) => f.replace(/"/g, "")).filter((f) => path.isAbsolute(f));
  for (const folder of folders) {
    const base = path.resolve(folder, command);
    const candidates = path.extname(command) ? [base, ...extensions.map((e) => base + e)] : extensions.map((e) => base + e);
    const found = candidates.find(isFile);
    if (found) return found;
  }
  return null;
}

function escapeForCmd(text) {
  return text.replace(/[()\][%!^"`<>&|;, *?]/g, "^$&");
}

function quoteForCmd(text) {
  return '"' + String(text).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1") + '"';
}

function launch(command, args, options) {
  if (process.platform !== "win32") {
    return spawn(command, args, { ...options, detached: true });
  }
  const file = resolveWindowsCommand(command, options);
  if (!file) throw new Error("command not found on PATH: " + command);
  // Covers anything the command goes on to start, such as npx starting node.
  const windowsOptions = {
    ...options,
    env: { ...options.env, NoDefaultCurrentDirectoryInExePath: "1" },
    windowsHide: true,
  };
  if (!/\.(cmd|bat)$/i.test(file)) return spawn(file, args, windowsOptions);

  // Only cmd.exe can run a batch file, and it reads the arguments twice: once
  // on its own command line and again where the batch file uses %*. So they are
  // escaped twice. A line break cannot be escaped at all.
  if (args.some((arg) => /[\r\n]/.test(arg))) throw new Error("an argument contains a line break");
  const line = [escapeForCmd(quoteForCmd(file)), ...args.map((arg) => escapeForCmd(escapeForCmd(quoteForCmd(arg))))].join(" ");
  return spawn(systemTool("cmd.exe"), ["/d", "/s", "/c", '"' + line + '"'], {
    ...windowsOptions,
    windowsVerbatimArguments: true,
  });
}

function systemTool(name) {
  return path.join(process.env.SystemRoot || "C:\\Windows", "System32", name);
}

// The launcher (npx, cmd) is only the parent; the server itself must go too.
function stopTree(child) {
  return new Promise((resolve) => {
    if (process.platform === "win32") {
      const killer = spawn(systemTool("taskkill.exe"), ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      killer.on("error", resolve);
      killer.on("close", resolve);
      return;
    }
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // already gone
    }
    resolve();
  });
}

function checkLocal(config, { timeoutMs, cwd, expectedError }) {
  const env = config.env || {};
  const secrets = secretsIn(config);
  return new Promise((resolve) => {
    let child;
    try {
      child = launch(config.command, (config.args || []).map(String), {
        cwd,
        env: { ...process.env, ...env },
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({ status: "error", detail: "could not start: " + summarize(err.message, secrets) });
      return;
    }
    let settled = false;
    let pending = "";
    let output = "";

    const finish = async (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.pid) await stopTree(child);
      resolve(result);
    };
    const fail = (reason) => {
      const detail = summarize(output, secrets);
      return finish({ status: "error", detail: detail ? reason + ": " + detail : reason });
    };
    const timer = setTimeout(
      () => fail("no response within " + Math.round(timeoutMs / 1000) + "s"),
      timeoutMs
    );
    const send = (message) => child.stdin.write(JSON.stringify(message) + "\n");
    const keep = (chunk) => {
      output = (output + chunk).slice(-MAX_BUFFER_LENGTH);
      if (expectedError && expectedError.test(output)) {
        finish({ status: "expected-error", detail: summarize(output, secrets) });
      }
    };

    child.stdin.on("error", () => {}); // the close handler reports an early exit
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", keep);
    child.stdout.on("data", (chunk) => {
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop();
      for (const line of lines) {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          keep(line + "\n");
          continue;
        }
        if (!message || (message.id !== 1 && message.id !== 2) || message.method) continue;
        if (message.error) {
          keep(message.error.message + "\n");
          fail("server returned an error");
        } else if (message.id === 1) {
          send(INITIALIZED);
          send(LIST_TOOLS);
        } else {
          finish({ status: "ok", tools: toolCount(message) });
        }
      }
    });
    child.on("error", (err) => fail("could not start (" + redact(err.message, secrets) + ")"));
    child.on("close", (code) => fail("exited with code " + code + " before connecting"));
    send(INITIALIZE);
  });
}

/** Reads one JSON-RPC reply from a plain JSON or event-stream response. */
async function readReply(response, id) {
  if (!(response.headers.get("content-type") || "").includes("text/event-stream")) {
    return await response.json();
  }
  // The server may hold the stream open, so stop at the reply instead of the end.
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const events = buffer.split(/\r?\n\r?\n/);
    buffer = events.pop();
    for (const event of events) {
      const data = event.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n");
      if (!data) continue;
      const message = JSON.parse(data);
      if (message.id === id) return message;
    }
  }
  throw new Error("the connection closed without a reply");
}

async function checkRemote(config, { timeoutMs }) {
  const url = addressOf(config);
  const headers = config.headers || config.http_headers || {};
  const signal = AbortSignal.timeout(timeoutMs);
  const session = {};
  const secrets = secretsIn(config);
  const post = (message) =>
    fetch(url, {
      method: "POST",
      signal,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...headers,
        ...session,
      },
      body: JSON.stringify(message),
    });
  const hasCredentials = Object.keys(headers).some((h) => h.toLowerCase() === "authorization");

  const request = async (message) => {
    const response = await post(message);
    if (response.status === 401 && !hasCredentials) return { result: { status: "sign-in" } };
    if (response.status === 401 || response.status === 403) {
      return { result: { status: "error", detail: "access denied (HTTP " + response.status + "); check the token and its permissions" } };
    }
    if (!response.ok) return { result: { status: "error", detail: "HTTP " + response.status } };
    const reply = await readReply(response, message.id);
    if (reply.error) {
      return { result: { status: "error", detail: "server returned an error: " + summarize(String(reply.error.message), secrets) } };
    }
    return { reply, response };
  };

  try {
    const first = await request(INITIALIZE);
    if (first.result) return first.result;
    const sessionId = first.response.headers.get("mcp-session-id");
    if (sessionId) session["Mcp-Session-Id"] = sessionId;
    session["MCP-Protocol-Version"] = first.reply.result.protocolVersion || PROTOCOL_VERSION;
    const ack = await post(INITIALIZED);
    if (ack.body) await ack.body.cancel();
    const second = await request(LIST_TOOLS);
    return second.result || { status: "ok", tools: toolCount(second.reply) };
  } catch (err) {
    if (err.name === "TimeoutError") {
      return { status: "error", detail: "no response within " + Math.round(timeoutMs / 1000) + "s" };
    }
    const cause = err.cause && err.cause.message ? err.cause.message : err.message;
    return { status: "error", detail: "could not connect: " + summarize(cause, secrets) };
  }
}

/**
 * Checks one server entry, in any tool's format.
 * Resolves (never rejects) to one of:
 *   { status: "ok", tools }      connected and listed its tools
 *   { status: "sign-in" }        remote server is up but wants a browser sign-in
 *   { status: "error", detail }  did not connect; detail has configured values redacted
 * With expectedError (a RegExp), a local server that prints a match is stopped
 * at once and reported as { status: "expected-error", detail }.
 */
export async function checkServer(config, { timeoutMs = DEFAULT_TIMEOUT_MS, cwd = process.cwd(), expectedError } = {}) {
  if (addressOf(config)) return await checkRemote(config, { timeoutMs });
  if (typeof config.command !== "string") return { status: "error", detail: "entry has neither a command nor a url" };
  return await checkLocal(config, { timeoutMs, cwd, expectedError });
}
