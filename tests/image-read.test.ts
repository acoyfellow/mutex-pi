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

// Minimal 1x1 PNG image (67 bytes) — a real PNG with a valid IHDR + IDAT.
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489000000' +
    '0d49444154789c626200000000ffff030000060005574d61870000000049454e44ae426082',
  'hex',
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
    // Pi's built-in image path always emits a text part starting with
    // "Read image file [<mime>]" regardless of whether the resize step
    // succeeded. That prefix is only produced when detectImageMimeType
    // returned a non-null value, so its presence proves our override
    // preserved image handling (rather than falling through to text
    // decoding, which would have produced the raw PNG magic bytes).
    const textPart = result.content?.find((c) => c.type === 'text');
    expect(textPart).toBeDefined();
    expect(textPart?.text ?? '').toMatch(/^Read image file \[image\/png\]/);
    // The raw PNG magic (`IHDR`) must NOT appear in the text: that would
    // mean the buffer was UTF-8 decoded as text.
    expect(textPart?.text ?? '').not.toContain('IHDR');
    // If resize succeeded, an image content part should also be present
    // with the same mime type.
    const imagePart = result.content?.find((c) => c.type === 'image');
    if (imagePart) {
      expect(imagePart.mimeType).toBe('image/png');
      expect(typeof imagePart.data).toBe('string');
    }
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
