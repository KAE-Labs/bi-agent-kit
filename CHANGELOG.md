# Changelog

All notable changes to bi-agent-kit are documented here. The format follows
Keep a Changelog, and the project follows semantic versioning.

## 0.2.1 - 2026-12-25

### Fixed

- Leaving a setup question blank no longer crashes the installer.

### Changed

- Updated `@clack/prompts` to 1.9.0 and `smol-toml` to 1.9.1. Node 20.12 or
  later is now required.
- The Power BI server is described as generally available.

## 0.2.0 - 2026-12-25

### Added

- Four server templates: Fabric IQ MCP, Databricks SQL MCP, BigQuery MCP
  (read-only by default), and Tableau MCP.
- `doctor --live` connects to each installed server and lists its tools,
  without calling any of them. It lists what it will run or contact and asks
  first; `--yes` skips the question.
- A weekly startup test that launches the template servers and opens an issue
  when one stops working.

### Fixed

- Remote servers are now written in each AI tool's own format. Snowflake
  entries had no `type`, so Claude Code skipped them, and used field names
  that some other tools do not read. `doctor` flags affected entries and
  `reconfigure` rewrites them.
- Remote servers are no longer written to Claude Desktop's config file, which
  only supports local ones.

## 0.1.1 - 2026-07-13

### Fixed

- Interactive `init` / `configure` no longer completes silently when servers
  are selected but no config file is chosen to install into. The target
  prompt now warns that nothing would be written (and no setup steps would
  run), then re-prompts, with a confirmation escape hatch for the rare case
  of intentionally installing nothing.

## 0.1.0 - 2026-07-12

Initial public release.

### Added

- Interactive installer (`init` / `configure`) that wires BI-focused MCP
  servers into the config files of ten AI coding tools (Claude Code project
  and user scope, Claude Desktop, Cursor, Gemini CLI, GitHub Copilot CLI, the
  GitHub Copilot VS Code extension, OpenAI Codex CLI, Windsurf, Roo Code, and
  JetBrains Junie) without touching anything else in those files.
- Nine verified server templates: Power BI MCP, Dataverse MCP, PAC CLI MCP,
  Fabric MCP, Azure MCP, dbt MCP, SQL Server MCP, Snowflake MCP, and
  Postgres MCP.
- Named instances (`dataverse:dev`, `dataverse:prod`) for multi-environment
  and multi-account setups of any server, with independent setup values.
- `reconfigure` command to re-prompt a server's setup values in place, with
  drift detection and confirmation before overwriting hand-edits.
- `remove` command with exact instance matching, shared-file warnings, and
  dry-run support.
- Team config sharing: `export` writes a portable, secret-free selection
  document; `init --from` imports it additively on another machine.
- `doctor` command that health-checks the manifest, installed entries,
  required CLIs, unfilled placeholders, and stale locks.
- Non-interactive mode (`--servers`, `--targets`, `--yes`, `--prune`,
  `--json`) for scripts and CI; additive by default, destructive only with
  an explicit `--prune`.
- Prerequisite handling: missing `pac`, `dab`, or `uvx` CLIs get an offer to
  install them, and PAC CLI gets a guided `pac auth` profile walkthrough.
- Safety layer: collision detection against entries bi-agent-kit does not
  own, format-preserving JSON and TOML edits, atomic writes, symlink and
  junction refusal, self-gitignoring backups on first touch, a lockfile
  against concurrent runs, and a warning when a secret lands in a
  non-gitignored project file.
