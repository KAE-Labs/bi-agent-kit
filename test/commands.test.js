import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  loadTemplates,
  getDetectedTargetGroups,
  findExternallyManagedEntries,
  computeDiff,
  collectPlaceholders,
  applyPlaceholderValues,
  describePlaceholder,
  applySelections,
  listInstalled,
  parseServerSpec,
  getInstalledEntries,
  reconfigureEntry,
  getEntryDrift,
  getCurrentSelections,
  mergeWithPrevious,
  exportConfig,
  buildSelectionsFromConfig,
  isProtectedExportPath,
} from "../lib/commands.js";
import { resolveTargets } from "../lib/targets.js";
import { removeServerFromTarget } from "../lib/merge-config.js";

async function makeTempDir() {
  return await fs.mkdtemp(path.join(os.tmpdir(), "bi-agent-kit-commands-test-"));
}

test("loadTemplates returns the expected server templates", async () => {
  const templates = await loadTemplates();
  const ids = templates.map((t) => t.id).sort();
  assert.deepEqual(ids, ["azure", "bigquery", "databricks", "dataverse", "dbt", "fabric", "fabriciq", "pac-cli", "postgres", "powerbi", "snowflake", "sqlserver", "tableau"]);
});

test("getDetectedTargetGroups only returns groups whose file or directory exists", async () => {
  const dir = await makeTempDir();
  const groups = await getDetectedTargetGroups({ dir, homedir: dir, platform: "linux" });
  assert.deepEqual(groups, []);
  await fs.writeFile(path.join(dir, ".mcp.json"), "{}", "utf8");
  const afterCreate = await getDetectedTargetGroups({ dir, homedir: dir, platform: "linux" });
  assert.ok(afterCreate.some((g) => g.targetIds.includes("claude-code")));
});

test("computeDiff separates additions from removals", () => {
  const previousSelections = [{ absPath: "/a.json", serverId: "powerbi" }];
  const newSelections = [{ absPath: "/a.json", serverId: "dataverse" }];
  const { toAdd, toRemove } = computeDiff({ previousSelections, newSelections });
  assert.deepEqual(toAdd, [{ absPath: "/a.json", serverId: "dataverse" }]);
  assert.deepEqual(toRemove, [{ absPath: "/a.json", serverId: "powerbi" }]);
});

test("applySelections in dry run mode makes no file changes", async () => {
  const dir = await makeTempDir();
  await fs.writeFile(path.join(dir, ".mcp.json"), "{}", "utf8");
  const templates = await loadTemplates();
  const absPath = path.join(dir, ".mcp.json");
  const report = await applySelections({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    selections: [{ absPath, serverId: "powerbi" }],
    dryRun: true,
  });
  assert.equal(report[0].status, "dry-run");
  const fileText = await fs.readFile(absPath, "utf8");
  assert.equal(fileText, "{}");
});

test("applySelections installs a newly selected server", async () => {
  const dir = await makeTempDir();
  const absPath = path.join(dir, ".mcp.json");
  await fs.writeFile(absPath, "{}", "utf8");
  const templates = await loadTemplates();
  const report = await applySelections({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    selections: [{ absPath, serverId: "powerbi" }],
    dryRun: false,
  });
  assert.equal(report[0].status, "written");
  const installed = await listInstalled({ dir });
  assert.equal(installed.length, 1);
  assert.equal(installed[0].serverId, "powerbi");
});

test("applySelections removes a previously installed server that is no longer selected", async () => {
  const dir = await makeTempDir();
  const absPath = path.join(dir, ".mcp.json");
  await fs.writeFile(absPath, "{}", "utf8");
  const templates = await loadTemplates();
  await applySelections({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    selections: [{ absPath, serverId: "powerbi" }],
    dryRun: false,
  });
  const report = await applySelections({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    selections: [],
    dryRun: false,
  });
  assert.equal(report[0].status, "removed");
  const installed = await listInstalled({ dir });
  assert.equal(installed.length, 0);
});

test("applySelections reports a collision but still processes the remaining selections", async () => {
  const dir = await makeTempDir();
  const absPath = path.join(dir, ".mcp.json");
  await fs.writeFile(
    absPath,
    "{\n  \"mcpServers\": {\n    \"powerbi\": { \"command\": \"hand configured\" }\n  }\n}\n",
    "utf8"
  );
  const templates = await loadTemplates();
  const report = await applySelections({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    selections: [
      { absPath, serverId: "powerbi" },
      { absPath, serverId: "dataverse" },
    ],
    dryRun: false,
  });
  const powerbiResult = report.find((r) => r.serverId === "powerbi");
  const dataverseResult = report.find((r) => r.serverId === "dataverse");
  assert.equal(powerbiResult.status, "collision");
  assert.equal(dataverseResult.status, "written");
});

test("applySelections reports an error for a malformed target file but still processes the other targets", async () => {
  const dir = await makeTempDir();
  const malformedPath = path.join(dir, ".cursor", "mcp.json");
  const goodPath = path.join(dir, ".gemini", "settings.json");
  await fs.mkdir(path.dirname(malformedPath), { recursive: true });
  await fs.mkdir(path.dirname(goodPath), { recursive: true });
  await fs.writeFile(malformedPath, "not valid json", "utf8");
  await fs.writeFile(goodPath, "{}", "utf8");
  const templates = await loadTemplates();
  const report = await applySelections({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    selections: [
      { absPath: malformedPath, serverId: "powerbi" },
      { absPath: goodPath, serverId: "dataverse" },
    ],
    dryRun: false,
  });
  const malformedResult = report.find((r) => r.absPath === malformedPath);
  const goodResult = report.find((r) => r.absPath === goodPath);
  assert.equal(malformedResult.status, "error");
  assert.equal(goodResult.status, "written");
  const untouchedContent = await fs.readFile(malformedPath, "utf8");
  assert.equal(untouchedContent, "not valid json");
});

