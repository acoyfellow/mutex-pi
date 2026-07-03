/**
 * Adversarial tests for the safe reclaim path.
 *
 * These exercise the invariants documented in src/lock.ts:
 *   1. A live same-host PID must NEVER lose its lock, even if the heartbeat
 *      is off and the notional stale threshold has elapsed.
 *   2. Missing/invalid metadata may only be reclaimed after an initialization
 *      grace based on the lock-directory mtime.
 *   3. Concurrent reclaimers must not both succeed in stealing a fresh
 *      replacement lock.
 *   4. A dead holder is eventually recovered.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { LockTimeoutError, acquire, canonicalize, inspect, tryAcquire } from '../src/lock.ts';

const CHILD = fileURLToPath(new URL('./lock-child.ts', import.meta.url));

let workDir: string;
let lockRoot: string;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'mutex-pi-reclaim-'));
  lockRoot = join(workDir, 'locks');
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

function runChild(args: readonly string[]): {
  child: ReturnType<typeof spawn>;
  waitForMarker: (marker: string, timeoutMs?: number) => Promise<string>;
  waitExit: () => Promise<number | null>;
} {
  const child = spawn('bun', ['run', CHILD, ...args], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env },
  });
  let buf = '';
  const listeners: Array<(s: string) => void> = [];
  child.stdout?.on('data', (chunk) => {
    buf += chunk.toString();
    for (const fn of listeners) fn(buf);
  });
  const waitForMarker = (marker: string, timeoutMs = 10_000): Promise<string> =>
    new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        reject(new Error(`timeout waiting for marker "${marker}"`));
      }, timeoutMs);
      const check = (s: string): void => {
        const idx = s.indexOf(marker);
        if (idx !== -1 && !done) {
          done = true;
          clearTimeout(timer);
          const lineEnd = s.indexOf('\n', idx);
          resolve(s.slice(idx, lineEnd === -1 ? undefined : lineEnd));
        }
      };
      check(buf);
      listeners.push(check);
    });
  const waitExit = (timeoutMs = 3000): Promise<number | null> =>
    new Promise((r) => {
      let done = false;
      const finish = (code: number | null): void => {
        if (done) return;
        done = true;
        r(code);
      };
      child.once('exit', (code) => finish(code));
      child.once('close', (code) => finish(code));
      setTimeout(() => {
        if (done) return;
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
        finish(null);
      }, timeoutMs);
    });
  return { child, waitForMarker, waitExit };
}

describe('live holder survives past staleMs without heartbeat', () => {
  test('same-host live PID keeps the lock even after staleMs elapses (heartbeat off)', async () => {
    const target = join(workDir, 'live.txt');
    await writeFile(target, 'x');

    // Child holds with heartbeatMs=0 explicitly.
    const { child, waitForMarker, waitExit } = runChild([
      '--path',
      target,
      '--lock-root',
      lockRoot,
      '--hold-ms',
      '600',
      '--heartbeat-ms',
      '0',
      '--exit-with',
      'release',
    ]);
    await waitForMarker('CHILD_HELD');
    // Sleep past a *small* staleMs and try to steal. Live child must
    // remain the owner; our acquire attempt should time out.
    await new Promise((r) => setTimeout(r, 300));
    const attemptStart = Date.now();
    await expect(
      acquire(target, { lockRoot, timeoutMs: 200, staleMs: 100 }),
    ).rejects.toBeInstanceOf(LockTimeoutError);
    expect(Date.now() - attemptStart).toBeGreaterThanOrEqual(150);
    // Child eventually releases; we can then acquire.
    await waitExit();
    void child;
    const lease = await acquire(target, { lockRoot, timeoutMs: 2000, staleMs: 100 });
    await lease.release();
  });
});

describe('missing metadata is protected by initialization grace', () => {
  test('empty lockDir cannot be reclaimed while its mtime age is younger than staleMs', async () => {
    const target = join(workDir, 'grace.txt');
    await writeFile(target, 'x');
    const canonical = await canonicalize(target);
    const id = createHash('sha256').update(canonical).digest('hex').slice(0, 40);
    const bogusLockDir = join(lockRoot, id);
    await mkdir(bogusLockDir, { recursive: true });
    // No metadata inside. Freshly-mkdir'd directory: within grace, reclaim
    // must fail and acquire must time out.
    const attemptStart = Date.now();
    await expect(
      acquire(target, { lockRoot, timeoutMs: 200, staleMs: 5_000 }),
    ).rejects.toBeInstanceOf(LockTimeoutError);
    expect(Date.now() - attemptStart).toBeGreaterThanOrEqual(150);
    // Now age the lockDir by making a fresh reclaim eligible: bump the
    // mtime backwards.
    const past = new Date(Date.now() - 60_000);
    const { utimesSync } = await import('node:fs');
    utimesSync(bogusLockDir, past, past);
    const lease = await acquire(target, { lockRoot, timeoutMs: 2000, staleMs: 5_000 });
    await lease.release();
  });
});

describe('dead holder is recovered', () => {
  test('killed child on same host is reclaimed after PID probe reports dead', async () => {
    const target = join(workDir, 'dead.txt');
    await writeFile(target, 'y');
    const { child, waitForMarker } = runChild([
      '--path',
      target,
      '--lock-root',
      lockRoot,
      '--exit-with',
      'kill',
    ]);
    await waitForMarker('CHILD_HELD');
    child.kill('SIGKILL');
    // Give the OS time to reap.
    await new Promise((r) => setTimeout(r, 100));
    const lease = await acquire(target, { lockRoot, timeoutMs: 3000, staleMs: 30_000 });
    expect(lease.canonicalPath).toBe(await canonicalize(target));
    await lease.release();
  });
});

describe('concurrent reclaimers do not steal a fresh replacement', () => {
  test('when a dead holder is reclaimed, exactly one acquirer wins the replacement lock', async () => {
    const target = join(workDir, 'race.txt');
    await writeFile(target, 'z');
    const { child, waitForMarker } = runChild([
      '--path',
      target,
      '--lock-root',
      lockRoot,
      '--exit-with',
      'kill',
    ]);
    await waitForMarker('CHILD_HELD');
    child.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 50));

    // Race: many workers all try to acquire at once. Exactly one should
    // succeed at a time; there must never be two concurrent leases visible.
    const N = 8;
    const settled: Array<{ ok: boolean }> = [];
    const held: Array<{ id: number; ts: number }> = [];
    let concurrent = 0;
    let maxConcurrent = 0;
    await Promise.all(
      Array.from({ length: N }).map(async (_, i) => {
        try {
          const lease = await acquire(target, { lockRoot, timeoutMs: 5_000, staleMs: 30_000 });
          concurrent++;
          maxConcurrent = Math.max(maxConcurrent, concurrent);
          held.push({ id: i, ts: Date.now() });
          // Small critical section.
          await new Promise((r) => setTimeout(r, 15));
          concurrent--;
          await lease.release();
          settled.push({ ok: true });
        } catch {
          settled.push({ ok: false });
        }
      }),
    );
    // Every worker must have observed itself alone inside the critical
    // section. If more than one held the lock simultaneously, exclusivity
    // was violated.
    expect(maxConcurrent).toBe(1);
    expect(settled.filter((s) => s.ok).length).toBe(N);
    // Lock must be released at the end.
    expect(await inspect(target, { lockRoot })).toBeUndefined();
  });

  test('tryAcquire against a live holder returns undefined (no steal via reclaim mutex)', async () => {
    const target = join(workDir, 'live-try.txt');
    await writeFile(target, 'x');
    const { child, waitForMarker, waitExit } = runChild([
      '--path',
      target,
      '--lock-root',
      lockRoot,
      '--hold-ms',
      '400',
      '--exit-with',
      'release',
    ]);
    await waitForMarker('CHILD_HELD');
    const attempt = await tryAcquire(target, { lockRoot });
    expect(attempt).toBeUndefined();
    child.kill('SIGKILL');
    await waitExit();
  });
});

describe('foreign-host metadata is never reclaimed', () => {
  test('metadata forged with a different host is treated as unsupported and left alone', async () => {
    const target = join(workDir, 'foreign.txt');
    await writeFile(target, 'x');
    const canonical = await canonicalize(target);
    const id = createHash('sha256').update(canonical).digest('hex').slice(0, 40);
    const lockDir = join(lockRoot, id);
    await mkdir(lockDir, { recursive: true });
    const foreignMeta = {
      token: 'foreign',
      // A PID that doesn't exist locally. Even so: host mismatch alone
      // makes it unreclaimable.
      pid: 999_999,
      host: 'some-other-host.example',
      acquiredAt: Date.now() - 3_600_000,
      heartbeatAt: Date.now() - 3_600_000,
      canonicalPath: canonical,
    };
    await writeFile(join(lockDir, 'owner.json'), JSON.stringify(foreignMeta));
    // Age the mtime so any missing-metadata grace path would let us in.
    const past = new Date(Date.now() - 60_000);
    const { utimesSync } = await import('node:fs');
    utimesSync(lockDir, past, past);
    // Acquire must fail: foreign-host metadata is fail-closed.
    await expect(
      acquire(target, { lockRoot, timeoutMs: 200, staleMs: 100 }),
    ).rejects.toBeInstanceOf(LockTimeoutError);
    // Metadata is still there, unchanged.
    const still = await inspect(target, { lockRoot });
    expect(still?.token).toBe('foreign');
    expect(still?.host).toBe('some-other-host.example');
  });
});
