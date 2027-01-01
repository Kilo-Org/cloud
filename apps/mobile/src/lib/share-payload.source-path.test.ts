import type * as UniversalLinks from '@kilocode/app-shared/universal-links';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { normalizeShareIntent } from './share-payload';

vi.mock('expo-crypto', () => {
  let n = 0;
  return {
    randomUUID: () => {
      n += 1;
      return `id-${n}`;
    },
  };
});

const APP_CONTAINER = 'file:///var/mobile/Containers/Data/Application/APP';
const SHARED_CONTAINER = 'file:///var/mobile/Containers/Shared/AppGroup/GROUP';
const AT_SIGN = String.fromCodePoint(64);

const expoFileSystemMock = vi.hoisted(() => {
  const probed: string[] = [];
  const copied: { from: string; to: string }[] = [];
  const baselinePaths: {
    cache: unknown;
    document: unknown;
    bundle: unknown;
    appleSharedContainers: unknown;
  } = {
    cache: { uri: 'file:///var/mobile/Containers/Data/Application/APP/Library/Caches' },
    document: { uri: 'file:///var/mobile/Containers/Data/Application/APP/Documents' },
    bundle: { uri: 'file:///var/containers/Bundle/Application/BUNDLE/Kilo.app' },
    appleSharedContainers: {
      'group.com.kilocode.kiloapp': {
        uri: 'file:///var/mobile/Containers/Shared/AppGroup/GROUP',
      },
    },
  };
  const Paths = { ...baselinePaths };
  const File = vi.fn(function FileMock(base: unknown, ...rest: unknown[]) {
    const uri =
      rest.length > 0 ? `${(base as { uri: string }).uri}/${String(rest[0])}` : String(base);
    if (rest.length === 0) {
      probed.push(uri);
    }
    return {
      uri,
      size: 1,
      get exists() {
        return true;
      },
      copy(destination: { uri: string }) {
        copied.push({ from: uri, to: destination.uri });
        return Promise.resolve();
      },
    };
  });
  return { Paths, File, probed, copied, baselinePaths };
});

vi.mock('expo-file-system', () => ({
  File: expoFileSystemMock.File,
  Paths: expoFileSystemMock.Paths,
}));

function resetPaths(): void {
  const { baselinePaths, Paths } = expoFileSystemMock;
  Paths.cache = { ...(baselinePaths.cache as object) };
  Paths.document = { ...(baselinePaths.document as object) };
  Paths.bundle = { ...(baselinePaths.bundle as object) };
  Paths.appleSharedContainers = {
    'group.com.kilocode.kiloapp': {
      uri: 'file:///var/mobile/Containers/Shared/AppGroup/GROUP',
    },
  };
}

function sharedFile(fileName: string, path: string) {
  return {
    fileName,
    mimeType: 'application/octet-stream',
    path,
    size: 1,
    width: null,
    height: null,
    duration: null,
  };
}

function share(files: ReturnType<typeof sharedFile>[], text: string | null = null) {
  return { text, webUrl: null, meta: null, files };
}

beforeEach(() => {
  resetPaths();
  expoFileSystemMock.probed.length = 0;
  expoFileSystemMock.copied.length = 0;
});

