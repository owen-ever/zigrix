# Uninstall

## Remove Zigrix CLI

If installed via npm:
```bash
npm uninstall -g zigrix
```

If installed via `install.sh` (npm link):
```bash
cd /path/to/zigrix
npm unlink
```

Remove PATH symlink if onboard created one:
```bash
rm -f ~/.local/bin/zigrix
```

## Managed OpenClaw skills

OpenClaw skill targets under `~/.openclaw/skills/` are managed real directories, not links. Do not remove them with a wildcard or treat them like the optional PATH symlink.

`npm uninstall -g zigrix` and `npm unlink` do not remove managed skill trees or their provenance state. There is currently no blanket uninstall cleanup command. While Zigrix is installed, `zigrix configure --section skills` removes a skill only when it is absent from the bundled manifest, has Zigrix provenance, and its complete tree still matches the recorded baseline. A modified, unexpected, or unowned tree is preserved and reported as a conflict.

This clean-manifest-owned-only rule also applies during recovery: interrupted removal rolls forward from its journal, and cleanup stops without deleting remaining entries if any survivor has changed.

## Keep or remove global state

Zigrix runtime state is stored under the directory pointed to by `zigrix.config.json` (`paths.baseDir`). This includes tasks, evidence, rules, and event logs. The config file itself lives at `~/.zigrix/zigrix.config.json`.
Remove runtime state only if you intentionally want to discard all Zigrix data.
Do not delete `paths.baseDir` while managed OpenClaw skill trees remain: it contains the loader-invisible ownership manifests needed to distinguish safe removal from user content.

```bash
# inspect paths.baseDir first, then remove that directory if you really want a full wipe
zigrix config get paths.baseDir --json
```
