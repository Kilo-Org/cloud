import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';

import {
  CONFIG_ARCHIVE_FILE_NAME,
  configImportArchiveFromText,
  configImportArchiveFromTextAsync,
  MAX_CONFIG_IMPORT_TEXT_LENGTH,
} from '@/lib/config-import-archive';

/** Decode the base64 transport body and read the archive's members. */
function readArchive(archive: string): Record<string, string> {
  const bytes = Uint8Array.from(atob(archive), character => character.codePointAt(0) ?? 0);
  const entries = unzipSync(bytes);
  return Object.fromEntries(Object.entries(entries).map(([path, data]) => [path, strFromU8(data)]));
}

/** Read the members of a packaged archive result, failing on a refusal. */
function readPackagedMembers(
  result: ReturnType<typeof configImportArchiveFromText>
): Record<string, string> {
  if (!result.ok) {
    throw new Error(`expected a packaged archive, got ${result.error}`);
  }
  return readArchive(result.archive);
}

describe('configImportArchiveFromText', () => {
  it('refuses blank input', () => {
    expect(configImportArchiveFromText('   ')).toEqual({ ok: false, error: 'empty' });
  });

  it('packages the pasted config as the archive root config file', () => {
    const result = configImportArchiveFromText('{"agent":{"review":{}}}\n');
    if (!result.ok) {
      throw new Error('expected a packaged archive');
    }
    expect(readArchive(result.archive)).toEqual({
      [CONFIG_ARCHIVE_FILE_NAME]: '{"agent":{"review":{}}}',
    });
  });

  it('keeps non-ASCII content intact', () => {
    const result = configImportArchiveFromText('{"instructions":["rules/café.md"]}');
    if (!result.ok) {
      throw new Error('expected a packaged archive');
    }
    expect(readArchive(result.archive)[CONFIG_ARCHIVE_FILE_NAME]).toBe(
      '{"instructions":["rules/café.md"]}'
    );
  });

  it('refuses text over the paste budget', () => {
    const oversized = 'x'.repeat(MAX_CONFIG_IMPORT_TEXT_LENGTH + 1);
    expect(configImportArchiveFromText(oversized)).toEqual({ ok: false, error: 'too-large' });
  });
});

describe('configImportArchiveFromTextAsync', () => {
  it('produces the same archive as the synchronous packager', async () => {
    const text = '{"agent":{"review":{}}}\n';
    const result = await configImportArchiveFromTextAsync(text);
    // Compare decoded members, not base64 strings: each ZIP entry records the
    // current time with DOS resolution, so two builds can carry different mtimes.
    expect(readPackagedMembers(result)).toEqual(
      readPackagedMembers(configImportArchiveFromText(text))
    );
  });

  it('refuses blank and oversized input', async () => {
    await expect(configImportArchiveFromTextAsync('   ')).resolves.toEqual({
      ok: false,
      error: 'empty',
    });
    const oversized = 'x'.repeat(MAX_CONFIG_IMPORT_TEXT_LENGTH + 1);
    await expect(configImportArchiveFromTextAsync(oversized)).resolves.toEqual({
      ok: false,
      error: 'too-large',
    });
  });

  it('yields a macrotask before packaging', async () => {
    vi.useFakeTimers();
    try {
      let settled = false;
      const pending = configImportArchiveFromTextAsync('{"agent":{}}');
      // eslint-disable-next-line promise/prefer-await-to-then, promise/always-return
      void pending.then(() => {
        settled = true;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(settled).toBe(false);

      await vi.runAllTimersAsync();
      const result = await pending;
      expect(readPackagedMembers(result)).toEqual(
        readPackagedMembers(configImportArchiveFromText('{"agent":{}}'))
      );
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
