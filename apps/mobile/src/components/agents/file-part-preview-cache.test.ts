import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as UrlAuthority from '@/lib/url-authority';

import { clearFilePartCache } from './file-part-cache';
import {
  __resetPreviewCopyCacheForTests,
  canonicalPreviewUrl,
  clearPreviewCopyCache,
  evictPreviewCopy,
  FILE_PART_PREVIEW_CACHE_MAX_ENTRIES,
  FILE_PART_PREVIEW_CACHE_TTL_MS,
  findPreviewCopy,
  previewCopyCacheKey,
  previewCopyFilenameId,
  storePreviewCopy,
} from './file-part-preview-cache';

const EXAMPLE_ORIGIN = 'https://example.test';
const COPY_PREFIX = `${EXAMPLE_ORIGIN}/copies`;

vi.mock('@/lib/url-authority', async importOriginal => {
  const actual = await importOriginal<typeof UrlAuthority>();
  return {
    ...actual,
    isAllowedArtifactUrl: (url: string) => url.startsWith('https://example.test/'),
  };
});

const state = vi.hoisted(() => ({ existing: new Set<string>(), deleted: [] as string[] }));

vi.mock('expo-file-system', () => {
  const Directory = vi.fn(function DirectoryMock(_base: unknown, name: string) {
    return {
      name,
      exists: false,
      create: vi.fn(),
      delete: vi.fn(),
    };
  });
  const File = vi.fn(function FileMock(directoryOrUri: unknown, filename?: string) {
    const uri =
      typeof directoryOrUri === 'string'
        ? directoryOrUri
        : `https://example.test/copies/${filename ?? 'file'}`;
    return {
      uri,
      get exists() {
        return state.existing.has(uri);
      },
      delete() {
        state.deleted.push(uri);
        state.existing.delete(uri);
      },
    };
  });
  return { Directory, File, Paths: { cache: 'https://example.test/cache' } };
});

vi.mock('@/lib/share-remote-file', () => ({
  getSafeCacheFilename: ({ id, filename }: { id: string; filename: string }) => `${id}-${filename}`,
}));

function addFile(uri: string): void {
  state.existing.add(uri);
}

