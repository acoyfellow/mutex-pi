import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LockTimeoutError,
  acquire,
  acquireAll,
  canonicalize,
  inspect,
  tryAcquire,
  withLock,
} from '../src/lock.ts';

const CHILD = fileURLToPath(new URL('./lock-child.ts', import.meta.url));

let workDir: string;
let lockRoot: string;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'mutex-pi-test-'));
  lockRoot = join(workDir, 'locks');
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

/** Run tests/lock-child.ts as a real subprocess. */
function runChild(args: readonly string[]): {
  child: ReturnType<typeof spawn>;
  waitForMarker: (marker: string, timeoutMs?: number) => Promise<string>;
  waitExit: () => Promise<number | null>;
} {
  const child = spawn('bun', ['run', CHILD, ...args], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env },
  });

  let outputBuffer = '';
  const listeners: Array<(chunk: string) => void> = [];
  child.stdout?.on('data', (chunk) => {
    outputBuffer += chunk.toString();
    for (const fn of listeners) fn(outputBuffer);
  });

  const waitForMarker = (marker: string, timeoutMs = 10_000): Promise<string> =>
    new Promise((resolvePromise, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`timeout waiting for marker "${marker}"`));
      }, timeoutMs);
      const finish = (value: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise(value);
      };
      const check = (buf: string): void => {
        const idx = buf.indexOf(marker);
        if (idx !== -1) {
          const lineEnd = buf.indexOf('\n', idx);
          finish(buf.slice(idx, lineEnd === -1 ? undefined : lineEnd));
        }
      };
      check(outputBuffer);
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

describe('acquire / release', () => {
  test('single acquisition round-trips', async () => {
    const target = join(workDir, 'a.txt');
    await writeFile(target, 'hi');

    const lease = await acquire(target, { lockRoot });
    expect(lease.canonicalPath).toBe(await canonicalize(target));
    expect(lease.token).toMatch(/^[0-9a-f]+$/);

    const meta = await inspect(target, { lockRoot });
    expect(meta?.token).toBe(lease.token);
    expect(meta?.pid).toBe(process.pid);

    await lease.release();

    const after = await inspect(target, { lockRoot });
    expect(after).toBeUndefined();
  });

  test('withLock releases even when body throws', async () => {
    const target = join(workDir, 'b.txt');
    await writeFile(target, 'hi');
    await expect(
      withLock(
        target,
        async () => {
          throw new Error('boom');
        },
        { lockRoot },
      ),
    ).rejects.toThrow('boom');
    expect(await inspect(target, { lockRoot })).toBeUndefined();
  });

  test('tryAcquire returns undefined when contended', async () => {
    const target = join(workDir, 'c.txt');
    await writeFile(target, 'hi');
    const first = await acquire(target, { lockRoot });
    const second = await tryAcquire(target, { lockRoot });
    expect(second).toBeUndefined();
    await first.release();
  });

  test('release refuses to release a lock we no longer own', async () => {
    const target = join(workDir, 'd.txt');
    await writeFile(target, 'hi');
    const first = await acquire(target, { lockRoot });
    // Manually replace metadata to fake foreign ownership.
    const { writeFile: fsWriteFile } = await import('node:fs/promises');
    const { join: joinPath } = await import('node:path');
    const meta = await inspect(target, { lockRoot });
    if (!meta) throw new Error('missing meta');
    const foreign = { ...meta, token: 'foreign-token', pid: process.pid };
    const { canonicalize: canon } = await import('../src/lock.ts');
    const { createHash } = await import('node:crypto');
    const id = createHash('sha256')
      .update(await canon(target))
      .digest('hex')
      .slice(0, 40);
    await fsWriteFile(joinPath(lockRoot, id, 'owner.json'), JSON.stringify(foreign));
    await expect(first.release({ strict: true })).rejects.toThrow(/not owned/);
  });
});

describe('serialization', () => {
  test('same path serializes: second waiter observes the first release', async () => {
    const target = join(workDir, 'ser.txt');
    await writeFile(target, 'x');
    const start = Date.now();
    const HOLD = 200;
    const first = acquire(target, { lockRoot }).then(async (lease) => {
      await new Promise((r) => setTimeout(r, HOLD));
      await lease.release();
      return Date.now();
    });
    // Second acquires while first still holds.
    await new Promise((r) => setTimeout(r, 20));
    const second = acquire(target, { lockRoot, timeoutMs: 5_000 }).then(async (lease) => {
      const at = Date.now();
      await lease.release();
      return at;
    });
    const [firstEnd, secondStart] = await Promise.all([first, second]);
    expect(secondStart).toBeGreaterThanOrEqual(firstEnd - 5);
    expect(Date.now() - start).toBeLessThan(2_000);
  });

  test('different paths do not serialize', async () => {
    const a = join(workDir, 'a.txt');
    const b = join(workDir, 'b.txt');
    await writeFile(a, '');
    await writeFile(b, '');
    const start = Date.now();
    await Promise.all([
      withLock(
        a,
        async () => {
          await new Promise((r) => setTimeout(r, 150));
        },
        { lockRoot },
      ),
      withLock(
        b,
        async () => {
          await new Promise((r) => setTimeout(r, 150));
        },
        { lockRoot },
      ),
    ]);
    expect(Date.now() - start).toBeLessThan(280);
  });
});

