/**
 * mutex-pi: cross-process file lock + optimistic stale-read guard for Pi's
 * built-in `read`, `edit`, and `write` tools.
 *
 * ## Invariants
 *
 * 1. Planning and reads take no locks. Reads *record* a SHA-256 fingerprint of
 *    the exact Buffer the built-in read tool observed for this exact path.
 *    Image reads preserve built-in image handling (we hash the raw image
 *    bytes; the built-in still returns a `type: "image"` content part).
 *
 * 2. `edit` captures the exact source buffer *inside* its own execution frame,
 *    then at write time it acquires a cross-process lock on the canonical
 *    path, re-fingerprints current disk content, and only writes if the
 *    current fingerprint matches the fingerprint of the buffer the edit was
 *    computed against. If they differ the edit is rejected with a stale-read
 *    error and the LLM is instructed to re-read.
 *
 * 3. `write` acquires the same cross-process lock and enforces a strict rule:
 *    - if the file does not exist, create is allowed;
 *    - if the file exists, the extension instance must have a snapshot
 *      fingerprint from a prior `read` of that exact canonical path, and the
 *      current on-disk fingerprint must still match it.
 *    Otherwise the write is rejected. This turns blind existing-file writes
 *    into an explicit error rather than a silent overwrite.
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
 *   `mkdir` semantics are not guaranteed, and PID liveness refers to the wrong
 *   host.
 * - This is not a distributed lock. Do not use it across machines.
 */

import { isAbsolute, resolve } from 'node:path';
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
 * sensible default. Exposed to callers that want to tune the timeout budget or
 * disable strict write.
 */
