/**
 * Regression tests for the write-guard path-resolution bypass documented in
 * the pre-release review. All of these paths must, after normalization,
 * refer to the same underlying file as their absolute form. If the guard
 * ever locks/fingerprints the wrong path, blind existing-file overwrites
 * silently succeed and the test file below is clobbered.
 *
 * These tests deliberately touch $HOME (with a random suffix so parallel
 * runs never collide) and always clean up.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { installGuards } from '../src/extension.ts';

interface RegisteredTool {
  name: string;
  execute: (
    id: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<unknown>;
}

class FakePi {
  tools = new Map<string, RegisteredTool>();
  registerTool(def: RegisteredTool): void {
    this.tools.set(def.name, def);
  }
  on(): void {
    /* noop */
  }
}

function ctxFor(cwd: string): unknown {
  return { cwd, model: { input: ['text'] as const } };
}

let workDir: string;
let lockRoot: string;
let pi: FakePi;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'mutex-pi-path-'));
  lockRoot = join(workDir, 'locks');
  pi = new FakePi();
  installGuards(pi as never, workDir, { lockRoot, timeoutMs: 3000 });
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

async function invoke(name: string, params: unknown): Promise<unknown> {
  const tool = pi.tools.get(name);
  if (!tool) throw new Error(`tool ${name} not registered`);
  return tool.execute(`id-${name}-${Date.now()}`, params, undefined, undefined, ctxFor(workDir));
}

describe('tilde ~/ paths do not bypass the write guard', () => {
  test('blind overwrite through ~/ is rejected and preserves the file', async () => {
    const nameSuffix = randomBytes(6).toString('hex');
    const relative = `.mutex-pi-guard-tilde-${nameSuffix}.txt`;
    const abs = join(homedir(), relative);
    await writeFile(abs, 'preexisting\n');
    try {
      // Blind write with a tilde path must be rejected: existing file, no
      // prior read snapshot.
      await expect(
        invoke('write', { path: `~/${relative}`, content: 'CLOBBER\n' }),
      ).rejects.toThrow(/no prior read snapshot/i);
      // File must be unchanged on disk.
      const content = await readFile(abs, 'utf8');
      expect(content).toBe('preexisting\n');
    } finally {
      await unlink(abs).catch(() => {});
    }
  });

  test('read followed by write through ~/ commits under the same canonical key', async () => {
    const nameSuffix = randomBytes(6).toString('hex');
    const relative = `.mutex-pi-guard-tilde-roundtrip-${nameSuffix}.txt`;
    const abs = join(homedir(), relative);
    await writeFile(abs, 'v1\n');
    try {
      await invoke('read', { path: `~/${relative}` });
      const result = (await invoke('write', {
        path: `~/${relative}`,
        content: 'v2\n',
      })) as { isError?: boolean };
      expect(result.isError).toBeFalsy();
      expect(await readFile(abs, 'utf8')).toBe('v2\n');
    } finally {
      await unlink(abs).catch(() => {});
    }
  });
});

describe('file:// URLs do not bypass the write guard', () => {
  test('blind overwrite through file:// URL is rejected', async () => {
    const abs = join(workDir, 'fileurl.txt');
    await writeFile(abs, 'preexisting\n');
    const fileUrl = pathToFileURL(abs).href;
    await expect(invoke('write', { path: fileUrl, content: 'CLOBBER\n' })).rejects.toThrow(
      /no prior read snapshot/i,
    );
    expect(await readFile(abs, 'utf8')).toBe('preexisting\n');
  });

  test('read via absolute + write via file:// share the same canonical key', async () => {
    const abs = join(workDir, 'roundtrip.txt');
    await writeFile(abs, 'v1\n');
    // Read via file:// URL...
    await invoke('read', { path: pathToFileURL(abs).href });
    // ...then write via file:// URL should succeed under the same snapshot.
    const result = (await invoke('write', {
      path: pathToFileURL(abs).href,
      content: 'v2\n',
    })) as { isError?: boolean };
    expect(result.isError).toBeFalsy();
    expect(await readFile(abs, 'utf8')).toBe('v2\n');
  });
});