describe('symlink canonicalization', () => {
  test('two symlink aliases contend for the same lock', async () => {
    const real = join(workDir, 'real.txt');
    await writeFile(real, 'x');
    const alias = join(workDir, 'alias.txt');
    await symlink(real, alias);

    const first = await acquire(real, { lockRoot });
    const second = await tryAcquire(alias, { lockRoot });
    expect(second).toBeUndefined();
    await first.release();
  });
});

describe('cross-process', () => {
  test('parent blocks until real child releases', async () => {
    const target = join(workDir, 'x.txt');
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
    const start = Date.now();
    const lease = await acquire(target, { lockRoot, timeoutMs: 5_000 });
    const acquiredAfterMs = Date.now() - start;
    expect(acquiredAfterMs).toBeGreaterThan(50);
    await lease.release();
    await waitExit();
    void child; // silence unused
  });

  test('killed holder is reclaimed on the same host', async () => {
    const target = join(workDir, 'y.txt');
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
    // Kill the child hard. Parent should reclaim because PID is dead.
    child.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 50));
    const lease = await acquire(target, { lockRoot, timeoutMs: 3_000 });
    expect(lease.canonicalPath).toBe(await canonicalize(target));
    await lease.release();
  });

  test('timeout when contended', async () => {
    const target = join(workDir, 'z.txt');
    await writeFile(target, 'z');
    const { child, waitForMarker, waitExit } = runChild([
      '--path',
      target,
      '--lock-root',
      lockRoot,
      '--hold-ms',
      '1500',
      '--exit-with',
      'release',
    ]);
    await waitForMarker('CHILD_HELD');
    await expect(acquire(target, { lockRoot, timeoutMs: 200 })).rejects.toBeInstanceOf(
      LockTimeoutError,
    );
    // Cleanup the child.
    child.kill('SIGKILL');
    await waitExit();
  });

  test('abort signal cancels wait', async () => {
    const target = join(workDir, 'w.txt');
    await writeFile(target, 'w');
    const { child, waitForMarker, waitExit } = runChild([
      '--path',
      target,
      '--lock-root',
      lockRoot,
      '--hold-ms',
      '2000',
      '--exit-with',
      'release',
    ]);
    await waitForMarker('CHILD_HELD');
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);
    await expect(
      acquire(target, { lockRoot, timeoutMs: 5_000, signal: ac.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    child.kill('SIGKILL');
    await waitExit();
  });
});

describe('multi-path acquisition', () => {
  test('opposing-order concurrent acquisition does not deadlock', async () => {
    const a = join(workDir, 'a.txt');
    const b = join(workDir, 'b.txt');
    await writeFile(a, '');
    await writeFile(b, '');

    const trials = 8;
    const results = await Promise.all(
      Array.from({ length: trials }).map(async (_, i) => {
        // Pass in opposing orders. `acquireAll` sorts internally.
        const paths = i % 2 === 0 ? [a, b] : [b, a];
        const leases = await acquireAll(paths, { lockRoot, timeoutMs: 5_000 });
        try {
          await new Promise((r) => setTimeout(r, 5 + Math.random() * 15));
        } finally {
          for (let j = leases.length - 1; j >= 0; j--) {
            await leases[j]!.release();
          }
        }
        return true;
      }),
    );
    expect(results.every(Boolean)).toBe(true);
  });

  test('acquireAll rolls back on failure', async () => {
    const a = join(workDir, 'a.txt');
    const b = join(workDir, 'b.txt');
    await writeFile(a, '');
    await writeFile(b, '');

    // Block b externally.
    const blocker = await acquire(b, { lockRoot });
    // acquireAll should fail on b, and NOT leave a held.
    await expect(acquireAll([a, b], { lockRoot, timeoutMs: 150 })).rejects.toBeInstanceOf(
      LockTimeoutError,
    );
    // a must be free.
    const aLease = await acquire(a, { lockRoot, timeoutMs: 200 });
    await aLease.release();
    await blocker.release();
  });
});

describe('content roundtrip sanity', () => {
  test('metadata records real cwd file after write inside withLock', async () => {
    const target = join(workDir, 'roundtrip.txt');
    await writeFile(target, 'initial');
    await withLock(
      target,
      async () => {
        await writeFile(target, 'modified');
      },
      { lockRoot },
    );
    expect(await readFile(target, 'utf8')).toBe('modified');
  });
});
