/**
 * mutex-pi: cross-process file lock + optimistic stale-read guard for Pi's
 * built-in `read`, `edit`, and `write` tools.
 *
 * ## Invariants
 *
 * 1. Planning and reads take no locks. Reads *record* a SHA-256 fingerprint of
 *    the exact Buffer the built-in read tool observed for this exact path.
 *    Image reads preserve built-in image handling: the extension implements
 *    magic-byte MIME detection for JPEG/PNG/GIF/WEBP/BMP so that the built-in
 *    still returns a `type: "image"` content part.
 *
 * 2. `edit` captures the exact source buffer *inside* its own execution frame,
 *    then at write time it acquires a cross-process lock on the canonical
 *    path, re-fingerprints current disk content, and only writes if the
 *    current fingerprint matches the fingerprint of the buffer the edit was
 *    computed against.
 *
 * 3. `write` acquires the same cross-process lock *inside* the built-in
 *    write's `operations.writeFile` hook, so the absolute path we lock is
 *    the exact resolved path the built-in is about to write. Path forms
 *    that require normalization (`~/`, `file://`, macOS AM/PM/NFD/curly
 *    variants, unicode spaces) reach `operations.writeFile` already fully
 *    resolved, so the guard sees the same canonical key the built-in uses.
 *    Strict mode requires a prior read snapshot for existing files; creation
 *    of missing files is allowed.
 *
 * ## Why not lock during tool_call preflight?
 *
 * In Pi's default parallel-tool execution mode, sibling `tool_call` preflight
 * events for the same assistant message are emitted sequentially and all
 * complete before any tool executes. If preflight blocked on a lock held by
 * a sibling tool that has not yet started executing, we would deadlock the
 * whole assistant turn. Locks are acquired only inside the `execute`
 * function, which is the concurrent phase.
 *
 * ## Explicit non-guarantees
 *
 * - Arbitrary `bash` or external editors bypass this primitive.
 * - Remote / shared filesystems (NFS, SMB, SSHFS) are *not* supported: atomic
 *   `mkdir` semantics are not guaranteed, and PID liveness refers to the
 *   wrong host.
 * - Cooperative same-user local-host scope only. Cross-user or cross-host
 *   contention is unsupported and fail-closed (foreign-host metadata is
 *   never reclaimed).
 * - Same-user PID reuse: if a holder dies and its PID is reused by another
 *   same-user process before the missing-metadata grace elapses, the lock
 *   remains held until the reused PID exits or the grace expires. Bounded
 *   stall, never silent data loss.
 */

