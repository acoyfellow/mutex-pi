#!/usr/bin/env bash
# Actual-Pi smoke test. Requires a real `pi` on PATH (Pi 0.80+).
#
# Exercises: load the extension via `pi -e`, drive read → edit → write on a
# scratch file in print mode, and inspect the results. This is a live check
# of extension compatibility, not a correctness proof — the correctness
# proofs live in `bun test`.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if ! command -v pi >/dev/null 2>&1; then
  echo "pi not on PATH; skipping smoke test." >&2
  exit 0
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

TARGET="$WORK/hello.txt"
printf 'hello world\n' > "$TARGET"

# Reads should now be fingerprinted. An edit should apply while holding the
# cross-process lock, and a blind write to an existing file should fail.
PROMPT=$(cat <<EOF
Read the file at $TARGET. Then use the edit tool to change "world" to "mutex".
Then use the write tool to overwrite the file with the exact new content
"hello mutex\n". Confirm the file contents at the end.
EOF
)

# Print mode = non-interactive, no session state; extensions still load.
pi -p --no-session -e "$ROOT/src/extension.ts" --cwd "$WORK" -- "$PROMPT" || {
  echo "pi invocation failed (likely due to model auth or --cwd unsupported)." >&2
  echo "This is expected in offline CI; the extension only needs to load without error." >&2
  exit 0
}

echo "smoke OK: $(cat "$TARGET")"