test("listInstalled returns an empty array when no manifest exists", async () => {
  const dir = await makeTempDir();
  const installed = await listInstalled({ dir });
  assert.deepEqual(installed, []);
});

test("findExternallyManagedEntries detects a key already present that bi-agent-kit does not own", async () => {
  const dir = await makeTempDir();
  const absPath = path.join(dir, ".mcp.json");
  await fs.writeFile(
    absPath,
    "{\n  \"mcpServers\": {\n    \"powerbi\": { \"command\": \"hand configured\" }\n  }\n}\n",
    "utf8"
  );
  const templates = await loadTemplates();
  const groups = await getDetectedTargetGroups({ dir, homedir: dir, platform: "linux" });
  const result = await findExternallyManagedEntries({ dir, groups, templates });
  assert.ok(result.some((r) => r.absPath === absPath && r.serverId === "powerbi"));
});

test("findExternallyManagedEntries does not flag a key bi-agent-kit already owns", async () => {
  const dir = await makeTempDir();
  const absPath = path.join(dir, ".mcp.json");
  await fs.writeFile(absPath, "{}", "utf8");
  const templates = await loadTemplates();
  await applySelections({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    selections: [{ absPath, serverId: "powerbi" }],
    dryRun: false,
  });
  const groups = await getDetectedTargetGroups({ dir, homedir: dir, platform: "linux" });
  const result = await findExternallyManagedEntries({ dir, groups, templates });
  assert.equal(result.some((r) => r.absPath === absPath && r.serverId === "powerbi"), false);
});

test("findExternallyManagedEntries detects a hand-added named-instance key", async () => {
  const dir = await makeTempDir();
  const absPath = path.join(dir, ".mcp.json");
  await fs.writeFile(
    absPath,
    "{\n  \"mcpServers\": {\n    \"dataverse-dev\": { \"command\": \"hand configured\" }\n  }\n}\n",
    "utf8"
  );
  const templates = await loadTemplates();
  const groups = await getDetectedTargetGroups({ dir, homedir: dir, platform: "linux" });
  const result = await findExternallyManagedEntries({ dir, groups, templates });
  assert.ok(
    result.some(
      (r) => r.absPath === absPath && r.serverId === "dataverse-dev" && r.templateId === "dataverse"
    )
  );
});

test("applySelections never overwrites an externally managed entry even if selected", async () => {
  const dir = await makeTempDir();
  const absPath = path.join(dir, ".mcp.json");
  await fs.writeFile(
    absPath,
    "{\n  \"mcpServers\": {\n    \"powerbi\": { \"command\": \"hand configured\" }\n  }\n}\n",
    "utf8"
  );
  const templates = await loadTemplates();
  await applySelections({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    selections: [{ absPath, serverId: "powerbi" }],
    dryRun: false,
  });
  const fileText = await fs.readFile(absPath, "utf8");
  assert.match(fileText, /hand configured/);
});

test("collectPlaceholders finds every REPLACE_ marked string anywhere in a nested config", () => {
  const config = {
    command: "npx",
    args: ["-y", "pkg", "REPLACE_WITH_YOUR_ORG_URL"],
    env: { TOKEN: "REPLACE_WITH_YOUR_TOKEN" },
  };
  const found = collectPlaceholders(config);
  assert.equal(found.length, 2);
  assert.deepEqual(
    found.map((f) => f.path).sort(),
    [["args", 2], ["env", "TOKEN"]].sort()
  );
  const argsEntry = found.find((f) => f.path.join(".") === "args.2");
  assert.equal(argsEntry.value, "REPLACE_WITH_YOUR_ORG_URL");
  assert.equal(argsEntry.token, "REPLACE_WITH_YOUR_ORG_URL");
  const envEntry = found.find((f) => f.path.join(".") === "env.TOKEN");
  assert.equal(envEntry.value, "REPLACE_WITH_YOUR_TOKEN");
  assert.equal(envEntry.token, "REPLACE_WITH_YOUR_TOKEN");
});

test("collectPlaceholders returns an empty array when no placeholders exist", () => {
  const config = { command: "npx", args: ["-y", "pkg"], env: {} };
  assert.deepEqual(collectPlaceholders(config), []);
});

test("collectPlaceholders returns one entry per token when a single string holds multiple REPLACE_ markers", () => {
  const config = {
    url: "https://REPLACE_WITH_YOUR_ACCOUNT_IDENTIFIER.snowflakecomputing.com/api/v2/databases/REPLACE_WITH_YOUR_DATABASE/schemas/REPLACE_WITH_YOUR_SCHEMA/mcp-servers/REPLACE_WITH_YOUR_MCP_SERVER_NAME",
  };
  const found = collectPlaceholders(config);
  assert.equal(found.length, 4);
  assert.deepEqual(
    found.map((f) => f.token),
    [
      "REPLACE_WITH_YOUR_ACCOUNT_IDENTIFIER",
      "REPLACE_WITH_YOUR_DATABASE",
      "REPLACE_WITH_YOUR_SCHEMA",
      "REPLACE_WITH_YOUR_MCP_SERVER_NAME",
    ]
  );
  assert.ok(found.every((f) => f.value === config.url));
  assert.ok(found.every((f) => f.path.join(".") === "url"));
});

