# Concepts

## Global multi-project orchestration

Zigrix keeps runtime data in `paths.baseDir` from `zigrix.config.json`. A single instance coordinates parallel tasks across project directories. Task metadata records a `projectDir` when one is relevant.

## Native supervisor runtime

The supervisor is the authoritative process for provider sessions. It drives Codex through the CLI app-server with orchestrator and worker threads, and it drives Claude through local CLI sessions. Provider execution is coordinated through durable local state rather than a remote gateway.

## Rooms and worktrees

A room is the durable coordination boundary for task execution. It records its task binding, lease epoch, ordered events, and steering history. Worktrees provide isolated project checkouts so concurrent work does not share a mutable working directory.

## Steer journal

Inputs and interrupts are written to a durable, append-only journal before delivery. The room projection exposes their lifecycle: queued, delivered, consumed, diagnostic rejection, or delivery uncertainty. This makes ambiguous provider delivery visible and recoverable instead of silently retrying it.

## Config-first

Behavior is controlled through `zigrix.config.json` rather than hidden hardcoded policy. Defaults exist, but operators can inspect and modify configuration, rules, and templates.

## Agent registry

Agents are managed with `zigrix agent` and have a runtime of `codex` or `claude`.

- `agents.registry`: every known agent
- `agents.orchestration.participants`: agents eligible for orchestration
- `agents.orchestration.excluded`: registry members intentionally excluded

This separation lets operators register future agents without immediately including them in active orchestration.

## Rules vs templates

- `rules.*` express policy
- `templates.*` express renderable prompt and report text

Rules decide what should happen. Templates decide how text gets rendered.

## Recoverability

Zigrix treats reset and recovery as core product surfaces. Durable task, room, evidence, and steering records allow operators to inspect failures without conflating provider state with task history.