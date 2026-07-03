/**
 * Verifies that the read override preserves image handling. Pi's built-in
 * read tool relies on `operations.detectImageMimeType` to decide whether a
 * file is an image and, if so, returns a `type: "image"` content part.
 *
 * If the override forgets to plug detectImageMimeType, images are decoded as
 * UTF-8 text, corrupting the output. These tests use a tiny valid PNG and
 * assert that the result contains a `type: 'image'` part with mimeType
 * `image/png`, and no bogus text decode.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { detectImageMimeTypeFromBuffer, installGuards } from '../src/extension.ts';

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

// Valid 32x32 solid-red PNG generated from raw scanlines with proper CRCs.
// It is small enough to avoid resizing, so Pi must return an actual image part.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKElEQVR4nO3NsQ0AAAzCMP5/un0CNkuZ41wybXsHAAAAAAAAAAAAxR4yw/wuPL6QkAAAAABJRU5ErkJggg==',
  'base64',
);

// Minimal 1x1 GIF87a image (35 bytes).
const TINY_GIF = Buffer.from(
  '47494638376101000100800000ffffff00000021f90401000000002c000000000100010' + '00002024401003b',
  'hex',
);

let workDir: string;
let lockRoot: string;
let pi: FakePi;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'mutex-pi-img-'));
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
  return tool.execute(`id-${name}-${Date.now()}`, params, undefined, undefined, {
    cwd: workDir,
    model: { input: ['text', 'image'] as const },
  } as unknown);
}

describe('detectImageMimeTypeFromBuffer', () => {
  test('recognizes PNG', () => {
    expect(detectImageMimeTypeFromBuffer(TINY_PNG)).toBe('image/png');
  });
  test('recognizes GIF', () => {
    expect(detectImageMimeTypeFromBuffer(TINY_GIF)).toBe('image/gif');
  });
  test('recognizes JPEG', () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    expect(detectImageMimeTypeFromBuffer(jpeg)).toBe('image/jpeg');
  });
  test('rejects text', () => {
    expect(detectImageMimeTypeFromBuffer(Buffer.from('hello world', 'utf8'))).toBeNull();
  });
});

describe('read override preserves image handling', () => {
  test('PNG is detected as an image (not text-decoded)', async () => {
    const p = join(workDir, 'tiny.png');
    await writeFile(p, TINY_PNG);
    const result = (await invoke('read', { path: 'tiny.png' })) as {
      content?: Array<{ type: string; mimeType?: string; data?: unknown; text?: string }>;
    };
    expect(Array.isArray(result.content)).toBe(true);
    const textPart = result.content?.find((c) => c.type === 'text');
    expect(textPart).toBeDefined();
    expect(textPart?.text ?? '').toMatch(/^Read image file \[image\/png\]/);
    expect(textPart?.text ?? '').not.toContain('IHDR');

    // Do not accept Pi's graceful "image omitted" fallback here: the shipped
    // override claims to preserve actual image attachments, so prove it.
    const imagePart = result.content?.find((c) => c.type === 'image');
    expect(imagePart).toBeDefined();
    expect(imagePart?.mimeType).toBe('image/png');
    expect(typeof imagePart?.data).toBe('string');
  });

  test('GIF is detected as an image (not text-decoded)', async () => {
    const p = join(workDir, 'tiny.gif');
    await writeFile(p, TINY_GIF);
    const result = (await invoke('read', { path: 'tiny.gif' })) as {
      content?: Array<{ type: string; mimeType?: string; text?: string }>;
    };
    const textPart = result.content?.find((c) => c.type === 'text');
    expect(textPart).toBeDefined();
    expect(textPart?.text ?? '').toMatch(/^Read image file \[image\/gif\]/);
    expect(textPart?.text ?? '').not.toContain('GIF87a');
  });

  test('plain text file is not misdetected as an image', async () => {
    const p = join(workDir, 'hello.txt');
    await writeFile(p, 'hello world\n');
    const result = (await invoke('read', { path: 'hello.txt' })) as {
      content?: Array<{ type: string; text?: string }>;
    };
    const textPart = result.content?.find((c) => c.type === 'text');
    expect(textPart?.text ?? '').toContain('hello world');
    expect(textPart?.text ?? '').not.toMatch(/^Read image file/);
  });
});
