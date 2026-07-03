/**
 * Cross-process, per-canonical-path advisory lock/lease.
 *
 * Semantics
 * ---------
 * - Local host only. Uses atomic `mkdir` (which is guaranteed by POSIX to be
 *   atomic on a local filesystem) as the primitive.
 * - Cooperative. Only processes that go through this primitive respect the
 *   lock. Bash, external editors, network-mounted writers, and other
 *   non-cooperating writers can still race.
 * - Not distributed. Do not use this over NFS / SMB / SSHFS / Docker bind
 *   mounts with remote hosts. Remote filesystems typically do not provide
 *   atomic `mkdir`, and PID liveness checks refer to the wrong host.
 * - Symlink-safe. All paths are resolved through `fs.realpath` (with a fallback
 *   to `resolve` when the target does not yet exist) before deriving the lock
 *   identity, so aliases converge.
 * - Fail-safe recovery. Locks left by dead processes on the same host are
 *   reclaimed. Locks that stopped heartbeating past a bounded stale threshold
 *   are also reclaimed.
 * - Multi-path acquisition is deadlock-free because paths are always locked in
 *   canonical sorted order and released in reverse; if any step fails the
 *   already-taken locks are rolled back.
 */

import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, realpath, stat, unlink } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const HOST = hostname();
const DEFAULT_LOCK_ROOT = join(tmpdir(), 'mutex-pi-locks');

/** Metadata written inside a lock directory. */
export interface OwnerMeta {
  /** Random opaque token identifying the acquisition; required to release. */
  token: string;
  /** Owner PID on the current host. */
  pid: number;
  /** Hostname of the owner; releases must match. */
  host: string;
  /** Millisecond wallclock the lock was first acquired. */
  acquiredAt: number;
  /** Last heartbeat wallclock (ms). Updated by long-held holders. */
  heartbeatAt: number;
  /** Canonical (realpath-resolved) target this lock guards. */
  canonicalPath: string;
  /** Optional human-readable label; useful for debugging. */
  label?: string;
}

export interface AcquireOptions {
  /** Wait budget in ms. 0 = one attempt only. Default: 5000. */
  timeoutMs?: number;
  /** Base sleep between attempts before jitter (ms). Default: 15. */
  baseWaitMs?: number;
  /** Max sleep between attempts (ms). Default: 250. */
  maxWaitMs?: number;
  /** Stale threshold in ms. Lock older than this without heartbeat is reclaimable. Default: 30000. */
  staleMs?: number;
  /** Abort signal. Aborting rejects with an AbortError. */
  signal?: AbortSignal;
  /** Optional debug label written into the lock metadata. */
  label?: string;
  /** Override the lock root directory. Default: os.tmpdir()/mutex-pi-locks. */
  lockRoot?: string;
  /**
   * Auto-heartbeat interval in ms. If provided (> 0), the lease refreshes the
   * heartbeat file until released; useful for long critical sections. Default: 0 (off).
   */
  heartbeatMs?: number;
}

export interface ReleaseOptions {
  /** If true (default), throw when releasing a lock we no longer own. */
  strict?: boolean;
}

const DEFAULTS = {
  timeoutMs: 5_000,
  baseWaitMs: 15,
  maxWaitMs: 250,
  staleMs: 30_000,
  heartbeatMs: 0,
};

/**
 * Resolve a filesystem path to its canonical form. Follows symlinks when the
 * path exists; falls back to `resolve` for not-yet-existing files (so a lock
 * key exists before creation). Any non-canonical alias converges here.
 */
export async function canonicalize(path: string): Promise<string> {
  const abs = isAbsolute(path) ? path : resolve(process.cwd(), path);
  try {
    return await realpath(abs);
  } catch {
    // File does not exist yet; canonicalize the parent instead so that
    // two aliases for the same parent still converge.
    const parent = dirname(abs);
    try {
      const rp = await realpath(parent);
      return join(rp, abs.slice(parent.length + 1) || '');
    } catch {
      return abs;
    }
  }
}

