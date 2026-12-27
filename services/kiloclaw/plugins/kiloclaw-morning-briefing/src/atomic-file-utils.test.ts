import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeFileAtomic, writeJsonFile } from './atomic-file-utils';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'atomic-file-utils-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe('writeJsonFile', () => {
  it('never exposes a partial or truncated file while writers overlap with a reader', async () => {
    const dir = await makeTempDir();
    const target = path.join(dir, 'status.json');
    const payloadSize = 400_000;
    const writerCount = 16;
    const values = Array.from({ length: writerCount }, (_, index) => ({
      writer: index,
      payload: String.fromCharCode(97 + (index % 26)).repeat(payloadSize),
    }));

    await writeJsonFile(target, values[0]);

    let writersDone = false;
    let successfulReads = 0;
    const badReads: string[] = [];

    const reader = (async () => {
      while (!writersDone) {
        let raw: string;
        try {
          raw = await fs.readFile(target, 'utf8');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw error;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch (error) {
          badReads.push(
            `unparseable (${raw.length} bytes): ${error instanceof Error ? error.message : String(error)}`
          );
          continue;
        }
        const entry = parsed as { writer?: unknown; payload?: unknown };
        const expected = typeof entry.writer === 'number' ? values[entry.writer] : undefined;
        if (!expected || entry.payload !== expected.payload) {
          badReads.push(`unexpected value from writer ${String(entry.writer)}`);
          continue;
        }
        successfulReads += 1;
      }
    })();

    try {
      await Promise.all(values.slice(1).map(value => writeJsonFile(target, value)));
    } finally {
      writersDone = true;
      await reader;
    }

    expect(badReads).toEqual([]);
    expect(successfulReads).toBeGreaterThan(0);
    expect(await fs.readdir(dir)).toEqual(['status.json']);
  });

  it('leaves no temporary file when a write fails', async () => {
    const dir = await makeTempDir();
    const target = path.join(dir, 'config.json');
    await writeJsonFile(target, { enabled: true });

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await expect(writeJsonFile(target, circular)).rejects.toThrow(TypeError);
    await expect(
      writeJsonFile(path.join(dir, 'missing', 'config.json'), { enabled: true })
    ).rejects.toThrow();
    await expect(writeJsonFile(target, undefined)).rejects.toThrow(TypeError);

    expect(await fs.readdir(dir)).toEqual(['config.json']);
    expect(await fs.readFile(target, 'utf8')).toBe(JSON.stringify({ enabled: true }, null, 2));
  });
});

describe('writeFileAtomic', () => {
  it('writes exact text and leaves only the target file', async () => {
    const dir = await makeTempDir();
    const target = path.join(dir, '2026-12-27.md');

    await writeFileAtomic(target, '# Briefing\n');
    await writeFileAtomic(target, '# Updated briefing\n');

    expect(await fs.readFile(target, 'utf8')).toBe('# Updated briefing\n');
    expect(await fs.readdir(dir)).toEqual(['2026-12-27.md']);
  });
});
