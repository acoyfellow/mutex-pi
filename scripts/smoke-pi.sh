#!/usr/bin/env bash
# Actual-Pi smoke test. Drives read → edit → read against the running
# extension in Pi print-mode and verifies the on-disk result exactly. Any
# failure exits non-zero.
#
# Env overrides:
#   PI_BIN         path to the pi binary (default: pi on PATH)
#   PI_PROVIDER    provider name (required; set to your Pi provider host)
#   PI_MODEL       model id (default: claude-sonnet-5)
#   PI_SMOKE_KEEP  set to any non-empty value to preserve the scratch dir
#                  and print its path on exit for post-mortem inspection

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

PI_BIN="${PI_BIN:-pi}"
PI_PROVIDER="${PI_PROVIDER:?set PI_PROVIDER to your Pi provider host}"
PI_MODEL="${PI_MODEL:-claude-sonnet-5}"

if ! command -v "$PI_BIN" >/dev/null 2>&1; then
  echo "pi not on PATH (looked for '$PI_BIN'). Set PI_BIN or install pi." >&2
  exit 1
fi

WORK="$(mktemp -d -t mutex-pi-smoke.XXXXXX)"
cleanup() {
  if [ -n "${PI_SMOKE_KEEP:-}" ]; then
    echo "PI_SMOKE_KEEP set; leaving $WORK" >&2
  else
    rm -rf "$WORK"
  fi
}
trap cleanup EXIT

TARGET="$WORK/hello.txt"
printf 'hello world\n' > "$TARGET"

EXTENSION="$ROOT/src/extension.ts"

PROMPT=$(cat <<'EOF'
You are running the mutex-pi extension. Perform the following steps in order
using the provided tools, then stop.

1. Use the read tool to read the file "./hello.txt".
2. Use the edit tool to change "world" to "mutex" in "./hello.txt".
3. Use the read tool again to re-read "./hello.txt".
4. Emit the exact final contents of the file on a single line prefixed with
   "FINAL: " (do not include any surrounding quotes).
EOF
)

# cd into the scratch cwd so relative paths in the prompt resolve there.
# Do not use --cwd (unsupported). Do not use bare --.
cd "$WORK"

# --print/-p for non-interactive execution. --no-session for ephemeral run.
# --no-context-files avoids pulling AGENTS.md from the parent tree.
# Positional final arg is the prompt.
set +e
"$PI_BIN" \
  --print \
  --no-session \
  --no-context-files \
  --provider "$PI_PROVIDER" \
  --model "$PI_MODEL" \
  --extension "$EXTENSION" \
  "$PROMPT" >"$WORK/pi.out" 2>"$WORK/pi.err"
PI_STATUS=$?
set -e

if [ $PI_STATUS -ne 0 ]; then
  echo "pi invocation failed with exit $PI_STATUS." >&2
  echo "stdout tail:" >&2
  tail -n 40 "$WORK/pi.out" >&2 || true
  echo "stderr tail:" >&2
  tail -n 40 "$WORK/pi.err" >&2 || true
  exit $PI_STATUS
fi

ACTUAL="$(cat "$TARGET")"
EXPECTED='hello mutex'
if [ "$ACTUAL" != "$EXPECTED" ]; then
  echo "smoke FAILED: file contents mismatch." >&2
  echo "expected: $EXPECTED" >&2
  echo "actual:   $ACTUAL" >&2
  echo "pi stdout:" >&2
  cat "$WORK/pi.out" >&2 || true
  exit 1
fi

echo "smoke OK: $ACTUAL"