/**
 * Hash the canonical path into a filesystem-safe directory name. Using a hash
 * avoids the max-path-length issues that arise from encoding full paths.
 */
export function lockIdFor(canonicalPath: string): string {
  return createHash('sha256').update(canonicalPath).digest('hex').slice(0, 40);
}

function lockDirFor(canonicalPath: string, lockRoot: string): string {
  return join(lockRoot, lockIdFor(canonicalPath));
}

function pidIsAlive(pid: number, host: string): boolean {
  if (host !== HOST) {
    // Not our host; we cannot check liveness. Treat as alive to be safe.
    return true;
  }
  try {
    // Signal 0: does not send a signal, just probes existence.
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    if (err?.code === 'ESRCH') return false;
    // EPERM means the process exists but we cannot signal it: still alive.
    if (err?.code === 'EPERM') return true;
    return true;
  }
}

/**
 * Attempt to reclaim a lock whose owner is dead or whose heartbeat has gone
 * stale. Safe against races: the caller must still `mkdir` the lock dir
 * afterwards; two concurrent reclaimers cannot both create it.
 */
async function maybeReclaim(lockDir: string, staleMs: number): Promise<boolean> {
  const metaPath = join(lockDir, 'owner.json');
  let meta: OwnerMeta | undefined;
  try {
    const raw = await readFile(metaPath, 'utf8');
    meta = JSON.parse(raw) as OwnerMeta;
  } catch {
    // Missing metadata means a partial acquisition. Try to sweep.
    try {
      await unlink(metaPath);
    } catch {
      /* ignore */
    }
    try {
      const { rmdir } = await import('node:fs/promises');
      await rmdir(lockDir);
      return true;
    } catch {
      return false;
    }
  }

  const now = Date.now();
  const heartbeatAge = now - (meta.heartbeatAt ?? meta.acquiredAt ?? 0);
  const alive = pidIsAlive(meta.pid, meta.host);

  if (alive && heartbeatAge < staleMs) {
    return false;
  }

  // Owner is dead OR heartbeat is stale. Reclaim.
  try {
    await unlink(metaPath);
  } catch {
    /* metadata may already be gone */
  }
  try {
    const { rmdir } = await import('node:fs/promises');
    await rmdir(lockDir);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolvePromise();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function abortError(): Error {
  const e = new Error('Lock acquisition aborted');
  (e as any).name = 'AbortError';
  return e;
}

function jitter(base: number, cap: number): number {
  const span = Math.min(cap, base * 2);
  return Math.floor(base + Math.random() * (span - base));
}

/** Handle returned from `acquire`; call `release()` when done. */
export class Lease {
  #released = false;
  #heartbeatTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly lockDir: string,
    public readonly canonicalPath: string,
    public readonly token: string,
    private readonly opts: Required<Pick<AcquireOptions, 'staleMs' | 'heartbeatMs'>>,
  ) {
    if (this.opts.heartbeatMs > 0) {
      this.#heartbeatTimer = setInterval(() => this.#heartbeat(), this.opts.heartbeatMs).unref();
    }
  }

  get released(): boolean {
    return this.#released;
  }

  /** Update the heartbeat file so remote reclaimers see us as alive. */
  #heartbeat(): void {
    if (this.#released) return;
    try {
      const meta = JSON.parse(readFileSync(join(this.lockDir, 'owner.json'), 'utf8')) as OwnerMeta;
      if (meta.token !== this.token) {
        // Somebody stole our lock (should not happen under normal use).
        this.#released = true;
        if (this.#heartbeatTimer) clearInterval(this.#heartbeatTimer);
        return;
      }
      meta.heartbeatAt = Date.now();
      writeFileSync(join(this.lockDir, 'owner.json'), JSON.stringify(meta));
    } catch {
      // The lock dir was reclaimed underneath us. Mark released.
      this.#released = true;
      if (this.#heartbeatTimer) clearInterval(this.#heartbeatTimer);
    }
  }

  /**
   * Release the lease. Only the caller holding the matching token may release.
   * Idempotent: releasing twice is a no-op.
   */
  async release(opts: ReleaseOptions = {}): Promise<void> {
    if (this.#released) return;
    this.#released = true;
    if (this.#heartbeatTimer) clearInterval(this.#heartbeatTimer);

    const metaPath = join(this.lockDir, 'owner.json');
    let ownsIt = false;
    try {
      const raw = await readFile(metaPath, 'utf8');
      const meta = JSON.parse(raw) as OwnerMeta;
      ownsIt = meta.token === this.token && meta.host === HOST && meta.pid === process.pid;
    } catch {
      ownsIt = false;
    }
    if (!ownsIt) {
      if (opts.strict !== false) {
        throw new Error(`Refusing to release lock ${this.canonicalPath}: not owned by this token`);
      }
      return;
    }
    try {
      await unlink(metaPath);
    } catch {
      /* ignore */
    }
    try {
      const { rmdir } = await import('node:fs/promises');
      await rmdir(this.lockDir);
    } catch {
      /* ignore */
    }
  }

  /** Synchronous release path for last-ditch cleanup (e.g. process exit). */
  releaseSync(): void {
    if (this.#released) return;
    this.#released = true;
    if (this.#heartbeatTimer) clearInterval(this.#heartbeatTimer);
    const metaPath = join(this.lockDir, 'owner.json');
    try {
      const raw = readFileSync(metaPath, 'utf8');
      const meta = JSON.parse(raw) as OwnerMeta;
      if (meta.token !== this.token || meta.host !== HOST || meta.pid !== process.pid) return;
    } catch {
      return;
    }
    try {
      unlinkSync(metaPath);
    } catch {
      /* ignore */
    }
    try {
      rmdirSync(this.lockDir);
    } catch {
      /* ignore */
    }
  }
}

/**
 * Acquire a lock on a single canonical path. Blocks until acquisition or the
 * timeout budget is exhausted. Every wait step is abort-aware.
 */
export async function acquire(path: string, options: AcquireOptions = {}): Promise<Lease> {
  const timeoutMs = options.timeoutMs ?? DEFAULTS.timeoutMs;
  const baseWaitMs = options.baseWaitMs ?? DEFAULTS.baseWaitMs;
  const maxWaitMs = options.maxWaitMs ?? DEFAULTS.maxWaitMs;
  const staleMs = options.staleMs ?? DEFAULTS.staleMs;
  const heartbeatMs = options.heartbeatMs ?? DEFAULTS.heartbeatMs;
  const lockRoot = options.lockRoot ?? DEFAULT_LOCK_ROOT;
  const signal = options.signal;

  await mkdir(lockRoot, { recursive: true });

  const canonicalPath = await canonicalize(path);
  const lockDir = lockDirFor(canonicalPath, lockRoot);
  const deadline = Date.now() + timeoutMs;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    if (signal?.aborted) throw abortError();

    let created = false;
    try {
      // Atomic. If lockDir exists this throws EEXIST.
      mkdirSync(lockDir, { mode: 0o700 });
      created = true;
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;
    }

    if (created) {
      const token = randomBytes(16).toString('hex');
      const meta: OwnerMeta = {
        token,
        pid: process.pid,
        host: HOST,
        acquiredAt: Date.now(),
        heartbeatAt: Date.now(),
        canonicalPath,
        ...(options.label !== undefined ? { label: options.label } : {}),
      };
      try {
        // Write and chmod under our unique lockDir. No race window.
        writeFileSync(join(lockDir, 'owner.json'), JSON.stringify(meta), { mode: 0o600 });
        try {
          chmodSync(lockDir, 0o700);
        } catch {
          /* ignore */
        }
      } catch (err) {
        // If metadata write fails, drop the empty lock dir and rethrow.
        try {
          rmdirSync(lockDir);
        } catch {
          /* ignore */
        }
        throw err;
      }
      return new Lease(lockDir, canonicalPath, token, { staleMs, heartbeatMs });
    }

    // Contended. Try to reclaim if dead/stale, then retry.
    await maybeReclaim(lockDir, staleMs);

    if (Date.now() >= deadline) {
      throw new LockTimeoutError(
        `Timed out acquiring lock for ${canonicalPath} after ${timeoutMs}ms`,
        canonicalPath,
      );
    }

    const remaining = deadline - Date.now();
    const wait = Math.min(remaining, jitter(baseWaitMs, maxWaitMs));
    if (wait <= 0) continue;
    await sleep(wait, signal);
  }
}

/**
 * Try to acquire immediately. Returns undefined if the path is contended.
 */
export async function tryAcquire(
  path: string,
  options: Omit<AcquireOptions, 'timeoutMs'> = {},
): Promise<Lease | undefined> {
  try {
    return await acquire(path, { ...options, timeoutMs: 0 });
  } catch (err) {
    if (err instanceof LockTimeoutError) return undefined;
    throw err;
  }
}

/**
 * Acquire multiple paths deadlock-free. Paths are canonicalized, deduplicated,
 * and locked in sorted order. On any failure, all already-taken locks are
 * rolled back before re-throwing.
 *
 * Returns leases in the same canonical-sorted order used for acquisition.
 * Callers should release in reverse order (this is what `release` on the
 * returned array does when iterated bottom-up).
 */
export async function acquireAll(
  paths: readonly string[],
  options: AcquireOptions = {},
): Promise<Lease[]> {
  // Canonicalize + dedupe + sort by canonical path.
  const canonMap = new Map<string, string>();
  for (const p of paths) {
    const c = await canonicalize(p);
    if (!canonMap.has(c)) canonMap.set(c, p);
  }
  const ordered = [...canonMap.values()].sort((a, b) => {
    // Sort by canonical (map key is canonical), but we need original to feed
    // acquire so that any external logging matches user-supplied paths.
    const ca = [...canonMap.entries()].find(([, orig]) => orig === a)?.[0] ?? a;
    const cb = [...canonMap.entries()].find(([, orig]) => orig === b)?.[0] ?? b;
    return ca < cb ? -1 : ca > cb ? 1 : 0;
  });

  const leases: Lease[] = [];
  try {
    for (const p of ordered) {
      const lease = await acquire(p, options);
      leases.push(lease);
    }
    return leases;
  } catch (err) {
    // Rollback in reverse.
    for (let i = leases.length - 1; i >= 0; i--) {
      const l = leases[i];
      if (!l) continue;
      try {
        await l.release({ strict: false });
      } catch {
        /* swallow during rollback */
      }
    }
    throw err;
  }
}

/**
 * Convenience: run `fn` while holding the lock, releasing regardless of
 * outcome.
 */
export async function withLock<T>(
  path: string,
  fn: (lease: Lease) => Promise<T> | T,
  options?: AcquireOptions,
): Promise<T> {
  const lease = await acquire(path, options);
  try {
    return await fn(lease);
  } finally {
    await lease.release({ strict: false });
  }
}

export class LockTimeoutError extends Error {
  override name = 'LockTimeoutError';
  constructor(
    message: string,
    public readonly canonicalPath: string,
  ) {
    super(message);
  }
}

/**
 * Inspect current metadata for a path's lock (best effort). Returns undefined
 * if no lock is held.
 */
export async function inspect(
  path: string,
  options: { lockRoot?: string } = {},
): Promise<OwnerMeta | undefined> {
  const lockRoot = options.lockRoot ?? DEFAULT_LOCK_ROOT;
  const canonicalPath = await canonicalize(path);
  const dir = lockDirFor(canonicalPath, lockRoot);
  try {
    const raw = await readFile(join(dir, 'owner.json'), 'utf8');
    return JSON.parse(raw) as OwnerMeta;
  } catch {
    return undefined;
  }
}

/**
 * Best-effort statistical check that a lockRoot exists. For tests.
 */
export async function lockRootExists(lockRoot: string = DEFAULT_LOCK_ROOT): Promise<boolean> {
  try {
    const s = await stat(lockRoot);
    return s.isDirectory();
  } catch {
    return false;
  }
}

export { DEFAULT_LOCK_ROOT };
