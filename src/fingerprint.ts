/**
 * SHA-256 fingerprints of file contents. We hash the raw byte buffer, never
 * the decoded string, so that BOMs, line endings, and trailing bytes are
 * distinguishable. This is the primitive the stale-read guard uses to
 * decide "was this file replaced under us since we last observed it?"
 */

import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';

const NONEXISTENT = 'nonexistent:';

/** Hash any Buffer or string into a hex SHA-256. */
export function fingerprintBuffer(input: Buffer | string): string {
  const h = createHash('sha256');
  if (typeof input === 'string') {
    h.update(input, 'utf8');
  } else {
    h.update(input);
  }
  return h.digest('hex');
}

/**
 * Fingerprint of the current contents at `absolutePath`. Returns a stable
 * synthetic value (starting with `nonexistent:`) when the file is missing so
 * that callers can distinguish "matched no file" from "matched empty file".
 */
export async function fingerprintPath(absolutePath: string): Promise<string> {
  try {
    // stat first so we can short-circuit directories/sockets/etc.
    const s = await stat(absolutePath);
    if (!s.isFile()) {
      return `${NONEXISTENT}not-a-file`;
    }
    const buf = await readFile(absolutePath);
    return fingerprintBuffer(buf);
  } catch (err: any) {
    if (err?.code === 'ENOENT') return NONEXISTENT;
    throw err;
  }
}

export function isNonexistentFingerprint(fp: string): boolean {
  return fp.startsWith(NONEXISTENT);
}
