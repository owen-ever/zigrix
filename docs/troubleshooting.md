# Troubleshooting

## `zigrix doctor` says config is missing

Run:

```bash
zigrix onboard --yes
zigrix doctor
```

If you already onboarded, rerun targeted agent setup:

```bash
zigrix configure --section agents --yes
```

## `legacy_config_requires_reonboard` (exit 2)

This diagnostic means Zigrix found a legacy configuration that cannot be used by the native supervisor. Preserve a backup before replacing it, then onboard again:

```bash
cp ~/.zigrix/zigrix.config.json ~/.zigrix/zigrix.config.json.backup
zigrix onboard --yes
zigrix doctor
```

Do not edit the legacy configuration in place or continue with the old runtime contract. Re-onboarding creates the native agent registry and supervisor-ready runtime configuration.

## A Task command reports `recoverable_in_doubt`

The authoritative source is `tasks/<taskId>.meta.json`. Inspect the Task and events:

```bash
zigrix task status <taskId> --json
zigrix task events <taskId> --json
```

Check `pendingCommit`, its command id, payload digest, expected revision, stage, and receipt. Once snapshot rename has been attempted, Zigrix cannot safely claim that the snapshot stayed unchanged.

Recover by retrying the original typed command with the exact same deterministic command id and identical payload. A changed payload causes `command_id_collision`; a different command cannot overtake the pending commit and causes `pending_commit_conflict`. Do not edit status/revision/bindings, rewrite audit or evidence, rebuild around the pending command, or reset state to bypass it.

## Cancel or stale did not change Task status

This is expected. `BLOCK_REQUEST` from an operator and `STALE_DETECTED` from the system are request-only diagnostics; neither changes Task status or revision.

Use `zigrix task status` and `zigrix task events` to inspect unresolved requests and `orchestrator_action_required`. Only the exact stored orchestrator may acknowledge a block request and compose the real `BLOCK` transition, or reject the request. If that orchestrator is unavailable, preserve the unresolved request for diagnosis; do not apply stale directly, escalate authority by timeout, or use a raw status setter.

Also inspect the stored orchestrator binding epoch, current worker assignment epoch, exact worker session/run/unit binding, and whether submitted evidence has an immutable orchestrator approval. Worker submission or session exit alone is not Task completion.

## I broke a template

Reset just that template:

```bash
zigrix template reset workerPrompt --yes
```

## I changed a rule and want the default back

```bash
zigrix rule reset --path rules.completion --yes
```

## I want everything back to defaults

```bash
zigrix reset config --yes
```

## My state files are messy

First inspect every affected Task for `pendingCommit` or `recoverable_in_doubt`. Never reset state to bypass one. If no recovery is pending and destructive runtime-state reset is intentionally required:

```bash
zigrix reset state --yes
```

## The index looks stale

`index.json` is a rebuildable projection, not a source of truth. Rebuild it only when no Task command is pending:

```bash
zigrix index-rebuild
```

## The CLI builds but a flow still feels wrong

Use these in order:

1. `npm run test`
2. `npm run smoke`
3. `bash scripts/release-smoke.sh`
4. `zigrix doctor`

## `zigrix dashboard` says port is already in use

Use another port explicitly:

```bash
zigrix dashboard --port 3939
```

## `zigrix dashboard` fails with packaging error (`dist/dashboard` missing)

Rebuild dashboard bundle and retry:

```bash
npm run build:dashboard
zigrix dashboard
```
