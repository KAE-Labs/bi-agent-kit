import path from "node:path";
import { readManifest, ManifestCorruptError } from "./manifest.js";
import { resolveTargets } from "./targets.js";
import { readFileIfExists } from "./atomic-fs.js";
import { readJsonServers } from "./json-adapter.js";
import { readTomlServers } from "./toml-adapter.js";
import { hashValue } from "./hash.js";
import { loadTemplates } from "./commands.js";
import { isBinaryOnPath } from "./prereq-check.js";
import { remoteShapeProblem } from "./remote-config.js";
import { checkServer, describeServer, printable } from "./live-check.js";

const PLACEHOLDER_TOKEN_PATTERN = /REPLACE_[A-Z0-9_]+/;
const LOCKFILE_NAME = ".kae-bi-kit.lock";
const MAX_PARALLEL_LIVE_CHECKS = 4;

function finding(level, area, message) {
  return { level, area, message };
}

function resolveGroupForEntry(entry, groups) {
  const byPath = groups.find((g) => g.absPath === entry.absPath);
  if (byPath) return byPath;
  // Fall back to shape inference by extension when the entry's absPath no longer
  // matches any currently-resolved target (e.g. platform/homedir changed since install).
  const shape = entry.absPath.toLowerCase().endsWith(".toml") ? "toml" : "json";
  return { absPath: entry.absPath, shape, rootKey: "mcpServers" };
}

function readServersForGroup(group, fileText) {
  if (group.shape === "toml") return readTomlServers(fileText);
  return readJsonServers(fileText, group.rootKey);
}

function containsPlaceholderToken(value) {
  if (typeof value === "string") return PLACEHOLDER_TOKEN_PATTERN.test(value);
  if (Array.isArray(value)) return value.some(containsPlaceholderToken);
  if (value && typeof value === "object") {
    return Object.values(value).some(containsPlaceholderToken);
  }
  return false;
}

async function checkLockfile(dir, findings) {
  const lockPath = path.join(dir, LOCKFILE_NAME);
  const text = await readFileIfExists(lockPath);
  if (text === null) {
    findings.push(finding("ok", "lockfile", "No stale lockfile present."));
    return;
  }
  let pid = "unknown";
  try {
    const parsed = JSON.parse(text);
    if (parsed && parsed.pid !== undefined) pid = parsed.pid;
  } catch {
    // fall through with pid "unknown"
  }
  findings.push(
    finding(
      "warn",
      "lockfile",
      "A lockfile exists at " + lockPath + " from pid " + pid +
        ". If no bi-agent-kit run is currently in progress, delete it and try again."
    )
  );
}

async function checkEntry(entry, group, findings, counters, liveEntries) {
  const fileText = await readFileIfExists(entry.absPath);
  if (fileText === null) {
    findings.push(
      finding(
        "warn",
        "target-file",
        "Target file " + entry.absPath + " for " + entry.serverKey + " no longer exists."
      )
    );
    return;
  }
  counters.filesPresent++;

  let servers;
  try {
    servers = readServersForGroup(group, fileText);
  } catch (err) {
    findings.push(
      finding(
        "error",
        "parse",
        "Target file " + entry.absPath + " is malformed and could not be parsed: " + err.message
      )
    );
    return;
  }
  counters.filesParsed++;

  const value = servers[entry.serverKey];
  if (value === undefined) {
    findings.push(
      finding(
        "warn",
        "server-key",
        "The " + entry.serverKey + " entry in " + entry.absPath +
          " was removed by hand (bi-agent-kit still thinks it is installed)."
      )
    );
    return;
  }
  counters.keysPresent++;
  // Only files we would install into: a manifest naming any other is not ours.
  if (group.targetIds) liveEntries.push({ entry, value });

  const currentHash = hashValue(value);
  if (currentHash !== entry.contentHash) {
    findings.push(
      finding(
        "warn",
        "drift",
        "The " + entry.serverKey + " entry in " + entry.absPath +
          " was edited outside bi-agent-kit and will be skipped on removal."
      )
    );
    return;
  }
  counters.hashesMatch++;

  if (containsPlaceholderToken(value)) {
    findings.push(
      finding(
        "warn",
        "placeholder",
        "The " + entry.serverKey + " entry in " + entry.absPath +
          " still has an unfilled REPLACE_ placeholder and will not launch."
      )
    );
    return;
  }
  counters.placeholdersClean++;

  const shapeProblem = remoteShapeProblem(value, entry.targetIds || group.targetIds || []);
  if (shapeProblem) {
    findings.push(
      finding(
        "warn",
        "format",
        "The " + entry.serverKey + " entry in " + entry.absPath + " " + shapeProblem +
          ". Run npx bi-agent-kit reconfigure to rewrite it, or remove it if the tool cannot use it."
      )
    );
    return;
  }

  counters.healthy++;
}

