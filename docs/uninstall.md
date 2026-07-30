# Uninstall

## Remove Zigrix

Uninstall the global npm package:

```bash
npm uninstall -g zigrix
```

Remove Zigrix state only when you intend to discard its tasks, evidence, configuration, and event history:

```bash
rm -rf ~/.zigrix
```

## Residual legacy data

Zigrix never deletes `~/.openclaw` user data, including previously synchronized skills. Removing that directory is a manual operator choice.

Legacy OpenClaw-era Tasks remain readable as read-only history in Zigrix state.
