# Installation

## Product-direction note
The intended public flow is:

```text
install
  -> zigrix onboard
  -> done
```

Install makes the CLI available. Onboarding completes environment setup including PATH stabilization, skill registration, and agent import.

See `docs/onboarding-ownership-model.md` for the ownership model and `docs/product-decisions.md` for the accepted decisions.

## Prerequisites: Node.js version

Zigrix requires Node.js **22 or later**.

```bash
node --version   # must print v22.x or higher
```

If you use **nvm**, activate the correct version before installing:

```bash
nvm use 22        # or: nvm use --lts
node --version    # confirm v22+
```

> **nvm + npm link note:** `npm link` binds the `zigrix` binary to the Node version that is active at the time `npm link` runs.
> If you later switch node versions (e.g. `nvm use 20`), the linked binary may break.
> Always run `npm run build && npm link` again after switching node versions.

## From source checkout

```bash
./install.sh
zigrix onboard
```

`install.sh` performs:
- `npm install`
- `npm run build`
- `npm run build:dashboard` (bundles Next standalone server into `dist/dashboard`)
- `npm link` (exposes `zigrix` globally)

### With OpenClaw skills (legacy flag)

```bash
./install.sh --with-openclaw-skills
```

Note: `zigrix onboard` now synchronizes skills automatically when supported OpenClaw is detected. The `--with-openclaw-skills` flag remains for backward compatibility and uses the same managed-copy behavior.

## What onboard does

`zigrix onboard` covers:
1. Creates runtime directories from `zigrix.config.json` (`paths.baseDir` and derived paths) and default config
2. Detects OpenClaw (`~/.openclaw/`) and reads `openclaw.json`
3. Imports agents (filters out `main`, registers with roles)
4. Seeds bundled rule templates from `rules/defaults/` into `paths.rulesDir`
5. **PATH stabilization** — if `zigrix` isn't in PATH, creates a CLI symlink in `~/.local/bin/`
6. **Skill registration** — synchronizes bundled OpenClaw skills (`skills/oz`, `skills/zigrix-*`) as real directories in `~/.openclaw/skills/`

The PATH symlink only exposes the `zigrix` executable. It is not skill registration. Skill targets are managed copies, while provenance, locks, and recovery journals stay outside OpenClaw's loader-visible tree.

Onboard and `zigrix configure --section skills` resume interrupted synchronization before classifying new work. They preserve user-modified targets and return a non-zero status for any `conflict` or `failed` skill, while independently safe sibling skills may still synchronize. Re-run the same command to roll recovery forward; do not delete transaction or provenance state to force a retry.

## Verify flow
```bash
zigrix --version           # should match version in package.json
zigrix doctor
zigrix config validate --json
zigrix dashboard --port 3838   # Ctrl+C after startup check
```

If supported OpenClaw is present, `zigrix onboard` should also create real skill directories:
- `~/.openclaw/skills/oz/`
- the bundled `~/.openclaw/skills/zigrix-*/` directories

At that point the expected chat-side entrypoints are:
- `/oz fix the auth flow`
- `이거 맡겨`
- `route this through Zigrix`

### Version mismatch

If `zigrix --version` shows an unexpected version after updating the source:

```bash
cd /path/to/zigrix
npm run build && npm link
zigrix --version   # should now be correct
```

## Reconfigure after install
```bash
zigrix configure            # all sections
zigrix configure --section agents   # just agents
zigrix configure --section skills   # just skills
```

## Legacy note

Legacy follow-up references are deprecated and not part of installation/runtime contracts.
They are no longer part of the supported install path.

## Future release install path

Primary release target is GitHub Releases plus `install.sh`, with `npm install -g zigrix` as the secondary public install path once onboarding and release flow stabilize.
