# Support Matrix

## Native provider runtimes

| Runtime | Status | Measured integration |
|---|---|---|
| Codex CLI app-server | supported | Native supervisor sessions using Codex orchestrator and worker threads |
| Claude CLI | supported | Native supervisor sessions using local Claude sessions |

The runtime names above are the supported provider interfaces. Zigrix does not claim compatibility with unmeasured provider versions, wrappers, or APIs.

## Current target

| Area | Status | Notes |
|---|---|---|
| macOS | target | primary development and smoke-test platform |
| Linux | target | first-class supported platform |
| Windows | later | not part of the first release wave |
| Node.js 22+ | supported | current runtime floor |
| Rooms and worktrees | supported | native durable coordination and project isolation |
| Web dashboard | supported | native task and room projection |

## Release guarantees by stage

| Stage | Install path | Guarantees |
|---|---|---|
| `0.x` prerelease | source / `install.sh` or preview release artifacts | best effort, rapid iteration |
| `0.x` release | GitHub Release assets + npm | documented commands exist, while output compatibility may evolve before `1.0.0` |
| `1.x+` | GitHub Release assets + npm | documented install, onboard, upgrade, uninstall, and smoke-tested release with stronger compatibility expectations |

## Intended ownership model

- operator: install Zigrix, run `zigrix onboard`, and configure the agent registry
- native supervisor: owns provider sessions, rooms, and steering delivery
- `zigrix configure` and `zigrix reset`: maintenance and recovery paths

## Out of scope for first public release

- Windows native installer polish
- Homebrew tap
- standalone binary packaging

## Required external assumptions

- writable project directory
- Node.js 22+
- Codex CLI app-server and/or Claude CLI available for the registered agents
- shell environment capable of running `install.sh`