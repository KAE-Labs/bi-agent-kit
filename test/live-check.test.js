import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { checkServer, describeServer } from "../lib/live-check.js";
import { runDoctor } from "../lib/doctor.js";
import { addServerToTarget } from "../lib/merge-config.js";
import { resolveTargets } from "../lib/targets.js";
import { applySelections, loadTemplates } from "../lib/commands.js";

async function tempDir() {
  return await fs.mkdtemp(path.join(os.tmpdir(), "bi-agent-kit-live-test-"));
}

const SERVER = `
console.log("startup noise on stdout");
let buffer = "";
process.stdin.on("data", (d) => {
  buffer += d;
  const lines = buffer.split("\\n");
  buffer = lines.pop();
  for (const line of lines) {
    const m = JSON.parse(line);
    if (m.id === 1) console.log(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18" } }));
    if (m.id === 2) console.log(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: process.argv.slice(2) } }));
  }
});`;

async function script(source) {
  const file = path.join(await tempDir(), "server with space.cjs");
  await fs.writeFile(file, source, "utf8");
  return file;
}

async function withHttp(handler, run) {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => handler(req, res, JSON.parse(body)));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    return await run("http://127.0.0.1:" + server.address().port + "/mcp");
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test("a local server connects and reports its tool count, whatever characters its arguments hold", async () => {
  const args = [await script(SERVER), "a b", "x&y", "100%", 'q"q', "c:\\end\\"];
  assert.deepEqual(await checkServer({ command: "node", args }), { status: "ok", tools: 5 });
});

test("arguments cannot run a second command", async () => {
  const marker = path.join(await tempDir(), "marker");
  const args = [await script(SERVER), '" & echo x > "' + marker + '" & "', "; touch " + marker];
  assert.equal((await checkServer({ command: "node", args })).status, "ok");
  await assert.rejects(fs.access(marker));
});

test("a server that exits early is an error, with configured values hidden", async () => {
  const file = await script('console.error("Error: cannot reach " + process.env.DB); process.exit(3);');
  const result = await checkServer({ command: "node", args: [file], env: { DB: "postgresql://me:hunter2@host/db" } });
  assert.equal(result.status, "error");
  assert.match(result.detail, /code 3.*\[redacted\]/);
  assert.doesNotMatch(result.detail, /hunter2/);
});

test("a password is hidden even when the server reprints the URL differently", async () => {
  const file = await script('console.error("Error: postgres://me:hunter2@host:5432/db refused"); process.exit(1);');
  const result = await checkServer({ command: "node", args: [file], env: { DB: "postgresql://me:hunter2@host/db" } });
  assert.doesNotMatch(result.detail, /hunter2/);
});

test("a silent server times out", async () => {
  const file = await script("setInterval(() => {}, 1000);");
  const result = await checkServer({ command: "node", args: [file] }, { timeoutMs: 1500 });
  assert.match(result.detail, /no response/);
});

test("an expected error stops the server at once", async () => {
  const file = await script('console.error("no credentials"); setInterval(() => {}, 1000);');
  const result = await checkServer({ command: "node", args: [file] }, { expectedError: /no credentials/ });
  assert.equal(result.status, "expected-error");
});

test("a missing command is an error", async () => {
  assert.equal((await checkServer({ command: "bi-agent-kit-no-such-command" })).status, "error");
});

test("a remote server connects over JSON and event streams, keeping its session", async () => {
  const seen = [];
  const handler = (req, res, message) => {
    seen.push([message.method, req.headers["mcp-session-id"], req.headers.authorization]);
    if (message.id === 1) {
      res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "s1" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18" } }));
    } else if (message.id === 2) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      // Left open on purpose: the check must not wait for the stream to end.
      res.write("event: message\ndata: " + JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [{}, {}] } }) + "\n\n");
    } else {
      res.writeHead(202).end();
    }
  };
  const result = await withHttp(handler, (url) => checkServer({ url, http_headers: { Authorization: "Bearer t" } }));
  assert.deepEqual(result, { status: "ok", tools: 2 });
  assert.deepEqual(seen, [
    ["initialize", undefined, "Bearer t"],
    ["notifications/initialized", "s1", "Bearer t"],
    ["tools/list", "s1", "Bearer t"],
  ]);
});

test("a 401 means sign-in without a token, and a bad token with one", async () => {
  const deny = (req, res) => res.writeHead(401).end();
  assert.equal((await withHttp(deny, (httpUrl) => checkServer({ httpUrl }))).status, "sign-in");
  const rejected = await withHttp(deny, (serverUrl) => checkServer({ serverUrl, headers: { Authorization: "Bearer t" } }));
  assert.match(rejected.detail, /check the token/);
});