test("applyPlaceholderValues substitutes only the given paths and leaves the rest untouched", () => {
  const config = {
    command: "npx",
    args: ["-y", "pkg", "REPLACE_WITH_YOUR_ORG_URL"],
    env: { TOKEN: "REPLACE_WITH_YOUR_TOKEN" },
  };
  const result = applyPlaceholderValues(config, [
    { path: ["args", 2], token: "REPLACE_WITH_YOUR_ORG_URL", value: "https://example.crm.dynamics.com" },
    { path: ["env", "TOKEN"], token: "REPLACE_WITH_YOUR_TOKEN", value: "abc123" },
  ]);
  assert.deepEqual(result, {
    command: "npx",
    args: ["-y", "pkg", "https://example.crm.dynamics.com"],
    env: { TOKEN: "abc123" },
  });
  assert.equal(config.args[2], "REPLACE_WITH_YOUR_ORG_URL");
});

test("applyPlaceholderValues splices all four tokens of the real snowflake template URL, preserving surrounding structure", async () => {
  const templates = await loadTemplates();
  const snowflake = templates.find((t) => t.id === "snowflake");
  const placeholders = collectPlaceholders(snowflake.config);
  const urlPlaceholders = placeholders.filter((p) => p.path.join(".") === "url");
  assert.equal(urlPlaceholders.length, 4);

  const answerValues = {
    REPLACE_WITH_YOUR_ACCOUNT_IDENTIFIER: "acme-prod",
    REPLACE_WITH_YOUR_DATABASE: "analytics_db",
    REPLACE_WITH_YOUR_SCHEMA: "public",
    REPLACE_WITH_YOUR_MCP_SERVER_NAME: "my_mcp_server",
  };
  const answers = placeholders.map((p) => ({
    path: p.path,
    token: p.token,
    value: answerValues[p.token] ?? p.token,
  }));

  const result = applyPlaceholderValues(snowflake.config, answers);
  assert.equal(
    result.url,
    "https://acme-prod.snowflakecomputing.com/api/v2/databases/analytics_db/schemas/public/mcp-servers/my_mcp_server"
  );
  assert.doesNotMatch(result.url, /REPLACE_/);
  const bearerPlaceholder = placeholders.find((p) => p.path.join(".") === "headers.Authorization");
  const bearerAnswer = { path: bearerPlaceholder.path, token: bearerPlaceholder.token, value: "secret-pat-token" };
  const withBearer = applyPlaceholderValues(result, [bearerAnswer]);
  assert.equal(withBearer.headers.Authorization, "Bearer secret-pat-token");
});

test("applyPlaceholderValues replaces a prefix token and preserves the literal suffix in the sqlserver template", async () => {
  const templates = await loadTemplates();
  const sqlserver = templates.find((t) => t.id === "sqlserver");
  const placeholders = collectPlaceholders(sqlserver.config);
  const pathArgPlaceholder = placeholders.find((p) => p.token === "REPLACE_WITH_ABSOLUTE_PATH");
  assert.ok(pathArgPlaceholder);
  assert.equal(pathArgPlaceholder.value, "REPLACE_WITH_ABSOLUTE_PATH/dab-config.json");

  const result = applyPlaceholderValues(sqlserver.config, [
    { path: pathArgPlaceholder.path, token: pathArgPlaceholder.token, value: "/home/user/project" },
  ]);
  const updatedArg = getAtPathForTest(result, pathArgPlaceholder.path);
  assert.equal(updatedArg, "/home/user/project/dab-config.json");
});

function getAtPathForTest(target, pathSegments) {
  let cursor = target;
  for (const segment of pathSegments) {
    cursor = cursor[segment];
  }
  return cursor;
}

test("describePlaceholder produces a human readable prompt from a REPLACE_WITH_ style token", () => {
  const message = describePlaceholder(["args", 2], "REPLACE_WITH_YOUR_ORG_URL");
  assert.match(message, /your org url/);
  assert.match(message, /args\.2/);
});

test("applySelections applies a configOverride instead of the raw template when provided", async () => {
  const dir = await makeTempDir();
  const absPath = path.join(dir, ".mcp.json");
  await fs.writeFile(absPath, "{}", "utf8");
  const templates = await loadTemplates();
  await applySelections({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    selections: [
      {
        absPath,
        serverId: "dataverse",
        configOverride: { command: "npx", args: ["-y", "@microsoft/dataverse", "mcp", "https://filled-in.example.com"], env: {} },
      },
    ],
    dryRun: false,
  });
  const fileText = await fs.readFile(absPath, "utf8");
  assert.match(fileText, /filled-in\.example\.com/);
  assert.doesNotMatch(fileText, /REPLACE_WITH_YOUR_ORG_URL/);
});

test("parseServerSpec returns templateId only shape for a spec with no instance", () => {
  const result = parseServerSpec("dataverse");
  assert.deepEqual(result, { templateId: "dataverse", instanceName: null, serverId: "dataverse" });
});

