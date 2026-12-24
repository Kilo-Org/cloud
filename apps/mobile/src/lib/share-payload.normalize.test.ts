/* eslint-disable max-lines -- the share source validation and partial copy failure suites share this module. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { __resetTempFileRegistryForTests } from '@/lib/temp-file-registry';

import { normalizeShareIntent } from './share-payload';

const fsMock = vi.hoisted(() => {
  type PathValue = { uri: string };
  const copies: { from: string; to: string }[] = [];
  const files = new Map<string, string>();
  const cachePath: PathValue = { uri: 'file:///cache' };
  const documentPath: PathValue = { uri: 'file:///app/files' };
  const bundlePath: PathValue = { uri: 'file:///app/bundle' };
  const appleSharedContainers: Record<string, PathValue> = {};
  const state = {
    copies,
    files,
    paths: {
      cache: cachePath,
      document: documentPath,
      bundle: bundlePath,
      appleSharedContainers,
    },
  };

  function FileMock(base: unknown, ...rest: unknown[]) {
    const baseUri =
      typeof base === 'string' ? base : ((base as { uri?: string } | null)?.uri ?? String(base));
    const uri = rest.length > 0 ? `${baseUri}/${String(rest[0])}` : baseUri;
    return {
      uri,
      get exists() {
        return state.files.has(uri);
      },
      copy(destination: { uri: string } | string) {
        const to = typeof destination === 'string' ? destination : destination.uri;
        state.copies.push({ from: uri, to });
        return Promise.resolve(to);
      },
      writeSync(content: string) {
        state.files.set(uri, content);
      },
      textSync() {
        return state.files.get(uri) ?? '';
      },
      delete() {
        state.files.delete(uri);
      },
    };
  }

  function PathsMock() {
    return undefined;
  }

  Object.defineProperties(PathsMock, {
    cache: { get: () => state.paths.cache },
    document: { get: () => state.paths.document },
    bundle: { get: () => state.paths.bundle },
    appleSharedContainers: { get: () => state.paths.appleSharedContainers },
  });

  return { state, Paths: PathsMock, File: FileMock };
});

const platformMock = vi.hoisted(() => ({ OS: 'android' as 'android' | 'ios' }));

vi.mock('expo-crypto', () => ({
  randomUUID: () => '00000000-0000-4000-8000-000000000001',
}));

vi.mock('expo-file-system', () => ({
  File: fsMock.File,
  Paths: fsMock.Paths,
}));

vi.mock('react-native', () => ({
  Platform: platformMock,
}));

const ANDROID_ROOT = '/data/user/0/com.kilocode.kiloapp';
const IOS_APP_ROOT = '/var/mobile/Containers/Data/Application/APP';
const IOS_APP_GROUP = '/private/var/mobile/Containers/Shared/AppGroup/GROUP';

function makeIntent(files: { path: string; name?: string }[]) {
  return {
    text: null,
    webUrl: null,
    meta: null,
    files: files.map(file => ({
      fileName: file.name ?? 'secret.bin',
      mimeType: '',
      path: file.path,
      size: 1,
      width: null,
      height: null,
      duration: null,
    })),
  };
}

function setAndroidPaths(): void {
  platformMock.OS = 'android';
  fsMock.state.paths.cache = { uri: `file://${ANDROID_ROOT}/cache` };
  fsMock.state.paths.document = { uri: `file://${ANDROID_ROOT}/files` };
  fsMock.state.paths.bundle = { uri: `file://${ANDROID_ROOT}/files/bundle` };
  fsMock.state.paths.appleSharedContainers = {};
}

function setIosPaths(): void {
  platformMock.OS = 'ios';
  fsMock.state.paths.cache = { uri: `file://${IOS_APP_ROOT}/Library/Caches` };
  fsMock.state.paths.document = { uri: `file://${IOS_APP_ROOT}/Documents` };
  fsMock.state.paths.bundle = {
    uri: 'file:///var/mobile/Containers/Bundle/Application/APP/kilo.app',
  };
  fsMock.state.paths.appleSharedContainers = {
    'group.com.kilocode.kiloapp': { uri: `file://${IOS_APP_GROUP}` },
  };
}

beforeEach(() => {
  setAndroidPaths();
  fsMock.state.copies.length = 0;
  fsMock.state.files.clear();
  __resetTempFileRegistryForTests();
});

async function expectRejectedPaths(paths: string[]): Promise<void> {
  const results = await Promise.all(
    paths.map(async path => ({
      path,
      payload: await normalizeShareIntent(makeIntent([{ path }])),
    }))
  );
  for (const { path, payload } of results) {
    expect(payload.files, path).toEqual([]);
    expect(payload.failedFiles, path).toEqual(['secret.bin']);
  }
  expect(fsMock.state.copies).toEqual([]);
}

describe('share source path validation', () => {
  it('copies files strictly inside the iOS App Group container', async () => {
    setIosPaths();
    const payload = await normalizeShareIntent(
      makeIntent([
        {
          path: `file://${IOS_APP_GROUP}/Inbox/photo.jpg`,
          name: 'photo.jpg',
        },
      ])
    );

    const stagedUri = `file://${IOS_APP_ROOT}/Library/Caches/share-00000000-0000-4000-8000-000000000001-photo.jpg`;
    expect(payload.failedFiles).toEqual([]);
    expect(payload.files).toEqual([
      {
        name: 'photo.jpg',
        size: 1,
        uri: stagedUri,
      },
    ]);
    expect(fsMock.state.copies).toEqual([
      {
        from: `file://${IOS_APP_GROUP}/Inbox/photo.jpg`,
        to: stagedUri,
      },
    ]);
  });

  it('rejects iOS sources outside the App Group container and its private subtrees', async () => {
    setIosPaths();
    const rejectedPaths = [
      `file://${IOS_APP_GROUP}/artifacts/mirror.bin`,
      `file://${IOS_APP_GROUP}/Library/preferences.plist`,
      `file://${IOS_APP_GROUP}`,
      `file://${IOS_APP_ROOT}/Documents/secret.db`,
      `file://${IOS_APP_ROOT}/Library/Caches/cached.bin`,
      'file:///var/mobile/Containers/Shared/AppGroup/OTHER/photo.jpg',
      '/private/var/mobile/Containers/Shared/AppGroup/OTHER/photo.jpg',
      'content://com.thirdparty.provider/document/42',
    ];

    await expectRejectedPaths(rejectedPaths);
  });

  it('allows Android external storage files and external content URIs', async () => {
    setAndroidPaths();
    const providerUserSeparator = String.fromCodePoint(64);
    const payload = await normalizeShareIntent(
      makeIntent([
        { path: '/storage/emulated/0/Download/photo.jpg', name: 'photo.jpg' },
        {
          path: 'content://com.thirdparty.provider/document/42',
          name: 'report.pdf',
        },
        {
          path: `content://10${providerUserSeparator}com.thirdparty.provider/document/43`,
          name: 'notes.txt',
        },
        { path: '/storage/emulated/0/Download/100% done.txt', name: '100% done.txt' },
        { path: '/storage/emulated/0/Download/what?really#1.txt', name: 'what?really#1.txt' },
      ])
    );

    expect(payload.failedFiles).toEqual([]);
    expect(payload.files.map(file => file.name)).toEqual([
      'photo.jpg',
      'report.pdf',
      'notes.txt',
      '100% done.txt',
      'what?really#1.txt',
    ]);
    expect(fsMock.state.copies).toHaveLength(5);
  });

  it('rejects iOS sources when the App Group container is unavailable', async () => {
    setIosPaths();
    fsMock.state.paths.appleSharedContainers = {};

    await expectRejectedPaths([
      `file://${IOS_APP_GROUP}/Inbox/photo.jpg`,
      `file://${IOS_APP_ROOT}/Documents/secret.db`,
      '/storage/emulated/0/Download/photo.jpg',
      'content://com.thirdparty.provider/document/42',
    ]);
  });

  it('rejects sources when configured paths cannot be parsed', async () => {
    setAndroidPaths();
    fsMock.state.paths.document = { uri: 123 } as unknown as { uri: string };

    await expectRejectedPaths(['/storage/emulated/0/Download/photo.jpg']);
  });

  it('rejects app-private Android sources, aliases, traversal, and malformed sources', async () => {
    setAndroidPaths();
    const providerUserSeparator = String.fromCodePoint(64);
    const rejectedPaths = [
      `file://${ANDROID_ROOT}/files/secret.db`,
      `file://${ANDROID_ROOT}/cache/cached.bin`,
      `file://${ANDROID_ROOT}/files/bundle/secret.bin`,
      `file://${ANDROID_ROOT}/databases/app.db`,
      `file://${ANDROID_ROOT}/shared_prefs/prefs.xml`,
      '/data/data/com.kilocode.kiloapp/databases/app.db',
      '/data/user/10/com.kilocode.kiloapp/files/secret.db',
      '/data/user_de/0/com.kilocode.kiloapp/no_backup/secret.db',
      '/private/data/data/com.kilocode.kiloapp/files/secret.db',
      '/proc/self/environ',
      '/sys/kernel/notes',
      '/dev/urandom',
      '/etc/passwd',
      'file:///storage/emulated/0/Download/%2e%2e/%2e%2e/proc/self/environ',
      'file:///storage/emulated/0/Download/..%2f..%2fetc/passwd',
      'file:///storage/emulated/0/Download/secret.txt?x=1',
      'file:///storage/emulated/0/Download/secret.txt#frag',
      String.raw`file:///storage/emulated/0/Download/bad\name.txt`,
      'file:///storage/emulated/0/Download/bad%5cname.txt',
      'file:///storage/emulated/0/Download/bad%00name.txt',
      'file:///storage/emulated/0/Download/bad%ZZname.txt',
      'file://host/storage/emulated/0/Download/photo.jpg',
      String.raw`/storage/emulated/0/Download/bad\name.txt`,
      '/storage/emulated/0/Download/../secret.db',
      '/storage/emulated/0/Download/bad\0name.txt',
      'content://com.kilocode.kiloapp/document/1',
      'content://com.kilocode.kiloapp.artifacts/document/1',
      `content://0${providerUserSeparator}com.kilocode.kiloapp.fileprovider/shared/secret.db`,
      'content://0%40com.kilocode.kiloapp/document/1',
      'content://com.kilocode.kiloapp%20.example/document/1',
      'content://com.kilocode.kiloapp .example/document/1',
      'content://',
      'https://example.com/photo.jpg',
      'relative/photo.jpg',
    ];

    await expectRejectedPaths(rejectedPaths);
  });

  it('uses the configured Android application id to block app-private aliases and providers', async () => {
    const appId = 'ai.kilo.mobile.custom';
    const root = `/data/user/0/${appId}`;
    platformMock.OS = 'android';
    fsMock.state.paths.cache = { uri: `file://${root}/cache` };
    fsMock.state.paths.document = { uri: `file://${root}/files` };
    fsMock.state.paths.bundle = { uri: `file://${root}/files/bundle` };
    fsMock.state.paths.appleSharedContainers = {};

    const providerUserSeparator = String.fromCodePoint(64);
    const rejectedPaths = [
      `file://${root}/files/secret.db`,
      `/data/data/${appId}/databases/app.db`,
      `/data/user/10/${appId}/files/secret.db`,
      `/data/user_de/0/${appId}/no_backup/secret.db`,
      `/private/data/data/${appId}/files/secret.db`,
      `content://${appId}/document/1`,
      `content://${appId}.fileprovider/shared/secret.db`,
      `content://0${providerUserSeparator}${appId}.fileprovider/shared/secret.db`,
    ];

    await expectRejectedPaths(rejectedPaths);

    const payload = await normalizeShareIntent(
      makeIntent([{ path: '/storage/emulated/0/Download/photo.jpg', name: 'photo.jpg' }])
    );
    expect(payload.failedFiles).toEqual([]);
    expect(payload.files.map(file => file.name)).toEqual(['photo.jpg']);
    expect(fsMock.state.copies).toHaveLength(1);
  });
});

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
          {
            fileName: 'b.jpg',
            mimeType: 'image/jpeg',
            path: 'file:///share/b.jpg',
            size: 2,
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