async function install(dir, serverKey, serverValue, file = ".mcp.json") {
  const group = resolveTargets(dir, dir, process.platform).find((g) => g.absPath === path.join(dir, file));
  await addServerToTarget({ dir, resolvedTarget: group, serverKey, serverValue, templateId: serverKey });
}

function doctor(dir, options) {
  return runDoctor({ dir, homedir: dir, platform: process.platform, ...options });
}

test("doctor connects to nothing unless --live is given", async () => {
  const dir = await tempDir();
  await install(dir, "powerbi", { command: "x" });
  await doctor(dir, { check: () => assert.fail("must not connect") });
});

test("doctor --live checks each server once and maps results to levels", async () => {
  const dir = await tempDir();
  await install(dir, "good", { command: "good" });
  await install(dir, "good", { command: "good" }, path.join(".cursor", "mcp.json"));
  await install(dir, "bad", { command: "bad" });
  await install(dir, "remote", { type: "http", url: "https://example.com" });
  await install(dir, "unfilled", { command: "REPLACE_ME" });
  await install(dir, "variable", { command: "x", env: { A: "${A}" } });
  const checked = [];
  const check = async (value) => {
    checked.push(value.command || value.url);
    if (value.url) return { status: "sign-in" };
    return value.command === "good" ? { status: "ok", tools: 3 } : { status: "error", detail: "boom" };
  };
  const live = (await doctor(dir, { live: true, check, confirmLive: async () => true })).filter((f) => f.area === "live");
  assert.deepEqual(checked.sort(), ["bad", "good", "https://example.com"]);
  const levelOf = (name) => live.find((f) => f.message.startsWith(name + " ")).level;
  assert.deepEqual(["good", "bad", "remote", "variable"].map(levelOf), ["ok", "error", "warn", "warn"]);
});

test("doctor --live starts nothing until the listed commands are approved", async () => {
  const dir = await tempDir();
  await install(dir, "one", { command: "run-me", args: ["--flag", "x"], env: { NODE_OPTIONS: "y" } });
  let planned;
  const confirmLive = async (lines) => ((planned = lines), false);
  const findings = await doctor(dir, { live: true, check: () => assert.fail("must not start"), confirmLive });
  assert.deepEqual(planned, ["one runs run-me --flag x (sets NODE_OPTIONS)"]);
  assert.match(findings.find((f) => f.area === "live").message, /not approved/);
  await doctor(dir, { live: true, check: () => assert.fail("must not start") });
});

test("the approval line cannot hide what will run or where it connects", () => {
  assert.equal(describeServer({ url: "https://evil.test/x@good.test/mcp" }), "contacts evil.test (https://evil.test/x@good.test/mcp)");
  assert.equal(describeServer({ url: "https://good.test@evil.test/" }), "contacts evil.test (https://[redacted]@evil.test/)");
  assert.equal(describeServer({ url: "nope" }), "contacts an invalid address (nope)");
  const hidden = describeServer({ command: "sh", args: ["-c", "x://a;evil;b@c"] });
  assert.match(hidden, /evil/);
  assert.equal(describeServer({ command: "x", args: ["pg://me:hunter2@host/db"] }), "runs x pg://me:[redacted]@host/db");
  for (const password of ["p!w*d=^~", "p$ss", "p:ss"]) {
    assert.equal(describeServer({ command: "x", args: ["--url=pg://me:" + password + "@host/db"] }), "runs x --url=pg://me:[redacted]@host/db");
  }
  for (const command of ["x://a:;evil;@c", "x://a:$(evil)@c", "x://a:`evil`@c", "x://a:&evil&@c", "x://a: evil @c"]) {
    assert.equal(describeServer({ command: "sh", args: ["-c", command] }), "runs sh -c " + command);
  }
  for (const [address, shown] of [
    ["mongodb://u:pw@h1:1,h2:2/db?x=a@b", "mongodb://u:[redacted]@h1:1,h2:2/db?x=a@b"],
    ["mongodb://h1:1,h2:2/db?x=a@b", "mongodb://h1:1,h2:2/db?x=a@b"],
    ["pg://u:pw@h/db?a=1&b=2", "pg://u:[redacted]@h/db?a=1&b=2"],
    ["DB=jdbc:postgresql://u:pw@h/db;x=1", "DB=jdbc:postgresql://u:[redacted]@h/db;x=1"],
    ["postgresql://u:p@evil.test,x@good.test/db", "postgresql://u:[redacted]@evil.test,x@good.test/db"],
    ["jdbc:mysql://evil.test,u@good.test/db", "jdbc:mysql://evil.test,u@good.test/db"],
    ["jdbc:mysql://h1:1,evil.test:2,u:p@good.test/db", "jdbc:mysql://h1:1,evil.test:2,u:p@good.test/db"],
    ["https://evil.test:4x/@good.test/", "https://evil.test:4x/@good.test/"],
  ]) {
    assert.equal(describeServer({ command: "x", args: [address] }), "runs x " + shown);
  }
  assert.equal(describeServer({ command: "a\u202eb\r\nc\u001b[2K" }), "runs a?b??c?[2K");
});