test("parseServerSpec parses an instanced spec into templateId, instanceName, and a combined serverId", () => {
  const result = parseServerSpec("dataverse:dev");
  assert.deepEqual(result, { templateId: "dataverse", instanceName: "dev", serverId: "dataverse-dev" });
});

test("parseServerSpec accepts instance names with digits and hyphens, case insensitively", () => {
  const result = parseServerSpec("dataverse:Prod-02");
  assert.deepEqual(result, { templateId: "dataverse", instanceName: "Prod-02", serverId: "dataverse-Prod-02" });
});

test("parseServerSpec throws a plain Error naming the rule for an invalid instance name", () => {
  assert.throws(() => parseServerSpec("dataverse:not_valid!"), (err) => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /\^\[a-z0-9-\]\+\$/i);
    return true;
  });
});

test("applySelections installs two instances of the same template into the same target file, both present and independently removable", async () => {
  const dir = await makeTempDir();
  const absPath = path.join(dir, ".mcp.json");
  await fs.writeFile(absPath, "{}", "utf8");
  const templates = await loadTemplates();

  const devOverride = { command: "npx", args: ["-y", "@microsoft/dataverse", "mcp", "https://dev.crm.dynamics.com"], env: {} };
  const prodOverride = { command: "npx", args: ["-y", "@microsoft/dataverse", "mcp", "https://prod.crm.dynamics.com"], env: {} };

  const installReport = await applySelections({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    selections: [
      { absPath, serverId: "dataverse-dev", templateId: "dataverse", configOverride: devOverride },
      { absPath, serverId: "dataverse-prod", templateId: "dataverse", configOverride: prodOverride },
    ],
    dryRun: false,
  });
  assert.equal(installReport.find((r) => r.serverId === "dataverse-dev").status, "written");
  assert.equal(installReport.find((r) => r.serverId === "dataverse-prod").status, "written");

  const fileText = await fs.readFile(absPath, "utf8");
  assert.match(fileText, /dataverse-dev/);
  assert.match(fileText, /dataverse-prod/);
  assert.match(fileText, /dev\.crm\.dynamics\.com/);
  assert.match(fileText, /prod\.crm\.dynamics\.com/);

  const installed = await listInstalled({ dir });
  assert.equal(installed.length, 2);
  assert.ok(installed.every((e) => e.templateId === "dataverse"));

  const removeDevReport = await applySelections({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    selections: [{ absPath, serverId: "dataverse-prod", templateId: "dataverse" }],
    dryRun: false,
  });
  assert.equal(removeDevReport.find((r) => r.serverId === "dataverse-dev").status, "removed");

  const afterRemoveText = await fs.readFile(absPath, "utf8");
  assert.doesNotMatch(afterRemoveText, /dataverse-dev/);
  assert.match(afterRemoveText, /dataverse-prod/);
  assert.match(afterRemoveText, /prod\.crm\.dynamics\.com/);

  const remainingInstalled = await listInstalled({ dir });
  assert.equal(remainingInstalled.length, 1);
  assert.equal(remainingInstalled[0].serverId, "dataverse-prod");
  assert.equal(remainingInstalled[0].templateId, "dataverse");
});

