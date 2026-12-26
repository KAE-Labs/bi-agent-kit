import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const templatesDir = path.join(here, "..", "templates");
const FILES = [
  "powerbi-mcp.json",
  "dataverse-mcp.json",
  "pac-cli-mcp.json",
  "fabric-mcp.json",
  "azure-mcp.json",
  "dbt-mcp.json",
  "sqlserver-mcp.json",
  "snowflake-mcp.json",
  "postgres-mcp.json",
  "fabriciq-mcp.json",
  "databricks-mcp.json",
  "bigquery-mcp.json",
  "tableau-mcp.json",
];
// Fixed settings that are safe to ship; every other value must be a placeholder.
const NON_SECRET_VALUES = new Set(["BIGQUERY_READONLY=true"]);
const EXPECTED_IDS = ["powerbi", "dataverse", "pac-cli", "fabric", "azure", "dbt", "sqlserver", "snowflake", "postgres", "fabriciq", "databricks", "bigquery", "tableau"];

async function loadTemplate(filename) {
  const text = await fs.readFile(path.join(templatesDir, filename), "utf8");
  return JSON.parse(text);
}

test("all template files parse as valid json with the required fields", async () => {
  for (const file of FILES) {
    const template = await loadTemplate(file);
    assert.equal(typeof template.id, "string");
    assert.equal(typeof template.label, "string");
    assert.equal(typeof template.description, "string");
    assert.equal(typeof template.config, "object");
    const isLocalLaunch = typeof template.config.command === "string";
    const isRemote = typeof template.config.url === "string";
    assert.ok(isLocalLaunch || isRemote, file + " config must have either command or url");
    if (isLocalLaunch) {
      assert.ok(Array.isArray(template.config.args));
      assert.equal(typeof template.config.env, "object");
    }
    if (isRemote) {
      assert.equal(template.config.type, "http");
      assert.ok(template.config.headers || template.config.oauth, file + " must say how it authenticates");
    }
  }
});

test("template ids match the expected servers with no duplicates", async () => {
  const ids = [];
  for (const file of FILES) {
    const template = await loadTemplate(file);
    ids.push(template.id);
  }
  assert.deepEqual(ids.sort(), [...EXPECTED_IDS].sort());
});

test("no template embeds a literal secret in its env or headers block", async () => {
  for (const file of FILES) {
    const template = await loadTemplate(file);
    const settings = { ...template.config.env, ...template.config.headers, ...template.config.oauth };
    for (const [name, value] of Object.entries(settings)) {
      if (NON_SECRET_VALUES.has(name + "=" + value)) continue;
      assert.match(String(value), /REPLACE_|^\$\{/);
    }
  }
});
