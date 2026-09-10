<h1 align="center">Zigrix</h1>

## Project status: development concluded

Development concluded on September 10, 2026. Improvements in AI model capabilities
removed the motivation for continuing Zigrix as a separate orchestration project.
This repository is preserved as a record of the work, not an actively maintained
product.

The source, tests, design documents, and Git history remain available.
See [CHANGELOG.md](CHANGELOG.md) for release history,
[ROADMAP.md](ROADMAP.md) for the historical roadmap, and
[docs/architecture.md](docs/architecture.md) for the implementation architecture.
The usage, support, and release documentation below describes the last development
state; it is not a commitment to future compatibility, fixes, or releases.

<p align="center">
  <strong>Standalone multi-project orchestration CLI for native provider sessions.</strong>
</p>

<p align="center">
  Zigrix coordinates tracked work across projects with durable task state, rooms,
  worktrees, steering, evidence, reports, and a web dashboard.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="License">
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux-lightgrey" alt="Platform">
  <img src="https://img.shields.io/badge/runtime-Codex%20%7C%20Claude-2ea44f" alt="Provider runtimes">
</p>

<p align="center">
  <a href="#why-zigrix">Why Zigrix</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#native-runtime">Native Runtime</a> ·
  <a href="#dashboard">Dashboard</a> ·
  <a href="#docs">Docs</a>
</p>

---

## Why Zigrix

Agent-assisted work needs durable ownership: work must be routed, observable, recoverable, and attributable. Zigrix provides that control surface for multiple local projects without requiring a hosted control plane.

It combines:

- tracked task dispatch, worker lifecycle, evidence, and finalization
- a native supervisor runtime for provider sessions
- isolated rooms and worktrees for concurrent work
- an append-only steer journal for inputs and interrupts
- local, recoverable runtime state and reports
- a web dashboard for task and room visibility

## Supported environments

- **Operating systems:** macOS and Linux
- **Runtime:** Node.js 22+
- **Package manager:** npm
- **Providers:** Codex CLI app-server and Claude CLI local sessions

See [docs/support-matrix.md](docs/support-matrix.md) for the measured runtime support policy.

## Quick Start

```bash
npm install -g zigrix
zigrix onboard
zigrix doctor
zigrix dashboard --port 3838
```

From a source checkout:

```bash
./install.sh
zigrix onboard
```

`zigrix onboard` creates native configuration and state, seeds bundled rules, and stabilizes the `zigrix` command on PATH.

## Native Runtime

The supervisor owns provider processes and coordinates native sessions:

- **Codex:** the Codex CLI app-server, with orchestrator and worker threads
- **Claude:** local Claude CLI sessions
- **Rooms:** durable per-task coordination records, event history, and lease epochs
- **Worktrees:** isolated project checkouts for concurrent execution
- **Steering:** a durable journal records queued, delivered, consumed, rejected, and delivery-unknown inputs or interrupts

Configure agents explicitly through the CLI. Each registered agent uses the `codex` or `claude` runtime.

```bash
zigrix agent add --id orchestrator --role orchestrator --runtime codex --include
zigrix agent add --id backend --role backend --runtime claude --include
zigrix agent list
```

## Core Workflow

```text
Operator setup
  install -> zigrix onboard -> doctor check

Native execution
  zigrix task dispatch
    -> provider sessions in rooms/worktrees
    -> evidence collection and merge
    -> task finalization and report
```

Common commands:

```bash
zigrix task dispatch --title "Implement auth module" --description "..." --scale normal --json
zigrix doctor
zigrix dashboard --port 3838
zigrix configure --section rules
zigrix reset state --yes
```

## Migration

Pre-major OpenClaw-era configurations fail with `legacy_config_requires_reonboard` (exit 2). Run `zigrix onboard`; it backs up the prior configuration as `zigrix.config.json.pre-major.bak`. Legacy Tasks remain readable as read-only history, and residual `~/.openclaw` user data is never touched; see [docs/uninstall.md](docs/uninstall.md).

## Dashboard

Zigrix ships with a built-in dashboard for live task orchestration and native room state.

```bash
zigrix dashboard --port 3838
```

### Task Detail

Track execution units, evidence submissions, and task specifications in one view.

<p align="center">
  <img src="docs/assets/dashboard-task-detail.png" alt="Task detail view showing execution units, evidence, and spec preview" width="720">
</p>

### Event Log

Every task transition is recorded as an immutable event.

<p align="center">
  <img src="docs/assets/dashboard-event-log.png" alt="Chronological event log with timestamps and status transitions" width="720">
</p>

### Live Progress

Monitor active work, rooms, and steering state from the dashboard.

<p align="center">
  <img src="docs/assets/dashboard-task-progress.png" alt="In-progress task with open execution units" width="720">
</p>

## Docs

- [Quickstart](docs/quickstart.md)
- [Install](docs/install.md)
- [Support matrix](docs/support-matrix.md)
- [Concepts](docs/concepts.md)
- [CLI Spec](docs/cli-spec.md)
- [Architecture](docs/architecture.md)
- [Troubleshooting](docs/troubleshooting.md)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Support

See [SUPPORT.md](SUPPORT.md).

## Security

See [SECURITY.md](SECURITY.md).

## License

Apache-2.0