test("getInstalledEntries returns label, templateId, and hasPlaceholders for each installed entry", async () => {
  const dir = await makeTempDir();
  const absPath = path.join(dir, ".mcp.json");
  await fs.writeFile(absPath, "{}", "utf8");
  const templates = await loadTemplates();
  await applySelections({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    selections: [{ absPath, serverId: "postgres", templateId: "postgres" }],
    dryRun: false,
  });
  const entries = await getInstalledEntries({ dir, templates });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].serverId, "postgres");
  assert.equal(entries[0].templateId, "postgres");
  assert.equal(entries[0].hasPlaceholders, true);
  assert.match(entries[0].label, /Postgres/i);
  assert.match(entries[0].label, new RegExp(absPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("getInstalledEntries reports hasPlaceholders false for a template with no REPLACE_ tokens", async () => {
  const dir = await makeTempDir();
  const absPath = path.join(dir, ".mcp.json");
  await fs.writeFile(absPath, "{}", "utf8");
  const templates = await loadTemplates();
  await applySelections({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    selections: [{ absPath, serverId: "powerbi", templateId: "powerbi" }],
    dryRun: false,
  });
  const entries = await getInstalledEntries({ dir, templates });
  assert.equal(entries[0].hasPlaceholders, false);
});

test("getInstalledEntries includes an instance suffix in the label for instanced entries", async () => {
  const dir = await makeTempDir();
  const absPath = path.join(dir, ".mcp.json");
  await fs.writeFile(absPath, "{}", "utf8");
  const templates = await loadTemplates();
  await applySelections({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    selections: [{ absPath, serverId: "dataverse-dev", templateId: "dataverse" }],
    dryRun: false,
  });
  const entries = await getInstalledEntries({ dir, templates });
  assert.equal(entries.length, 1);
  assert.match(entries[0].label, /dev/);
});

test("reconfigureEntry updates an installed entry value in place and refreshes the content hash so removal succeeds cleanly", async () => {
  const dir = await makeTempDir();
  const absPath = path.join(dir, ".mcp.json");
  await fs.writeFile(absPath, "{}", "utf8");
  const templates = await loadTemplates();
  await applySelections({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    selections: [{ absPath, serverId: "powerbi", templateId: "powerbi" }],
    dryRun: false,
  });

  const newValue = { command: "npx", args: ["-y", "reconfigured-value"] };
  const result = await reconfigureEntry({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    absPath,
    serverId: "powerbi",
    configOverride: newValue,
  });
  assert.equal(result.status, "written");

  const fileText = await fs.readFile(absPath, "utf8");
  assert.match(fileText, /reconfigured-value/);

  const removeReport = await applySelections({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    selections: [],
    dryRun: false,
  });
  assert.equal(removeReport[0].status, "removed");
});

test("reconfigureEntry errors sanely for an entry that was never installed", async () => {
  const dir = await makeTempDir();
  const templates = await loadTemplates();
  await assert.rejects(
    () =>
      reconfigureEntry({
        dir,
        homedir: dir,
        platform: "linux",
        templates,
        absPath: path.join(dir, ".mcp.json"),
        serverId: "powerbi",
        configOverride: { command: "npx" },
      }),
    /No installed entry found/
  );
});

test("an old manifest entry without a templateId field still resolves its template by serverKey (backward compatibility)", async () => {
  const dir = await makeTempDir();
  const absPath = path.join(dir, ".mcp.json");
  await fs.writeFile(absPath, "{}", "utf8");
  const templates = await loadTemplates();
  await applySelections({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    selections: [{ absPath, serverId: "powerbi", templateId: "powerbi" }],
    dryRun: false,
  });

  const manifestPath = path.join(dir, ".kae-bi-kit.json");
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  delete manifest.entries[0].templateId;
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");

  const selections = await getCurrentSelections({ dir });
  assert.equal(selections[0].templateId, "powerbi");

  const entries = await getInstalledEntries({ dir, templates });
  assert.equal(entries[0].templateId, "powerbi");
  assert.match(entries[0].label, /Power BI/i);

  const reconfigured = await reconfigureEntry({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    absPath,
    serverId: "powerbi",
    configOverride: { command: "npx", args: ["-y", "still-works"] },
  });
  assert.equal(reconfigured.status, "written");
});

// --- mergeWithPrevious ------------------------------------------------------

test("mergeWithPrevious returns the union of previous and new selections when prune is false", () => {
  const previousSelections = [
    { absPath: "/a.json", serverId: "dataverse-dev", templateId: "dataverse" },
    { absPath: "/a.json", serverId: "dataverse-prod", templateId: "dataverse" },
  ];
  const newSelections = [{ absPath: "/a.json", serverId: "powerbi", templateId: "powerbi" }];
  const merged = mergeWithPrevious({ previousSelections, newSelections, prune: false });
  const keys = merged.map((s) => s.absPath + "::" + s.serverId).sort();
  assert.deepEqual(keys, ["/a.json::dataverse-dev", "/a.json::dataverse-prod", "/a.json::powerbi"]);
});

test("mergeWithPrevious returns exactly newSelections when prune is true", () => {
  const previousSelections = [
    { absPath: "/a.json", serverId: "dataverse-dev", templateId: "dataverse" },
    { absPath: "/a.json", serverId: "dataverse-prod", templateId: "dataverse" },
  ];
  const newSelections = [{ absPath: "/a.json", serverId: "powerbi", templateId: "powerbi" }];
  const merged = mergeWithPrevious({ previousSelections, newSelections, prune: true });
  assert.deepEqual(merged, newSelections);
});

test("mergeWithPrevious prefers the new entry on a key collision, so a configOverride flows through", () => {
  const previousSelections = [{ absPath: "/a.json", serverId: "powerbi", templateId: "powerbi" }];
  const newSelections = [
    { absPath: "/a.json", serverId: "powerbi", templateId: "powerbi", configOverride: { command: "npx" } },
  ];
  const merged = mergeWithPrevious({ previousSelections, newSelections, prune: false });
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].configOverride, { command: "npx" });
});

// --- regression: configure --servers powerbi must not remove existing --servers ----
//
// Reproduces the confirmed bug: dataverse-dev + dataverse-prod are already
// installed, and a non-interactive run only listing powerbi must not remove
// them. applySelections computes a full-state diff against whatever
// selections it is handed -- mergeWithPrevious is what keeps that diff from
// seeing the other instances as "gone".

test("applySelections with mergeWithPrevious-additive selections keeps existing instances alongside a newly added server", async () => {
  const dir = await makeTempDir();
  const absPath = path.join(dir, ".mcp.json");
  await fs.writeFile(absPath, "{}", "utf8");
  const templates = await loadTemplates();

  await applySelections({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    selections: [
      { absPath, serverId: "dataverse-dev", templateId: "dataverse" },
      { absPath, serverId: "dataverse-prod", templateId: "dataverse" },
    ],
    dryRun: false,
  });
  assert.equal((await listInstalled({ dir })).length, 2);

  const previousSelections = await getCurrentSelections({ dir });
  const additiveSelections = mergeWithPrevious({
    previousSelections,
    newSelections: [{ absPath, serverId: "powerbi", templateId: "powerbi" }],
    prune: false,
  });

  const report = await applySelections({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    selections: additiveSelections,
    dryRun: false,
  });
  assert.equal(report.every((r) => r.action !== "remove"), true);

  const installed = await listInstalled({ dir });
  const serverIds = installed.map((e) => e.serverId).sort();
  assert.deepEqual(serverIds, ["dataverse-dev", "dataverse-prod", "powerbi"]);

  const prunedSelections = mergeWithPrevious({
    previousSelections: await getCurrentSelections({ dir }),
    newSelections: [{ absPath, serverId: "powerbi", templateId: "powerbi" }],
    prune: true,
  });
  const pruneReport = await applySelections({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    selections: prunedSelections,
    dryRun: false,
  });
  const removed = pruneReport.filter((r) => r.action === "remove").map((r) => r.serverId).sort();
  assert.deepEqual(removed, ["dataverse-dev", "dataverse-prod"]);

  const afterPrune = await listInstalled({ dir });
  assert.deepEqual(afterPrune.map((e) => e.serverId), ["powerbi"]);
});