export interface GuardOptions {
  /** Lock acquisition budget. Default 5000ms. */
  timeoutMs?: number;
  /** Stale-heartbeat reclaim threshold. Default 30000ms. */
  staleMs?: number;
  /** Auto-heartbeat interval while holding the lock. Default 0 (off). */
  heartbeatMs?: number;
  /**
   * If false, `write` allows overwriting an existing file even without a
   * prior read snapshot. Default true (recommended).
   */
  strictWrite?: boolean;
  /** Optional override for the lock root. Default os.tmpdir()/mutex-pi-locks. */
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

function resolveAbsolute(cwd: string, path: string): string {
  // Some models prefix `@` on file paths. Mirror built-in behavior.
  const cleaned = path.startsWith('@') ? path.slice(1) : path;
  return isAbsolute(cleaned) ? cleaned : resolve(cwd, cleaned);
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
 * the `execute` function.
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
  // fingerprint. This preserves image handling (the built-in still detects
  // MIME type via ops.detectImageMimeType, calls readFile once, and returns
  // an image content part). We fingerprint the same bytes it reads.
  //
  // The captured buffer keyed by the canonical path is a per-instance
  // in-memory snapshot; it is *not* persisted across process restarts.

  const readDef = createReadToolDefinition(cwd, {
    operations: {
      readFile: async (absPath) => {
        // Fall through to a plain fs read; we cannot import fs static because
        // we need to preserve the exact bytes the tool sees.
        const { readFile } = await import('node:fs/promises');
        const buf = await readFile(absPath);
        // Fingerprint the exact bytes the built-in received.
        try {
          const canon = await canonicalize(absPath);
          snapshots.record(canon, fingerprintBuffer(buf));
        } catch {
          // Canonicalization failure is non-fatal; skip snapshot.
        }
        return buf;
      },
      access: async (absPath) => {
        const { access, constants } = await import('node:fs/promises').then(async (m) => ({
          access: m.access,
          constants: (await import('node:fs')).constants,
        }));
        await access(absPath, constants.R_OK);
      },
      // detectImageMimeType left undefined => built-in default retained.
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
  // The built-in edit reads the file, applies edits, and writes. We hook both
  // ends of that pipeline through `operations`:
  //   - `readFile` captures the source buffer for staleness comparison, keyed
  //     by canonical path INSIDE THIS EXECUTION (so parallel edits do not
  //     cross-contaminate).
  //   - `writeFile` acquires the lock, re-fingerprints current disk content,
  //     rejects if stale, otherwise commits and releases.
  //
  // We do not acquire the lock in preflight (`tool_call`) because sibling
  // tool_call preflight is sequential in parallel-tool mode and would
  // deadlock siblings.

  const editDef = createEditToolDefinition(cwd, {
    // We do not pass custom operations here; instead we replace `execute`
    // entirely, delegating to a per-call inner tool that has scoped hooks.
  });

  pi.registerTool({
    ...editDef,
    name: 'edit',
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const perCall = {
        capturedBuffer: undefined as Buffer | undefined,
        capturedPath: undefined as string | undefined,
        capturedFingerprint: undefined as string | undefined,
        lease: undefined as Lease | undefined,
        rejectedReason: undefined as string | undefined,
      };

      const inner = createEditToolDefinition(cwd, {
        operations: {
          readFile: async (absPath) => {
            const { readFile } = await import('node:fs/promises');
            const buf = await readFile(absPath);
            perCall.capturedBuffer = buf;
            perCall.capturedPath = absPath;
            perCall.capturedFingerprint = fingerprintBuffer(buf);
            return buf;
          },
          writeFile: async (absPath, content) => {
            // At this exact point the built-in has decided to commit. We
            // acquire the cross-process lock, verify current disk still
            // matches what we planned against, and only then write.
            const lease = await acquireGuard(absPath, opts, signal, `edit ${absPath}`);
            perCall.lease = lease;
            try {
              const nowFp = await fingerprintPath(absPath);
              if (
                perCall.capturedFingerprint !== undefined &&
                nowFp !== perCall.capturedFingerprint
              ) {
                perCall.rejectedReason = `File ${absPath} changed on disk between read and write (stale). Re-read and retry.`;
                throw new StaleEditError(perCall.rejectedReason);
              }
              const { writeFile } = await import('node:fs/promises');
              await writeFile(absPath, content, 'utf-8');
              // Refresh our snapshot to the freshly written content.
              const newFp = fingerprintBuffer(Buffer.from(content, 'utf-8'));
              try {
                const canon = await canonicalize(absPath);
                snapshots.record(canon, newFp);
              } catch {
                /* ignore */
              }
            } finally {
              // Release inside the write hook so the built-in's own file
              // mutation queue is not held any longer than necessary.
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
      } catch (err) {
        if (err instanceof StaleEditError) {
          throw err;
        }
        throw err;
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
  // Two shapes:
  //   1. Target file does not exist: create is allowed under the lock.
  //   2. Target file exists: `strictWrite` (default) requires that the
  //      extension instance holds a snapshot fingerprint of the exact path
  //      from a prior read, and that the current on-disk content still
  //      matches it. Otherwise reject and require an explicit `read` first.
  //
  // Rationale: this is the difference between "I'm creating a new file" and
  // "I'm blowing away someone else's work." The LLM must have observed the
  // existing content before it may overwrite it.

  const writeDef = createWriteToolDefinition(cwd);

  pi.registerTool({
    ...writeDef,
    name: 'write',
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const absPath = resolveAbsolute(cwd, params.path);
      const lease = await acquireGuard(absPath, opts, signal, `write ${absPath}`);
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

        // Do the actual write via the built-in tool (custom operations would
        // re-enter the queue). We call the built-in write execute here with
        // custom operations so mkdir handling and rendering are preserved.
        const inner = createWriteToolDefinition(cwd, {
          operations: {
            writeFile: async (path, content) => {
              const { writeFile } = await import('node:fs/promises');
              await writeFile(path, content, 'utf-8');
              // Update the snapshot to what we just wrote.
              try {
                const canon = await canonicalize(path);
                snapshots.record(canon, fingerprintBuffer(Buffer.from(content, 'utf-8')));
              } catch {
                /* ignore */
              }
            },
            mkdir: async (dir) => {
              const { mkdir } = await import('node:fs/promises');
              await mkdir(dir, { recursive: true });
            },
          },
        });
        return await inner.execute(toolCallId, params, signal, onUpdate, ctx);
      } finally {
        await lease.release({ strict: false });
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
 * write, default is strict).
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