describe('normalizeShareIntent share source path validation', () => {
  it('refuses private, traversing, malformed, and foreign sources without probing or copying them', async () => {
    const rejectedSources = [
      `${APP_CONTAINER}/Documents/secret.txt`,
      `${APP_CONTAINER}/Library/Caches/secret.db`,
      'file:///var/containers/Bundle/Application/BUNDLE/Kilo.app/Info.plist',
      `${APP_CONTAINER}/databases/secret.db`,
      `${APP_CONTAINER}/Library/Preferences/secret.plist`,
      'file:///data/data/com.kilocode.kiloapp/databases/secret.db',
      '/data/user/0/com.kilocode.kiloapp/files/secret.txt',
      'file:///data/user_de/0/com.kilocode.kiloapp/cache/secret',
      `${SHARED_CONTAINER}/artifacts/mirror.db`,
      `${SHARED_CONTAINER}/Library/secret.txt`,
      `${SHARED_CONTAINER}/SystemData/secret.txt`,
      `${SHARED_CONTAINER}/.com.apple.mobile_container_manager.metadata.plist`,
      'file:///proc/self/environ',
      'file:///sys/class/net',
      'file:///dev/null',
      '/proc/1/mem',
      `${SHARED_CONTAINER}/share/../Library/secret.txt`,
      `${SHARED_CONTAINER}/share/%2e%2e/secret.txt`,
      '/storage/emulated/0/Download/../secret.txt',
      'file:///storage/emulated/0/Download/%2E%2E/secret.txt',
      'content://com.kilocode.kiloapp/files/secret',
      'content://com.kilocode.kiloapp.secure/files/secret',
      `content://user${AT_SIGN}com.kilocode.kiloapp/files/secret`,
      'content://com.kilocode.kiloapp%2esecure/files/secret',
      'content:///secret',
      'https://example.com/photo.jpg',
      'ph://asset-id',
      'share/photo.jpg',
      './photo.jpg',
      '',
      'file:///share/bad\u0000name.txt',
      'file:///share/bad\nname.txt',
      '/share/bad\u007Fname.txt',
      String.raw`file:///share/back\slash.txt`,
      'file:///share/bad%zz.txt',
      'file:///share/bad%E0%A4%A.txt',
      'file://evil.example/share/photo.jpg',
      'file:///share/photo.jpg?download=1',
      'file:///share/photo.jpg#fragment',
      'file:/share/photo.jpg',
    ];
    const validSiblings = [
      sharedFile('group.jpg', `${SHARED_CONTAINER}/share/photo.jpg`),
      sharedFile('external.jpg', 'file:///storage/emulated/0/Download/photo.jpg'),
      sharedFile('provider.jpg', 'content://com.example.provider/files/photo.jpg'),
      sharedFile('bare.jpg', '/storage/emulated/0/Pictures/photo.jpg'),
    ];
    const files = [
      ...rejectedSources.map((path, index) => sharedFile(`rejected-${index}.txt`, path)),
      ...validSiblings,
    ];
    const copiedNames: string[] = [];
    const copyToCache = async ({ fileName }: { fileName: string }) => {
      await Promise.resolve();
      copiedNames.push(fileName);
      return `file:///cache/${fileName}`;
    };

    const payload = await normalizeShareIntent(share(files, 'keep this text'), copyToCache);

    expect(payload.text).toBe('keep this text');
    expect(payload.files.map(file => file.name)).toEqual(validSiblings.map(file => file.fileName));
    expect(payload.failedFiles).toEqual(rejectedSources.map((_, index) => `rejected-${index}.txt`));
    expect(copiedNames).toEqual(validSiblings.map(file => file.fileName));
    for (const source of rejectedSources) {
      expect(expoFileSystemMock.probed).not.toContain(source);
    }
  });

  it('accepts legitimate share sources and canonicalized non-private variants', async () => {
    const accepted = [
      `${SHARED_CONTAINER}/share/photo.jpg`,
      'file://localhost/var/mobile/Containers/Shared/AppGroup/GROUP/share/photo.jpg',
      '/var/mobile/Containers/Shared/AppGroup/GROUP/share/photo.jpg',
      'file:///storage/emulated/0/Download/photo.jpg',
      '/storage/emulated/0/Pictures/photo.jpg',
      'content://com.example.provider/files/photo.jpg',
      `content://0${AT_SIGN}com.thirdparty.provider/files/photo.jpg`,
      'file:///share-container/photo.jpg',
      `${APP_CONTAINER}-adjacent/photo.jpg`,
      `${SHARED_CONTAINER}/share/notes..draft.txt`,
      `${SHARED_CONTAINER}/share/my%20photo.jpg`,
      `${SHARED_CONTAINER}/share//./photo.jpg`,
    ];
    const copyToCache = async ({ fileName }: { fileName: string }) => {
      await Promise.resolve();
      return `file:///cache/${fileName}`;
    };

    const payloads = await Promise.all(
      accepted.map(path => normalizeShareIntent(share([sharedFile('ok.jpg', path)]), copyToCache))
    );
    for (const payload of payloads) {
      expect(payload.files).toHaveLength(1);
      expect(payload.failedFiles).toEqual([]);
    }
  });

  it('refuses a disallowed source through the default copy without touching disk', async () => {
    const source = `${APP_CONTAINER}/Documents/secret.txt`;

    const payload = await normalizeShareIntent(share([sharedFile('secret.txt', source)]));

    expect(payload).toEqual({ text: '', files: [], failedFiles: ['secret.txt'] });
    expect(expoFileSystemMock.probed).toEqual([]);
    expect(expoFileSystemMock.copied).toEqual([]);
  });

  it('records malformed file entries as failed without dropping valid text and files', async () => {
    const malformed = [
      { fileName: 'missing.txt' },
      { fileName: 'number.txt', path: 42 },
      { fileName: 'null.txt', path: null },
      { fileName: 'object.txt', path: {} },
    ] as unknown as ReturnType<typeof sharedFile>[];
    const copyToCache = async ({ fileName }: { fileName: string }) => {
      await Promise.resolve();
      return `file:///cache/${fileName}`;
    };

    const payload = await normalizeShareIntent(
      share([...malformed, sharedFile('ok.jpg', `${SHARED_CONTAINER}/share/photo.jpg`)], 'keep'),
      copyToCache
    );

    expect(payload.text).toBe('keep');
    expect(payload.files.map(file => file.name)).toEqual(['ok.jpg']);
    expect(payload.failedFiles).toEqual(['missing.txt', 'number.txt', 'null.txt', 'object.txt']);
    expect(expoFileSystemMock.probed).toEqual([
      `${SHARED_CONTAINER}/share/photo.jpg`,
      'file:///cache/ok.jpg',
    ]);
    expect(expoFileSystemMock.copied).toEqual([]);
  });

  it('derives the container, the /private alias, and Android package aliases from Paths', async () => {
    expoFileSystemMock.Paths.document = {
      uri: 'file:///private/var/mobile/Containers/Data/Application/APP/Documents',
    };
    expoFileSystemMock.Paths.cache = {
      uri: 'file:///private/var/mobile/Containers/Data/Application/APP/Library/Caches',
    };
    const copyToCache = async ({ fileName }: { fileName: string }) => {
      await Promise.resolve();
      return `file:///cache/${fileName}`;
    };
    const privatePaths = [
      'file:///var/mobile/Containers/Data/Application/APP/databases/secret.db',
      'file:///var/mobile/Containers/Data/Application/APP/Library/secret.plist',
      'file:///var/mobile/Containers/Data/Application/APP/Documents/secret.txt',
    ];
    const payload = await normalizeShareIntent(
      share(privatePaths.map((path, index) => sharedFile(`ios-${index}.txt`, path))),
      copyToCache
    );
    expect(payload.failedFiles).toEqual(['ios-0.txt', 'ios-1.txt', 'ios-2.txt']);
    expect(payload.files).toEqual([]);

    expoFileSystemMock.Paths.document = { uri: 'file:///data/user/10/com.example.derived/files' };
    expoFileSystemMock.Paths.cache = { uri: 'file:///data/user/10/com.example.derived/cache' };
    const androidPrivate = [
      'file:///data/data/com.example.derived/databases/secret.db',
      'file:///data/user/3/com.example.derived/files/secret.txt',
      '/data/user_de/7/com.example.derived/secret.txt',
    ];
    const androidPayload = await normalizeShareIntent(
      share(androidPrivate.map((path, index) => sharedFile(`android-${index}.txt`, path))),
      copyToCache
    );
    expect(androidPayload.failedFiles).toEqual(['android-0.txt', 'android-1.txt', 'android-2.txt']);
    expect(androidPayload.files).toEqual([]);
  });

  it('derives the own content authority and private paths from the shared Android package identity', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/app-shared/universal-links', async importOriginal => ({
      ...(await importOriginal<typeof UniversalLinks>()),
      ANDROID_PACKAGE_NAME: 'com.example.shared-identity',
    }));
    try {
      const { normalizeShareIntent: normalizeWithSharedIdentity } = await import('./share-payload');
      const copyToCache = async ({ fileName }: { fileName: string }) => {
        await Promise.resolve();
        return `file:///cache/${fileName}`;
      };
      const rejected = [
        'content://com.example.shared-identity/files/secret',
        'content://com.example.shared-identity.secure/files/secret',
        `content://user${AT_SIGN}com.example.shared-identity/files/secret`,
        'content://com.example.shared-identity%2esecure/files/secret',
        '/data/data/com.example.shared-identity/databases/secret.db',
        '/data/user/0/com.example.shared-identity/files/secret.txt',
        '/data/user_de/0/com.example.shared-identity/cache/secret',
        'content://com.example.provider/files/photo.jpg',
      ];
      const privateOnly = rejected.slice(0, 7);
      const payload = await normalizeWithSharedIdentity(
        share(rejected.map((path, index) => sharedFile(`identity-${index}.txt`, path))),
        copyToCache
      );
      expect(payload.failedFiles).toEqual(privateOnly.map((_, index) => `identity-${index}.txt`));
      expect(payload.files.map(file => file.name)).toEqual(['identity-7.txt']);
    } finally {
      vi.doUnmock('@kilocode/app-shared/universal-links');
      vi.resetModules();
    }
  });

  it('keeps prefix-adjacent directories to cache accepted while cache itself is refused', async () => {
    expoFileSystemMock.Paths.cache = { uri: 'file:///cache' };
    expoFileSystemMock.Paths.document = { uri: 'file:///documents' };
    expoFileSystemMock.Paths.bundle = undefined;
    expoFileSystemMock.Paths.appleSharedContainers = {};
    const copyToCache = async ({ fileName }: { fileName: string }) => {
      await Promise.resolve();
      return `file:///copy/${fileName}`;
    };

    const payload = await normalizeShareIntent(
      share([
        sharedFile('adjacent.jpg', 'file:///cache-adjacent/photo.jpg'),
        sharedFile('private.jpg', 'file:///cache/photo.jpg'),
      ]),
      copyToCache
    );

    expect(payload.files.map(file => file.name)).toEqual(['adjacent.jpg']);
    expect(payload.failedFiles).toEqual(['private.jpg']);
  });

  it('keeps accepting valid sources when optional Paths roots are unavailable', async () => {
    expoFileSystemMock.Paths.cache = undefined;
    expoFileSystemMock.Paths.document = undefined;
    expoFileSystemMock.Paths.bundle = undefined;
    expoFileSystemMock.Paths.appleSharedContainers = undefined;
    const copyToCache = async ({ fileName }: { fileName: string }) => {
      await Promise.resolve();
      return `file:///cache/${fileName}`;
    };

    const payload = await normalizeShareIntent(
      share([sharedFile('ok.txt', 'file:///share/ok.txt')]),
      copyToCache
    );

    expect(payload.files).toHaveLength(1);
    expect(payload.failedFiles).toEqual([]);
  });
});