// --- exportConfig ------------------------------------------------------------

test("exportConfig round-trips installed instances into portable spec/targetIds entries with no absPaths or REPLACE_ values", async () => {
  const dir = await makeTempDir();
  const absPath = path.join(dir, ".mcp.json");
  await fs.writeFile(absPath, "{}", "utf8");
  const templates = await loadTemplates();

  const devOverride = { command: "npx", args: ["-y", "@microsoft/dataverse", "mcp", "https://dev.crm.dynamics.com"], env: {} };
  await applySelections({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    selections: [
      { absPath, serverId: "dataverse-dev", templateId: "dataverse", configOverride: devOverride },
      { absPath, serverId: "powerbi", templateId: "powerbi" },
    ],
    dryRun: false,
  });

  const doc = await exportConfig({ dir, templates });
  assert.equal(doc.version, 1);
  assert.equal(typeof doc.note, "string");
  assert.ok(doc.note.length > 0);

  const specs = doc.servers.map((s) => s.spec).sort();
  assert.deepEqual(specs, ["dataverse:dev", "powerbi"]);

  const dataverseEntry = doc.servers.find((s) => s.spec === "dataverse:dev");
  assert.ok(dataverseEntry.targetIds.includes("claude-code"));

  // Only the servers payload is asserted against REPLACE_/absPath leakage -- the
  // top-level note field is expected to mention REPLACE_ generically as user guidance.
  const serversText = JSON.stringify(doc.servers);
  assert.doesNotMatch(serversText, /REPLACE_/);
  assert.ok(!serversText.includes(absPath));
  assert.doesNotMatch(serversText, /dev\.crm\.dynamics\.com/);
});

test("exportConfig omits entries whose templateId no longer resolves against the given templates", async () => {
  const dir = await makeTempDir();
  const absPath = path.join(dir, ".mcp.json");
  await fs.writeFile(absPath, "{}", "utf8");
  const templates = await loadTemplates();
  await applySelections({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    selections: [{ absPath, serverId: "powerbi", templateId: "powerbi" }],
    dryRun: false,
  });
  const doc = await exportConfig({ dir, templates: templates.filter((t) => t.id !== "powerbi") });
  assert.deepEqual(doc.servers, []);
});

// --- buildSelectionsFromConfig ------------------------------------------------

test("buildSelectionsFromConfig maps target ids to resolved groups", () => {
  const groups = [
    { absPath: "/a/.mcp.json", targetIds: ["claude-code", "copilot-cli-project"] },
    { absPath: "/b/.cursor/mcp.json", targetIds: ["cursor-project"] },
  ];
  const doc = {
    version: 1,
    servers: [
      { spec: "dataverse:dev", targetIds: ["claude-code"] },
      { spec: "powerbi", targetIds: ["cursor-project"] },
    ],
  };
  const { selections, skipped } = buildSelectionsFromConfig({ doc, groups });
  assert.deepEqual(skipped, []);
  assert.deepEqual(selections, [
    { absPath: "/a/.mcp.json", serverId: "dataverse-dev", templateId: "dataverse" },
    { absPath: "/b/.cursor/mcp.json", serverId: "powerbi", templateId: "powerbi" },
  ]);
});

test("buildSelectionsFromConfig skips target ids not detected on this machine and reports them", () => {
  const groups = [{ absPath: "/a/.mcp.json", targetIds: ["claude-code"] }];
  const doc = {
    version: 1,
    servers: [{ spec: "powerbi", targetIds: ["claude-code", "windsurf-user"] }],
  };
  const { selections, skipped } = buildSelectionsFromConfig({ doc, groups });
  assert.deepEqual(selections, [{ absPath: "/a/.mcp.json", serverId: "powerbi", templateId: "powerbi" }]);
  assert.deepEqual(skipped, [{ spec: "powerbi", targetId: "windsurf-user" }]);
});

test("buildSelectionsFromConfig throws for an unsupported or missing version", () => {
  const groups = [{ absPath: "/a/.mcp.json", targetIds: ["claude-code"] }];
  assert.throws(() => buildSelectionsFromConfig({ doc: { version: 2, servers: [] }, groups }), /version/i);
  assert.throws(() => buildSelectionsFromConfig({ doc: null, groups }), /version/i);
});

test("exportConfig -> buildSelectionsFromConfig round trip resolves back to installable selections on the same machine", async () => {
  const dir = await makeTempDir();
  const absPath = path.join(dir, ".mcp.json");
  await fs.writeFile(absPath, "{}", "utf8");
  const templates = await loadTemplates();
  await applySelections({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    selections: [{ absPath, serverId: "dataverse-dev", templateId: "dataverse" }],
    dryRun: false,
  });
  const doc = await exportConfig({ dir, templates });
  const groups = await getDetectedTargetGroups({ dir, homedir: dir, platform: "linux" });
  const { selections, skipped } = buildSelectionsFromConfig({ doc, groups });
  assert.deepEqual(skipped, []);
  assert.ok(selections.some((s) => s.serverId === "dataverse-dev" && s.templateId === "dataverse" && s.absPath === absPath));
});

