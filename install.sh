#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WITH_OPENCLAW_SKILLS=0

usage() {
  cat <<'EOF'
Usage: ./install.sh [--with-openclaw-skills]

Builds the Node/TypeScript Zigrix CLI from this checkout and exposes the
`zigrix` command via `npm link`.

After install, run `zigrix onboard` to complete setup.
EOF
}

for arg in "$@"; do
  case "$arg" in
    --with-openclaw-skills)
      WITH_OPENCLAW_SKILLS=1
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $arg" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js 22+ is required but not found on PATH." >&2
  exit 1
fi
if ! command -v npm >/dev/null 2>&1; then
  echo "Error: npm is required but not found on PATH." >&2
  exit 1
fi

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [[ "$NODE_MAJOR" -lt 22 ]]; then
  echo "Error: Node.js 22+ is required. Found: $(node -v)" >&2
  exit 1
fi
# BEGIN launcher safety helpers
canonical_existing_path() {
  local candidate="$1"
  local candidate_dir
  local candidate_name

  if [[ -d "$candidate" ]]; then
    (
      cd -P "$candidate"
      printf '%s\n' "$PWD"
    )
    return
  fi

  candidate_dir="$(dirname "$candidate")"
  candidate_name="$(basename "$candidate")"
  [[ -d "$candidate_dir" ]] || return 1
  (
    cd -P "$candidate_dir"
    printf '%s/%s\n' "$PWD" "$candidate_name"
  )
}

paths_refer_to_same_file() {
  local first="$1"
  local second="$2"
  [[ "$first" == "$second" ]] || { [[ -e "$first" ]] && [[ -e "$second" ]] && [[ "$first" -ef "$second" ]]; }
}

link_target_path() {
  local link_path="$1"
  local raw_target
  raw_target="$(readlink "$link_path")" || return 1
  if [[ "$raw_target" == /* ]]; then
    printf '%s\n' "$raw_target"
  else
    printf '%s/%s\n' "$(dirname "$link_path")" "$raw_target"
  fi
}
canonical_zigrix_source() {
  local canonical_repo
  local source_path

  canonical_repo="$(canonical_existing_path "$REPO_ROOT")" || {
    echo "Error: could not resolve the Zigrix checkout root at $REPO_ROOT." >&2
    return 1
  }
  source_path="$canonical_repo/dist/index.js"
  if [[ -L "$source_path" ]] || [[ ! -f "$source_path" ]] || [[ ! -x "$source_path" ]]; then
    echo "Error: canonical Zigrix launcher $source_path is not a real executable file." >&2
    return 1
  fi
  printf '%s\n' "$source_path"
}


zigrix_link_is_owned() {
  local current="$1"
  local canonical_launcher="$2"
  local candidate
  local canonical_candidate
  local hops=0

  [[ -L "$current" ]] || return 1

  while [[ -L "$current" ]] && [[ "$hops" -lt 16 ]]; do
    candidate="$(link_target_path "$current")" || return 1
    canonical_candidate="$(canonical_existing_path "$candidate")" || return 1
    if paths_refer_to_same_file "$canonical_candidate" "$canonical_launcher"; then
      return 0
    fi
    current="$canonical_candidate"
    hops=$((hops + 1))
  done

  return 1
}

ensure_zigrix_launcher() {
  local launcher_path="$1"
  local source_path
  local launcher_dir
  local existing_target
  source_path="$(canonical_zigrix_source)" || return 1
  launcher_dir="$(dirname "$launcher_path")"

  if paths_refer_to_same_file "$source_path" "$launcher_path"; then
    echo "- $launcher_path already resolves to $source_path (non-login shell PATH)"
    return 0
  fi

  if [[ -L "$launcher_path" ]]; then
    if ! existing_target="$(readlink "$launcher_path")"; then
      echo "Error: launcher conflict at $launcher_path: the link changed while it was being inspected; launcher was not changed." >&2
      return 1
    fi
    if ! zigrix_link_is_owned "$launcher_path" "$source_path"; then
      echo "Error: launcher conflict at $launcher_path: symbolic link points to '$existing_target', which is not Zigrix-controlled." >&2
      return 1
    fi
    if [[ ! -w "$launcher_dir" ]]; then
      echo "Warning: $launcher_path is a stale Zigrix-controlled link to '$existing_target', but $launcher_dir is not writable; launcher was not changed." >&2
      return 0
    fi
    if [[ "$(readlink "$launcher_path" 2>/dev/null || true)" != "$existing_target" ]]; then
      echo "Error: launcher conflict at $launcher_path: the link changed while it was being inspected; launcher was not changed." >&2
      return 1
    fi
    if ! rm "$launcher_path"; then
      echo "Error: failed to remove stale Zigrix-controlled launcher at $launcher_path; launcher was not replaced." >&2
      return 1
    fi
    if ! ln -s "$source_path" "$launcher_path"; then
      if [[ ! -e "$launcher_path" ]] && [[ ! -L "$launcher_path" ]]; then
        ln -s "$existing_target" "$launcher_path" || true
      fi
      echo "Error: failed to replace stale Zigrix-controlled launcher at $launcher_path." >&2
      return 1
    fi
    echo "- $launcher_path → $source_path (updated stale Zigrix launcher)"
    return 0
  fi

  if [[ -e "$launcher_path" ]]; then
    local conflict_type="file"
    [[ -d "$launcher_path" ]] && conflict_type="directory"
    echo "Error: launcher conflict at $launcher_path: existing $conflict_type is not a Zigrix-controlled link; launcher was not changed." >&2
    return 1
  fi

  if [[ ! -w "$launcher_dir" ]]; then
    echo "Warning: $launcher_path is absent, but $launcher_dir is not writable; launcher was not created." >&2
    return 0
  fi

  if ! ln -s "$source_path" "$launcher_path"; then
    echo "Error: failed to create Zigrix launcher at $launcher_path." >&2
    return 1
  fi
  echo "- $launcher_path → $source_path (non-login shell PATH)"
}
# END launcher safety helpers

cd "$REPO_ROOT"
npm install
npm run build
npm run build:dashboard
npm link

# Symlink the canonical checkout entry to /usr/local/bin for non-login shell access
# (for example, OpenClaw agents using exec). PATH lookup is intentionally not trusted.
ensure_zigrix_launcher /usr/local/bin/zigrix
ZIGRIX_SOURCE="$(canonical_zigrix_source)"

if [[ "$WITH_OPENCLAW_SKILLS" == "1" ]]; then
  ZIGRIX_CONFIG_PATH="$HOME/.zigrix/zigrix.config.json"
  if [[ ! -f "$ZIGRIX_CONFIG_PATH" ]]; then
    echo "Error: Zigrix is not initialized at $ZIGRIX_CONFIG_PATH. Run '$ZIGRIX_SOURCE onboard' once, then rerun './install.sh --with-openclaw-skills'." >&2
    exit 1
  fi

  echo "Synchronizing OpenClaw skills through the canonical skills-only configure path..."
  if ! "$ZIGRIX_SOURCE" configure --section skills --yes; then
    echo "Error: OpenClaw skill synchronization failed; see the configure diagnostics above for the actual cause." >&2
    exit 1
  fi
fi

cat <<EOF
Zigrix install complete.
- executable: $ZIGRIX_SOURCE
- node: $(node -v)

Next step:
  $ZIGRIX_SOURCE onboard

This will create ~/.zigrix, seed rule files, and register agents.
EOF
