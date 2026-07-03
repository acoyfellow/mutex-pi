/**
 * Reproducible benchmark comparing five collision-handling strategies against
 * a single target file under forced concurrency. Every strategy models the
 * planning read OUTSIDE the commit-time critical section, which is what the
 * extension actually does (Pi reads before it decides to write; the lock is
 * only taken inside `operations.writeFile`).
 *
 * Strategies
 * ----------
 *   1. unguarded         — read → transform → write with no coordination.
 *   2. lock-only         — read outside, commit under lock, no staleness
 *                          check. Serializes writes but the value the write
 *                          uses was captured before the lock, so lost updates
 *                          are still possible.
 *   3. stale-only        — read outside, check fingerprint outside, write
 *                          outside a lock. Exposes the check/write TOCTOU
 *                          window.
 *   4. lock+stale        — read outside; under the lock, re-fingerprint and
 *                          reject if the on-disk value differs from the
 *                          value captured outside.
 *   5. lock+stale+retry  — lock+stale, plus bounded outside-read retry that
 *                          counts each rejected attempt.
 *
 * We drive N workers each performing K atomic increments. A "silent lost
 * update" is any counter mismatch after all workers finish: `expected =
 * completions` (all workers that returned ok). "Rejections" are workers that
 * saw a stale-check reject and gave up; retries fold rejections back into
 * completions.
 *
 * Output is JSON to stdout. This is *not* a proof of superiority in one run.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fingerprintPath } from '../src/fingerprint.ts';
import { LockTimeoutError, withLock } from '../src/lock.ts';

interface StrategyResult {
  strategy: string;
  workers: number;
  opsPerWorker: number;
  expected: number;
  observed: number;
  silentLostUpdates: number;
  explicitRejections: number;
  rejectedAttempts: number;
  completions: number;
  errors: number;
  latencyMsP50: number;
  latencyMsP95: number;
  totalMs: number;
  notes: string;
}

interface StrategyOutcome {
  ok: boolean;
  rejection: boolean;
  rejectedAttempts: number;
  err?: string;
}

type Strategy = (target: string, lockRoot: string) => Promise<StrategyOutcome>;

async function readCounter(path: string): Promise<number> {
  try {
    const raw = await readFile(path, 'utf8');
    return JSON.parse(raw).counter as number;
  } catch {
    return 0;
  }
}

async function writeCounter(path: string, n: number): Promise<void> {
  await writeFile(path, JSON.stringify({ counter: n }), 'utf-8');
}

// A short async yield so concurrent workers interleave meaningfully.
const yieldTick = (): Promise<void> => new Promise((r) => setTimeout(r, 1));

const strategies: Record<string, Strategy> = {
  unguarded: async (target) => {
    const v = await readCounter(target);
    await yieldTick();
    await writeCounter(target, v + 1);
    return { ok: true, rejection: false, rejectedAttempts: 0 };
  },

  // Reads happen OUTSIDE the lock; only the commit is serialized. That
  // preserves silent-lost-updates whenever two workers captured the same
  // value before either won the lock. This mirrors what a lock-only guard
  // would do if placed only at the write step of a read-modify-write flow.
  'lock-only': async (target, lockRoot) => {
    const v = await readCounter(target);
    await yieldTick();
    try {
      await withLock(
        target,
        async () => {
          await writeCounter(target, v + 1);
        },
        { lockRoot, timeoutMs: 5000 },
      );
      return { ok: true, rejection: false, rejectedAttempts: 0 };
    } catch (err) {
      if (err instanceof LockTimeoutError)
        return { ok: false, rejection: true, rejectedAttempts: 1, err: 'lock-timeout' };
      return {
        ok: false,
        rejection: false,
        rejectedAttempts: 0,
        err: String((err as Error).message),
      };
    }
  },

  // No lock: fingerprint-only. There is a TOCTOU window between the second
  // fingerprint check and the write, during which another worker can win.
  // Silent lost updates are expected.
  'stale-only': async (target) => {
    const observedFp = await fingerprintPath(target);
    const v = await readCounter(target);
    await yieldTick();
    const currentFp = await fingerprintPath(target);
    if (currentFp !== observedFp) {
      return { ok: false, rejection: true, rejectedAttempts: 1, err: 'stale' };
    }
    // TOCTOU: another worker may commit between the check above and this
    // write. If it does, both writes use the same base value and one is
    // silently lost.
    await writeCounter(target, v + 1);
    return { ok: true, rejection: false, rejectedAttempts: 0 };
  },

  // Reads outside the lock, then compare captured fingerprint against
  // current disk under the lock. If the disk changed, reject explicitly.
  // Callers must retry to converge.
  'lock+stale': async (target, lockRoot) => {
    const observedFp = await fingerprintPath(target);
    const v = await readCounter(target);
    await yieldTick();
    try {
      let rejected = false;
      await withLock(
        target,
        async () => {
          const currentFp = await fingerprintPath(target);
          if (currentFp !== observedFp) {
            rejected = true;
            return;
          }
          await writeCounter(target, v + 1);
        },
        { lockRoot, timeoutMs: 5000 },
      );
      return {
        ok: !rejected,
        rejection: rejected,
        rejectedAttempts: rejected ? 1 : 0,
      };
    } catch (err) {
      if (err instanceof LockTimeoutError)
        return { ok: false, rejection: true, rejectedAttempts: 1, err: 'lock-timeout' };
      return {
        ok: false,
        rejection: false,
        rejectedAttempts: 0,
        err: String((err as Error).message),
      };
    }
  },

  // lock+stale, with the caller taking full responsibility for the outside
  // read on each attempt. Every rejected attempt is counted; ok reflects
  // eventual success.
  'lock+stale+retry': async (target, lockRoot) => {
    const MAX_RETRIES = 8;
    let rejectedAttempts = 0;
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      const observedFp = await fingerprintPath(target);
      const v = await readCounter(target);
      await yieldTick();
      try {
        let rejected = false;
        await withLock(
          target,
          async () => {
            const currentFp = await fingerprintPath(target);
            if (currentFp !== observedFp) {
              rejected = true;
              return;
            }
            await writeCounter(target, v + 1);
          },
          { lockRoot, timeoutMs: 5000 },
        );
        if (!rejected) return { ok: true, rejection: false, rejectedAttempts };
        rejectedAttempts++;
        await new Promise((r) => setTimeout(r, 5 + Math.random() * 15));
      } catch (err) {
        if (!(err instanceof LockTimeoutError))
          return {
            ok: false,
            rejection: false,
            rejectedAttempts,
            err: String((err as Error).message),
          };
        rejectedAttempts++;
        await new Promise((r) => setTimeout(r, 5 + Math.random() * 15));
      }
    }
    return { ok: false, rejection: true, rejectedAttempts, err: 'exhausted-retries' };
  },
};

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx] ?? 0;
}

async function runStrategy(
  name: string,
  strat: Strategy,
  workers: number,
  ops: number,
  workDir: string,
): Promise<StrategyResult> {
  const target = join(workDir, `bench-${name.replace(/\W+/g, '-')}.json`);
  const lockRoot = join(workDir, 'locks');
  await writeCounter(target, 0);

  const latencies: number[] = [];
  let rejections = 0;
  let rejectedAttempts = 0;
  let completions = 0;
  let errors = 0;

  const t0 = Date.now();
  await Promise.all(
    Array.from({ length: workers }).map(async () => {
      for (let i = 0; i < ops; i++) {
        const start = Date.now();
        const res = await strat(target, lockRoot);
        latencies.push(Date.now() - start);
        if (res.rejection) rejections++;
        rejectedAttempts += res.rejectedAttempts;
        if (res.ok) completions++;
        if (!res.ok && !res.rejection) errors++;
      }
    }),
  );
  const totalMs = Date.now() - t0;
  latencies.sort((a, b) => a - b);
  const observed = await readCounter(target);
  const expected = workers * ops;
  return {
    strategy: name,
    workers,
    opsPerWorker: ops,
    expected,
    observed,
    silentLostUpdates: Math.max(0, completions - observed),
    explicitRejections: rejections,
    rejectedAttempts,
    completions,
    errors,
    latencyMsP50: percentile(latencies, 50),
    latencyMsP95: percentile(latencies, 95),
    totalMs,
    notes: strategyNote(name),
  };
}

function strategyNote(name: string): string {
  switch (name) {
    case 'unguarded':
      return 'Baseline. Every worker reads outside coordination and writes outside coordination; silent lost updates expected under contention.';
    case 'lock-only':
      return 'Read outside the lock, commit under the lock. Serialization alone does not prevent lost updates when the value written was captured before the lock.';
    case 'stale-only':
      return 'Fingerprint check outside a lock. Exposes the check/write TOCTOU window: two workers can both pass the check and one silently overwrites the other.';
    case 'lock+stale':
      return 'Rejections are explicit; the caller must retry to converge. Counts one rejection per rejected attempt.';
    case 'lock+stale+retry':
      return 'Retries repeat the full outside-read attempt. rejectedAttempts records how many attempts were required before success.';
    default:
      return '';
  }
}

async function main(): Promise<void> {
  const workDir = await mkdtemp(join(tmpdir(), 'mutex-pi-bench-'));
  try {
    const workers = Number(process.env.BENCH_WORKERS ?? 8);
    const ops = Number(process.env.BENCH_OPS ?? 25);
    const results: StrategyResult[] = [];
    for (const [name, strat] of Object.entries(strategies)) {
      const r = await runStrategy(name, strat, workers, ops, workDir);
      results.push(r);
    }
    // Internal-consistency checks. We do NOT read a single delta as proof;
    // these are structural invariants that must hold for every run.
    const invariants: string[] = [];
    for (const r of results) {
      if (r.completions - r.observed < 0) {
        invariants.push(
          `${r.strategy}: observed=${r.observed} exceeds completions=${r.completions}, counter must not run past reported successes`,
        );
      }
      if (r.completions + r.explicitRejections + r.errors < r.workers * r.opsPerWorker) {
        // Some workers may have retried internally (retry strategy). For
        // strategies that do not fold retries, this must be equal.
        if (r.strategy !== 'lock+stale+retry') {
          invariants.push(
            `${r.strategy}: completions+explicitRejections+errors < total workers*ops`,
          );
        }
      }
    }
    // Structural expectations by strategy: any of these are surprising and
    // should be surfaced in the JSON, not silently obscured.
    const structural: string[] = [];
    const byName: Record<string, StrategyResult> = {};
    for (const r of results) byName[r.strategy] = r;
    if (
      byName['lock+stale'] &&
      byName['lock+stale'].completions === byName['lock+stale'].expected
    ) {
      // Under contention with reads outside the lock, some rejections are
      // expected. Zero rejections at high contention suggests the benchmark
      // has stopped modeling the outside-read case.
      if (byName['lock+stale'].explicitRejections === 0 && byName['lock+stale'].workers > 1) {
        structural.push(
          'lock+stale reported zero rejections with contention: check that the read happens OUTSIDE the lock.',
        );
      }
    }

    const out = {
      config: {
        workers,
        opsPerWorker: ops,
        totalOps: workers * ops,
        node: process.version,
        platform: `${process.platform}-${process.arch}`,
      },
      results,
      invariantViolations: invariants,
      structuralWarnings: structural,
      caveats: [
        'Every strategy models the planning read OUTSIDE the commit-time critical section, matching the extension.',
        'Silent lost updates and rejections are semantically different: a rejection is a caller-visible retry opportunity, a silent lost update is data loss without any error.',
        'This benchmark is intentionally contended (all workers hammer one file). Real workflows should see a smaller mutation-window.',
        'Numbers vary run-to-run. Do not read a single delta as proof of superiority.',
      ],
    };
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);

    // Non-zero exit if any structural invariant fails, so `bun run bench`
    // can act as a CI signal.
    if (invariants.length > 0 || structural.length > 0) {
      process.exitCode = 2;
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

// Only run main() when invoked directly, not when imported by tests.
if (import.meta.main) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

export { runStrategy, strategies };