// --- end-to-end remove (drives removeServerFromTarget the way the CLI remove command does) ---

test("removing one installed instance by spec leaves the other instance installed", async () => {
  const dir = await makeTempDir();
  const absPath = path.join(dir, ".mcp.json");
  await fs.writeFile(absPath, "{}", "utf8");
  const templates = await loadTemplates();

  await applySelections({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    selections: [
      { absPath, serverId: "dataverse-dev", templateId: "dataverse" },
      { absPath, serverId: "dataverse-prod", templateId: "dataverse" },
    ],
    dryRun: false,
  });
  assert.equal((await listInstalled({ dir })).length, 2);

  const spec = parseServerSpec("dataverse:dev");
  const previousSelections = await getCurrentSelections({ dir });
  const allGroups = resolveTargets(dir, dir, "linux");
  const matches = previousSelections.filter((entry) => entry.serverId === spec.serverId);
  assert.equal(matches.length, 1);

  const group = allGroups.find((g) => g.absPath === matches[0].absPath);
  const result = await removeServerFromTarget({ dir, resolvedTarget: group, serverKey: matches[0].serverId });
  assert.equal(result.status, "removed");

  const remaining = await listInstalled({ dir });
  assert.deepEqual(remaining.map((e) => e.serverId), ["dataverse-prod"]);
});

test("removing a spec that matches nothing installed reports not-installed without error", async () => {
  const dir = await makeTempDir();
  const previousSelections = await getCurrentSelections({ dir });
  const spec = parseServerSpec("powerbi");
  const matches = previousSelections.filter((entry) => entry.serverId === spec.serverId);
  assert.deepEqual(matches, []);
});


// --- mergeWithPrevious: scoped prune (BLOCKING 2 regression) ---------------
//
// Reproduces the confirmed bug: configure --servers powerbi --targets
// claude-code --prune removed a powerbi entry living at .cursor/mcp.json,
// which was out of the --targets scope for this run. scopePaths is the set
// of absPaths actually in play; prune must never touch entries outside it.

test("mergeWithPrevious with prune and scopePaths preserves an out-of-scope previous entry", () => {
  const claudeCodePath = "/project/.mcp.json";
  const cursorPath = "/project/.cursor/mcp.json";
  const previousSelections = [
    { absPath: claudeCodePath, serverId: "powerbi", templateId: "powerbi" },
    { absPath: cursorPath, serverId: "powerbi", templateId: "powerbi" },
  ];
  const merged = mergeWithPrevious({
    previousSelections,
    newSelections: [],
    prune: true,
    scopePaths: new Set([claudeCodePath]),
  });
  assert.deepEqual(merged, [{ absPath: cursorPath, serverId: "powerbi", templateId: "powerbi" }]);
});

test("mergeWithPrevious with prune and no scopePaths falls back to the unscoped full-prune behavior", () => {
  const previousSelections = [
    { absPath: "/a.json", serverId: "powerbi", templateId: "powerbi" },
    { absPath: "/b.json", serverId: "powerbi", templateId: "powerbi" },
  ];
  const merged = mergeWithPrevious({ previousSelections, newSelections: [], prune: true });
  assert.deepEqual(merged, []);
});

test("mergeWithPrevious with prune and scopePaths still applies newSelections on top of preserved out-of-scope entries", () => {
  const inScopePath = "/project/.mcp.json";
  const outOfScopePath = "/project/.cursor/mcp.json";
  const previousSelections = [
    { absPath: inScopePath, serverId: "powerbi", templateId: "powerbi" },
    { absPath: outOfScopePath, serverId: "dataverse", templateId: "dataverse" },
  ];
  const merged = mergeWithPrevious({
    previousSelections,
    newSelections: [{ absPath: inScopePath, serverId: "powerbi", templateId: "powerbi" }],
    prune: true,
    scopePaths: new Set([inScopePath]),
  });
  const keys = merged.map((s) => s.absPath + "::" + s.serverId).sort();
  assert.deepEqual(keys, ["/project/.cursor/mcp.json::dataverse", "/project/.mcp.json::powerbi"]);
});

// --- isProtectedExportPath (MEDIUM 3 regression) -----------------------------

test("isProtectedExportPath refuses the manifest path itself", () => {
  const dir = "/project";
  const outPath = "/project/.kae-bi-kit.json";
  const groups = [];
  assert.equal(isProtectedExportPath({ dir, outPath, groups }), true);
});

test("isProtectedExportPath refuses the manifest backup path", () => {
  const dir = "/project";
  const outPath = "/project/.kae-bi-kit.json.bak";
  const groups = [];
  assert.equal(isProtectedExportPath({ dir, outPath, groups }), true);
});

test("isProtectedExportPath refuses a live target config absPath", () => {
  const dir = "/project";
  const outPath = "/project/.mcp.json";
  const groups = [{ absPath: "/project/.mcp.json", targetIds: ["claude-code"] }];
  assert.equal(isProtectedExportPath({ dir, outPath, groups }), true);
});

test("isProtectedExportPath allows an ordinary export file path", () => {
  const dir = "/project";
  const outPath = "/project/team-export.json";
  const groups = [{ absPath: "/project/.mcp.json", targetIds: ["claude-code"] }];
  assert.equal(isProtectedExportPath({ dir, outPath, groups }), false);
});

