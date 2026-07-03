# mutex-pi

Cross-process file lock + optimistic stale-read guard for [Pi](https://pi.earendil.works)'s
built-in `read` / `edit` / `write` tools. Ships as a Pi extension you can load with
`pi -e ./src/extension.ts` or drop into `.pi/extensions/`.

Pi already serializes file mutations *inside one process* via an in-memory
queue. When two Pi processes (subagents, terminals, sidecars) both edit the
same file, that queue does not coordinate them. mutex-pi fills that
narrow gap.

## What it does

For each guarded mutation:

1. Planning and reads take **no lock**. Reads record a SHA-256 fingerprint of
   the exact bytes the built-in read tool observed.
2. Immediately before the write commit, acquire a **cross-process per-canonical-path
   lock** (atomic `mkdir` with owner metadata, PID liveness, heartbeat, and
   stale reclaim).
3. Inside the lock, re-fingerprint the current file. If it differs from what
   the operation planned against, **reject** with an explicit stale error.
4. Otherwise commit and release immediately.
5. Multi-path acquisitions sort canonically to avoid deadlock and roll back on
   partial failure.

## What it is not

- **Not distributed.** This is a same-host cooperative lock. Do not use it
  over NFS / SMB / SSHFS / other network filesystems: atomic `mkdir` is not
  guaranteed and PID liveness refers to the wrong host.
- **Not a sandbox.** Arbitrary `bash`, external editors, and other
  non-cooperating writers can still race with guarded tools.
- **Not a distributed transaction manager.** No cross-file atomicity beyond
  sorted lock-acquisition ordering.

## Install

```bash
bun install
bun run check
bun test
```

Load in Pi:

```bash
pi -e ./src/extension.ts
```

Or drop it into `.pi/extensions/mutex-pi` (project-local) or
`~/.pi/agent/extensions/mutex-pi` (global) and Pi auto-discovers it.

## Configuration

Environment variables read at `session_start`:

- `MUTEX_PI_STRICT_WRITE=0` — allow existing-file writes without a prior read
  snapshot. Default: strict.
- `MUTEX_PI_TIMEOUT_MS=<n>` — lock acquisition timeout in ms. Default 5000.

## Usage as a library

The lock primitive is exported from `src/lock.ts` and is safe to use on its
own:

```ts
import { acquire, acquireAll, withLock } from 'mutex-pi/lock';

// Simple withLock
await withLock('/tmp/some/file', async () => {
  // critical section
});

// Multiple paths, deadlock-free
const leases = await acquireAll(['/a', '/b'], { timeoutMs: 3000 });
try {
  // ...
} finally {
  for (let i = leases.length - 1; i >= 0; i--) await leases[i].release();
}
```

## Benchmark

```bash
bun run bench
```

Compares:

- `unguarded` — read-modify-write with no coordination
- `lock-only` — commit under lock, no staleness check
- `stale-only` — fingerprint check, no lock
- `lock+stale` — both, no retry
- `lock+stale+retry` — both with bounded retry

Output is JSON with silent-lost-updates, explicit-rejections, completion rate,
and p50/p95 latency. See `bench/run.ts` for caveats — do not over-interpret a
single run.

## Tests

Real filesystem, real child processes, no mocked locks. Covers:

- same-path serialization
- different-path concurrency
- symlink alias convergence
- killed-holder recovery on the same host
- opposing-order multi-lock (no deadlock)
- timeout and abort signal
- token-safe release
- extension-level: blind-write reject, create allow, stale-write reject,
  stale-edit reject, lock cleanup after error

```bash
bun test
```

## License

MIT
