# Product Decisions

## Status
Accepted unless superseded here.

## D-001 Product identity — **Superseded** (native gateway cutover)
- Decision: Zigrix was a **multi-project parallel task orchestration CLI** for OpenClaw agent environments.
- Superseded rationale: Zigrix now operates through its native gateway and provider runtime; see [runtime flow](runtime-flow.md).

## D-002 Implementation language
- Decision: the primary implementation is **Node/TypeScript at the repository root**.
- Why: that is the live product path today.
- Note: legacy follow-up paths are removed from the active product contract; Zigrix CLI is the active implementation.

## D-003 Primary distribution
- Decision: first-class distribution is **GitHub Releases + install.sh**.
- Why: lowest-friction path while the onboarding/install surface is still changing.

## D-004 Secondary distribution
- Decision: support **`npm install zigrix`** after the release and onboarding flow stabilizes.
- Why: it matches the Node implementation and the desired public install surface.

## D-005 OpenClaw integration model — **Superseded** (native gateway cutover)
- Decision: ship **pluginless skill pack** first.
- Superseded rationale: the native gateway and provider runtime replace the companion integration; see [runtime flow](runtime-flow.md).

## D-006 Support matrix
- Decision: support **macOS and Linux first**.
- Why: strongest immediate fit for the intended operator environment.

## D-007 Runtime state layout
- Decision:
  - Config file: `~/.zigrix/zigrix.config.json`
  - Global base: `<paths.baseDir>/`
  - Tasks: `<paths.tasksDir>/<taskId>.meta.json` + `<taskId>.md`
  - Events: `<paths.eventsFile>`
  - Evidence: `<paths.evidenceDir>/`
  - Rules: `<paths.rulesDir>/`
  - Index: `<paths.indexFile>` (derived projection)
- Why: Zigrix manages multiple projects in parallel. Tasks are NOT project-bound. A global state directory is the correct model.

## D-008 Runtime version floor
- Decision: require **Node.js 22+**.
- Why: matches the current package/runtime contract.

## D-009 Output contract
- Decision: every automation-relevant command must support `--json`.
- Why: Zigrix is meant for both humans and agents, but especially for agent automation.

## D-010 Installer behavior
- Decision: installer must be idempotent, version-aware, and non-destructive by default.
- Why: CLI trust is installation trust.

## D-011 Human vs agent ownership model
- Decision: the **human operator path ends at install + `zigrix onboard`** in the common case.
- Why: Zigrix is configured once by the operator and then used day-to-day through its native supervisor runtime.

## D-012 Public command-surface target
- Decision: the intended public flow is:
  - install: `npm install zigrix` or `./install.sh`
  - onboarding: `zigrix onboard`
  - advanced reconfiguration: `zigrix configure`
  - recovery: `zigrix reset`
- Why: this separates first-run UX from low-level operational commands.

## D-013 OpenClaw onboarding contract — **Superseded** (native gateway cutover)
- Decision: onboarding covered gateway-visible PATH access, skill registration, and readiness verification.
- Superseded rationale: native onboarding provisions the Zigrix supervisor and provider sessions instead; see [runtime flow](runtime-flow.md).

## D-014 Optional workspace-context assist
- Decision: writing helper context into workspace notes (for example `TOOLS.md`) is optional and should remain an explicit/add-on path.
- Why: it helps agents, but it is not a blocker for functional Zigrix onboarding.

## D-015 License direction
- Decision: current default is **Apache-2.0**, pending dependency/license confirmation.
- Why: clearer patent posture and better enterprise comfort than MIT for this category.

## D-016 Task storage model
- Decision: tasks use a **sidecar model**: `<taskId>.meta.json` (machine data) + `<taskId>.md` (human spec).
- Why: aligns with `orchestration/MIGRATION-STRATEGY.md`. Machine data is JSON-parseable; human spec is editable markdown.
- Compatibility: legacy `<taskId>.json` files are read with fallback.

## D-017 Task ID format
- Decision: default prefix is `DEV-` (format: `DEV-YYYYMMDD-NNN`). Supports `TEST-` and legacy `TASK-` prefixes.
- Why: aligns with the orchestration convention already in production use.

## D-018 Dashboard
- Decision: Zigrix ships its own **dedicated dashboard**, separate from any prior environment-specific dashboard implementation.
- Why: the dashboard must be self-contained and bundled with the CLI, so any Zigrix installation can visualize orchestration state without external dependencies.
- Scope: task status, execution unit progress, evidence completeness, agent activity. Details TBD.

## D-019 Native runtime boundary
- Decision: physically remove the OpenClaw integration and accept only `codex` or `claude` as agent runtime values.
- Why: a closed native runtime set makes the gateway, supervisor, and provider-session contract explicit.
