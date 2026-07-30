# Installation

## Product direction

Zigrix is a standalone multi-project orchestration CLI. Installation makes the command available; onboarding creates native configuration and state, seeds rules, and stabilizes `zigrix` on PATH.

```text
install
  -> zigrix onboard
  -> configure native agents
  -> run work
```

## Prerequisites

- Node.js **22 or later**
- npm
- macOS or Linux
- Codex CLI app-server and/or Claude CLI for the provider runtimes you register

```bash
node --version
```

If using nvm, activate Node 22 or later before installation.

```bash
nvm use 22
node --version
```

> **nvm + npm link note:** `npm link` binds the `zigrix` binary to the active Node version. Re-run `npm run build && npm link` after switching Node versions.

## Install

Global npm installation:

```bash
npm install -g zigrix
```

From a source checkout:

```bash
./install.sh
zigrix onboard
```

`install.sh` runs `npm install`, builds the CLI and dashboard, and runs `npm link`.

## What onboard does

`zigrix onboard`:

1. creates `zigrix.config.json` and native state directories from `paths.baseDir`
2. seeds bundled rule templates into `paths.rulesDir`
3. records workspace defaults when supplied
4. stabilizes `zigrix` on PATH, creating `~/.local/bin/zigrix` when necessary

Register agents with the runtime they use:

```bash
zigrix agent add --id orchestrator --role orchestrator --runtime codex --include
zigrix agent add --id backend --role backend --runtime claude --include
zigrix agent list
```

## Verify

```bash
zigrix --version
zigrix doctor
zigrix config validate --json
zigrix dashboard --port 3838
```

Stop the dashboard with Ctrl+C after confirming it starts.

## Reconfigure

```bash
zigrix configure --section rules
zigrix configure --section workspace --projects-base-dir ~/my-projects
```

## Migration

Pre-major OpenClaw-era configurations fail with `legacy_config_requires_reonboard` (exit 2). Run `zigrix onboard`; it backs up the prior configuration as `zigrix.config.json.pre-major.bak`. Legacy Tasks remain readable as read-only history, and residual `~/.openclaw` user data is never touched; see [docs/uninstall.md](uninstall.md).

## Updating a source installation

```bash
cd /path/to/zigrix
npm run build && npm link
zigrix --version
```