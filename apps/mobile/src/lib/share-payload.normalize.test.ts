import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AGENT_ATTACHMENT_MAX_BYTES,
  AGENT_ATTACHMENT_MAX_FILES,
} from './agent-attachments/constants';
import { __setDeleteCachedFileForTests, normalizeShareIntent } from './share-payload';

vi.mock('expo-crypto', () => {
  let n = 0;
  return {
    randomUUID: () => {
      n += 1;
      return `id-${n}`;
    },
  };
});

const expoFileSystemMock = vi.hoisted(() => {
  const files = new Map<string, string>();
  /** Real sizes of shared sources, by path. */
  const sizes = new Map<string, number>();
  const File = vi.fn(function FileMock(_base: unknown, ...rest: unknown[]) {
    const uri =
      rest.length > 0 ? `${(_base as { uri: string }).uri}/${String(rest[0])}` : String(_base);
    return {
      uri,
      get size() {
        return sizes.get(uri) ?? null;
      },
      get exists() {
        return files.has(uri);
      },
      write(content: string) {
        files.set(uri, content);
      },
      textSync() {
        return files.get(uri) ?? '';
      },
      delete() {
        files.delete(uri);
      },
    };
  });
  return {
    sizes,
    File,
    Paths: { cache: { uri: 'file:///cache' } },
  };
});

vi.mock('expo-file-system', () => ({
  File: expoFileSystemMock.File,
  Paths: expoFileSystemMock.Paths,
}));

describe('normalizeShareIntent partial copy failures', () => {
  it('one-of-two copy failures keeps text and the successful file', async () => {
    const payload = await normalizeShareIntent(
      {
        text: 'keep me',
        webUrl: null,
        meta: null,
        files: [
          {
            fileName: 'ok.jpg',
            mimeType: 'image/jpeg',
            path: 'file:///share/ok.jpg',
            size: 1,
            width: null,
            height: null,
            duration: null,
          },
          {
            fileName: 'bad.jpg',
            mimeType: 'image/jpeg',
            path: 'file:///share/bad.jpg',
            size: 2,
            width: null,
            height: null,
            duration: null,
          },
        ],
      },
      async ({ from, fileName }) => {
        await Promise.resolve();
        if (from.includes('bad')) {
          throw new Error('copy failed');
        }
        return `file:///cache/copied-${fileName}`;
      }
    );

    expect(payload.text).toBe('keep me');
    expect(payload.files).toEqual([
      {
        name: 'ok.jpg',
        uri: 'file:///cache/copied-ok.jpg',
        mimeType: 'image/jpeg',
        size: 1,
      },
    ]);
    expect(payload.failedFiles).toEqual(['bad.jpg']);
  });

  it('all copy failures with text present return a text-only payload with failed names', async () => {
    const payload = await normalizeShareIntent(
      {
        text: 'text survives',
        webUrl: null,
        meta: null,
        files: [sharedFile('a.jpg', 1), sharedFile('b.jpg', 2)],
      },
      async () => {
        await Promise.resolve();
        throw new Error('copy failed');
      }
    );

    expect(payload).toEqual({
      text: 'text survives',
      files: [],
      failedFiles: ['a.jpg', 'b.jpg'],
    });
  });

  it('all copy failures without text resolve to a failed-files payload', async () => {
    const payload = await normalizeShareIntent(
      {
        text: null,
        webUrl: null,
        meta: null,
        files: [
          {
            fileName: 'a.jpg',
            mimeType: 'image/jpeg',
            path: 'file:///share/a.jpg',
            size: 1,
            width: null,
            height: null,
            duration: null,
          },
        ],
      },
      async () => {
        await Promise.resolve();
        throw new Error('copy failed');
      }
    );

    expect(payload).toEqual({ text: '', files: [], failedFiles: ['a.jpg'] });
  });

  it('an unnamed failed copy keeps the placeholder name the gate shows', async () => {
    const payload = await normalizeShareIntent(
      {
        text: '',
        webUrl: null,
        meta: null,
        files: [
          {
            fileName: '',
            mimeType: 'image/jpeg',
            path: 'file:///share/unnamed',
            size: null,
            width: null,
            height: null,
            duration: null,
          },
        ],
      },
      async () => {
        await Promise.resolve();
        throw new Error('copy failed');
      }
    );

    expect(payload).toEqual({ text: '', files: [], failedFiles: ['shared-file'] });
  });
});

function sharedFile(fileName: string, size: number | null) {
  return {
    fileName,
    mimeType: 'application/octet-stream',
    path: `file:///share/${fileName}`,
    size,
    width: null,
    height: null,
    duration: null,
  };
}

