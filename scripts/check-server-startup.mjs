// Starts every template's server, with made-up settings, and lists its tools:
// catches an upstream release that breaks our command or arguments, which the
// registry and version checks cannot see.
//
// Some servers refuse to start without a real account. For those, reaching
// their own credentials or connection error proves the package installed and
// accepted our arguments, so that specific error counts as a pass.
//
// Usage: node scripts/check-server-startup.mjs [templateId...]
// Exit codes: 0 = all passed or skipped, 1 = at least one server failed.
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyPlaceholderValues, collectPlaceholders, loadTemplates } from "../lib/commands.js";
import { checkServer } from "../lib/live-check.js";
import { isBinaryOnPath } from "../lib/prereq-check.js";

const TIMEOUT_MS = 240000; // a first run downloads every package

const SKIP = {
  snowflake: "its address is specific to each account",
  databricks: "its address is specific to each account",
  sqlserver: "it needs a dab-config.json for a real database",
};

const EXPECTED_ERRORS = {
  bigquery: /default (Google Cloud )?credentials/i,
  dataverse: /No such host|Name or service not known|Resource temporarily unavailable/i,
  dbt: /DBT_(PROJECT_DIR|PATH)/,
  postgres: /connection refused|connection failed/i, // otherwise retries for minutes
  tableau: /ENOTFOUND|EAI_AGAIN/,
};

const SAMPLE_VALUES = {
  REPLACE_WITH_YOUR_ORG_URL: "https://example.invalid",
  REPLACE_WITH_YOUR_TABLEAU_SERVER_URL: "https://example.invalid",
  REPLACE_WITH_YOUR_POSTGRES_CONNECTION_STRING: "postgresql://user:password@127.0.0.1:1/example",
};

async function checkTemplate(template, cwd) {
  if (SKIP[template.id]) return { outcome: "SKIP", detail: SKIP[template.id] };
  const binary = template.requiresBinary;
  if (binary && !(await isBinaryOnPath(binary))) return { outcome: "SKIP", detail: binary + " is not installed here" };

  const answers = collectPlaceholders(template.config).map(({ path: at, token }) => ({
    path: at,
    token,
    value: SAMPLE_VALUES[token] || "example",
  }));
  const result = await checkServer(applyPlaceholderValues(template.config, answers), {
    timeoutMs: TIMEOUT_MS,
    cwd,
    expectedError: EXPECTED_ERRORS[template.id],
  });
  if (result.status === "ok") {
    return result.tools > 0
      ? { outcome: "OK", detail: result.tools + " tools" }
      : { outcome: "FAIL", detail: "connected but listed no tools" };
  }
  if (result.status === "sign-in") return { outcome: "OK", detail: "reachable, asks for sign-in" };
  if (result.status === "expected-error") {
    return { outcome: "OK", detail: "starts, then stops at the expected error without a real account" };
  }
  return { outcome: "FAIL", detail: result.detail };
}

const only = process.argv.slice(2);
const templates = (await loadTemplates()).filter((t) => only.length === 0 || only.includes(t.id));
const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "bi-agent-kit-startup-"));

const results = await Promise.all(
  templates.map(async (template) => {
    const result = await checkTemplate(template, cwd);
    console.log("[" + result.outcome + "] " + template.id + ": " + result.detail);
    return result;
  })
);
await fs.rm(cwd, { recursive: true, force: true }).catch(() => {});
process.exit(results.some((r) => r.outcome === "FAIL") ? 1 : 0);
