/**
 * Reproducible benchmark comparing five collision-handling strategies against
 * a single target file under forced concurrency:
 *
 *   1. unguarded  — read → transform → write with no coordination.
 *   2. lock-only  — take the cross-process lock at commit, no staleness check.
 *   3. stale-only — check fingerprint at commit, no lock.
 *   4. lock+stale — take the lock AND check fingerprint.
 *   5. lock+stale+retry — same as 4, but bounded retry on staleness.
 *
 * We drive N workers each performing K increments of a counter stored in
 * JSON. A "silent lost update" is any counter mismatch after all workers
 * finish: expected = N*K, observed less than that means updates were lost
 * without any error surfaced.
 *
 * A "rejection" is an explicit staleness or lock error that the strategy
 * surfaced. Note: rejections are not lost updates — they are the caller's
 * chance to retry. That is a feature, not a failure.
 *
 * Output is JSON to stdout so results are easy to check into evidence.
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
  completions: number;
  errors: number;
  latencyMsP50: number;
  latencyMsP95: number;
  totalMs: number;
  notes: string;
}

type Strategy = (
  target: string,
  lockRoot: string,
) => Promise<{
  rejection: boolean;
  ok: boolean;
  err?: string;
}>;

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

const strategies: Record<string, Strategy> = {
  unguarded: async (target) => {
    const v = await readCounter(target);
    // Force a collision barrier: yield.
    await new Promise((r) => setTimeout(r, 1));
    await writeCounter(target, v + 1);
    return { rejection: false, ok: true };
  },

  'lock-only': async (target, lockRoot) => {
    try {
      await withLock(
        target,
        async () => {
          const v = await readCounter(target);
          await new Promise((r) => setTimeout(r, 1));
          await writeCounter(target, v + 1);
        },
        { lockRoot, timeoutMs: 5000 },
      );
      return { rejection: false, ok: true };
    } catch (err) {
      if (err instanceof LockTimeoutError)
        return { rejection: true, ok: false, err: 'lock-timeout' };
      return { rejection: false, ok: false, err: String((err as Error).message) };
    }
  },

  'stale-only': async (target) => {
    const observedFp = await fingerprintPath(target);
    const v = await readCounter(target);
    await new Promise((r) => setTimeout(r, 1));
    const currentFp = await fingerprintPath(target);
    if (currentFp !== observedFp) {
      return { rejection: true, ok: false, err: 'stale' };
    }
    await writeCounter(target, v + 1);
    return { rejection: false, ok: true };
  },

  'lock+stale': async (target, lockRoot) => {
    try {
      let rejection = false;
      await withLock(
        target,
        async () => {
          const observedFp = await fingerprintPath(target);
          const v = await readCounter(target);
          await new Promise((r) => setTimeout(r, 1));
          const currentFp = await fingerprintPath(target);
          if (currentFp !== observedFp) {
            rejection = true;
            return;
          }
          await writeCounter(target, v + 1);
        },
        { lockRoot, timeoutMs: 5000 },
      );
      return { rejection, ok: !rejection };
    } catch (err) {
      if (err instanceof LockTimeoutError)
        return { rejection: true, ok: false, err: 'lock-timeout' };
      return { rejection: false, ok: false, err: String((err as Error).message) };
    }
  },

  'lock+stale+retry': async (target, lockRoot) => {
    const MAX_RETRIES = 5;
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      try {
        let rejection = false;
        await withLock(
          target,
          async () => {
            const observedFp = await fingerprintPath(target);
            const v = await readCounter(target);
            await new Promise((r) => setTimeout(r, 1));
            const currentFp = await fingerprintPath(target);
            if (currentFp !== observedFp) {
              rejection = true;
              return;
            }
            await writeCounter(target, v + 1);
          },
          { lockRoot, timeoutMs: 5000 },
        );
        if (!rejection) return { rejection: false, ok: true };
        await new Promise((r) => setTimeout(r, 5 + Math.random() * 15));
      } catch (err) {
        if (!(err instanceof LockTimeoutError))
          return { rejection: false, ok: false, err: String((err as Error).message) };
        await new Promise((r) => setTimeout(r, 5 + Math.random() * 15));
      }
    }
    return { rejection: true, ok: false, err: 'exhausted-retries' };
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
    completions,
    errors,
    latencyMsP50: percentile(latencies, 50),
    latencyMsP95: percentile(latencies, 95),
    totalMs,
    notes:
      name === 'unguarded'
        ? 'Baseline. Silent lost updates expected under contention.'
        : name === 'stale-only'
          ? 'No lock: two workers can read same fp, both check, both write; second wins silently.'
          : name === 'lock-only'
            ? 'No staleness check: serial writes never lose updates because sequence is enforced by the lock; included for baseline comparison against strategies that add the stale check.'
            : name === 'lock+stale'
              ? 'Rejections are explicit; the caller must retry to converge.'
              : 'Retries fold rejections back into completions inside the strategy.',
  };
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
    const out = {
      config: {
        workers,
        opsPerWorker: ops,
        totalOps: workers * ops,
        node: process.version,
        platform: `${process.platform}-${process.arch}`,
      },
      results,
      caveats: [
        'Silent lost updates and rejections are semantically different: a rejection is a caller-visible retry opportunity, a silent lost update is data loss without any error.',
        'This benchmark is intentionally contended (all workers hammer one file). Real workflows should see a smaller mutation-window.',
        'lock-only never loses updates in this benchmark because serialization alone is sufficient when reads always happen inside the critical section; the lock+stale variant is still preferable in the real extension because reads happen OUTSIDE the lock.',
        'Numbers vary run-to-run. Do not read a single delta as a proof of superiority.',
      ],
    };
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