describe('normalizeShareIntent bounds', () => {
  const copied: string[] = [];
  const copyToCache = async ({ fileName }: { fileName: string }) => {
    await Promise.resolve();
    copied.push(fileName);
    return `file:///cache/${fileName}`;
  };
  const share = (files: ReturnType<typeof sharedFile>[]) => ({
    text: '',
    webUrl: null,
    meta: null,
    files,
  });

  beforeEach(() => {
    copied.length = 0;
    expoFileSystemMock.sizes.clear();
  });

  it('copies one file past the attachment limit and no more', async () => {
    const files = Array.from({ length: 500 }, (_, index) => sharedFile(`${index}.txt`, 1));

    const payload = await normalizeShareIntent(share(files), copyToCache);

    expect(copied).toHaveLength(AGENT_ATTACHMENT_MAX_FILES + 1);
    expect(payload.files).toHaveLength(AGENT_ATTACHMENT_MAX_FILES + 1);
    expect(payload.failedFiles).toEqual([]);
  });

  it('names the files it left out when the copied ones do not reach the limit', async () => {
    const refused = Array.from({ length: AGENT_ATTACHMENT_MAX_FILES + 1 }, (_, index) =>
      sharedFile(`${index}.exe`, 1)
    );

    const payload = await normalizeShareIntent(
      share([...refused, sharedFile('notes.txt', 1)]),
      copyToCache
    );

    expect(copied).not.toContain('notes.txt');
    expect(payload.failedFiles).toEqual(['notes.txt']);
  });

  it('stops after the copy limit when every copy fails, and names the rest', async () => {
    const files = Array.from({ length: 20 }, (_, index) => sharedFile(`${index}.txt`, null));
    let attempts = 0;

    const payload = await normalizeShareIntent(share(files), async () => {
      attempts += 1;
      await Promise.resolve();
      throw new Error('copy failed');
    });

    expect(attempts).toBe(AGENT_ATTACHMENT_MAX_FILES + 1);
    expect(payload.failedFiles).toHaveLength(files.length);
  });

  it('counts a file by its size on disk, not by the size it declares', async () => {
    const files = Array.from({ length: AGENT_ATTACHMENT_MAX_FILES + 2 }, (_, index) => {
      expoFileSystemMock.sizes.set(`file:///share/${index}.txt`, 1);
      return sharedFile(`${index}.txt`, AGENT_ATTACHMENT_MAX_BYTES + 1);
    });

    const payload = await normalizeShareIntent(share(files), copyToCache);

    expect(payload.files).toHaveLength(AGENT_ATTACHMENT_MAX_FILES + 1);
    expect(payload.failedFiles).toEqual([]);
  });

  it('refuses a file larger than the whole share may copy, whatever size it declares', async () => {
    const budget = AGENT_ATTACHMENT_MAX_FILES * AGENT_ATTACHMENT_MAX_BYTES;
    expoFileSystemMock.sizes.set('file:///share/huge.bin', budget + 1);

    const payload = await normalizeShareIntent(
      share([sharedFile('huge.bin', 1), sharedFile('small.txt', 1)]),
      copyToCache
    );

    expect(copied).toEqual(['small.txt']);
    expect(payload.failedFiles).toEqual(['huge.bin']);
  });

  it('charges a copy of unknown size, and deletes the one past the budget', async () => {
    const budget = AGENT_ATTACHMENT_MAX_FILES * AGENT_ATTACHMENT_MAX_BYTES;
    expoFileSystemMock.sizes.set('file:///cache/a.txt', budget - 1);
    expoFileSystemMock.sizes.set('file:///cache/b.txt', 2);
    const deleted: string[] = [];
    __setDeleteCachedFileForTests(uri => {
      deleted.push(uri);
    });
    const files = ['a.txt', 'b.txt', 'c.txt'].map(name => sharedFile(name, null));
    const payload = await normalizeShareIntent(share(files), copyToCache);
    __setDeleteCachedFileForTests(null);

    expect(payload.files.map(file => file.name)).toEqual(['a.txt', 'c.txt']);
    expect(payload.failedFiles).toEqual(['b.txt']);
    expect(deleted).toEqual(['file:///cache/b.txt']);
  });

  it('gives no budget back for a negative declared size', async () => {
    const budget = AGENT_ATTACHMENT_MAX_FILES * AGENT_ATTACHMENT_MAX_BYTES;

    const payload = await normalizeShareIntent(
      share([sharedFile('a.txt', -budget), sharedFile('b.txt', budget + 1)]),
      copyToCache
    );

    expect(copied).toEqual(['a.txt']);
    expect(payload.failedFiles).toEqual(['b.txt']);
  });

  it('names the files it left out when the copied ones are empty', async () => {
    const empty = Array.from({ length: AGENT_ATTACHMENT_MAX_FILES + 1 }, (_, index) =>
      sharedFile(`${index}.txt`, 0)
    );
    const files = [...empty, sharedFile('notes.txt', 1)];
    const payload = await normalizeShareIntent(share(files), copyToCache);
    expect(payload.failedFiles).toEqual(['notes.txt']);
  });

  it('copies one file at a time', async () => {
    let running = 0;
    let most = 0;
    await normalizeShareIntent(
      share([sharedFile('a.txt', 1), sharedFile('b.txt', 1), sharedFile('c.txt', 1)]),
      async ({ fileName }) => {
        running += 1;
        most = Math.max(most, running);
        await Promise.resolve();
        running -= 1;
        return `file:///cache/${fileName}`;
      }
    );
    expect(most).toBe(1);
  });
});
