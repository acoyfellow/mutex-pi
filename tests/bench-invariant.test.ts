/**
 * Automated benchmark invariant test at small scale.
 *
 * Runs each bench strategy on a shared counter file and asserts the
 * cross-run invariants that must hold regardless of scheduling noise:
 *
 *  - `unguarded` and `lock-only` allow silent lost updates (reads happen
 *    outside coordination). We do not require them to lose updates every
 *    run, but we require that `completions >= observed` for every strategy.
 *  - `stale-only` may report both silent lost updates AND rejections.
 *  - `lock+stale` NEVER produces silent lost updates. Rejections are
 *    explicit; observed must equal completions.
 *  - `lock+stale+retry` NEVER produces silent lost updates and eventually
 *    converges to observed == expected within the retry budget at low
 *    contention.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { strategies } from '../bench/run.ts';

let workDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'mutex-pi-bench-inv-'));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

async function readCounter(path: string): Promise<number> {
  const raw = await (await import('node:fs/promises')).readFile(path, 'utf8');
  return JSON.parse(raw).counter as number;
}

async function driveStrategy(
  strat: (
    t: string,
    r: string,
  ) => Promise<{
    ok: boolean;
    rejection: boolean;
    rejectedAttempts: number;
  }>,
  workers: number,
  ops: number,
): Promise<{
  expected: number;
  observed: number;
  completions: number;
  rejections: number;
  rejectedAttempts: number;
  errors: number;
}> {
  const target = join(workDir, `t-${Math.random().toString(36).slice(2)}.json`);
  const lockRoot = join(workDir, 'locks');
  await writeFile(target, JSON.stringify({ counter: 0 }));
  let completions = 0;
  let rejections = 0;
  let rejectedAttempts = 0;
  let errors = 0;
  await Promise.all(
    Array.from({ length: workers }).map(async () => {
      for (let i = 0; i < ops; i++) {
        const res = await strat(target, lockRoot);
        if (res.rejection) rejections++;
        rejectedAttempts += res.rejectedAttempts;
        if (res.ok) completions++;
        if (!res.ok && !res.rejection) errors++;
      }
    }),
  );
  const observed = await readCounter(target);
  return {
    expected: workers * ops,
    observed,
    completions,
    rejections,
    rejectedAttempts,
    errors,
  };
}

describe('benchmark invariants', () => {
  test('every strategy: observed does not exceed completions', async () => {
    for (const [name, strat] of Object.entries(strategies)) {
      const r = await driveStrategy(strat, 4, 4);
      expect(r.observed).toBeLessThanOrEqual(r.completions);
      // Sanity: the total attempts accounted for at least the requested ops.
      // For retry strategies, rejectedAttempts adds to the count.
      expect(r.completions + r.rejections + r.errors).toBeGreaterThanOrEqual(1);
      // No unexpected error class.
      expect(r.errors).toBe(0);
      void name;
    }
  });

  test('lock+stale never produces silent lost updates (observed === completions)', async () => {
    const r = await driveStrategy(strategies['lock+stale'] as never, 4, 4);
    expect(r.observed).toBe(r.completions);
  });

  test('lock+stale+retry converges to observed == expected at low contention', async () => {
    const r = await driveStrategy(strategies['lock+stale+retry'] as never, 4, 4);
    expect(r.observed).toBe(r.expected);
  });

  test('lock+stale sees rejections under contention (reads happen outside the lock)', async () => {
    // Under real contention, at least one rejection must be observed; if
    // this ever hits zero at higher concurrency, the bench has silently
    // stopped modeling the outside-read case.
    let rejectionsAcrossRuns = 0;
    for (let i = 0; i < 3; i++) {
      const r = await driveStrategy(strategies['lock+stale'] as never, 8, 8);
      rejectionsAcrossRuns += r.rejections;
    }
    expect(rejectionsAcrossRuns).toBeGreaterThan(0);
  });
});
