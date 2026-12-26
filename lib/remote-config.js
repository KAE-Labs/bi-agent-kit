// Remote (HTTP) MCP servers have no common config format: each AI tool names
// the url, header, and OAuth fields differently, and an entry in the wrong
// shape is skipped or rejected. Templates store one canonical form:
//   { type: "http", url, headers?, oauth?: { clientId } }
// plus an optional template.ownClientUrl, which replaces url for tools that
// sign in with the user's own client id.
// and this module renders it for the tool that owns a target file. Local
// (command-based) configs are the same everywhere and pass through untouched.

export const OAUTH_CALLBACK_PORT = 8080;

function withHeaders(entry, config, field = "headers") {
  if (config.headers) entry[field] = config.headers;
  return entry;
}

function typedHttp(config) {
  return withHeaders({ type: "http", url: config.url }, config);
}

// needsType: the tool ignores or rejects a remote entry that has no "type".
// oauth: "client-id" takes a pre-registered client id from config, "built-in"
// ships its own registered client, null can do neither.
const REMOTE_FORMATS = {
  "claude-code": {
    needsType: true,
    oauth: "client-id",
    render(config) {
      const entry = typedHttp(config);
      if (config.oauth) entry.oauth = { clientId: config.oauth.clientId, callbackPort: OAUTH_CALLBACK_PORT };
      return entry;
    },
  },
  cursor: {
    urlField: "url",
    oauth: "client-id",
    render(config) {
      const entry = withHeaders({ url: config.url }, config);
      if (config.oauth) entry.auth = { CLIENT_ID: config.oauth.clientId };
      return entry;
    },
  },
  gemini: {
    urlField: "httpUrl",
    oauth: "client-id",
    render(config) {
      const entry = withHeaders({ httpUrl: config.url }, config);
      if (config.oauth) entry.oauth = { enabled: true, clientId: config.oauth.clientId };
      return entry;
    },
  },
  "copilot-cli": {
    needsType: true,
    oauth: "built-in",
    render(config) {
      return { ...typedHttp(config), tools: ["*"] };
    },
  },
  "copilot-vscode": {
    needsType: true,
    oauth: "built-in",
    render: typedHttp,
  },
  codex: {
    headersField: "http_headers",
    oauth: "client-id",
    render(config) {
      const entry = withHeaders({ url: config.url }, config, "http_headers");
      if (config.oauth) entry.oauth = { client_id: config.oauth.clientId };
      return entry;
    },
  },
  windsurf: {
    urlField: "serverUrl",
    oauth: null,
    render(config) {
      return withHeaders({ serverUrl: config.url }, config);
    },
  },
  "roo-code": {
    needsType: true,
    oauth: null,
    render(config) {
      return { ...typedHttp(config), type: "streamable-http" };
    },
  },
  junie: {
    oauth: "client-id",
    render(config) {
      const entry = withHeaders({ url: config.url }, config);
      if (config.oauth) entry.oauth = { clientId: config.oauth.clientId, callbackPort: OAUTH_CALLBACK_PORT };
      return entry;
    },
  },
};

// Claude Code is listed first so the .mcp.json it shares with Copilot CLI uses
// its format, which carries the client id Claude Code cannot sign in without.
function formatFor(targetIds) {
  for (const [tool, format] of Object.entries(REMOTE_FORMATS)) {
    if (targetIds.some((id) => id === tool || id.startsWith(tool + "-"))) return format;
  }
  return null;
}

export function isRemoteConfig(config) {
  return Boolean(config && typeof config.url === "string");
}

/**
 * Renders a template's config for the tool(s) behind targetIds.
 * Returns { config } or, when that tool cannot run this server, { unsupported }
 * with a user-facing reason.
 */
export function configForTarget(template, targetIds) {
  if (!isRemoteConfig(template.config)) return { config: template.config };
  const format = formatFor(targetIds);
  if (!format) {
    return {
      unsupported:
        template.label + " is a remote server, which this tool's config file does not support. " +
        "Look for a custom connector setting in the tool itself instead.",
    };
  }
  if (template.config.oauth && !format.oauth) {
    return {
      unsupported:
        template.label + " needs a pre-registered OAuth client, which this tool's config file has no documented setting for.",
    };
  }
  const useOwnClientUrl = format.oauth === "client-id" && template.ownClientUrl;
  return { config: format.render(useOwnClientUrl ? { ...template.config, url: template.ownClientUrl } : template.config) };
}

/** Describes why a remote entry on disk will not load in its tool, or null if its shape is fine. */
export function remoteShapeProblem(value, targetIds) {
  if (!value || typeof value !== "object" || value.command) return null;
  const url = value.url || value.httpUrl || value.serverUrl;
  if (!url) return null;
  const format = formatFor(targetIds);
  if (!format) return "is a remote server, which this tool's config file does not support";
  if (format.needsType && !value.type) return "has a url but no \"type\", so this tool will not load it";
  if (format.urlField && !value[format.urlField]) return "should use \"" + format.urlField + "\" for its address in this tool";
  if (format.headersField && value.headers) return "should use \"" + format.headersField + "\" instead of \"headers\" in this tool";
  return null;
}
