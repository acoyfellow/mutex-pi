/**
 * Cross-process, per-canonical-path advisory lock/lease.
 *
 * Scope
 * -----
 * - Cooperative, same-user, single local host only.
 * - Uses POSIX-atomic `mkdir` on a local filesystem as the primitive.
 * - Locks are keyed on the SHA-256 of the realpath-canonicalized target so
 *   symlink aliases converge to the same lock.
 * - The lock root is per-user under `$HOME/.cache/mutex-pi/locks` when
 *   available, or `os.tmpdir()/mutex-pi-locks-<uid>` as a fallback, and the
 *   root plus every lock directory is mode 0700. Shared/multi-user hosts
 *   remain outside the guarantee: any user with mkdir permission in the same
 *   root can DoS other users.
 *
 * What this is not
 * ----------------
 * - Not distributed. Do not use over NFS / SMB / SSHFS / other network
 *   filesystems: atomic `mkdir` is not guaranteed and PID liveness refers to
 *   the wrong host.
 * - Not a sandbox. Arbitrary `bash`, external editors, and other
 *   non-cooperating writers can still race.
 * - Not a cross-user primitive. Foreign-host metadata is treated as
 *   unsupported and fail-closed: a lock owned by a different host is never
 *   reclaimed on the local host.
 *
 * Liveness rule
 * -------------
 * A live same-host PID owns the lock even if its heartbeat is stale.
 * Heartbeats are informational and never dictate whether a live holder loses
 * the lock.
 *
 * Reclaim rule (fail-closed)
 * --------------------------
 * A caller may reclaim a lock only if all of the following hold:
 *   1. The caller acquired the sibling per-lock reclaim mutex (atomic mkdir
 *      of `<lockDir>.reclaim`).
 *   2. A fresh re-read of owner metadata still shows the owner as
 *      reclaimable: same host, PID not alive, OR missing/invalid metadata
 *      and the lock directory mtime is at least `staleMs` old (initialization
 *      grace).
 *   3. If, after acquiring the reclaim mutex, the metadata proves alive on
 *      the same host, reclaim is aborted regardless of heartbeat age.
 *
 * Reclaim itself is performed by atomically renaming `lockDir` into a
 * per-attempt quarantine path (`<root>/.quarantine/<id>.<rand>`) while
 * holding the reclaim mutex, then recursively removing the quarantine
 * directory. This guarantees that a competing reclaimer cannot both see the
 * same lockDir; whichever wins the rename is the sole reclaimer, and any new
 * mkdir into the vacated lockDir path belongs to a subsequent, uncontested
 * acquisition attempt.
 *
 * Same-user PID reuse
 * -------------------
 * If a lock holder dies and its PID is reused by an unrelated same-user
 * process before reclaim, `pidIsAlive` returns true and the lock is treated
 * as live until either (a) the reused PID also dies, or (b) the initialization
 * grace window has passed for missing/invalid metadata. This is a documented
 * limitation and matches the cooperative-mutex scope: bounded stalls on
 * pathological PID reuse, never data loss.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const HOST = hostname();

/**
 * Compute the default lock root. Per-user path under $HOME/.cache when
 * available, otherwise a UID-qualified subdirectory of tmpdir(). Both live
 * strictly inside the invoking user's namespace and are chmod'd 0700 on
 * first create.
 */
function computeDefaultLockRoot(): string {
  const home = homedir();
  if (home && home !== '/' && home !== '') {
    return join(home, '.cache', 'mutex-pi', 'locks');
  }
  const uid = (() => {
    try {
      return userInfo().uid;
    } catch {
      return process.getuid ? process.getuid() : 0;
    }
  })();
  return join(tmpdir(), `mutex-pi-locks-${uid}`);
}

const DEFAULT_LOCK_ROOT = computeDefaultLockRoot();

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
  /**
   * Threshold in ms used only for the initialization-grace on missing or
   * invalid metadata: a lockDir with unreadable metadata may be reclaimed
   * only if its mtime is at least `staleMs` old. A live same-host PID is
   * never reclaimed regardless of this value. Default: 30000.
   */
  staleMs?: number;
  /** Abort signal. Aborting rejects with an AbortError. */
  signal?: AbortSignal;
  /** Optional debug label written into the lock metadata. */
  label?: string;
  /** Override the lock root directory. Default: per-user root, chmod 0700. */
  lockRoot?: string;
  /**
   * Auto-heartbeat interval in ms (informational only). If provided (> 0),
   * the lease refreshes the heartbeat file until released. Never used to
   * decide whether a live holder loses the lock. Default: 0 (off).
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

function reclaimMutexDirFor(lockDir: string): string {
  return `${lockDir}.reclaim`;
}

function quarantineRootFor(lockRoot: string): string {
  return join(lockRoot, '.quarantine');
}

function pidIsAlive(pid: number, host: string): boolean {
  if (host !== HOST) {
    // Foreign host: unsupported. Fail-closed: treat as alive so we never
    // reclaim across hosts.
    return true;
  }
  try {
    // Signal 0: does not send a signal, just probes existence.
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as { code?: string } | undefined)?.code;
    if (code === 'ESRCH') return false;
    // EPERM means the process exists but we cannot signal it: still alive.
    if (code === 'EPERM') return true;
    // Any other error: treat as alive (conservative).
    return true;
  }
}

/**
 * Read owner metadata for a lockDir. Returns undefined if missing/unreadable
 * or invalid JSON.
 */
