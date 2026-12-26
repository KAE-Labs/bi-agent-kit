import { test } from "node:test";
import assert from "node:assert/strict";
import { configForTarget, remoteShapeProblem } from "../lib/remote-config.js";
import { TARGET_DEFINITIONS } from "../lib/targets.js";
import { loadTemplates } from "../lib/commands.js";

const url = "https://example.com/mcp";
const headers = { Authorization: "Bearer t" };
const withToken = { label: "Token", config: { type: "http", url, headers } };
const withOauth = { label: "OAuth", config: { type: "http", url, oauth: { clientId: "id" } } };

test("a token-based remote server is written in each tool's own format", () => {
  const expected = {
    "claude-code": { type: "http", url, headers },
    "cursor-user": { url, headers },
    "gemini-user": { httpUrl: url, headers },
    "copilot-cli-user": { type: "http", url, headers, tools: ["*"] },
    "copilot-vscode-user": { type: "http", url, headers },
    "codex-user": { url, http_headers: headers },
    "windsurf-user": { serverUrl: url, headers },
    "roo-code-project": { type: "streamable-http", url, headers },
    "junie-user": { url, headers },
  };
  for (const [id, config] of Object.entries(expected)) {
    assert.deepEqual(configForTarget(withToken, [id]).config, config, id);
  }
});

test("an OAuth client id is written in each tool's own format", () => {
  const expected = {
    "claude-code-user": { type: "http", url, oauth: { clientId: "id", callbackPort: 8080 } },
    "cursor-project": { url, auth: { CLIENT_ID: "id" } },
    "gemini-project": { httpUrl: url, oauth: { enabled: true, clientId: "id" } },
    "codex-project": { url, oauth: { client_id: "id" } },
    "junie-project": { url, oauth: { clientId: "id", callbackPort: 8080 } },
    // Copilot ships its own registered client, so no client id is asked for.
    "copilot-cli-user": { type: "http", url, tools: ["*"] },
    "copilot-vscode-workspace": { type: "http", url },
  };
  for (const [id, config] of Object.entries(expected)) {
    assert.deepEqual(configForTarget(withOauth, [id]).config, config, id);
  }
});

test("the .mcp.json shared by Claude Code and Copilot CLI uses Claude Code's format", () => {
  const { config } = configForTarget(withOauth, ["claude-code", "copilot-cli-project"]);
  assert.equal(config.oauth.clientId, "id");
});

test("pairings a tool cannot run are refused with a reason", () => {
  assert.match(configForTarget(withToken, ["claude-desktop"]).unsupported, /remote server/);
  assert.match(configForTarget(withOauth, ["windsurf-user"]).unsupported, /OAuth client/);
  assert.match(configForTarget(withOauth, ["roo-code-project"]).unsupported, /OAuth client/);
});

test("local servers pass through unchanged for every tool", async () => {
  const local = (await loadTemplates()).filter((t) => t.config.command);
  for (const template of local) {
    for (const target of TARGET_DEFINITIONS) {
      assert.equal(configForTarget(template, [target.id]).config, template.config);
    }
  }
});

test("every remote entry we write passes our own shape check", () => {
  for (const { id } of TARGET_DEFINITIONS) {
    for (const template of [withToken, withOauth]) {
      const { config } = configForTarget(template, [id]);
      if (config) assert.equal(remoteShapeProblem(config, [id]), null, id);
    }
  }
});

test("remoteShapeProblem flags the entries version 0.1.1 wrote", () => {
  const old = { url, headers };
  assert.match(remoteShapeProblem(old, ["claude-code"]), /no "type"/);
  assert.match(remoteShapeProblem(old, ["gemini-user"]), /httpUrl/);
  assert.match(remoteShapeProblem(old, ["codex-user"]), /http_headers/);
  assert.match(remoteShapeProblem(old, ["claude-desktop"]), /does not support/);
  assert.equal(remoteShapeProblem(old, ["cursor-user"]), null);
  assert.equal(remoteShapeProblem({ command: "npx" }, ["claude-desktop"]), null);
});

test("Fabric IQ uses the address Entra accepts for tools that sign in with the user's own app", async () => {
  const template = JSON.parse(await (await import("node:fs/promises")).readFile(new URL("../templates/fabriciq-mcp.json", import.meta.url), "utf8"));
  const accepted = "https://api.fabric.microsoft.com/v1/mcp/fabriciq";
  const claude = configForTarget(template, ["claude-code"]).config;
  assert.deepEqual(claude, { type: "http", url: accepted, oauth: { clientId: template.config.oauth.clientId, callbackPort: 8080 } });
  for (const tool of ["cursor", "gemini", "codex", "junie"]) {
    const { config } = configForTarget(template, [tool]);
    assert.equal(config.url || config.httpUrl, accepted);
  }
  for (const tool of ["copilot-cli", "copilot-vscode"]) assert.equal(configForTarget(template, [tool]).config.url, template.config.url);
});
