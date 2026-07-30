# Quickstart

## Goal

Set up a standalone Zigrix environment, register native provider agents, and dispatch tracked work across projects.

## Prerequisites

- Node.js 22+
- npm 10+
- macOS or Linux
- Codex CLI app-server and/or Claude CLI

## 1) Install

From a source checkout:

```bash
./install.sh
```

Or install the package globally:

```bash
npm install -g zigrix
```

## 2) Onboard

```bash
zigrix onboard --yes
```

Onboarding creates native config and state, seeds bundled rules, and ensures `zigrix` is reachable on PATH.

## 3) Register agents

Agents are managed through `zigrix agent`. Choose `codex` for Codex app-server sessions and `claude` for local Claude sessions.

```bash
zigrix agent add --id orchestrator --role orchestrator --runtime codex --include
zigrix agent add --id backend --role backend --runtime claude --include
zigrix agent list
```

## 4) Check the environment

```bash
zigrix doctor
zigrix dashboard --port 3838
```

The dashboard presents native task, room, event, and steer-journal state.

## 5) Dispatch a task

```bash
zigrix task dispatch \
  --title "First task" \
  --description "Verify orchestration flow" \
  --scale simple \
  --json
```

The task enters durable state and can be executed through the configured native runtime.

## 6) Inspect native room activity

The runtime commands provide a narrow native gateway path for a one-room Codex exercise and room event inspection:

```bash
zigrix runtime codex-demo \
  --title "Native runtime check" \
  --description "Exercise one room" \
  --prompt "Confirm the room lifecycle" \
  --json

zigrix runtime room-tail --room-id <roomId>
```

## 7) Finalize a task

```bash
zigrix task finalize DEV-YYYYMMDD-001 --auto-report --json
```

## Recovery

Reset one template:

```bash
zigrix template reset workerPrompt --yes
```

Reset all runtime state:

```bash
zigrix reset state --yes
```

## Next reads

- [Concepts](concepts.md)
- [Support matrix](support-matrix.md)
- [CLI spec](cli-spec.md)