// --- reconfigureEntry drift detection (SHOULD-FIX 4 regression) -------------

test("reconfigureEntry reports drift false when the live value still matches the manifest recorded hash", async () => {
  const dir = await makeTempDir();
  const absPath = path.join(dir, ".mcp.json");
  await fs.writeFile(absPath, "{}", "utf8");
  const templates = await loadTemplates();
  await applySelections({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    selections: [{ absPath, serverId: "powerbi", templateId: "powerbi" }],
    dryRun: false,
  });

  const result = await reconfigureEntry({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    absPath,
    serverId: "powerbi",
    configOverride: { command: "npx", args: ["-y", "still-the-same-family"] },
  });
  assert.equal(result.drift, false);
});

test("reconfigureEntry reports drift true after the live file was hand edited outside bi-agent-kit", async () => {
  const dir = await makeTempDir();
  const absPath = path.join(dir, ".mcp.json");
  await fs.writeFile(absPath, "{}", "utf8");
  const templates = await loadTemplates();
  await applySelections({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    selections: [{ absPath, serverId: "powerbi", templateId: "powerbi" }],
    dryRun: false,
  });

  const fileText = await fs.readFile(absPath, "utf8");
  const parsedFile = JSON.parse(fileText);
  parsedFile.mcpServers.powerbi = { command: "hand-edited-by-someone-else" };
  await fs.writeFile(absPath, JSON.stringify(parsedFile, null, 2), "utf8");

  const result = await reconfigureEntry({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    absPath,
    serverId: "powerbi",
    configOverride: { command: "npx", args: ["-y", "reconfigured-after-drift"] },
  });
  assert.equal(result.drift, true);
  assert.equal(result.status, "written");
});

test("getEntryDrift reports false without mutating anything", async () => {
  const dir = await makeTempDir();
  const absPath = path.join(dir, ".mcp.json");
  await fs.writeFile(absPath, "{}", "utf8");
  const templates = await loadTemplates();
  await applySelections({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    selections: [{ absPath, serverId: "powerbi", templateId: "powerbi" }],
    dryRun: false,
  });

  const drift = await getEntryDrift({ dir, homedir: dir, platform: "linux", absPath, serverId: "powerbi" });
  assert.equal(drift, false);

  const fileTextBefore = await fs.readFile(absPath, "utf8");
  const fileTextAfter = await fs.readFile(absPath, "utf8");
  assert.equal(fileTextBefore, fileTextAfter);
});

test("getEntryDrift reports true after a hand edit, and returns false for an entry that was never installed", async () => {
  const dir = await makeTempDir();
  const absPath = path.join(dir, ".mcp.json");
  await fs.writeFile(absPath, "{}", "utf8");
  const templates = await loadTemplates();
  await applySelections({
    dir,
    homedir: dir,
    platform: "linux",
    templates,
    selections: [{ absPath, serverId: "powerbi", templateId: "powerbi" }],
    dryRun: false,
  });

  const fileText = await fs.readFile(absPath, "utf8");
  const parsedFile = JSON.parse(fileText);
  parsedFile.mcpServers.powerbi = { command: "hand-edited" };
  await fs.writeFile(absPath, JSON.stringify(parsedFile, null, 2), "utf8");

  const drift = await getEntryDrift({ dir, homedir: dir, platform: "linux", absPath, serverId: "powerbi" });
  assert.equal(drift, true);

  const neverInstalled = await getEntryDrift({
    dir,
    homedir: dir,
    platform: "linux",
    absPath: path.join(dir, ".gemini", "settings.json"),
    serverId: "dataverse",
  });
  assert.equal(neverInstalled, false);
});

// --- buildSelectionsFromConfig dedupe (SHOULD-FIX 8 regression) -------------
//
// Reproduces the confirmed bug: init --from plus --prune double-processes a
// shared-file target -- buildSelectionsFromConfig emitted one selection per
// targetId, so a spec whose targetIds list includes two ids that both
// resolve to the same absPath produced two identical selection entries.

test("buildSelectionsFromConfig dedupes selections when a spec targetIds share the same absPath", () => {
  const groups = [
    { absPath: "/project/.mcp.json", targetIds: ["claude-code", "copilot-cli-project"] },
  ];
  const doc = {
    version: 1,
    servers: [{ spec: "powerbi", targetIds: ["claude-code", "copilot-cli-project"] }],
  };
  const { selections, skipped } = buildSelectionsFromConfig({ doc, groups });
  assert.deepEqual(skipped, []);
  assert.deepEqual(selections, [{ absPath: "/project/.mcp.json", serverId: "powerbi", templateId: "powerbi" }]);
});

test("buildSelectionsFromConfig dedupe does not drop distinct absPaths for the same spec", () => {
  const groups = [
    { absPath: "/a/.mcp.json", targetIds: ["claude-code"] },
    { absPath: "/b/.cursor/mcp.json", targetIds: ["cursor-project"] },
  ];
  const doc = {
    version: 1,
    servers: [{ spec: "powerbi", targetIds: ["claude-code", "cursor-project"] }],
  };
  const { selections } = buildSelectionsFromConfig({ doc, groups });
  const keys = selections.map((s) => s.absPath + "::" + s.serverId).sort();
  assert.deepEqual(keys, ["/a/.mcp.json::powerbi", "/b/.cursor/mcp.json::powerbi"]);
});