import { type FileHandle, open } from 'node:fs/promises';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import {
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { fingerprintBuffer, fingerprintPath, isNonexistentFingerprint } from './fingerprint.ts';
import { type AcquireOptions, type Lease, acquire, canonicalize } from './lock.ts';

/**
 * Public options for `installGuards`. Every field is optional and has a
 * sensible default. Exposed to callers that want to tune the timeout budget
 * or disable strict write.
 */
export interface GuardOptions {
  /** Lock acquisition budget. Default 5000ms. */
  timeoutMs?: number;
  /**
   * Missing/invalid-metadata initialization-grace threshold in ms. Never
   * used to reclaim a live same-host PID. Default 30000ms.
   */
  staleMs?: number;
  /**
   * Informational heartbeat interval while holding the lock. Not used to
   * reclaim a live holder. Default 0 (off).
   */
  heartbeatMs?: number;
  /**
   * If false, `write` allows overwriting an existing file even without a
   * prior read snapshot. Default true (recommended).
   */
  strictWrite?: boolean;
  /**
   * Optional override for the lock root. Default is per-user under
   * `$HOME/.cache/mutex-pi/locks` (or `tmpdir()/mutex-pi-locks-<uid>` when
   * $HOME is unavailable), created chmod 0700.
   */
  lockRoot?: string;
}

/** Per-extension-instance snapshot map: canonical path -> fingerprint. */
class SnapshotStore {
  #map = new Map<string, string>();

  record(canonicalPath: string, fingerprint: string): void {
    this.#map.set(canonicalPath, fingerprint);
  }

  get(canonicalPath: string): string | undefined {
    return this.#map.get(canonicalPath);
  }

  has(canonicalPath: string): boolean {
    return this.#map.has(canonicalPath);
  }

  clear(): void {
    this.#map.clear();
  }
}

/**
 * Magic-byte MIME detection for the image formats Pi's built-in read tool
 * supports (JPEG, PNG, GIF, WEBP, BMP). Reads only the header (max ~4KB)
 * from a file handle to avoid pulling large binaries fully into memory in
 * this hook. Returns null for anything else, mirroring the built-in
 * `detectSupportedImageMimeTypeFromFile` contract.
 *
 * We implement this locally rather than importing from a private path
 * inside the Pi package, so that the extension keeps working across
 * refactors of Pi's internals.
 */
const IMAGE_SNIFF_BYTES = 4100;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

function startsWith(buf: Buffer, bytes: readonly number[]): boolean {
  if (buf.length < bytes.length) return false;
  for (let i = 0; i < bytes.length; i++) {
    if (buf[i] !== bytes[i]) return false;
  }
  return true;
}

function startsWithAscii(buf: Buffer, offset: number, text: string): boolean {
  if (buf.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (buf[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function readUint32BE(buf: Buffer, offset: number): number {
  return (
    (buf[offset] ?? 0) * 0x1000000 +
    ((buf[offset + 1] ?? 0) << 16) +
    ((buf[offset + 2] ?? 0) << 8) +
    (buf[offset + 3] ?? 0)
  );
}

function readUint32LE(buf: Buffer, offset: number): number {
  return (
    (buf[offset] ?? 0) +
    ((buf[offset + 1] ?? 0) << 8) +
    ((buf[offset + 2] ?? 0) << 16) +
    (buf[offset + 3] ?? 0) * 0x1000000
  );
}

function readUint16LE(buf: Buffer, offset: number): number {
  return (buf[offset] ?? 0) + ((buf[offset + 1] ?? 0) << 8);
}

function isPngIhdr(buf: Buffer): boolean {
  return (
    buf.length >= 16 &&
    readUint32BE(buf, PNG_SIGNATURE.length) === 13 &&
    startsWithAscii(buf, 12, 'IHDR')
  );
}

function isAnimatedPng(buf: Buffer): boolean {
  let offset: number = PNG_SIGNATURE.length;
  while (offset + 8 <= buf.length) {
    const chunkLength = readUint32BE(buf, offset);
    const chunkTypeOffset = offset + 4;
    if (startsWithAscii(buf, chunkTypeOffset, 'acTL')) return true;
    if (startsWithAscii(buf, chunkTypeOffset, 'IDAT')) return false;
    const next = offset + 8 + chunkLength + 4;
    if (next <= offset || next > buf.length) return false;
    offset = next;
  }
  return false;
}

function isBmpHeader(buf: Buffer): boolean {
  if (buf.length < 26) return false;
  const declaredFileSize = readUint32LE(buf, 2);
  const pixelDataOffset = readUint32LE(buf, 10);
  const dibHeaderSize = readUint32LE(buf, 14);
  if (declaredFileSize !== 0 && declaredFileSize < 26) return false;
  if (pixelDataOffset < 14 + dibHeaderSize) return false;
  if (declaredFileSize !== 0 && pixelDataOffset >= declaredFileSize) return false;
  let colorPlanes: number;
  let bitsPerPixel: number;
  if (dibHeaderSize === 12) {
    colorPlanes = readUint16LE(buf, 22);
    bitsPerPixel = readUint16LE(buf, 24);
  } else if (dibHeaderSize >= 40 && dibHeaderSize <= 124) {
    if (buf.length < 30) return false;
    colorPlanes = readUint16LE(buf, 26);
    bitsPerPixel = readUint16LE(buf, 28);
  } else {
    return false;
  }
  return colorPlanes === 1 && [1, 4, 8, 16, 24, 32].includes(bitsPerPixel);
}

export function detectImageMimeTypeFromBuffer(buf: Buffer): string | null {
  if (startsWith(buf, [0xff, 0xd8, 0xff])) {
    // JPEG. 0xffd8ff followed by 0xf7 is a JPEG-LS variant Pi excludes.
    return buf[3] === 0xf7 ? null : 'image/jpeg';
  }
  if (startsWith(buf, PNG_SIGNATURE)) {
    return isPngIhdr(buf) && !isAnimatedPng(buf) ? 'image/png' : null;
  }
  if (startsWithAscii(buf, 0, 'GIF')) {
    return 'image/gif';
  }
  if (startsWithAscii(buf, 0, 'RIFF') && startsWithAscii(buf, 8, 'WEBP')) {
    return 'image/webp';
  }
  if (startsWithAscii(buf, 0, 'BM') && isBmpHeader(buf)) {
    return 'image/bmp';
  }
  return null;
}

async function detectImageMimeTypeFromFile(absolutePath: string): Promise<string | null> {
  let fh: FileHandle | undefined;
  try {
    fh = await open(absolutePath, 'r');
    const buf = Buffer.alloc(IMAGE_SNIFF_BYTES);
    const { bytesRead } = await fh.read(buf, 0, IMAGE_SNIFF_BYTES, 0);
    return detectImageMimeTypeFromBuffer(buf.subarray(0, bytesRead));
  } catch {
    return null;
  } finally {
    if (fh) await fh.close();
  }
}

async function acquireGuard(
  path: string,
  opts: GuardOptions,
  signal?: AbortSignal,
  label?: string,
): Promise<Lease> {
  const acquireOpts: AcquireOptions = {
    timeoutMs: opts.timeoutMs ?? 5000,
    staleMs: opts.staleMs ?? 30_000,
    heartbeatMs: opts.heartbeatMs ?? 0,
    ...(opts.lockRoot !== undefined ? { lockRoot: opts.lockRoot } : {}),
    ...(signal !== undefined ? { signal } : {}),
    ...(label !== undefined ? { label } : {}),
  };
  return acquire(path, acquireOpts);
}

/**
 * Install the guarded `read` / `edit` / `write` tool overrides against a Pi
 * `ExtensionAPI` instance. Preserves each built-in tool's schema, renderers,
 * and prompt metadata by spreading `create*ToolDefinition`, replacing only
 * the `execute` function (edit) or plugging into `operations` (read/write).
 *
 * Exported separately from the default extension entrypoint so consumers can
 * embed the guard in their own extension composition.
 */
export function installGuards(pi: ExtensionAPI, cwd: string, options: GuardOptions = {}): void {
  const snapshots = new SnapshotStore();
  const opts: GuardOptions = { strictWrite: true, ...options };

  // -----------------------------
  // READ
  // -----------------------------
  //
  // We wrap `operations.readFile` so the built-in gets the exact buffer we
  // fingerprint. We also provide `detectImageMimeType` so image handling is
  // preserved (JPEG/PNG/GIF/WEBP/BMP magic-byte detection). Without this
  // override the built-in would decode images as text.
  //
  // The snapshot keyed by canonical path is a per-instance in-memory store;
  // not persisted across process restarts.

  const readDef = createReadToolDefinition(cwd, {
    operations: {
      readFile: async (absPath) => {
        const { readFile } = await import('node:fs/promises');
        const buf = await readFile(absPath);
        try {
          const canon = await canonicalize(absPath);
          snapshots.record(canon, fingerprintBuffer(buf));
        } catch {
          /* canonicalization failure is non-fatal; skip snapshot */
        }
        return buf;
      },
      access: async (absPath) => {
        const { access } = await import('node:fs/promises');
        const { constants } = await import('node:fs');
        await access(absPath, constants.R_OK);
      },
      detectImageMimeType: detectImageMimeTypeFromFile,
    },
  });

  pi.registerTool({
    ...readDef,
    name: 'read',
  });

  // -----------------------------
  // EDIT
  // -----------------------------
  //
  // The built-in edit reads the file, applies edits, and writes. We hook
  // both ends of that pipeline through `operations`:
  //   - `readFile` captures the source buffer for staleness comparison,
  //     keyed by canonical path INSIDE THIS EXECUTION (so parallel edits do
  //     not cross-contaminate).
  //   - `writeFile` acquires the lock, re-fingerprints current disk content,
  //     rejects if stale, otherwise commits and releases.
  //
  // The absPath passed to writeFile has already been through Pi's
  // `resolveToCwd` (tilde, file://, unicode spaces normalized). We
  // canonicalize it once more to derive the lock key.

  const editDef = createEditToolDefinition(cwd, {
    // Handled per-call inside execute below.
  });

  pi.registerTool({
    ...editDef,
    name: 'edit',
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const perCall = {
        capturedFingerprint: undefined as string | undefined,
        lease: undefined as Lease | undefined,
      };

      const inner = createEditToolDefinition(cwd, {
        operations: {
          readFile: async (absPath) => {
            const { readFile } = await import('node:fs/promises');
            const buf = await readFile(absPath);
            perCall.capturedFingerprint = fingerprintBuffer(buf);
            return buf;
          },
          writeFile: async (absPath, content) => {
            // The built-in has decided to commit. Acquire the cross-process
            // lock keyed on the *actual* resolved absolute path, re-verify
            // disk state under the lock, and only then write.
            const lease = await acquireGuard(absPath, opts, signal, `edit ${absPath}`);
            perCall.lease = lease;
            try {
              const nowFp = await fingerprintPath(absPath);
              if (
                perCall.capturedFingerprint !== undefined &&
                nowFp !== perCall.capturedFingerprint
              ) {
                throw new StaleEditError(
                  `File ${absPath} changed on disk between read and write (stale). Re-read and retry.`,
                );
              }
              const { writeFile } = await import('node:fs/promises');
              await writeFile(absPath, content, 'utf-8');
              // Refresh snapshot to the exact bytes written.
              const newFp = fingerprintBuffer(Buffer.from(content, 'utf-8'));
              try {
                const canon = await canonicalize(absPath);
                snapshots.record(canon, newFp);
              } catch {
                /* ignore */
              }
            } finally {
              await lease.release({ strict: false });
              perCall.lease = undefined;
            }
          },
          access: async (absPath) => {
            const { access } = await import('node:fs/promises');
            const { constants } = await import('node:fs');
            await access(absPath, constants.R_OK | constants.W_OK);
          },
        },
      });

      try {
        return await inner.execute(toolCallId, params, signal, onUpdate, ctx);
      } finally {
        if (perCall.lease && !perCall.lease.released) {
          await perCall.lease.release({ strict: false });
        }
      }
    },
  });

  // -----------------------------
  // WRITE
  // -----------------------------
  //
  // We construct a per-call write tool via `createWriteToolDefinition` with
  // custom `operations.writeFile`. The `absolutePath` passed to that hook is
  // the built-in's `resolveToCwd(path, cwd)` result — the *exact* path the
  // write is targeting. All guard state (lock, fingerprint, snapshot key)
  // is derived from that resolved path, eliminating any path-resolution
  // drift between the outer guard and the actual write.
  //
  // Two shapes:
  //   1. Target file does not exist: creation is allowed under the lock.
  //   2. Target file exists: `strictWrite` (default) requires the extension
  //      instance to hold a snapshot fingerprint of the exact canonical path
  //      from a prior read, and the current on-disk content must still match
  //      it. Otherwise reject with an explicit error.
  //
  // Rationale: this is the difference between "I'm creating a new file" and
  // "I'm blowing away someone else's work." The LLM must have observed the
  // existing content before it may overwrite it.

  pi.registerTool({
    ...createWriteToolDefinition(cwd),
    name: 'write',
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const perCall = {
        lease: undefined as Lease | undefined,
      };

      const inner = createWriteToolDefinition(cwd, {
        operations: {
          mkdir: async (dir) => {
            const { mkdir } = await import('node:fs/promises');
            await mkdir(dir, { recursive: true });
          },
          writeFile: async (absPath, content) => {
            const lease = await acquireGuard(absPath, opts, signal, `write ${absPath}`);
            perCall.lease = lease;
            try {
              const currentFp = await fingerprintPath(absPath);
              const exists = !isNonexistentFingerprint(currentFp);

              if (exists) {
                const canon = await canonicalize(absPath);
                const snap = snapshots.get(canon);

                if (opts.strictWrite && snap === undefined) {
                  throw new BlindWriteError(
                    `Refusing to overwrite existing file ${absPath}: no prior read snapshot in this extension instance. Read the file first, then retry.`,
                  );
                }
                if (opts.strictWrite && snap !== undefined && snap !== currentFp) {
                  throw new StaleWriteError(
                    `Refusing to overwrite ${absPath}: current on-disk content differs from the snapshot captured by a prior read (stale). Re-read and retry.`,
                  );
                }
              }

              const { writeFile } = await import('node:fs/promises');
              await writeFile(absPath, content, 'utf-8');
              try {
                const canon = await canonicalize(absPath);
                snapshots.record(canon, fingerprintBuffer(Buffer.from(content, 'utf-8')));
              } catch {
                /* ignore */
              }
            } finally {
              await lease.release({ strict: false });
              perCall.lease = undefined;
            }
          },
        },
      });

      try {
        return await inner.execute(toolCallId, params, signal, onUpdate, ctx);
      } finally {
        if (perCall.lease && !perCall.lease.released) {
          await perCall.lease.release({ strict: false });
        }
      }
    },
  });
}

/**
 * Error thrown by the edit override when the source buffer was overwritten on
 * disk between the read and the write. The LLM is expected to re-read.
 */
export class StaleEditError extends Error {
  override name = 'StaleEditError';
}

/** Error thrown by the write override when overwriting stale content. */
export class StaleWriteError extends Error {
  override name = 'StaleWriteError';
}

/**
 * Error thrown by the write override in strict mode when the LLM tries to
 * blind-overwrite an existing file without a prior read snapshot.
 */
export class BlindWriteError extends Error {
  override name = 'BlindWriteError';
}

/**
 * Default extension entrypoint. Pi loads this via `pi.registerTool(...)`,
 * spreading each built-in tool definition and replacing only `execute`.
 *
 * Reads `MUTEX_PI_STRICT_WRITE` from the environment (`"0"` disables strict
 * write, default is strict) and `MUTEX_PI_TIMEOUT_MS` for the acquisition
 * budget (default 5000).
 */
export default function extension(pi: ExtensionAPI): void {
  pi.on('session_start', (_event, ctx) => {
    const strictWrite = process.env.MUTEX_PI_STRICT_WRITE !== '0';
    const timeoutRaw = process.env.MUTEX_PI_TIMEOUT_MS;
    const timeoutMs = timeoutRaw ? Number(timeoutRaw) : 5000;
    installGuards(pi, ctx.cwd, {
      strictWrite,
      timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : 5000,
    });
  });
}