async function checkRequiredBinaries(manifest, findings) {
  const templates = await loadTemplates();
  const templatesById = new Map(templates.map((t) => [t.id, t]));
  const requiredBinaries = new Map();
  for (const entry of manifest.entries) {
    const templateId = entry.templateId || entry.serverKey;
    const template = templatesById.get(templateId);
    if (!template || !template.requiresBinary) continue;
    if (!requiredBinaries.has(template.requiresBinary)) {
      requiredBinaries.set(template.requiresBinary, []);
    }
    requiredBinaries.get(template.requiresBinary).push(entry.serverKey);
  }

  if (requiredBinaries.size === 0) {
    findings.push(finding("ok", "binary", "No installed server requires a binary on PATH."));
    return;
  }

  let allPresent = true;
  for (const [binaryName, serverIds] of requiredBinaries) {
    const onPath = await isBinaryOnPath(binaryName);
    if (!onPath) {
      allPresent = false;
      findings.push(
        finding(
          "warn",
          "binary",
          "Required binary \"" + binaryName + "\" (for " + serverIds.join(", ") +
            ") was not found on PATH."
        )
      );
    }
  }
  if (allPresent) {
    findings.push(
      finding(
        "ok",
        "binary",
        requiredBinaries.size + " required binary(ies) checked and found on PATH."
      )
    );
  }
}

function pushEntrySummaries(findings, counters, total) {
  if (counters.filesPresent === total) {
    findings.push(finding("ok", "target-file", total + " target file(s) present."));
  }
  if (counters.filesParsed === counters.filesPresent && counters.filesPresent > 0) {
    findings.push(finding("ok", "parse", counters.filesParsed + " target file(s) parsed successfully."));
  }
  if (counters.keysPresent === counters.filesParsed && counters.filesParsed > 0) {
    findings.push(finding("ok", "server-key", counters.keysPresent + " entry key(s) still present."));
  }
  if (counters.hashesMatch === counters.keysPresent && counters.keysPresent > 0) {
    findings.push(finding("ok", "drift", counters.hashesMatch + " entry(ies) match their installed content, no drift."));
  }
  if (counters.placeholdersClean === counters.hashesMatch && counters.hashesMatch > 0) {
    findings.push(
      finding("ok", "placeholder", counters.placeholdersClean + " entry(ies) have no unfilled placeholders.")
    );
  }
}

function containsClientVariable(value) {
  return JSON.stringify(value).includes("${");
}

function describeLiveResult(names, result) {
  if (result.status === "ok") {
    return finding("ok", "live", names + " connected and listed " + result.tools + " tool(s).");
  }
  if (result.status === "sign-in") {
    return finding(
      "warn",
      "live",
      names + " is reachable but needs a browser sign-in, which only your AI tool can do. Sign-in was not tested."
    );
  }
  return finding("error", "live", names + " did not connect: " + result.detail);
}

/** Starts or contacts each installed server once, however many files it is installed in. */
async function checkLive(liveEntries, dir, findings, { check, confirmLive }) {
  const jobs = new Map();
  for (const { entry, value } of liveEntries) {
    if (containsPlaceholderToken(value)) continue; // already reported as a placeholder
    if (containsClientVariable(value)) {
      findings.push(
        finding("warn", "live", entry.serverKey + " uses variables that only your AI tool can fill in, so it was not tested.")
      );
      continue;
    }
    const key = hashValue(value);
    if (!jobs.has(key)) jobs.set(key, { value, names: new Set() });
    jobs.get(key).names.add(entry.serverKey);
  }

  const queue = Array.from(jobs.values());
  if (queue.length === 0) {
    findings.push(finding("warn", "live", "No installed server was ready to test."));
    return;
  }
  const planned = queue.map((job) => printable(Array.from(job.names).join(", ")) + " " + describeServer(job.value));
  if (!(await confirmLive(planned))) {
    findings.push(finding("warn", "live", "Connection checks were not approved, so nothing was started."));
    return;
  }
  const results = new Map();
  const pending = queue.values(); // one shared iterator, so each job runs once
  const worker = async () => {
    for (const job of pending) results.set(job, await check(job.value, { cwd: dir }));
  };
  await Promise.all(Array.from({ length: MAX_PARALLEL_LIVE_CHECKS }, worker));
  for (const job of queue) {
    findings.push(describeLiveResult(Array.from(job.names).join(", "), results.get(job)));
  }
}

/**
 * With live, confirmLive receives one line per server saying what would be run
 * or contacted, and nothing starts unless it resolves true: these commands come
 * from the project's own files, which may not be the user's.
 */
export async function runDoctor({ dir, homedir, platform, live = false, check = checkServer, confirmLive = async () => false }) {
  const findings = [];

  let manifest;
  try {
    manifest = await readManifest(dir);
  } catch (err) {
    if (err instanceof ManifestCorruptError) {
      findings.push(finding("error", "manifest", err.message));
      await checkLockfile(dir, findings);
      return findings;
    }
    throw err;
  }

  if (manifest === null || manifest.entries.length === 0) {
    findings.push(finding("ok", "manifest", "No manifest found — nothing installed by bi-agent-kit yet."));
    await checkLockfile(dir, findings);
    return findings;
  }

  findings.push(finding("ok", "manifest", "Manifest read successfully with " + manifest.entries.length + " entry(ies)."));

  const groups = resolveTargets(dir, homedir, platform);
  const counters = {
    filesPresent: 0,
    filesParsed: 0,
    keysPresent: 0,
    hashesMatch: 0,
    placeholdersClean: 0,
    healthy: 0,
  };

  const liveEntries = [];
  for (const entry of manifest.entries) {
    const group = resolveGroupForEntry(entry, groups);
    await checkEntry(entry, group, findings, counters, liveEntries);
  }

  pushEntrySummaries(findings, counters, manifest.entries.length);

  await checkRequiredBinaries(manifest, findings);
  if (live) await checkLive(liveEntries, dir, findings, { check, confirmLive });
  await checkLockfile(dir, findings);

  return findings;
}
