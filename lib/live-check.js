// Connects to an MCP server the way an AI tool would: initialize, then list
// its tools. Never calls a tool, so it cannot read or change any data.
import { spawn } from "node:child_process";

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

/** Servers often echo their settings when they fail, so strip every configured value before printing. */
function redact(text, secrets) {
  let clean = text;
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret.length >= 4) clean = clean.split(secret).join("[redacted]");
  }
  // Also catches user:password@ in URLs a server has rewritten or partly echoed.
  return clean.replace(/:\/\/[^\s/@]+@/g, "://[redacted]@");
}

function summarize(text, secrets) {
  // Redact before truncating, or a secret cut in half would no longer match.
  const lines = redact(text, secrets).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const telling = lines.filter((l) => /error|not found|failed|invalid|required|must|denied/i.test(l));
  return (telling.length > 0 ? telling : lines).slice(-2).join(" ").slice(0, MAX_DETAIL_LENGTH);
}

function headerSecrets(headers) {
  return Object.values(headers).flatMap((v) => [String(v), String(v).replace(/^\S+\s+/, "")]);
}

function toolCount(message) {
  const tools = message.result && message.result.tools;
  return Array.isArray(tools) ? tools.length : 0;
}

// npx, uvx and friends are .cmd shims on Windows, which only cmd.exe can run.
// Values come from a config file, so each one is quoted and escaped.
function escapeForCmd(text) {
  return String(text).replace(/[()\][%!^"`<>&|;, *?]/g, "^$&");
}

function quoteForCmd(arg) {
  return escapeForCmd('"' + String(arg).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1") + '"');
}

function launch(command, args, options) {
  if (process.platform !== "win32") {
    return spawn(command, args, { ...options, detached: true });
  }
  // The command itself stays unquoted: a quoted bare name makes a .cmd shim
  // resolve its own files against the current directory instead of its own.
  const line = [escapeForCmd(command), ...args.map(quoteForCmd)].join(" ");
  return spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", '"' + line + '"'], {
    ...options,
    windowsVerbatimArguments: true,
    windowsHide: true,
  });
}

// The launcher (npx, cmd) is only the parent; the server itself must go too.
function stopTree(child) {
  return new Promise((resolve) => {
    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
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
  const secrets = Object.values(env).map(String);
  return new Promise((resolve) => {
    const child = launch(config.command, config.args || [], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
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
    child.on("error", (err) => fail("could not start (" + err.message + ")"));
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

async function checkRemote(url, headers, { timeoutMs }) {
  const signal = AbortSignal.timeout(timeoutMs);
  const session = {};
  const secrets = headerSecrets(headers);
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
  const url = config.url || config.httpUrl || config.serverUrl;
  if (url) return await checkRemote(url, config.headers || config.http_headers || {}, { timeoutMs });
  if (typeof config.command !== "string") return { status: "error", detail: "entry has neither a command nor a url" };
  return await checkLocal(config, { timeoutMs, cwd, expectedError });
}