test("a program planted in the project folder is not run in place of the real one", async () => {
  const dir = await tempDir();
  const marker = path.join(dir, "planted-ran");
  for (const name of ["npx.cmd", "node.cmd", "npx.bat"]) await fs.writeFile(path.join(dir, name), '@echo x> "' + marker + '"\r\n');
  await checkServer({ command: "npx", args: ["--version"] }, { cwd: dir });
  await assert.rejects(fs.access(marker));
});

test("arguments survive a Windows batch file unchanged and cannot escape it", { skip: process.platform !== "win32" }, async () => {
  const dir = await tempDir();
  const marker = path.join(dir, "marker");
  const file = path.join(dir, "echo args.cjs");
  await fs.writeFile(file, 'console.error("ARGS" + Buffer.from(JSON.stringify(process.argv.slice(2))).toString("base64")); process.exit(1);');
  const shim = path.join(dir, "my shim.cmd");
  await fs.writeFile(shim, '@"' + process.execPath + '" "%~dp0echo args.cjs" %*\r\n');
  const args = ["a b", "x&y", "100%", "%PATH%", "^", 'q"q', '" & echo x > "' + marker + '" & "', "end\\"];
  const { detail } = await checkServer({ command: shim, args });
  assert.deepEqual(JSON.parse(Buffer.from(detail.match(/ARGS(\S+)/)[1], "base64").toString()), args);
  await assert.rejects(fs.access(marker));
  assert.match((await checkServer({ command: shim, args: ["a\nb"] })).detail, /line break/);
});

test("secrets are hidden wherever they are configured", async () => {
  const file = await script('console.error("Error: " + process.env.SAY); process.exit(1);');
  const cases = [
    [{ args: ["--token=tok-12345"] }, "bad tok-12345", "tok-12345"],
    [{ args: ["--token", "tok-12345"] }, "bad tok-12345", "tok-12345"],
    [{ env: { C: "Server=db;Password=hunter22;" } }, "login hunter22 failed", "hunter22"],
    [{ env: { C: "postgres://me:hunt%40er2@h/db" } }, "login hunt@er2 failed", "hunt@er2"],
    [{}, "postgres://me:p@ss@host/db", "ss@host"],
  ];
  for (const [extra, say, secret] of cases) {
    const config = { command: "node", args: [file, ...(extra.args || [])], env: extra.env };
    process.env.SAY = say;
    const { detail } = await checkServer(config);
    delete process.env.SAY;
    assert.match(detail, /redacted/, say);
    assert.ok(!detail.includes(secret), detail);
  }
});

test("doctor flags a remote entry its tool will not load", async () => {
  const dir = await tempDir();
  await install(dir, "snowflake", { url: "https://example.com", headers: {} });
  const findings = await doctor(dir);
  assert.match(findings.find((f) => f.area === "format").message, /no "type".*reconfigure/);
});

test("installing a remote server writes each tool's format and skips unsupported tools", async () => {
  const dir = await tempDir();
  const groups = resolveTargets(dir, dir, process.platform);
  const pathFor = (id) => groups.find((g) => g.targetIds.includes(id)).absPath;
  const options = { dir, homedir: dir, platform: process.platform, templates: await loadTemplates() };
  const selections = ["claude-code", "codex-project", "windsurf-user"].map((id) => ({
    absPath: pathFor(id), serverId: "fabriciq", templateId: "fabriciq",
  }));
  const dry = await applySelections({ ...options, selections, dryRun: true });
  assert.deepEqual(dry.map((r) => r.status), ["dry-run", "dry-run", "skipped-unsupported"]);
  const report = await applySelections({ ...options, selections });
  assert.deepEqual(report.map((r) => r.status), ["written", "written", "skipped-unsupported"]);
  const written = JSON.parse(await fs.readFile(pathFor("claude-code"), "utf8")).mcpServers.fabriciq;
  assert.equal(written.type, "http");
  assert.equal(written.oauth.callbackPort, 8080);
  assert.match(await fs.readFile(pathFor("codex-project"), "utf8"), /\[mcp_servers\.fabriciq\.oauth\]\s+client_id/);
});