beforeEach(() => {
  __resetPreviewCopyCacheForTests();
  state.existing.clear();
  state.deleted.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('canonicalPreviewUrl', () => {
  it('keeps origin and pathname while dropping presign query and fragment', () => {
    expect(canonicalPreviewUrl(`${EXAMPLE_ORIGIN}/bucket/readme.md?sig=old#frag`)).toBe(
      `${EXAMPLE_ORIGIN}/bucket/readme.md`
    );
    expect(canonicalPreviewUrl(`${EXAMPLE_ORIGIN}/bucket/readme.md?sig=new`)).toBe(
      `${EXAMPLE_ORIGIN}/bucket/readme.md`
    );
    expect(canonicalPreviewUrl('https://example.test:443/bucket/readme.md')).toBe(
      `${EXAMPLE_ORIGIN}/bucket/readme.md`
    );
    expect(canonicalPreviewUrl(EXAMPLE_ORIGIN)).toBe(`${EXAMPLE_ORIGIN}/`);
  });

  it('rejects malformed authorities and userinfo', () => {
    expect(canonicalPreviewUrl('https://user@example.test/bucket/readme.md')).toBeUndefined();
    expect(canonicalPreviewUrl('not-a-url')).toBeUndefined();
  });
});

describe('preview copy cache', () => {
  it('reuses a copy for a renewed presigned URL', () => {
    const uri = `${COPY_PREFIX}/part-1-readme.md`;
    addFile(uri);
    storePreviewCopy(
      {
        partId: 'part-1',
        url: `${EXAMPLE_ORIGIN}/bucket/readme.md?sig=old`,
        epoch: 0,
        untrusted: false,
      },
      uri
    );

    const found = findPreviewCopy({
      partId: 'part-1',
      url: `${EXAMPLE_ORIGIN}/bucket/readme.md?sig=new`,
      epoch: 0,
      untrusted: false,
    });

    expect(found?.file.uri).toBe(uri);
  });

  it('never stores or reads disallowed artifact URLs', () => {
    const uri = `${COPY_PREFIX}/evil.md`;
    addFile(uri);
    const input = {
      partId: 'part-1',
      url: 'https://denied.example.test/readme.md',
      epoch: 0,
      untrusted: false,
    };

    storePreviewCopy(input, uri);

    expect(findPreviewCopy(input)).toBeUndefined();
  });

  it('evicts the least recently used copy beyond the entry cap', () => {
    expect(FILE_PART_PREVIEW_CACHE_MAX_ENTRIES).toBe(64);
    const inputs = Array.from({ length: FILE_PART_PREVIEW_CACHE_MAX_ENTRIES }, (_, index) => ({
      partId: `part-${index}`,
      url: `${EXAMPLE_ORIGIN}/bucket/${index}.md`,
      epoch: 0,
      untrusted: false,
    }));
    const uris = inputs.map((_, index) => `${COPY_PREFIX}/part-${index}.md`);
    for (const uri of uris) {
      addFile(uri);
    }
    for (let index = 0; index < inputs.length; index += 1) {
      storePreviewCopy(inputs[index] as (typeof inputs)[number], uris[index] as string);
    }

    expect(findPreviewCopy(inputs[0] as (typeof inputs)[number])).toBeDefined();
    const extraInput = {
      partId: 'part-extra',
      url: `${EXAMPLE_ORIGIN}/bucket/extra.md`,
      epoch: 0,
      untrusted: false,
    };
    const extraUri = `${COPY_PREFIX}/part-extra.md`;
    addFile(extraUri);
    storePreviewCopy(extraInput, extraUri);

    expect(findPreviewCopy(inputs[0] as (typeof inputs)[number])).toBeDefined();
    expect(findPreviewCopy(inputs[1] as (typeof inputs)[number])).toBeUndefined();
    expect(state.deleted).toContain(uris[1]);
    expect(findPreviewCopy(extraInput)).toBeDefined();
  });

  it('evicts copies after the inactivity TTL', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const uri = `${COPY_PREFIX}/part-1-readme.md`;
    addFile(uri);
    const input = {
      partId: 'part-1',
      url: `${EXAMPLE_ORIGIN}/bucket/readme.md`,
      epoch: 0,
      untrusted: false,
    };
    storePreviewCopy(input, uri);

    vi.advanceTimersByTime(FILE_PART_PREVIEW_CACHE_TTL_MS - 1);
    expect(findPreviewCopy(input)).toBeDefined();
    vi.advanceTimersByTime(FILE_PART_PREVIEW_CACHE_TTL_MS + 1);

    expect(findPreviewCopy(input)).toBeUndefined();
    expect(state.deleted).toContain(uri);
  });

  it('evicts a stale entry when the cached disk file is missing', () => {
    const uri = `${COPY_PREFIX}/part-1-missing.md`;
    const input = {
      partId: 'part-1',
      url: `${EXAMPLE_ORIGIN}/bucket/missing.md`,
      epoch: 0,
      untrusted: false,
    };
    storePreviewCopy(input, uri);

    expect(findPreviewCopy(input)).toBeUndefined();
    addFile(uri);
    expect(findPreviewCopy(input)).toBeUndefined();
  });

  it('isolates viewer-owned and public transcript scopes', () => {
    const trustedUri = `${COPY_PREFIX}/part-1-shared.md`;
    const untrustedUri = `${COPY_PREFIX}/public-part-1-shared.md`;
    addFile(trustedUri);
    addFile(untrustedUri);
    const trusted = {
      partId: 'part-1',
      url: `${EXAMPLE_ORIGIN}/bucket/shared.md`,
      epoch: 0,
      untrusted: false,
    };
    const untrusted = { ...trusted, untrusted: true };

    storePreviewCopy(trusted, trustedUri);
    expect(findPreviewCopy(untrusted)).toBeUndefined();
    storePreviewCopy(untrusted, untrustedUri);

    expect(findPreviewCopy(trusted)?.file.uri).toBe(trustedUri);
    expect(findPreviewCopy(untrusted)?.file.uri).toBe(untrustedUri);
    expect(previewCopyFilenameId('part-1', 0, false)).toBe('part-1-0');
    expect(previewCopyFilenameId('part-1', 0, true)).toBe('public-part-1-0');
  });

  it('names remote copies by canonical URL so distinct URLs never share a file', () => {
    const first = previewCopyFilenameId('part-1', 0, {
      untrusted: false,
      canonicalUrl: `${EXAMPLE_ORIGIN}/bucket/first.md`,
    });
    const second = previewCopyFilenameId('part-1', 0, {
      untrusted: false,
      canonicalUrl: `${EXAMPLE_ORIGIN}/bucket/second.md`,
    });

    expect(first).toBe(
      previewCopyFilenameId('part-1', 0, {
        untrusted: false,
        canonicalUrl: `${EXAMPLE_ORIGIN}/bucket/first.md`,
      })
    );
    expect(first).not.toBe(second);
    expect(first).toMatch(/^part-1-0-[0-9a-f]{16}$/);
  });

  it('keeps a shared disk copy when pruning an expired entry for the same URI', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const uri = `${COPY_PREFIX}/part-shared.md`;
    addFile(uri);
    const expired = {
      partId: 'part-1',
      url: `${EXAMPLE_ORIGIN}/bucket/shared.md`,
      epoch: 0,
      untrusted: false,
    };
    const fresh = { ...expired, partId: 'part-2' };
    storePreviewCopy(expired, uri);
    vi.advanceTimersByTime(FILE_PART_PREVIEW_CACHE_TTL_MS + 1);

    storePreviewCopy(fresh, uri);

    expect(state.deleted).not.toContain(uri);
    expect(findPreviewCopy(fresh)?.file.uri).toBe(uri);
  });

  it('clears stale copies when the auth epoch changes', () => {
    const uri = `${COPY_PREFIX}/part-1-readme.md`;
    addFile(uri);
    const input = {
      partId: 'part-1',
      url: `${EXAMPLE_ORIGIN}/bucket/readme.md`,
      epoch: 0,
      untrusted: false,
    };
    storePreviewCopy(input, uri);

    expect(findPreviewCopy({ ...input, epoch: 1 })).toBeUndefined();
    expect(state.deleted).toContain(uri);
    expect(state.existing.has(uri)).toBe(false);
  });

  it('deletes a shared disk copy only after its last reference is evicted', () => {
    const uri = `${COPY_PREFIX}/part-shared.md`;
    addFile(uri);
    const first = {
      partId: 'part-1',
      url: `${EXAMPLE_ORIGIN}/bucket/shared.md`,
      epoch: 0,
      untrusted: false,
    };
    const second = { ...first, partId: 'part-2' };
    storePreviewCopy(first, uri);
    storePreviewCopy(second, uri);

    evictPreviewCopy(previewCopyCacheKey(first) as string);
    expect(state.deleted).not.toContain(uri);
    evictPreviewCopy(previewCopyCacheKey(second) as string);
    expect(state.deleted).toContain(uri);
  });

  it('clears cached copies explicitly and through clearFilePartCache', () => {
    const firstUri = `${COPY_PREFIX}/part-1-first.md`;
    const secondUri = `${COPY_PREFIX}/part-2-second.md`;
    addFile(firstUri);
    addFile(secondUri);
    const first = {
      partId: 'part-1',
      url: `${EXAMPLE_ORIGIN}/bucket/first.md`,
      epoch: 0,
      untrusted: false,
    };
    const second = {
      partId: 'part-2',
      url: `${EXAMPLE_ORIGIN}/bucket/second.md`,
      epoch: 0,
      untrusted: false,
    };
    storePreviewCopy(first, firstUri);
    storePreviewCopy(second, secondUri);

    clearPreviewCopyCache();
    expect(state.deleted).toContain(firstUri);
    expect(state.deleted).toContain(secondUri);
    expect(findPreviewCopy(first)).toBeUndefined();

    state.deleted.length = 0;
    addFile(firstUri);
    storePreviewCopy(first, firstUri);
    clearFilePartCache();
    expect(state.deleted).toContain(firstUri);
    expect(findPreviewCopy(first)).toBeUndefined();
  });
});
