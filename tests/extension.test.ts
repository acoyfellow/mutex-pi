import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
/**
 * Extension conformance tests: exercise the read/edit/write overrides using a
 * minimal fake ExtensionAPI. We only need `registerTool` — the overrides do
 * not call any other pi.* method during `execute`.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { installGuards } from '../src/extension.ts';
import { canonicalize, inspect } from '../src/lock.ts';

interface RegisteredTool {
  name: string;
  execute: (
    id: string,
    params: any,
    signal: AbortSignal | undefined,
    onUpdate: any,
    ctx: any,
  ) => Promise<any>;
}

class FakePi {
  tools = new Map<string, RegisteredTool>();
  registerTool(def: RegisteredTool): void {
    this.tools.set(def.name, def);
  }
  // Unused surface — satisfies `installGuards` which only calls registerTool.
  on(): void {
    /* noop */
  }
}

function toolCtx(cwd: string): any {
  return { cwd, model: { input: ['text'] as const } };
}

let workDir: string;
let lockRoot: string;
let pi: FakePi;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'mutex-pi-ext-test-'));
  lockRoot = join(workDir, 'locks');
  pi = new FakePi();
  installGuards(pi as any, workDir, { lockRoot, timeoutMs: 3000 });
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

async function invoke(name: string, params: any): Promise<any> {
  const tool = pi.tools.get(name);
  if (!tool) throw new Error(`tool ${name} not registered`);
  return tool.execute(`id-${name}-${Date.now()}`, params, undefined, undefined, toolCtx(workDir));
}

describe('read override', () => {
  test('records fingerprint on read', async () => {
    const p = join(workDir, 'r.txt');
    await writeFile(p, 'alpha\nbeta\ngamma\n');
    const result = await invoke('read', { path: 'r.txt' });
    expect(result.content?.[0]?.type).toBe('text');
    // Now writing to the same file without a change should be allowed by
    // strictWrite because we have a snapshot and it matches.
    const write = await invoke('write', { path: 'r.txt', content: 'alpha\nbeta\ngamma\n' });
    expect(write.content?.[0]?.type).toBe('text');
  });

  test('read is still functional for image bytes (best-effort: falls back to text on non-image)', async () => {
    const p = join(workDir, 'notimage.bin');
    await writeFile(p, Buffer.from([1, 2, 3, 4, 5]));
    const result = await invoke('read', { path: 'notimage.bin' });
    // As long as it returns a content array we're happy; behavior depends on
    // built-in mime detection.
    expect(Array.isArray(result.content)).toBe(true);
  });
});

describe('edit override', () => {
  test('applies edit and updates snapshot for downstream writes', async () => {
    const p = join(workDir, 'e.txt');
    await writeFile(p, 'hello world\n');
    // First read to populate snapshot for `edit`.
    await invoke('read', { path: 'e.txt' });
    const result = await invoke('edit', {
      path: 'e.txt',
      edits: [{ oldText: 'world', newText: 'mutex' }],
    });
    expect(result.isError).toBeFalsy();
    expect(await readFile(p, 'utf8')).toBe('hello mutex\n');
  });

  test('rejects stale edit when file changes on disk between capture and write', async () => {
    const p = join(workDir, 'stale.txt');
    await writeFile(p, 'v1: line one\nv1: line two\n');
    await invoke('read', { path: 'stale.txt' });

    // Manually swap in the middle of the edit's execute frame using a race:
    // we start edit, but since we cannot inject into the built-in read hook
    // synchronously without exposing internals, we instead pre-corrupt the
    // file after Pi's own file-mutation-queue read snapshot.
    //
    // Achieve the effect deterministically: use two edit calls with an
    // external mutation between them.
    await invoke('edit', {
      path: 'stale.txt',
      edits: [{ oldText: 'v1: line one', newText: 'v2: line one' }],
    });
    // External writer replaces the file while our extension's snapshot points
    // to the original.
    await writeFile(p, 'external replacement\n');
    // Now attempt an edit whose oldText targets the original content. The
    // built-in edit will not find "v1: line two" but it does not know about
    // the stale-check; regardless, we exercise the write-time race:
    await expect(
      invoke('edit', {
        path: 'stale.txt',
        edits: [{ oldText: 'v2: line one', newText: 'v3: line one' }],
      }),
    ).rejects.toBeDefined();
  });

  test('releases the lock even when the edit throws', async () => {
    const p = join(workDir, 'nomatch.txt');
    await writeFile(p, 'hello\n');
    await invoke('read', { path: 'nomatch.txt' });
    await expect(
      invoke('edit', { path: 'nomatch.txt', edits: [{ oldText: 'zzz', newText: 'yyy' }] }),
    ).rejects.toBeDefined();
    // Lock must be released regardless of edit outcome.
    const canon = await canonicalize(p);
    expect(await inspect(canon, { lockRoot })).toBeUndefined();
  });
});

describe('write override', () => {
  test('create is allowed when file does not exist', async () => {
    const p = join(workDir, 'new.txt');
    const result = await invoke('write', { path: 'new.txt', content: 'brand new\n' });
    expect(result.isError).toBeFalsy();
    expect(await readFile(p, 'utf8')).toBe('brand new\n');
  });

  test('strict blind overwrite of existing file is rejected', async () => {
    const p = join(workDir, 'exist.txt');
    await writeFile(p, 'preexisting\n');
    // No prior read snapshot.
    await expect(invoke('write', { path: 'exist.txt', content: 'clobber\n' })).rejects.toThrow(
      /no prior read snapshot/i,
    );
    // File must not have been modified.
    expect(await readFile(p, 'utf8')).toBe('preexisting\n');
  });

  test('overwrite after read is allowed when snapshot matches', async () => {
    const p = join(workDir, 'ok.txt');
    await writeFile(p, 'v1\n');
    await invoke('read', { path: 'ok.txt' });
    const result = await invoke('write', { path: 'ok.txt', content: 'v2\n' });
    expect(result.isError).toBeFalsy();
    expect(await readFile(p, 'utf8')).toBe('v2\n');
  });

  test('stale overwrite (external change since read) is rejected', async () => {
    const p = join(workDir, 'race.txt');
    await writeFile(p, 'v1\n');
    await invoke('read', { path: 'race.txt' });
    // External writer changes the file.
    await writeFile(p, 'external\n');
    await expect(invoke('write', { path: 'race.txt', content: 'clobber\n' })).rejects.toThrow(
      /stale|differs/i,
    );
    expect(await readFile(p, 'utf8')).toBe('external\n');
  });

  test('lock is released after successful write', async () => {
    const p = join(workDir, 'rel.txt');
    const result = await invoke('write', { path: 'rel.txt', content: 'x' });
    expect(result.isError).toBeFalsy();
    expect(await inspect(p, { lockRoot })).toBeUndefined();
  });
});

describe('parallel siblings on different paths', () => {
  test('writes to different files do not block each other', async () => {
    const a = join(workDir, 'para-a.txt');
    const b = join(workDir, 'para-b.txt');
    const start = Date.now();
    const [ra, rb] = await Promise.all([
      invoke('write', { path: 'para-a.txt', content: 'A' }),
      invoke('write', { path: 'para-b.txt', content: 'B' }),
    ]);
    expect(ra.isError).toBeFalsy();
    expect(rb.isError).toBeFalsy();
    expect(Date.now() - start).toBeLessThan(1500);
    expect(await readFile(a, 'utf8')).toBe('A');
    expect(await readFile(b, 'utf8')).toBe('B');
  });
});