async function readOwnerMeta(lockDir: string): Promise<OwnerMeta | undefined> {
  try {
    const raw = await readFile(join(lockDir, 'owner.json'), 'utf8');
    const parsed = JSON.parse(raw) as OwnerMeta;
    if (
      typeof parsed?.token !== 'string' ||
      typeof parsed?.pid !== 'number' ||
      typeof parsed?.host !== 'string'
    ) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

/**
 * Get the mtime of a lockDir. Returns positive infinity when unstat-able;
 * callers calculate a negative age and decline reclamation. This is
 * intentionally fail-closed when the initialization grace cannot be verified.
 */
async function lockDirMtimeMs(lockDir: string): Promise<number> {
  try {
    const s = await stat(lockDir);
    return s.mtimeMs;
  } catch {
    return Number.POSITIVE_INFINITY;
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
  (e as { name?: string }).name = 'AbortError';
  return e;
}

function jitter(base: number, cap: number): number {
  const span = Math.min(cap, base * 2);
  return Math.floor(base + Math.random() * (span - base));
}

/**
 * Attempt to acquire the sibling per-lock reclaim mutex. Returns the mutex
 * dir on success or undefined if contended. Best-effort: if we cannot make
 * the parent, we return undefined and the caller skips reclaim this round.
 */
function tryAcquireReclaimMutex(lockDir: string): string | undefined {
  const mutexDir = reclaimMutexDirFor(lockDir);
  try {
    mkdirSync(mutexDir, { mode: 0o700 });
    return mutexDir;
  } catch (err: unknown) {
    const code = (err as { code?: string } | undefined)?.code;
    if (code === 'EEXIST') return undefined;
    // Root or path missing: caller will retry after ensuring the root.
    return undefined;
  }
}

function releaseReclaimMutex(mutexDir: string): void {
  try {
    // The mutex dir has no children by construction; rmdir suffices.
    rmdirSync(mutexDir);
  } catch {
    // Fall back to recursive removal on any unexpected content.
    try {
      rmSync(mutexDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

/**
 * Safely reclaim a lockDir. Returns true only if we actually moved the
 * lockDir out of the way. Callers must not assume the lock is theirs; they
 * must still `mkdir` afterwards and re-race.
 *
 * Preconditions checked internally:
 *  - Acquire per-lock reclaim mutex.
 *  - Re-read metadata fresh under the mutex.
 *  - If metadata present and same-host PID alive -> abort (never reclaim
 *    a live holder).
 *  - If metadata present and foreign host -> abort (unsupported).
 *  - If metadata absent/invalid -> require lockDir mtime age >= staleMs
 *    (initialization grace).
 *  - Move lockDir into a per-attempt quarantine path via `rename`, then
 *    recursively remove the quarantine.
 */
async function safeReclaim(lockDir: string, lockRoot: string, staleMs: number): Promise<boolean> {
  const mutexDir = tryAcquireReclaimMutex(lockDir);
  if (!mutexDir) return false;
  try {
    // Fresh re-read under the mutex.
    const meta = await readOwnerMeta(lockDir);
    if (meta) {
      if (meta.host !== HOST) {
        // Foreign host: unsupported. Never reclaim.
        return false;
      }
      if (pidIsAlive(meta.pid, meta.host)) {
        // Live same-host PID: NEVER reclaim, regardless of heartbeat age.
        return false;
      }
      // Same-host, dead PID -> reclaim.
    } else {
      // Missing/invalid metadata: require initialization grace.
      const mtime = await lockDirMtimeMs(lockDir);
      const age = Date.now() - mtime;
      if (age < staleMs) {
        return false;
      }
    }

    // Perform atomic reclaim: rename lockDir -> quarantine/<id>.<rand>
    const qroot = quarantineRootFor(lockRoot);
    try {
      mkdirSync(qroot, { recursive: true, mode: 0o700 });
    } catch {
      /* may already exist */
    }
    const qName = `${lockDir.split('/').pop()}.${randomBytes(6).toString('hex')}`;
    const qPath = join(qroot, qName);

    try {
      renameSync(lockDir, qPath);
    } catch (err: unknown) {
      const code = (err as { code?: string } | undefined)?.code;
      // If the lockDir no longer exists, someone else raced past us with a
      // clean release. Treat as reclaim already done.
      if (code === 'ENOENT') return true;
      // If rename fails for other reasons (permissions, cross-device), bail
      // out. We never fall back to unlink+rmdir: that path is the one that
      // enabled the historical race.
      return false;
    }

    try {
      await rm(qPath, { recursive: true, force: true });
    } catch {
      /* leftover quarantine is harmless; a later gc pass could sweep. */
    }
    return true;
  } finally {
    releaseReclaimMutex(mutexDir);
  }
}

/** Handle returned from `acquire`; call `release()` when done. */
export class Lease {
  #released = false;
  #heartbeatTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly lockDir: string,
    public readonly canonicalPath: string,
    public readonly token: string,
    private readonly opts: Required<Pick<AcquireOptions, 'staleMs' | 'heartbeatMs'>>,
  ) {
    if (this.opts.heartbeatMs > 0) {
      this.#heartbeatTimer = setInterval(() => this.#heartbeat(), this.opts.heartbeatMs);
      // Do not keep the event loop alive purely for the heartbeat.
      this.#heartbeatTimer.unref?.();
    }
  }

  get released(): boolean {
    return this.#released;
  }

  /**
   * Update the heartbeat file. Informational only: reclaimers do not use
   * heartbeat age to steal a lock from a live PID.
   */
  #heartbeat(): void {
    if (this.#released) return;
    try {
      const meta = JSON.parse(readFileSync(join(this.lockDir, 'owner.json'), 'utf8')) as OwnerMeta;
      if (meta.token !== this.token) {
        // Ownership visibly transferred (should not happen with the new
        // reclaim path). Stop.
        this.#released = true;
        if (this.#heartbeatTimer) clearInterval(this.#heartbeatTimer);
        return;
      }
      meta.heartbeatAt = Date.now();
      writeFileSync(join(this.lockDir, 'owner.json'), JSON.stringify(meta));
    } catch {
      // The lock dir was reclaimed underneath us (would require our PID to
      // no longer be alive from the reclaimer's perspective). Mark released.
      this.#released = true;
      if (this.#heartbeatTimer) clearInterval(this.#heartbeatTimer);
    }
  }

  /**
   * Release the lease. Only the caller holding the matching token may
   * release. Idempotent: releasing twice is a no-op.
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
    // Best-effort recursive remove; a single-owner lockDir contains only
    // owner.json, but a broken heartbeat could have left a partial write.
    try {
      await rm(this.lockDir, { recursive: true, force: true });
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
      rmSync(this.lockDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

/** Ensure the lock root exists and is chmod 0700. Idempotent. */
async function ensureLockRoot(lockRoot: string): Promise<void> {
  await mkdir(lockRoot, { recursive: true });
  try {
    // Owner-only permission. Tolerate failure (e.g., root already exists
    // owned by another user on shared hosts; documented as unsupported).
    chmodSync(lockRoot, 0o700);
  } catch {
    /* ignore */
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

  await ensureLockRoot(lockRoot);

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
    } catch (err: unknown) {
      const code = (err as { code?: string } | undefined)?.code;
      if (code !== 'EEXIST') throw err;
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
        // Write metadata inside our uniquely-mkdir'd lockDir. safeReclaim
        // will refuse to touch this lockDir until its mtime age >= staleMs,
        // so the small window between mkdir and writeFileSync is safe
        // against reclaimers.
        writeFileSync(join(lockDir, 'owner.json'), JSON.stringify(meta), { mode: 0o600 });
        try {
          chmodSync(lockDir, 0o700);
        } catch {
          /* ignore */
        }
      } catch (err) {
        // If metadata write fails, remove the empty lock dir and rethrow.
        try {
          rmSync(lockDir, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
        throw err;
      }
      return new Lease(lockDir, canonicalPath, token, { staleMs, heartbeatMs });
    }

    // Contended. Try safe reclaim (fail-closed, atomic, single-reclaimer).
    await safeReclaim(lockDir, lockRoot, staleMs);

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
 * Callers should release in reverse order.
 */
export async function acquireAll(
  paths: readonly string[],
  options: AcquireOptions = {},
): Promise<Lease[]> {
  // Canonicalize + dedupe by canonical -> keep first original path seen.
  const canonToOriginal = new Map<string, string>();
  for (const p of paths) {
    const c = await canonicalize(p);
    if (!canonToOriginal.has(c)) canonToOriginal.set(c, p);
  }
  // Sort by canonical to guarantee a global order.
  const canonSorted = [...canonToOriginal.keys()].sort();
  const originalsInOrder = canonSorted.map((c) => canonToOriginal.get(c) as string);

  const leases: Lease[] = [];
  try {
    for (const p of originalsInOrder) {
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
  return readOwnerMeta(dir);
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
