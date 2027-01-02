/* eslint-disable max-lines -- one cohesive suite for the sync engine: gating, single-flight, crawl convergence, the byte budget, and the sign-out fence share one harness */
/* eslint-disable max-classes-per-file -- one file/directory hierarchy mirrors the expo-file-system entries the sync code inspects */
/* eslint-disable require-await, @typescript-eslint/require-await -- the fake list, page, KV, and download seams resolve immediately, so they settle without await */
import { Directory, File } from 'expo-file-system';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type ArtifactMirrorSyncDeps,
  MAX_ARTIFACT_ATTEMPTS,
  MAX_ARTIFACTS_PER_RUN,
  MAX_CONCURRENT_ARTIFACT_DOWNLOADS,
  MAX_SESSIONS_PER_RUN,
  MIRROR_BYTE_BUDGET,
  MIRROR_SESSION_LIMIT,
  MIRROR_SYNC_MIN_INTERVAL_MS,
  resetArtifactMirrorSyncState,
  syncArtifactMirror,
} from '@/lib/artifacts/artifact-mirror-sync';
import {
  type ArtifactMirrorApplyOptions,
  clearArtifactMirror,
} from '@/lib/artifacts/artifact-mirror';
import { MAX_ARTIFACT_BYTES } from '@/lib/artifacts/artifact-crawl';
import { type ArtifactMirrorManifest } from '@/lib/artifacts/artifact-mirror-manifest';
import { ARTIFACT_MIRROR_VERIFICATION_TTL_MS } from '@/lib/artifacts/artifact-mirror-verification';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { readCacheScope } from '@/lib/persist/cache-scope';

// Real-entry-shaped stand-in for expo-file-system: an entry is a File (the
// mirror sets `size`, promotes with `moveSync` and calls `delete`) and a
// Directory (the sync creates the session folder before materializing into it).
// It tracks paths as well as instances: the fence's job is to not remove a path
// a later generation wrote, so a delete has to be visible at the path, not only
// on the instance that called it.
const fakeFs = vi.hoisted(() => {
  type Tracked = { created: boolean; deleted: boolean; path: string; size: number };
  type EntryKind = 'file' | 'directory';
  const entries: Tracked[] = [];
  const createdPaths = new Set<string>();
  const createdKinds = new Map<string, EntryKind>();
  const deletedPaths = new Set<string>();
  const stats = { directoryListCalls: 0, fileExistsChecks: 0 };

  class EntryMock {
    created = false;
    deleted = false;
    kind: EntryKind = 'file';
    path: string;
    size = 0;
    writes = 0;

    constructor(...parts: unknown[]) {
      // The `downloaded` stand-in is built with no arguments; give it a unique
      // path so its size bookkeeping cannot collide with a mirror entry.
      this.path =
        parts.length === 0
          ? `download-${entries.length}`
          : parts
              .map(part =>
                typeof part === 'string' ? part : ((part as { path?: string }).path ?? '')
              )
              .join('/');
      entries.push(this);
    }

    get name(): string {
      return this.path.slice(this.path.lastIndexOf('/') + 1);
    }

    get uri(): string {
      return this.path;
    }

    // Path-based, like the real filesystem: a reader that builds a fresh entry
    // for a path sees what an earlier entry wrote there.
    get exists(): boolean {
      return createdPaths.has(this.path) && !deletedPaths.has(this.path);
    }

    create(): void {
      this.created = true;
      createdPaths.add(this.path);
      createdKinds.set(this.path, this.kind);
      deletedPaths.delete(this.path);
    }

    // A `data:` URL writes its decoded payload through this; the sync suite
    // only tracks the resulting size, not the bytes.
    write(): void {
      this.writes += 1;
    }

    delete(): void {
      this.deleted = true;
      deletedPaths.add(this.path);
    }

    moveSync(destination: EntryMock): void {
      this.deleted = true;
      deletedPaths.add(this.path);
      destination.created = true;
      createdPaths.add(destination.path);
      createdKinds.set(destination.path, destination.kind);
      deletedPaths.delete(destination.path);
    }
  }

  class FileMock extends EntryMock {
    constructor(...parts: unknown[]) {
      super(...parts);
      this.kind = 'file';
    }

    override get exists(): boolean {
      stats.fileExistsChecks += 1;
      return createdPaths.has(this.path) && !deletedPaths.has(this.path);
    }
  }

  class DirectoryMock extends EntryMock {
    constructor(...parts: unknown[]) {
      super(...parts);
      this.kind = 'directory';
    }

    override get exists(): boolean {
      if (deletedPaths.has(this.path)) {
        return false;
      }
      if (createdPaths.has(this.path)) {
        return true;
      }
      const prefix = `${this.path}/`;
      for (const path of createdPaths) {
        if (!deletedPaths.has(path) && path.startsWith(prefix)) {
          return true;
        }
      }
      return false;
    }

    list(): EntryMock[] {
      stats.directoryListCalls += 1;
      const prefix = `${this.path}/`;
      const children: EntryMock[] = [];
      for (const [path, kind] of createdKinds) {
        const name =
          path.startsWith(prefix) && !deletedPaths.has(path) ? path.slice(prefix.length) : '';
        if (name !== '' && !name.includes('/')) {
          children.push(
            kind === 'directory'
              ? new DirectoryMock(this.path, name)
              : new FileMock(this.path, name)
          );
        }
      }
      return children;
    }
  }

  return {
    Directory: DirectoryMock,
    File: FileMock,
    created: (path: string) => createdPaths.has(path),
    deleted: (path: string) => deletedPaths.has(path),
    /** Removes bytes the way the device does: outside the sync's own writes. */
    remove: (path: string) => {
      deletedPaths.add(path);
    },
    entries,
    stats,
    reset: () => {
      entries.length = 0;
      createdPaths.clear();
      createdKinds.clear();
      deletedPaths.clear();
      stats.directoryListCalls = 0;
      stats.fileExistsChecks = 0;
    },
  };
});

vi.mock('expo-file-system', () => ({
  Directory: fakeFs.Directory,
  File: fakeFs.File,
  Paths: { document: 'file:///mirror/root' },
}));

const manifestStats = vi.hoisted(() => ({ serializeCalls: 0 }));
vi.mock('@/lib/artifacts/artifact-mirror-manifest', async importOriginal => {
  const actual = await importOriginal<{
    serializeArtifactMirrorManifest: (manifest: ArtifactMirrorManifest) => string;
  }>();
  return {
    ...actual,
    serializeArtifactMirrorManifest: (manifest: ArtifactMirrorManifest) => {
      manifestStats.serializeCalls += 1;
      return actual.serializeArtifactMirrorManifest(manifest);
    },
  };
});
vi.mock('expo', () => ({ requireOptionalNativeModule: () => null }));
vi.mock('expo-sharing', () => ({ isAvailableAsync: vi.fn(), shareAsync: vi.fn() }));
vi.mock('expo/fetch', () => ({ fetch: vi.fn() }));
// `artifact-mirror-paths` is the only Platform.OS branch; the sync never reads
// it because `mirrorSessionDir` is injected, but the import must resolve.
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));
vi.mock('expo-secure-store', () => ({
  deleteItemAsync: vi.fn(async () => undefined),
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn(async () => undefined),
}));
vi.mock('@sentry/react-native', () => ({ captureException: vi.fn() }));
vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    cliSessionsV2: { getSessionMessagesPage: { query: vi.fn() }, list: { query: vi.fn() } },
    cloudAgentNext: { getAttachmentDownloadUrl: { mutate: vi.fn() } },
  },
}));
vi.mock('@/lib/persist/encrypted-kv', () => ({
  clearScope: vi.fn(),
  clearScopePrefix: vi.fn(),
  getItem: vi.fn(),
  getItems: vi.fn(),
  listEntries: vi.fn(),
  removeItem: vi.fn(),
  removeItems: vi.fn(),
  setItem: vi.fn(),
  setItems: vi.fn(),
}));

/** The R2 S3 origin every Kilo artifact presign names: the only host the crawl downloads from. */
const STORAGE_ORIGIN = `https://${[
  'e115',
  'e769',
  'bcdd',
  '4c3d',
  '66af',
  '59d3',
  '332c',
  'b394',
].join('')}.r2.cloudflarestorage.com`;

const USER_ID = 'user-1';
const T1 = '2026-01-01T00:00:00.000Z';
const T2 = '2026-01-02T00:00:00.000Z';
const NOW = 1_700_000_000_000;

type SessionInput = { id: string; updatedAt: string };
type FileInput = { id: string; size: number; url: string };

/** A completed download: a fresh File carrying `size` bytes. */
function downloaded(size: number): File {
  const file = new File();
  const tracked = fakeFs.entries.at(-1);
  if (tracked) {
    tracked.size = size;
  }
  return file;
}

/** Point each artifact's URL at a completed download of its size. */
function registerDownloads(h: ReturnType<typeof harness>, files: FileInput[]): void {
  for (const file of files) {
    h.downloads.set(file.url, async () => downloaded(file.size));
  }
}

/** One stored message carrying a `file` part per artifact id. */
function messageOf(ids: string[]): { parts: unknown[] } {
  return {
    parts: ids.map(id => ({
      id,
      mime: 'text/plain',
      type: 'file',
      url: `${STORAGE_ORIGIN}/${id}`,
    })),
  };
}

/** Point one session's next stored page at `files`, and its downloads at a hit. */
function setFiles(h: ReturnType<typeof harness>, sessionId: string, files: FileInput[]): void {
  registerDownloads(h, files);
  h.pages.set(sessionId, {
    messages: [
      {
        info: { id: 'message-1' },
        parts: files.map(file => ({
          id: file.id,
          mime: 'text/plain',
          type: 'file',
          url: file.url,
        })),
      },
    ],
    nextCursor: null,
  });
}

function harness(overrides: Partial<ArtifactMirrorSyncDeps> = {}) {
  const store = new Map<string, string>();
  const applied: ArtifactMirrorManifest[] = [];
  const appliedOptions: ArtifactMirrorApplyOptions[] = [];
  // What the snapshot reports about the tree it found. This suite keeps paths in
  // a set, not a real tree, so a case that needs the snapshot to have repaired
  // something says so instead of modelling the repair; anything else gets the
  // report of a snapshot that found the tree as it left it.
  let repaired = false;
  const sessions: SessionInput[] = [];
  const pages = new Map<string, { messages: unknown[]; nextCursor: string | null }>();
  const downloads = new Map<string, () => Promise<File>>();
  const notify = vi.fn<() => void>();
  let now = NOW;

  const listSessions = vi.fn(async () => ({
    cliSessions: sessions.map(session => ({
      session_id: session.id,
      title: `Session ${session.id}`,
      updated_at: session.updatedAt,
    })),
    nextCursor: null,
  }));
  const getSessionMessagesPage = vi.fn(async (input: { session_id: string }) => {
    const page = pages.get(input.session_id) ?? { messages: [], nextCursor: null };
    return { history: { messages: page.messages, nextCursor: page.nextCursor } };
  });
  const downloadFile = vi.fn(async (url: string) => {
    const download = downloads.get(url);
    if (!download) {
      throw new Error(`unexpected download: ${url}`);
    }
    return download();
  });

  const listStateKeys = vi.fn(async (scope: string) => {
    const prefix = `${scope}/`;
    return [...store.keys()]
      .filter(key => key.startsWith(prefix))
      .map(key => key.slice(prefix.length));
  });
  const readState = vi.fn(
    async (scope: string, key: string) => store.get(`${scope}/${key}`) ?? null
  );
  const readStateItems = vi.fn(async (scope: string, keys: readonly string[]) => {
    const found = new Map<string, string>();
    for (const key of keys) {
      const value = store.get(`${scope}/${key}`);
      if (value !== undefined) {
        found.set(key, value);
      }
    }
    return found;
  });
  const removeStateItems = vi.fn(async (scope: string, keys: readonly string[]) => {
    for (const key of keys) {
      store.delete(`${scope}/${key}`);
    }
  });
  const writeStateItems = vi.fn(
    async (scope: string, items: readonly { readonly k: string; readonly value: string }[]) => {
      for (const item of items) {
        store.set(`${scope}/${item.k}`, item.value);
      }
    }
  );

  const deps: ArtifactMirrorSyncDeps = {
    applySnapshot: (manifest, options = {}) => {
      applied.push(manifest);
      appliedOptions.push(options);
      return repaired;
    },
    downloadFile,
    getSessionMessagesPage,
    listSessions,
    listStateKeys,
    mirrorSessionDir: () => new Directory('file:///mirror/sessions'),
    notify,
    now: () => now,
    presignAttachmentDownload: vi.fn(async () => ({ signedUrl: `${STORAGE_ORIGIN}/signed` })),
    readState,
    readStateItems,
    // The index on disk is whatever the last applied snapshot set it to: the
    // mirror writes exactly the bytes it was handed, so a second run sees the
    // first run's manifest and bytes the way the device would.
    readSnapshot: () => {
      const manifest = applied.at(-1);
      const bytes = appliedOptions.at(-1)?.bytes;
      return manifest !== undefined && bytes !== undefined ? { bytes, manifest } : null;
    },
    removeStateItems,
    resolveUserId: () => USER_ID,
    writeStateItems,
    ...overrides,
  };

  return {
    applied,
    appliedOptions,
    deps,
    downloadFile,
    downloads,
    getSessionMessagesPage,
    listSessions,
    listStateKeys,
    notify,
    pages,
    readState,
    readStateItems,
    removeStateItems,
    sessions,
    store,
    writeStateItems,
    lastManifest: (): ArtifactMirrorManifest => {
      const manifest = applied.at(-1);
      if (!manifest) {
        throw new Error('no snapshot was applied');
      }
      return manifest;
    },
    setNow: (value: number) => {
      now = value;
    },
    setRepaired: (value: boolean) => {
      repaired = value;
    },
  };
}

/** The artifact ids one session's folder holds in a snapshot. */
function sessionFiles(manifest: ArtifactMirrorManifest, sessionId: string): string[] {
  const session = manifest.sessions.find(entry => entry.id === sessionId);
  return session?.files.map(file => file.id) ?? [];
}

function sessionIds(manifest: ArtifactMirrorManifest): string[] {
  return manifest.sessions.map(session => session.id);
}

type StoredSessionState = {
  attempts: Record<string, number>;
  cursor: string | null;
  done: boolean;
  files: { id: string }[];
  lastAdvancedAt: number | null;
  terminal: Record<string, string>;
  updatedAt: string;
};

const CACHE_SCOPE = readCacheScope(USER_ID);
const LEGACY_KEY_NAME = `artifact-mirror:${USER_ID}`;
const META_KEY_NAME = `artifact-mirror:${USER_ID}:meta`;
const SESSION_KEY_NAME_PREFIX = `artifact-mirror:${USER_ID}:session:`;
/** Legacy monolithic row key, still seeded by migration cases. */
const SYNC_STATE_KEY = `${CACHE_SCOPE}/${LEGACY_KEY_NAME}`;
const SYNC_META_KEY = `${CACHE_SCOPE}/${META_KEY_NAME}`;
const SESSION_KEY_PREFIX = `${CACHE_SCOPE}/${SESSION_KEY_NAME_PREFIX}`;

function sessionStateKey(sessionId: string): string {
  return `${SESSION_KEY_PREFIX}${sessionId}`;
}

function sessionStateKeyForUser(userId: string, sessionId: string): string {
  return `${readCacheScope(userId)}/artifact-mirror:${userId}:session:${sessionId}`;
}

type SeededSessionOptions = {
  attempts?: Record<string, number>;
  cursor?: string | null;
  done?: boolean;
  fileIds: string[];
  filesOnDisk?: boolean;
  lastAdvancedAt?: number | null;
  terminal?: Record<string, string>;
  updatedAt: string;
  userId?: string;
};

/** Seed a session row with its files already materialized on disk. */
function seedStoredSession(
  h: ReturnType<typeof harness>,
  sessionId: string,
  options: SeededSessionOptions
): void {
  const userId = options.userId ?? USER_ID;
  if (options.filesOnDisk !== false) {
    for (const fileId of options.fileIds) {
      new File(`file:///mirror/sessions/${sessionId}`, fileId).create();
    }
  }
  h.store.set(
    sessionStateKeyForUser(userId, sessionId),
    JSON.stringify({
      attempts: options.attempts ?? {},
      cursor: options.cursor ?? null,
      done: options.done ?? true,
      files: options.fileIds.map(id => ({ id, mime: 'text/plain', size: 10 })),
      lastAdvancedAt: options.lastAdvancedAt ?? null,
      terminal: options.terminal ?? {},
      updatedAt: options.updatedAt,
    })
  );
}

const mirrorSessionDirForTest = (sessionId: string): Directory =>
  new Directory(`file:///mirror/sessions/${sessionId}`);

type FakeMessagePage = { history: { messages: unknown[]; nextCursor: string | null } };

function deferred<T>() {
  return Promise.withResolvers<T>();
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

/** The crawl state one session has in the persisted row, read as the run wrote it. */
function storedSession(store: Map<string, string>, sessionId: string): StoredSessionState {
  const raw = store.get(sessionStateKey(sessionId));
  if (raw === undefined) {
    throw new Error(`no state was persisted for ${sessionId}`);
  }
  // The row is the engine's own JSON round trip, so this reads it back at the
  // shape the engine wrote instead of re-deriving it here.
  return JSON.parse(raw) as StoredSessionState;
}

beforeEach(() => {
  resetArtifactMirrorSyncState();
  setSignOutActive(false);
  fakeFs.reset();
  vi.clearAllMocks();
  manifestStats.serializeCalls = 0;
});

describe('syncArtifactMirror gating', () => {
  it('gates a second run on the interval and lets force through', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });

    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({ status: 'synced' });
    expect(h.listSessions).toHaveBeenCalledWith({
      limit: MIRROR_SESSION_LIMIT,
      orderBy: 'updated_at',
    });
    expect(h.notify).toHaveBeenCalledOnce();

    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS - 1);
    expect(await syncArtifactMirror({ deps: h.deps })).toEqual({
      status: 'skipped',
      reason: 'interval',
    });
    expect(h.listSessions).toHaveBeenCalledTimes(1);

    expect(await syncArtifactMirror({ force: true, deps: h.deps })).toMatchObject({
      status: 'synced',
    });
    expect(h.listSessions).toHaveBeenCalledTimes(2);

    // The forced run re-stamped `lastRunAt`, so the next unforced call must
    // wait a full interval from that run, not from the first one.
    h.setNow(NOW + 2 * MIRROR_SYNC_MIN_INTERVAL_MS);
    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({ status: 'synced' });
    expect(h.listSessions).toHaveBeenCalledTimes(3);
  });

  it('returns the running promise instead of starting a second run', async () => {
    // The first run parks inside `listSessions` until the test releases it, so
    // the second call must observe a run that is still in flight.
    const release = vi.fn<() => void>();
    const gate = new Promise<void>(resolve => {
      release.mockImplementation(resolve);
    });
    const listSessions = vi.fn(async () => {
      await gate;
      return { cliSessions: [], nextCursor: null };
    });
    const h = harness({ listSessions });

    const first = syncArtifactMirror({ force: true, deps: h.deps });
    const second = syncArtifactMirror({ force: true, deps: h.deps });

    expect(second).toBe(first);
    release();
    await expect(first).resolves.toMatchObject({ status: 'synced' });
    expect(listSessions).toHaveBeenCalledTimes(1);
  });

  it('skips without a signed-in user', async () => {
    const h = harness({ resolveUserId: () => null });

    expect(await syncArtifactMirror({ force: true, deps: h.deps })).toEqual({
      status: 'skipped',
      reason: 'no-user',
    });
    expect(h.listSessions).not.toHaveBeenCalled();
  });
});

describe('syncArtifactMirror crawling', () => {
  it.each([null, 'c2'])('retries folder creation without advancing to %s', async nextCursor => {
    const directory = new Directory('file:///mirror/sessions/s1');
    const create = vi.spyOn(directory, 'create');
    const h = harness({ mirrorSessionDir: () => directory });
    h.sessions.push({ id: 's1', updatedAt: T1 });
    h.pages.set('s1', { messages: [], nextCursor: 'c1' });
    await syncArtifactMirror({ deps: h.deps });

    setFiles(h, 's1', [{ id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` }]);
    h.pages.set('s1', { messages: [messageOf(['f1'])], nextCursor });
    create.mockImplementationOnce(() => {
      throw new Error('temporary filesystem failure');
    });
    expect(await syncArtifactMirror({ force: true, deps: h.deps })).toMatchObject({
      status: 'synced',
      failed: 1,
      files: 0,
    });
    expect(h.downloadFile).not.toHaveBeenCalled();
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual([]);

    expect(await syncArtifactMirror({ force: true, deps: h.deps })).toMatchObject({
      status: 'synced',
      failed: 0,
      files: 1,
    });
    expect(h.getSessionMessagesPage).toHaveBeenCalledTimes(3);
    expect(h.getSessionMessagesPage).toHaveBeenLastCalledWith({ session_id: 's1', cursor: 'c1' });
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(['f1']);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('resolves and creates the session folder once for a multi-artifact page', async () => {
    const directory = new Directory('file:///mirror/sessions/s1');
    const create = vi.spyOn(directory, 'create');
    const mirrorSessionDir = vi.fn(() => directory);
    const h = harness({ mirrorSessionDir });
    h.sessions.push({ id: 's1', updatedAt: T1 });
    const files = ['f0', 'f1', 'f2'].map(id => ({
      id,
      size: 10,
      url: `${STORAGE_ORIGIN}/${id}`,
    }));
    setFiles(h, 's1', files);

    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      files: files.length,
      failed: 0,
    });
    expect(mirrorSessionDir).toHaveBeenCalledTimes(1);
    expect(mirrorSessionDir).toHaveBeenCalledWith('s1');
    expect(create).toHaveBeenCalledTimes(1);
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(files.map(file => file.id));
  });

  it('marks every artifact retryable when the page folder cannot be created', async () => {
    const directory = new Directory('file:///mirror/sessions/s1');
    const create = vi.spyOn(directory, 'create');
    const mirrorSessionDir = vi.fn(() => directory);
    const h = harness({ mirrorSessionDir });
    h.sessions.push({ id: 's1', updatedAt: T1 });
    const files = ['f0', 'f1'].map(id => ({
      id,
      size: 10,
      url: `${STORAGE_ORIGIN}/${id}`,
    }));
    setFiles(h, 's1', files);
    create.mockImplementationOnce(() => {
      throw new Error('temporary filesystem failure');
    });

    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      failed: files.length,
      files: 0,
    });
    expect(mirrorSessionDir).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
    expect(h.downloadFile).not.toHaveBeenCalled();
    expect(storedSession(h.store, 's1')).toMatchObject({ cursor: null, done: false });
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual([]);

    expect(await syncArtifactMirror({ force: true, deps: h.deps })).toMatchObject({
      status: 'synced',
      failed: 0,
      files: files.length,
    });
    expect(mirrorSessionDir).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenCalledTimes(2);
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(files.map(file => file.id));
  });

  it('scopes folder-creation failures to candidates attempted within the run budget', async () => {
    const directory = new Directory('file:///mirror/sessions/s2');
    const create = vi.spyOn(directory, 'create').mockImplementation(() => {
      throw new Error('temporary filesystem failure');
    });
    const mirrorSessionDir = vi.fn((sessionId: string) =>
      sessionId === 's1' ? new Directory('file:///mirror/sessions/s1') : directory
    );
    const presignAttachmentDownload = vi.fn(async () => ({
      signedUrl: `${STORAGE_ORIGIN}/signed`,
    }));
    const h = harness({ mirrorSessionDir, presignAttachmentDownload });
    h.sessions.push({ id: 's1', updatedAt: T1 }, { id: 's2', updatedAt: T1 });
    const s1Files = Array.from({ length: MAX_ARTIFACTS_PER_RUN - 1 }, (_, index) => ({
      id: `s1f${index}`,
      size: 1,
      url: `${STORAGE_ORIGIN}/s1f${index}`,
    }));
    setFiles(h, 's1', s1Files);
    h.pages.set('s2', {
      messages: [
        {
          parts: [
            {
              id: 's2f0',
              mime: 'image/png',
              type: 'file',
              url: 'file:///tmp/attachments/s2/user-1/00000000-0000-4000-8000-000000000051/shot.png',
            },
            {
              id: 's2f1',
              mime: 'image/png',
              type: 'file',
              url: 'file:///tmp/attachments/s2/user-1/00000000-0000-4000-8000-000000000052/shot.png',
            },
          ],
        },
      ],
      nextCursor: null,
    });

    expect(await syncArtifactMirror({ force: true, deps: h.deps })).toMatchObject({
      status: 'synced',
      failed: 1,
      files: s1Files.length,
    });
    expect(create).toHaveBeenCalledTimes(1);
    expect(presignAttachmentDownload).not.toHaveBeenCalled();
    expect(storedSession(h.store, 's1').done).toBe(true);
    expect(storedSession(h.store, 's2')).toMatchObject({ cursor: null, done: false });
  });

  it('keeps a missing browsable container a successful no-op', async () => {
    const h = harness({ mirrorSessionDir: () => null });
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(h, 's1', [{ id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` }]);

    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      failed: 0,
      files: 0,
    });
    await syncArtifactMirror({ force: true, deps: h.deps });
    expect(h.getSessionMessagesPage).toHaveBeenCalledTimes(1);
    expect(h.downloadFile).not.toHaveBeenCalled();
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual([]);
  });

  it('does not presign sandbox attachments when the session folder is unavailable', async () => {
    const presignAttachmentDownload = vi.fn(async () => ({
      signedUrl: `${STORAGE_ORIGIN}/signed`,
    }));
    const h = harness({ mirrorSessionDir: () => null, presignAttachmentDownload });
    h.sessions.push({ id: 's1', updatedAt: T1 });
    h.pages.set('s1', {
      messages: [
        {
          parts: [
            {
              id: 'f1',
              mime: 'image/png',
              type: 'file',
              url: 'file:///tmp/attachments/s1/user-1/00000000-0000-4000-8000-000000000041/shot.png',
            },
          ],
        },
      ],
      nextCursor: null,
    });

    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      failed: 0,
      files: 0,
    });
    expect(presignAttachmentDownload).not.toHaveBeenCalled();
    expect(h.downloadFile).not.toHaveBeenCalled();
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual([]);
  });

  it('does not presign sandbox attachments when session folder creation fails', async () => {
    const directory = new Directory('file:///mirror/sessions/s1');
    vi.spyOn(directory, 'create').mockImplementation(() => {
      throw new Error('temporary filesystem failure');
    });
    const presignAttachmentDownload = vi.fn(async () => ({
      signedUrl: `${STORAGE_ORIGIN}/signed`,
    }));
    const h = harness({ mirrorSessionDir: () => directory, presignAttachmentDownload });
    h.sessions.push({ id: 's1', updatedAt: T1 });
    h.pages.set('s1', {
      messages: [
        {
          parts: [
            {
              id: 'f1',
              mime: 'image/png',
              type: 'file',
              url: 'file:///tmp/attachments/s1/user-1/00000000-0000-4000-8000-000000000042/shot.png',
            },
          ],
        },
      ],
      nextCursor: null,
    });

    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      failed: 1,
      files: 0,
    });
    expect(presignAttachmentDownload).not.toHaveBeenCalled();
    expect(h.downloadFile).not.toHaveBeenCalled();
    expect(storedSession(h.store, 's1').done).toBe(false);
  });

  it('keeps the previous mirror when a download fails and retries it next run', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(h, 's1', [{ id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` }]);

    await syncArtifactMirror({ deps: h.deps });
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(['f1']);

    // The session changed: the page is re-read from the top, the already
    // materialized file is skipped, and the second download fails.
    h.sessions[0] = { id: 's1', updatedAt: T2 };
    setFiles(h, 's1', [
      { id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` },
      { id: 'f2', size: 10, url: `${STORAGE_ORIGIN}/f2` },
    ]);
    h.downloads.set(`${STORAGE_ORIGIN}/f2`, async () => {
      throw new Error('offline');
    });
    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);

    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      failed: 1,
      files: 0,
    });
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(['f1']);
    expect(h.getSessionMessagesPage).toHaveBeenCalledTimes(2);
    expect(h.downloadFile).toHaveBeenCalledWith(`${STORAGE_ORIGIN}/f2`, expect.anything());

    // The retry: the held cursor re-reads the same page and f2 lands.
    h.downloads.set(`${STORAGE_ORIGIN}/f2`, async () => downloaded(10));
    h.setNow(NOW + 2 * MIRROR_SYNC_MIN_INTERVAL_MS);

    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      failed: 0,
      files: 1,
    });
    expect(sessionFiles(h.lastManifest(), 's1').toSorted()).toEqual(['f1', 'f2']);
    expect(h.getSessionMessagesPage).toHaveBeenCalledTimes(3);
  });

  it('stops a page at the per-run artifact cap and finishes it on the next run', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    const files = Array.from({ length: MAX_ARTIFACTS_PER_RUN + 1 }, (_, index) => ({
      id: `f${index}`,
      size: 1,
      url: `${STORAGE_ORIGIN}/f${index}`,
    }));
    setFiles(h, 's1', files);

    await syncArtifactMirror({ deps: h.deps, force: true });

    expect(h.downloadFile).toHaveBeenCalledTimes(MAX_ARTIFACTS_PER_RUN);
    expect(storedSession(h.store, 's1').done).toBe(false);

    await syncArtifactMirror({ deps: h.deps, force: true });

    expect(h.downloadFile).toHaveBeenCalledTimes(MAX_ARTIFACTS_PER_RUN + 1);
    expect(storedSession(h.store, 's1').done).toBe(true);
    expect(sessionFiles(h.lastManifest(), 's1')).toHaveLength(MAX_ARTIFACTS_PER_RUN + 1);
  });

  it('never downloads an artifact whose id is a path', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(h, 's1', [
      { id: '../../manifest.json', size: 1, url: `${STORAGE_ORIGIN}/escape` },
      { id: 'f1', size: 1, url: `${STORAGE_ORIGIN}/f1` },
    ]);

    await syncArtifactMirror({ deps: h.deps, force: true });

    expect(h.downloadFile.mock.calls.map(([url]) => url)).toEqual([`${STORAGE_ORIGIN}/f1`]);
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(['f1']);
  });

  it('does not re-fetch a session whose crawl is done', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(h, 's1', [{ id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` }]);

    await syncArtifactMirror({ deps: h.deps });
    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });

    expect(h.getSessionMessagesPage).toHaveBeenCalledTimes(1);
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(['f1']);
  });

  it('re-reads a session whose mirrored bytes are gone and keeps the ones left', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(h, 's1', [
      { id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` },
      { id: 'f2', size: 20, url: `${STORAGE_ORIGIN}/f2` },
    ]);

    await syncArtifactMirror({ deps: h.deps });
    expect(h.downloadFile).toHaveBeenCalledTimes(2);
    fakeFs.remove('file:///mirror/sessions/f1');
    // Only the first run announced the tree so far.
    expect(h.notify).toHaveBeenCalledOnce();

    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });

    expect(h.getSessionMessagesPage).toHaveBeenCalledTimes(2);
    expect(
      h.downloadFile.mock.calls.filter(([url]) => url === `${STORAGE_ORIGIN}/f2`)
    ).toHaveLength(1);
    expect(sessionFiles(h.lastManifest(), 's1').toSorted()).toEqual(['f1', 'f2']);
    // The re-materialized file may land in a different index position, which is
    // itself a change; either way the provider is told, because the run wrote
    // bytes and the browser has to re-read them.
    expect(h.notify).toHaveBeenCalledTimes(2);
  });

  it('notifies when a repair rewrites a file without changing the index', async () => {
    // The reconcile drops a file whose bytes the device removed, and the crawl
    // materializes it again. When the lost file is the last one in the session,
    // restoring it appends to the same position the index already holds, so the
    // published content is byte-identical while the file behind it is new. The
    // provider still has to be told, which the content comparison alone misses.
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(h, 's1', [
      { id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` },
      { id: 'f2', size: 20, url: `${STORAGE_ORIGIN}/f2` },
    ]);

    await syncArtifactMirror({ deps: h.deps });
    const beforeRepair = h.lastManifest();
    expect(h.notify).toHaveBeenCalledOnce();

    fakeFs.remove('file:///mirror/sessions/f2');
    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });

    // Same index, new bytes: only the new condition announces it.
    expect(h.lastManifest()).toEqual(beforeRepair);
    expect(h.notify).toHaveBeenCalledTimes(2);
  });

  it('keeps reconciling the other sessions when one cannot be inspected', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 }, { id: 's2', updatedAt: T1 });
    setFiles(h, 's1', [{ id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` }]);
    setFiles(h, 's2', [{ id: 'f2', size: 10, url: `${STORAGE_ORIGIN}/f2` }]);

    await syncArtifactMirror({ deps: h.deps });
    fakeFs.remove('file:///mirror/sessions/f1');
    h.deps.mirrorSessionDir = (sessionId: string) => {
      if (sessionId === 's2') {
        throw new Error('the folder could not be read');
      }
      return new Directory('file:///mirror/sessions');
    };

    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    const outcome = await syncArtifactMirror({ deps: h.deps });

    expect(outcome).toMatchObject({ status: 'synced' });
    expect(h.getSessionMessagesPage).toHaveBeenCalledTimes(3);
    expect(h.downloadFile).toHaveBeenCalledTimes(3);
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(['f1']);
    expect(sessionFiles(h.lastManifest(), 's2')).toEqual(['f2']);
  });

  it('restarts a session whose head changed while its crawl was in progress', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    registerDownloads(h, [
      { id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` },
      { id: 'f2', size: 10, url: `${STORAGE_ORIGIN}/f2` },
      { id: 'f3', size: 10, url: `${STORAGE_ORIGIN}/f3` },
    ]);
    // Page one (no cursor) holds the head; page two is reached by its cursor.
    let head = ['f1'];
    h.deps.getSessionMessagesPage = vi.fn(async (input: { cursor?: string }) =>
      input.cursor === undefined
        ? { history: { messages: [messageOf(head)], nextCursor: 'c1' } }
        : { history: { messages: [messageOf(['f3'])], nextCursor: null } }
    );

    // Run one reads page one and leaves the crawl mid-way.
    await syncArtifactMirror({ deps: h.deps });
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(['f1']);

    // The session gains a message while the crawl is mid-way. The saved cursor
    // would hide the new head, so the next run must restart from page one.
    head = ['f1', 'f2'];
    h.sessions[0] = { id: 's1', updatedAt: T2 };
    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });

    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(['f1', 'f2']);
    // The restart re-reads page one but never re-downloads what it already has.
    expect(
      h.downloadFile.mock.calls.filter(([url]) => url === `${STORAGE_ORIGIN}/f1`)
    ).toHaveLength(1);
  });

  it('does not record a retryable failed page as a finished crawl and retries it next run', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    registerDownloads(h, [{ id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` }]);
    let failure: string | null = 'retryable_failure';
    const getSessionMessagesPage = vi.fn(async () =>
      failure === null
        ? { history: { messages: [messageOf(['f1'])], nextCursor: null } }
        : { history: { kind: failure } }
    );
    h.deps.getSessionMessagesPage = getSessionMessagesPage;

    // A retryable failure is not proof that a session has no artifacts: the
    // crawl holds the page so the next run reads it again.
    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      failed: 1,
      files: 0,
    });
    expect(sessionIds(h.lastManifest())).toEqual(['s1']);
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual([]);

    // The page arrives at last: the held cursor re-reads it and f1 lands.
    failure = null;
    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      failed: 0,
      files: 1,
    });
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(['f1']);
    expect(getSessionMessagesPage).toHaveBeenCalledTimes(2);
  });

  it('records a terminal failed page as crawled so it stops spending an advance slot', async () => {
    const h = harness();
    h.sessions.push({ id: 'terminal', updatedAt: T1 }, { id: 's2', updatedAt: T1 });
    registerDownloads(h, [{ id: 'f2', size: 10, url: `${STORAGE_ORIGIN}/f2` }]);
    const getSessionMessagesPage = vi.fn(async (input: { session_id: string }) =>
      input.session_id === 'terminal'
        ? { history: { kind: 'invalid_data' } }
        : { history: { messages: [messageOf(['f2'])], nextCursor: null } }
    );
    h.deps.getSessionMessagesPage = getSessionMessagesPage;

    // Run one reads both pages: the unpageable session is recorded as crawled
    // with no files, and the session behind it still advances.
    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      failed: 1,
      files: 1,
    });
    expect(sessionFiles(h.lastManifest(), 'terminal')).toEqual([]);
    expect(sessionFiles(h.lastManifest(), 's2')).toEqual(['f2']);
    expect(getSessionMessagesPage).toHaveBeenCalledTimes(2);

    // Run two does not re-spend a slot on the terminal session.
    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      failed: 0,
      files: 0,
    });
    expect(getSessionMessagesPage).toHaveBeenCalledTimes(2);
  });

  it('does not persist an artifact URL, including a data: payload, in the crawl state', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(h, 's1', [
      { id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` },
      { id: 'f2', size: 3, url: 'data:text/plain;base64,QUJD' },
    ]);

    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      files: 2,
    });
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(['f1', 'f2']);

    const persisted = [...h.store.values()].join('\n');
    expect(persisted).not.toContain('"url"');
    expect(persisted).not.toContain('base64');
  });

  it('advances at most MAX_SESSIONS_PER_RUN sessions per run', async () => {
    const h = harness();
    h.sessions.push(
      { id: 's1', updatedAt: T1 },
      { id: 's2', updatedAt: T1 },
      { id: 's3', updatedAt: T1 },
      { id: 's4', updatedAt: T1 }
    );
    for (const session of h.sessions) {
      setFiles(h, session.id, [
        { id: `${session.id}-f1`, size: 10, url: `${STORAGE_ORIGIN}/${session.id}` },
      ]);
    }

    await syncArtifactMirror({ deps: h.deps });
    expect(h.getSessionMessagesPage).toHaveBeenCalledTimes(MAX_SESSIONS_PER_RUN);
    expect(sessionIds(h.lastManifest())).toEqual(['s1', 's2', 's3', 's4']);

    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });
    expect(h.getSessionMessagesPage).toHaveBeenCalledTimes(4);
  });

  it('prunes a session that left the list page', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 }, { id: 's2', updatedAt: T1 });
    setFiles(h, 's1', [{ id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` }]);
    setFiles(h, 's2', [{ id: 'f2', size: 10, url: `${STORAGE_ORIGIN}/f2` }]);

    await syncArtifactMirror({ deps: h.deps });
    expect(sessionIds(h.lastManifest())).toEqual(['s1', 's2']);

    h.sessions.length = 1;
    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });

    expect(sessionIds(h.lastManifest())).toEqual(['s1']);
  });

  it('drops the oldest session files over the byte budget but keeps its folder', async () => {
    const perFile = Math.floor(MIRROR_BYTE_BUDGET / 10);
    const h = harness();
    h.sessions.push({ id: 'newer', updatedAt: T2 }, { id: 'older', updatedAt: T1 });
    setFiles(
      h,
      'newer',
      Array.from({ length: 10 }, (_, index) => ({
        id: `n${index}`,
        size: perFile,
        url: `${STORAGE_ORIGIN}/n${index}`,
      }))
    );
    setFiles(h, 'older', [{ id: 'o1', size: perFile, url: `${STORAGE_ORIGIN}/o1` }]);

    await syncArtifactMirror({ deps: h.deps });

    const manifest = h.lastManifest();
    expect(sessionIds(manifest)).toEqual(['newer', 'older']);
    expect(sessionFiles(manifest, 'newer')).toHaveLength(10);
    expect(sessionFiles(manifest, 'older')).toEqual([]);
  });

  it('never downloads past the byte budget of one run', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    const full = MIRROR_BYTE_BUDGET / MAX_ARTIFACT_BYTES;
    setFiles(
      h,
      's1',
      Array.from({ length: full + 1 }, (_, index) => ({
        id: `f${index}`,
        size: index === 0 ? 1 : MAX_ARTIFACT_BYTES,
        url: `${STORAGE_ORIGIN}/f${index}`,
      }))
    );

    await syncArtifactMirror({ deps: h.deps });

    // One byte and nine full artifacts; the tenth would pass the budget.
    expect(h.downloadFile).toHaveBeenCalledTimes(full);
    expect(storedSession(h.store, 's1')).toMatchObject({ done: false });
  });

  it('discards a run that resolves after a sign-out and writes nothing', async () => {
    const mirrorSessionDir = vi.fn(() => new Directory('file:///mirror/sessions'));
    const h = harness({ mirrorSessionDir });
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(h, 's1', [{ id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` }]);
    const original = h.getSessionMessagesPage;
    h.deps.getSessionMessagesPage = vi.fn(async (input: { session_id: string }) => {
      setSignOutActive(true);
      return original(input);
    });

    expect(await syncArtifactMirror({ deps: h.deps })).toEqual({ status: 'discarded' });
    expect(mirrorSessionDir).not.toHaveBeenCalled();
    expect(h.applied).toHaveLength(0);
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.store.size).toBe(0);
  });

  it('removes the bytes a download wrote when a sign-out lands inside the download', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(h, 's1', [{ id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` }]);
    // The sign-out lands inside the download await itself, past the fence that
    // gated starting it, so only the post-await fence can stop the bytes that
    // arrive after teardown already deleted the mirror.
    const targets: { deleted: boolean }[] = [];
    h.deps.downloadFile = vi.fn(async (_url: string, target: File) => {
      setSignOutActive(true);
      targets.push(target as unknown as { deleted: boolean });
      return downloaded(10);
    });

    expect(await syncArtifactMirror({ deps: h.deps })).toEqual({ status: 'discarded' });
    expect(targets).toHaveLength(1);
    expect(targets[0]?.deleted).toBe(true);
    expect(h.applied).toHaveLength(0);
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.store.size).toBe(0);
  });

  it('keeps the bytes a later generation wrote when a stale download finishes', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(h, 's1', [{ id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` }]);

    // The old generation parks inside its download, so the newer generation can
    // finish the same artifact first.
    const releaseOld = vi.fn<() => void>();
    const oldDownload = new Promise<void>(resolve => {
      releaseOld.mockImplementation(resolve);
    });
    const markEntered = vi.fn<() => void>();
    const enteredDownload = new Promise<void>(resolve => {
      markEntered.mockImplementation(resolve);
    });
    const canonical = 'file:///mirror/sessions/f1';
    let firstDownload = true;
    h.deps.downloadFile = vi.fn(async (_url: string) => {
      if (firstDownload) {
        firstDownload = false;
        markEntered();
        await oldDownload;
      }
      return downloaded(10);
    });

    const oldRun = syncArtifactMirror({ force: true, deps: h.deps });
    // Wait until the old generation is provably inside its download, so the
    // sign-out below lands after the fence that gated starting it.
    await enteredDownload;

    // Sign out and back in while the old download is still parked: the epoch it
    // captured is stale, and teardown has dropped the single-flight memo, so the
    // next run is a new generation writing the same canonical path.
    setSignOutActive(true);
    bumpAuthEpoch();
    setSignOutActive(false);
    resetArtifactMirrorSyncState();

    expect(await syncArtifactMirror({ force: true, deps: h.deps })).toMatchObject({
      status: 'synced',
      files: 1,
    });
    expect(fakeFs.deleted(canonical)).toBe(false);

    releaseOld();
    expect(await oldRun).toEqual({ status: 'discarded' });

    // The stale run may only remove bytes it wrote itself: the file the newer
    // generation published is still on disk and still in its manifest.
    expect(fakeFs.deleted(canonical)).toBe(false);
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(['f1']);
  });

  it('does not signal the provider when a sign-out lands inside the state write', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(h, 's1', [{ id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` }]);
    h.deps.writeStateItems = vi.fn(async () => {
      setSignOutActive(true);
    });

    expect(await syncArtifactMirror({ deps: h.deps })).toEqual({ status: 'discarded' });
    expect(h.notify).not.toHaveBeenCalled();
  });
});

describe('syncArtifactMirror session prefetch', () => {
  it('prefetches selected pages concurrently from saved cursors and materializes in selection order', async () => {
    const h = harness();
    h.sessions.push(
      { id: 's1', updatedAt: T1 },
      { id: 's2', updatedAt: T1 },
      { id: 's3', updatedAt: T1 },
      { id: 's4', updatedAt: T1 },
      { id: 's5', updatedAt: T1 }
    );
    seedStoredSession(h, 's1', {
      cursor: 'c1',
      done: false,
      fileIds: [],
      lastAdvancedAt: 100,
      updatedAt: T1,
    });
    seedStoredSession(h, 's2', {
      cursor: 'c2',
      done: false,
      fileIds: [],
      lastAdvancedAt: 50,
      updatedAt: T1,
    });
    seedStoredSession(h, 's3', {
      cursor: 'c3',
      done: true,
      fileIds: [],
      lastAdvancedAt: 10,
      updatedAt: T1,
    });
    seedStoredSession(h, 's4', {
      cursor: 'c4',
      done: false,
      fileIds: [],
      lastAdvancedAt: 200,
      updatedAt: T1,
    });
    seedStoredSession(h, 's5', {
      cursor: 'c5',
      done: false,
      fileIds: [],
      lastAdvancedAt: 300,
      updatedAt: T1,
    });

    const requests: { cursor?: string; session_id: string }[] = [];
    const pending = new Map<string, ReturnType<typeof deferred<FakeMessagePage>>>();
    const allStarted = Promise.withResolvers<undefined>();
    const getSessionMessagesPage = vi.fn((input: { cursor?: string; session_id: string }) => {
      requests.push(input);
      const page = deferred<FakeMessagePage>();
      pending.set(input.session_id, page);
      if (requests.length === MAX_SESSIONS_PER_RUN) {
        allStarted.resolve(undefined);
      }
      return page.promise;
    });
    h.deps.getSessionMessagesPage = getSessionMessagesPage;

    const downloadStarted = Promise.withResolvers<undefined>();
    const releaseDownload = deferred<File>();
    h.downloads.set(`${STORAGE_ORIGIN}/f2`, () => {
      downloadStarted.resolve(undefined);
      return releaseDownload.promise;
    });
    registerDownloads(h, [
      { id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` },
      { id: 'f4', size: 10, url: `${STORAGE_ORIGIN}/f4` },
    ]);

    const run = syncArtifactMirror({ deps: h.deps });
    await allStarted.promise;
    expect(requests).toEqual([
      { session_id: 's2', cursor: 'c2' },
      { session_id: 's1', cursor: 'c1' },
      { session_id: 's4', cursor: 'c4' },
    ]);
    expect(h.downloadFile).not.toHaveBeenCalled();

    // Resolve the last selected page first: it must wait for the earlier pages
    // before any of its files are materialized.
    pending.get('s4')?.resolve({
      history: { messages: [messageOf(['f4'])], nextCursor: 'n4' },
    });
    await flushMicrotasks();
    expect(h.downloadFile).not.toHaveBeenCalled();

    // The first page starts materializing while the second page is still in
    // flight, and holds the next page behind its in-flight download.
    pending.get('s2')?.resolve({
      history: { messages: [messageOf(['f2'])], nextCursor: 'n2' },
    });
    await downloadStarted.promise;
    pending.get('s1')?.resolve({
      history: { messages: [messageOf(['f1'])], nextCursor: 'n1' },
    });
    await flushMicrotasks();
    expect(h.downloadFile.mock.calls.map(([url]) => url)).toEqual([`${STORAGE_ORIGIN}/f2`]);

    releaseDownload.resolve(downloaded(10));
    expect(await run).toMatchObject({ status: 'synced', files: 3, failed: 0 });
    expect(getSessionMessagesPage).toHaveBeenCalledTimes(MAX_SESSIONS_PER_RUN);
    expect(sessionIds(h.lastManifest())).toEqual(['s1', 's2', 's3', 's4', 's5']);
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(['f1']);
    expect(sessionFiles(h.lastManifest(), 's2')).toEqual(['f2']);
    expect(sessionFiles(h.lastManifest(), 's3')).toEqual([]);
    expect(sessionFiles(h.lastManifest(), 's4')).toEqual(['f4']);
    expect(sessionFiles(h.lastManifest(), 's5')).toEqual([]);
    expect(storedSession(h.store, 's1')).toMatchObject({ cursor: 'n1', done: false });
    expect(storedSession(h.store, 's2')).toMatchObject({ cursor: 'n2', done: false });
    expect(storedSession(h.store, 's3')).toMatchObject({ cursor: 'c3', done: true });
    expect(storedSession(h.store, 's4')).toMatchObject({ cursor: 'n4', done: false });
    expect(storedSession(h.store, 's5')).toMatchObject({ cursor: 'c5', done: false });
  });

  it('shares one run budget across prefetched pages in selection order', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 }, { id: 's2', updatedAt: T1 });
    seedStoredSession(h, 's1', {
      cursor: 'c1',
      done: false,
      fileIds: [],
      lastAdvancedAt: 1,
      updatedAt: T1,
    });
    seedStoredSession(h, 's2', {
      cursor: 'c2',
      done: false,
      fileIds: [],
      lastAdvancedAt: 2,
      updatedAt: T1,
    });
    const files = Array.from({ length: MAX_ARTIFACTS_PER_RUN }, (_, index) => ({
      id: `f${index}`,
      size: 1,
      url: `${STORAGE_ORIGIN}/f${index}`,
    }));
    registerDownloads(h, [...files, { id: 'g1', size: 1, url: `${STORAGE_ORIGIN}/g1` }]);
    const getSessionMessagesPage = vi.fn(async (input: { session_id: string }) =>
      input.session_id === 's1'
        ? { history: { messages: [messageOf(files.map(file => file.id))], nextCursor: 'n1' } }
        : { history: { messages: [messageOf(['g1'])], nextCursor: 'n2' } }
    );
    h.deps.getSessionMessagesPage = getSessionMessagesPage;

    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      files: MAX_ARTIFACTS_PER_RUN,
      failed: 0,
    });
    expect(getSessionMessagesPage).toHaveBeenCalledTimes(2);
    expect(h.downloadFile).toHaveBeenCalledTimes(MAX_ARTIFACTS_PER_RUN);
    expect(h.downloadFile).not.toHaveBeenCalledWith(`${STORAGE_ORIGIN}/g1`, expect.anything());
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(files.map(file => file.id));
    expect(sessionFiles(h.lastManifest(), 's2')).toEqual([]);
    expect(storedSession(h.store, 's1')).toMatchObject({ cursor: 'n1', done: false });
    expect(storedSession(h.store, 's2')).toMatchObject({ cursor: 'c2', done: false });
  });

  it('observes a rejected prefetch at its ordered turn and keeps failed-run state', async () => {
    const h = harness();
    h.sessions.push(
      { id: 's1', updatedAt: T1 },
      { id: 's2', updatedAt: T1 },
      { id: 's3', updatedAt: T1 }
    );
    for (const id of ['s1', 's2', 's3']) {
      seedStoredSession(h, id, { cursor: `c-${id}`, done: false, fileIds: [], updatedAt: T1 });
    }
    const before = new Map(h.store);
    const pending = new Map<string, ReturnType<typeof deferred<FakeMessagePage>>>();
    const allStarted = Promise.withResolvers<undefined>();
    h.deps.getSessionMessagesPage = vi.fn((input: { session_id: string }) => {
      const page = deferred<FakeMessagePage>();
      pending.set(input.session_id, page);
      if (pending.size === 3) {
        allStarted.resolve(undefined);
      }
      return page.promise;
    });

    const run = syncArtifactMirror({ deps: h.deps });
    let settled = false;
    const tracked = (async () => {
      await run;
      settled = true;
    })();
    await allStarted.promise;

    // A later rejection is handled immediately and does not settle the run
    // ahead of the earlier pending read.
    pending.get('s3')?.reject(new Error('s3 unavailable'));
    pending.get('s2')?.reject(new Error('s2 unavailable'));
    await flushMicrotasks();
    expect(settled).toBe(false);

    // Resolving the first page lets the loop reach s2's rejection at its turn.
    pending.get('s1')?.resolve({ history: { messages: [], nextCursor: 'n1' } });
    expect(await run).toEqual({ status: 'failed' });
    await tracked;
    expect(h.applied).toHaveLength(0);
    expect(h.notify).not.toHaveBeenCalled();
    for (const [key, value] of before) {
      expect(h.store.get(key)).toBe(value);
    }
    expect(JSON.parse(h.store.get(SYNC_META_KEY) ?? '{}')).toEqual({ lastRunAt: NOW });
  });

  it('discards a run whose prefetched reads resolve after sign-out', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 }, { id: 's2', updatedAt: T1 });
    const pending = new Map<string, ReturnType<typeof deferred<FakeMessagePage>>>();
    const allStarted = Promise.withResolvers<undefined>();
    h.deps.getSessionMessagesPage = vi.fn((input: { session_id: string }) => {
      const page = deferred<FakeMessagePage>();
      pending.set(input.session_id, page);
      if (pending.size === 2) {
        allStarted.resolve(undefined);
      }
      return page.promise;
    });
    registerDownloads(h, [
      { id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` },
      { id: 'f2', size: 10, url: `${STORAGE_ORIGIN}/f2` },
    ]);

    const run = syncArtifactMirror({ deps: h.deps });
    await allStarted.promise;
    setSignOutActive(true);
    pending.get('s1')?.resolve({
      history: { messages: [messageOf(['f1'])], nextCursor: 'n1' },
    });
    pending.get('s2')?.resolve({
      history: { messages: [messageOf(['f2'])], nextCursor: 'n2' },
    });

    expect(await run).toEqual({ status: 'discarded' });
    expect(h.downloadFile).not.toHaveBeenCalled();
    expect(h.applied).toHaveLength(0);
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.store.size).toBe(0);
    expect(fakeFs.created('file:///mirror/sessions/f1')).toBe(false);
    expect(fakeFs.created('file:///mirror/sessions/f2')).toBe(false);
  });
});

describe('syncArtifactMirror concurrent materialization', () => {
  it('downloads a page with bounded concurrency instead of serially', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    const files = Array.from({ length: MAX_CONCURRENT_ARTIFACT_DOWNLOADS + 2 }, (_, index) => ({
      id: `f${index}`,
      size: 10,
      url: `${STORAGE_ORIGIN}/f${index}`,
    }));
    setFiles(h, 's1', files);
    let inFlight = 0;
    let peak = 0;
    h.deps.downloadFile = vi.fn(async (_url: string) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise<void>(resolve => {
        setTimeout(resolve, 0);
      });
      inFlight -= 1;
      return downloaded(10);
    });

    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      files: files.length,
    });
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(MAX_CONCURRENT_ARTIFACT_DOWNLOADS);
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(files.map(file => file.id));
  });

  it('keeps manifest order when page downloads finish out of order', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(h, 's1', [
      { id: 'f0', size: 10, url: `${STORAGE_ORIGIN}/f0` },
      { id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` },
      { id: 'f2', size: 10, url: `${STORAGE_ORIGIN}/f2` },
    ]);
    const delayById: Record<string, number> = { f0: 20, f1: 10, f2: 0 };
    h.deps.downloadFile = vi.fn(async (url: string) => {
      const id = url.slice(url.lastIndexOf('/') + 1);
      await new Promise<void>(resolve => {
        setTimeout(resolve, delayById[id] ?? 0);
      });
      return downloaded(10);
    });

    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({ status: 'synced' });
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(['f0', 'f1', 'f2']);
  });

  it('deletes completed but unpromoted staging files when sign-out lands mid-page', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(h, 's1', [
      { id: 'f0', size: 10, url: `${STORAGE_ORIGIN}/f0` },
      { id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` },
      { id: 'f2', size: 10, url: `${STORAGE_ORIGIN}/f2` },
    ]);
    const targets: { deleted: boolean }[] = [];
    h.deps.downloadFile = vi.fn(async (url: string, target: File) => {
      const id = url.slice(url.lastIndexOf('/') + 1);
      targets.push(target as unknown as { deleted: boolean });
      if (id !== 'f0') {
        await new Promise<void>(resolve => {
          setTimeout(resolve, 0);
        });
        if (id === 'f1') {
          setSignOutActive(true);
        }
      }
      return downloaded(10);
    });

    expect(await syncArtifactMirror({ deps: h.deps })).toEqual({ status: 'discarded' });
    expect(targets.length).toBeGreaterThan(0);
    expect(targets.every(target => target.deleted)).toBe(true);
    expect(fakeFs.created('file:///mirror/sessions/f0')).toBe(false);
    expect(fakeFs.created('file:///mirror/sessions/f1')).toBe(false);
    expect(h.applied).toHaveLength(0);
    expect(h.store.size).toBe(0);
  });

  it('deduplicates repeated artifact ids in a page before worker dispatch', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(h, 's1', [
      { id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` },
      { id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` },
      { id: 'f2', size: 10, url: `${STORAGE_ORIGIN}/f2` },
    ]);

    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      files: 2,
      failed: 0,
    });
    expect(h.downloadFile).toHaveBeenCalledTimes(2);
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(['f1', 'f2']);
  });

  it('presigns and deduplicates a page of sandbox attachments before any download starts', async () => {
    const uuids = [
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000002',
      '00000000-0000-4000-8000-000000000003',
      '00000000-0000-4000-8000-000000000004',
      '00000000-0000-4000-8000-000000000005',
    ] as const;
    const sandboxUrl = (uuid: string, filename: string) =>
      `file:///tmp/attachments/s1/user-1/${uuid}/${filename}`;
    const artifacts = [
      { id: 'f0', uuid: uuids[0], filename: 'a.png' },
      { id: 'f1', uuid: uuids[1], filename: 'b.png' },
      { id: 'f2', uuid: uuids[2], filename: 'c.png' },
      { id: 'f3', uuid: uuids[3], filename: 'd.png' },
      { id: 'f4', uuid: uuids[4], filename: 'e.png' },
      // A second artifact id referencing the same attachment shares one presign.
      { id: 'f5', uuid: uuids[0], filename: 'a.png' },
    ];
    const events: string[] = [];
    const presignAttachmentDownload = vi.fn(
      async (input: { filename: string; messageUuid: string }) => {
        events.push(`presign:${input.messageUuid}/${input.filename}`);
        return { signedUrl: `${STORAGE_ORIGIN}/${input.messageUuid}/${input.filename}` };
      }
    );
    const h = harness({ presignAttachmentDownload });
    h.sessions.push({ id: 's1', updatedAt: T1 });
    h.pages.set('s1', {
      messages: [
        {
          parts: artifacts.map(artifact => ({
            id: artifact.id,
            mime: 'image/png',
            type: 'file',
            url: sandboxUrl(artifact.uuid, artifact.filename),
          })),
        },
      ],
      nextCursor: null,
    });
    for (const artifact of artifacts) {
      h.downloads.set(`${STORAGE_ORIGIN}/${artifact.uuid}/${artifact.filename}`, async () =>
        downloaded(10)
      );
    }
    const downloadFile = h.downloadFile;
    h.deps.downloadFile = vi.fn(async (url: string) => {
      events.push('download');
      return downloadFile(url);
    });

    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      files: artifacts.length,
      failed: 0,
    });

    const firstDownload = events.indexOf('download');
    expect(firstDownload).toBeGreaterThan(0);
    expect(events.slice(0, firstDownload).every(event => event.startsWith('presign:'))).toBe(true);
    expect(events.slice(firstDownload).some(event => event.startsWith('presign:'))).toBe(false);
    expect(presignAttachmentDownload).toHaveBeenCalledTimes(uuids.length);
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(artifacts.map(artifact => artifact.id));
  });

  it('isolates synchronous and asynchronous presign failures per artifact', async () => {
    const uuids = [
      '00000000-0000-4000-8000-000000000011',
      '00000000-0000-4000-8000-000000000012',
      '00000000-0000-4000-8000-000000000013',
      '00000000-0000-4000-8000-000000000014',
    ] as const;
    const sandboxUrl = (uuid: string, filename: string) =>
      `file:///tmp/attachments/s1/user-1/${uuid}/${filename}`;
    const presignAttachmentDownload = vi.fn(
      (input: { filename: string; messageUuid: string }): Promise<{ signedUrl: string }> => {
        if (input.filename === 'missing.png') {
          return Promise.reject(
            Object.assign(new Error('the attachment is gone'), { data: { code: 'NOT_FOUND' } })
          );
        }
        if (input.filename === 'sync-error.png') {
          throw new Error('synchronous presign failure');
        }
        if (input.filename === 'async-error.png') {
          return Promise.reject(new Error('asynchronous presign failure'));
        }
        return Promise.resolve({ signedUrl: `${STORAGE_ORIGIN}/${input.filename}` });
      }
    );
    const h = harness({ presignAttachmentDownload });
    h.sessions.push({ id: 's1', updatedAt: T1 });
    const files: { id: string; filename: string; uuid: string }[] = [
      { id: 'missing', filename: 'missing.png', uuid: uuids[0] },
      { id: 'sync', filename: 'sync-error.png', uuid: uuids[1] },
      { id: 'async', filename: 'async-error.png', uuid: uuids[2] },
      { id: 'ok', filename: 'ok.png', uuid: uuids[3] },
    ];
    h.pages.set('s1', {
      messages: [
        {
          parts: files.map(file => ({
            id: file.id,
            mime: 'image/png',
            type: 'file',
            url: sandboxUrl(file.uuid, file.filename),
          })),
        },
      ],
      nextCursor: null,
    });
    h.downloads.set(`${STORAGE_ORIGIN}/ok.png`, async () => downloaded(10));

    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      files: 1,
      failed: 3,
    });
    expect(presignAttachmentDownload).toHaveBeenCalledTimes(files.length);
    expect(h.downloadFile).toHaveBeenCalledTimes(1);
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(['ok']);
    const state = storedSession(h.store, 's1');
    expect(state.terminal).toEqual({ missing: 'missing' });
    expect(state.attempts).toEqual({ async: 1, sync: 1 });
    expect(state).toMatchObject({ cursor: null, done: false });
  });

  it('does not presign candidates beyond the per-run artifact budget', async () => {
    const files = Array.from({ length: MAX_ARTIFACTS_PER_RUN + 1 }, (_, index) => {
      const uuid = `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
      return {
        id: `f${index}`,
        url: `file:///tmp/attachments/s1/user-1/${uuid}/f${index}.png`,
      };
    });
    const presignAttachmentDownload = vi.fn(async (input: { filename: string }) => ({
      signedUrl: `${STORAGE_ORIGIN}/${input.filename}`,
    }));
    const h = harness({ presignAttachmentDownload });
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(
      h,
      's1',
      files.map(file => ({ ...file, size: 1 }))
    );
    for (const file of files) {
      h.downloads.set(`${STORAGE_ORIGIN}/f${file.id.slice(1)}.png`, async () => downloaded(1));
    }

    await syncArtifactMirror({ force: true, deps: h.deps });

    expect(presignAttachmentDownload).toHaveBeenCalledTimes(MAX_ARTIFACTS_PER_RUN);
    expect(h.downloadFile).toHaveBeenCalledTimes(MAX_ARTIFACTS_PER_RUN);
    expect(storedSession(h.store, 's1').done).toBe(false);
  });

  it('does not presign sandbox candidates the byte budget cannot attempt', async () => {
    const presignAttachmentDownload = vi.fn(async (input: { filename: string }) => ({
      signedUrl: `${STORAGE_ORIGIN}/${input.filename}`,
    }));
    const h = harness({ presignAttachmentDownload });
    h.sessions.push({ id: 's1', updatedAt: T1 });
    const files = Array.from({ length: MAX_ARTIFACTS_PER_RUN }, (_, index) => {
      const uuid = `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
      const filename = `f${index}.png`;
      return {
        filename,
        id: `f${index}`,
        url: `file:///tmp/attachments/s1/user-1/${uuid}/${filename}`,
      };
    });
    h.pages.set('s1', {
      messages: [
        {
          parts: files.map(file => ({
            id: file.id,
            mime: 'image/png',
            type: 'file',
            url: file.url,
          })),
        },
      ],
      nextCursor: null,
    });
    for (const file of files) {
      h.downloads.set(`${STORAGE_ORIGIN}/${file.filename}`, async () =>
        downloaded(MAX_ARTIFACT_BYTES)
      );
    }
    const attemptable = Math.floor(MIRROR_BYTE_BUDGET / MAX_ARTIFACT_BYTES);

    expect(await syncArtifactMirror({ force: true, deps: h.deps })).toMatchObject({
      status: 'synced',
      files: attemptable,
      failed: 0,
    });
    expect(presignAttachmentDownload).toHaveBeenCalledTimes(attemptable);
    expect(h.downloadFile).toHaveBeenCalledTimes(attemptable);
    expect(storedSession(h.store, 's1').done).toBe(false);
  });

  it('does not presign when the remaining byte budget cannot hold one artifact', async () => {
    const mirrorSessionDir = vi.fn(
      (sessionId: string) => new Directory(`file:///mirror/sessions/${sessionId}`)
    );
    const h = harness({ mirrorSessionDir });
    h.sessions.push({ id: 's1', updatedAt: T1 }, { id: 's2', updatedAt: T1 });
    const bigSize = MAX_ARTIFACT_BYTES - 1024 * 1024;
    const fullArtifacts = MIRROR_BYTE_BUDGET / MAX_ARTIFACT_BYTES;
    setFiles(
      h,
      's1',
      Array.from({ length: fullArtifacts }, (_, index) => ({
        id: `big${index}`,
        size: bigSize,
        url: `${STORAGE_ORIGIN}/big${index}`,
      }))
    );
    const sandboxUrl =
      'file:///tmp/attachments/s2/user-1/00000000-0000-4000-8000-000000000021/late.png';
    h.pages.set('s2', {
      messages: [
        {
          parts: [{ id: 'late', mime: 'image/png', type: 'file', url: sandboxUrl }],
        },
      ],
      nextCursor: null,
    });

    await syncArtifactMirror({ force: true, deps: h.deps });

    expect(h.downloadFile).toHaveBeenCalledTimes(fullArtifacts);
    expect(h.deps.presignAttachmentDownload).not.toHaveBeenCalled();
    expect(mirrorSessionDir).toHaveBeenCalledTimes(1);
    expect(mirrorSessionDir).toHaveBeenCalledWith('s1');
    expect(fakeFs.created('file:///mirror/sessions/s2')).toBe(false);
    expect(sessionFiles(h.lastManifest(), 's2')).toEqual([]);
  });

  it('discards a page whose presign settles after sign-out without starting downloads', async () => {
    const presignAttachmentDownload = vi.fn(async () => {
      await Promise.resolve();
      setSignOutActive(true);
      return { signedUrl: `${STORAGE_ORIGIN}/signed` };
    });
    const h = harness({ presignAttachmentDownload });
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(h, 's1', [
      {
        id: 'f1',
        size: 10,
        url: 'file:///tmp/attachments/s1/user-1/00000000-0000-4000-8000-000000000031/shot.png',
      },
    ]);

    expect(await syncArtifactMirror({ force: true, deps: h.deps })).toEqual({
      status: 'discarded',
    });
    expect(presignAttachmentDownload).toHaveBeenCalledTimes(1);
    expect(h.downloadFile).not.toHaveBeenCalled();
    expect(fakeFs.created('file:///mirror/sessions/f1')).toBe(false);
    expect(h.applied).toHaveLength(0);
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.store.size).toBe(0);
  });

  it('waits for an in-flight reservation before deferring a pending small artifact', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    const files = [
      ...Array.from({ length: 6 }, (_, index) => ({
        id: `full${index}`,
        size: MAX_ARTIFACT_BYTES,
        url: `${STORAGE_ORIGIN}/full${index}`,
      })),
      ...Array.from({ length: 4 }, (_, index) => ({
        id: `small${index}`,
        size: 1,
        url: `${STORAGE_ORIGIN}/small${index}`,
      })),
      { id: 'tail', size: 1, url: `${STORAGE_ORIGIN}/tail` },
    ];
    setFiles(h, 's1', files);
    const downloadFile = vi.fn(async (url: string) => {
      if (url.includes('/small')) {
        await new Promise<void>(resolve => {
          setTimeout(resolve, 0);
        });
      }
      const file = files.find(entry => entry.url === url);
      if (file === undefined) {
        throw new Error(`unexpected download: ${url}`);
      }
      return downloaded(file.size);
    });
    h.deps.downloadFile = downloadFile;

    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      files: files.length,
      failed: 0,
    });
    expect(downloadFile).toHaveBeenCalledTimes(files.length);
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(files.map(file => file.id));
  });
});

describe('syncArtifactMirror terminal outcomes', () => {
  const SANDBOX_URL =
    'file:///tmp/attachments/s1/user-1/2f5f0f4e-1f1a-4f0b-9d4f-3b1e5c7a9d21/shot.png';

  it('records a permanently missing artifact so the cursor advances and it is never fetched again', async () => {
    // The tRPC client carries the server's code on `data.code`; NOT_FOUND is the
    // backend saying the attachment is gone, the same fact a 404 reports.
    const presignAttachmentDownload = vi.fn(async () => {
      throw Object.assign(new Error('the attachment is gone'), {
        data: { code: 'NOT_FOUND' },
      });
    });
    const h = harness({ presignAttachmentDownload });
    h.sessions.push({ id: 's1', updatedAt: T1 });
    h.pages.set('s1', {
      messages: [
        {
          parts: [
            { id: 'f1', mime: 'image/png', type: 'file', url: SANDBOX_URL },
            { id: 'f2', mime: 'text/plain', type: 'file', url: `${STORAGE_ORIGIN}/f2` },
          ],
        },
      ],
      nextCursor: null,
    });
    registerDownloads(h, [{ id: 'f2', size: 10, url: `${STORAGE_ORIGIN}/f2` }]);

    // Run one: f1 cannot be materialized ever, f2 lands, and the page is
    // finished rather than held for a retry that can never succeed.
    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      failed: 1,
      files: 1,
    });
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(['f2']);
    expect(h.downloadFile).toHaveBeenCalledTimes(1);
    const state = storedSession(h.store, 's1');
    expect(state.terminal).toEqual({ f1: 'missing' });
    expect(JSON.stringify(state)).not.toContain('"url"');

    // Run two: the session is done, so it is not even re-read, and f1 is never
    // probed or downloaded again.
    expect(await syncArtifactMirror({ force: true, deps: h.deps })).toMatchObject({
      status: 'synced',
      files: 0,
    });
    expect(
      h.getSessionMessagesPage.mock.calls.filter(([input]) => input.session_id === 's1')
    ).toHaveLength(1);
    expect(h.downloadFile).toHaveBeenCalledTimes(1);
    expect(presignAttachmentDownload).toHaveBeenCalledTimes(1);
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(['f2']);
  });

  it('records an over-cap artifact once and never retries it, even after the session restarts', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(h, 's1', [{ id: 'f1', size: MAX_ARTIFACT_BYTES + 1, url: `${STORAGE_ORIGIN}/f1` }]);

    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      failed: 1,
      files: 0,
    });
    expect(h.downloadFile).toHaveBeenCalledTimes(1);
    expect(storedSession(h.store, 's1').terminal).toEqual({ f1: 'too-large' });

    // The session changes: the crawl restarts from page one. The size is a fact
    // about the artifact, not about the revision, so it is not re-downloaded.
    h.sessions[0] = { id: 's1', updatedAt: T2 };
    expect(await syncArtifactMirror({ force: true, deps: h.deps })).toMatchObject({
      status: 'synced',
      files: 0,
    });
    expect(h.getSessionMessagesPage).toHaveBeenCalledTimes(2);
    expect(h.downloadFile).toHaveBeenCalledTimes(1);
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual([]);
    expect(storedSession(h.store, 's1').terminal).toEqual({ f1: 'too-large' });
  });

  it('holds the cursor for a temporary failure until the attempt budget is spent, then advances', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    h.pages.set('s1', { messages: [messageOf(['f3'])], nextCursor: null });
    h.downloads.set(`${STORAGE_ORIGIN}/f3`, async () => {
      throw new Error('offline');
    });

    // Every attempt before the last one leaves the cursor where it was, so the
    // same page is re-read and the same artifact retried.
    expect(await syncArtifactMirror({ force: true, deps: h.deps })).toMatchObject({
      status: 'synced',
      failed: 1,
      files: 0,
    });
    expect(h.downloadFile).toHaveBeenCalledTimes(1);
    expect(storedSession(h.store, 's1')).toMatchObject({ cursor: null, done: false });
    expect(storedSession(h.store, 's1')).toMatchObject({ attempts: { f3: 1 }, terminal: {} });

    expect(await syncArtifactMirror({ force: true, deps: h.deps })).toMatchObject({
      status: 'synced',
      failed: 1,
      files: 0,
    });
    expect(h.downloadFile).toHaveBeenCalledTimes(2);
    expect(storedSession(h.store, 's1')).toMatchObject({ cursor: null, done: false });
    expect(storedSession(h.store, 's1')).toMatchObject({ attempts: { f3: 2 }, terminal: {} });

    // The last attempt spends the budget: the artifact is written off for this
    // revision and the page finishes instead of starving the sessions behind it.
    expect(await syncArtifactMirror({ force: true, deps: h.deps })).toMatchObject({
      status: 'synced',
      failed: 1,
      files: 0,
    });
    expect(h.downloadFile).toHaveBeenCalledTimes(MAX_ARTIFACT_ATTEMPTS);
    expect(storedSession(h.store, 's1')).toMatchObject({ cursor: null, done: true });
    expect(storedSession(h.store, 's1').terminal).toEqual({ f3: 'attempts-exhausted' });

    // The written-off artifact is not attempted a fourth time.
    expect(await syncArtifactMirror({ force: true, deps: h.deps })).toMatchObject({
      status: 'synced',
      files: 0,
    });
    expect(h.downloadFile).toHaveBeenCalledTimes(MAX_ARTIFACT_ATTEMPTS);
    expect(h.getSessionMessagesPage).toHaveBeenCalledTimes(MAX_ARTIFACT_ATTEMPTS);
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual([]);
  });

  it('gives the run budget to the sessions that waited longest', async () => {
    const h = harness();
    h.sessions.push(
      { id: 's1', updatedAt: T1 },
      { id: 's2', updatedAt: T1 },
      { id: 's3', updatedAt: T1 },
      { id: 's4', updatedAt: T1 }
    );
    for (const session of h.sessions) {
      setFiles(h, session.id, [
        { id: `${session.id}-f1`, size: 10, url: `${STORAGE_ORIGIN}/${session.id}-f1` },
      ]);
    }
    // s1 keeps failing temporarily, so it stays a candidate forever and would
    // hold the first slot on every run if the walk were in list order.
    h.downloads.set(`${STORAGE_ORIGIN}/s1-f1`, async () => {
      throw new Error('offline');
    });

    const advancedPerRun: string[][] = [];
    const forceRun = async (index: number): Promise<void> => {
      const before = h.getSessionMessagesPage.mock.calls.length;
      h.setNow(NOW + index * MIRROR_SYNC_MIN_INTERVAL_MS);
      await syncArtifactMirror({ force: true, deps: h.deps });
      advancedPerRun.push(
        h.getSessionMessagesPage.mock.calls.slice(before).map(([input]) => input.session_id)
      );
    };

    // Nothing has been advanced yet, so the first run breaks ties by list order.
    await forceRun(0);
    expect(advancedPerRun[0]).toEqual(['s1', 's2', 's3']);
    // s4 waited longest (never advanced), so it goes first this time even
    // though s1 sits at the front of the list and is still a candidate.
    await forceRun(1);
    expect(advancedPerRun[1]).toEqual(['s4', 's1']);
    await forceRun(2);
    expect(advancedPerRun[2]).toEqual(['s1']);

    const manifest = h.lastManifest();
    expect(sessionFiles(manifest, 's2')).toEqual(['s2-f1']);
    expect(sessionFiles(manifest, 's3')).toEqual(['s3-f1']);
    expect(sessionFiles(manifest, 's4')).toEqual(['s4-f1']);
    expect(sessionFiles(manifest, 's1')).toEqual([]);
  });

  it('parses a stored row written before the terminal and attempt fields existed', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(h, 's1', [{ id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` }]);
    // A row from the previous schema: no `terminal`, `attempts` or
    // `lastAdvancedAt` at all.
    h.store.set(
      SYNC_STATE_KEY,
      JSON.stringify({
        lastRunAt: NOW - MIRROR_SYNC_MIN_INTERVAL_MS,
        sessions: { s1: { cursor: null, done: false, files: [], updatedAt: T1 } },
      })
    );

    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      files: 1,
    });
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(['f1']);
    expect(storedSession(h.store, 's1')).toMatchObject({
      attempts: {},
      done: true,
      lastAdvancedAt: NOW,
      terminal: {},
      updatedAt: T1,
    });
  });
});

describe('syncArtifactMirror safe path segments', () => {
  const malformed = [
    '',
    '.',
    '..',
    '../outside',
    '../../manifest.json',
    'a/b',
    String.raw`a\b`,
    'a\0b',
    '%2e%2e%2f',
    '..?x',
    '..#x',
  ];

  it('ignores listed session ids that are not single path segments', async () => {
    const seen: string[] = [];
    const mirrorSessionDir = vi.fn((sessionId: string) => {
      seen.push(sessionId);
      return new Directory(`file:///mirror/sessions/${sessionId}`);
    });
    const h = harness({ mirrorSessionDir });
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(h, 's1', [{ id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` }]);
    for (const id of malformed) {
      h.sessions.push({ id, updatedAt: T1 });
      setFiles(h, id, [{ id: 'bad', size: 10, url: `${STORAGE_ORIGIN}/bad-${id}` }]);
    }

    const outcome = await syncArtifactMirror({ deps: h.deps });

    expect(outcome).toMatchObject({ status: 'synced', sessions: 1, files: 1, failed: 0 });
    expect(seen).toEqual(['s1']);
    expect(h.getSessionMessagesPage).toHaveBeenCalledTimes(1);
    expect(h.getSessionMessagesPage).toHaveBeenCalledWith({ session_id: 's1' });
    expect(h.downloadFile).toHaveBeenCalledTimes(1);
    expect(sessionIds(h.lastManifest())).toEqual(['s1']);
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(['f1']);
    expect(
      [...h.store.keys()]
        .filter(key => key.startsWith(SESSION_KEY_PREFIX))
        .map(key => key.slice(SESSION_KEY_PREFIX.length))
    ).toEqual(['s1']);
    expect(h.store.has(SYNC_STATE_KEY)).toBe(false);
  });

  it('skips artifact ids that are not single path segments and still advances the cursor', async () => {
    const mirrorSessionDir = vi.fn(
      (sessionId: string) => new Directory(`file:///mirror/sessions/${sessionId}`)
    );
    const h = harness({ mirrorSessionDir });
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(h, 's1', [
      ...malformed.map((id, index) => ({
        id,
        size: 10,
        url: `${STORAGE_ORIGIN}/bad-${index}`,
      })),
      { id: 'safe', size: 10, url: `${STORAGE_ORIGIN}/safe` },
    ]);

    const outcome = await syncArtifactMirror({ deps: h.deps });

    expect(outcome).toMatchObject({
      status: 'synced',
      files: 1,
      failed: malformed.length,
    });
    expect(mirrorSessionDir).toHaveBeenCalledTimes(1);
    expect(mirrorSessionDir).toHaveBeenCalledWith('s1');
    expect(h.downloadFile).toHaveBeenCalledTimes(1);
    expect(h.downloadFile).toHaveBeenCalledWith(`${STORAGE_ORIGIN}/safe`, expect.anything());
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(['safe']);
    expect(storedSession(h.store, 's1').done).toBe(true);
    expect(storedSession(h.store, 's1').cursor).toBeNull();
    expect(
      fakeFs.entries.some(
        entry =>
          entry.path.includes('..') ||
          entry.path.includes('a/b') ||
          entry.path.includes(String.raw`a\b`) ||
          entry.path.includes('%2e')
      )
    ).toBe(false);

    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });
    expect(h.getSessionMessagesPage).toHaveBeenCalledTimes(1);
  });

  it('drops malformed session and file ids from stored state before checking disk', async () => {
    const seen: string[] = [];
    const mirrorSessionDir = vi.fn((sessionId: string) => {
      seen.push(sessionId);
      return new Directory(`file:///mirror/sessions/${sessionId}`);
    });
    const h = harness({ mirrorSessionDir });
    h.sessions.push({ id: 's1', updatedAt: T1 });
    new File('file:///mirror/sessions/s1', 'keep').create();
    const sessionState = (files: string[]) => ({
      cursor: null,
      done: false,
      files: files.map(id => ({ id, mime: 'text/plain', size: 1 })),
      terminal: {},
      attempts: {},
      updatedAt: T1,
      lastAdvancedAt: null,
    });
    h.store.set(
      SYNC_STATE_KEY,
      JSON.stringify({
        lastRunAt: null,
        sessions: {
          '../outside': sessionState(['f1']),
          'a/b': sessionState(['f2']),
          s1: sessionState(['keep', '..', '../outside', '%2e%2e%2f']),
        },
      })
    );

    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      sessions: 1,
    });

    expect(seen).toEqual(['s1']);
    expect(
      [...h.store.keys()]
        .filter(key => key.startsWith(SESSION_KEY_PREFIX))
        .map(key => key.slice(SESSION_KEY_PREFIX.length))
    ).toEqual(['s1']);
    expect(storedSession(h.store, 's1').files.map(file => file.id)).toEqual(['keep']);
    expect(h.store.has(SYNC_STATE_KEY)).toBe(false);
    expect(
      fakeFs.entries.some(
        entry =>
          entry.path.includes('..') || entry.path.includes('a/b') || entry.path.includes('%2e')
      )
    ).toBe(false);
  });
});

describe('syncArtifactMirror disk reconciliation', () => {
  it('lists each session directory once and never checks stored files for existence', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(h, 's1', [
      { id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` },
      { id: 'f2', size: 20, url: `${STORAGE_ORIGIN}/f2` },
      { id: 'f3', size: 30, url: `${STORAGE_ORIGIN}/f3` },
    ]);
    await syncArtifactMirror({ deps: h.deps });

    fakeFs.stats.directoryListCalls = 0;
    fakeFs.stats.fileExistsChecks = 0;
    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      files: 0,
    });

    expect(fakeFs.stats.directoryListCalls).toBe(1);
    expect(fakeFs.stats.fileExistsChecks).toBe(0);
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(['f1', 'f2', 'f3']);
  });

  it('restarts a session whose folder was deleted without listing it', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(h, 's1', [{ id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` }]);
    h.pages.set('s1', { messages: [messageOf(['f1'])], nextCursor: 'c1' });
    await syncArtifactMirror({ deps: h.deps });
    expect(storedSession(h.store, 's1').cursor).toBe('c1');

    fakeFs.remove('file:///mirror/sessions');
    fakeFs.stats.directoryListCalls = 0;
    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });

    expect(fakeFs.stats.directoryListCalls).toBe(0);
    expect(h.getSessionMessagesPage).toHaveBeenLastCalledWith({ session_id: 's1' });
    expect(h.downloadFile).toHaveBeenCalledTimes(2);
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(['f1']);
  });

  it('does not count a subdirectory sharing an artifact id as a file', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(h, 's1', [{ id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` }]);
    await syncArtifactMirror({ deps: h.deps });

    fakeFs.remove('file:///mirror/sessions/f1');
    new Directory('file:///mirror/sessions', 'f1').create();
    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });

    expect(h.downloadFile).toHaveBeenCalledTimes(2);
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(['f1']);
  });

  it('keeps stored files when listing fails and keeps reconciling other sessions', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 }, { id: 's2', updatedAt: T1 });
    setFiles(h, 's1', [{ id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` }]);
    setFiles(h, 's2', [{ id: 'f2', size: 10, url: `${STORAGE_ORIGIN}/f2` }]);
    await syncArtifactMirror({ deps: h.deps });

    fakeFs.remove('file:///mirror/sessions/f1');
    fakeFs.remove('file:///mirror/sessions/f2');
    const root = new Directory('file:///mirror/sessions');
    const unreadable = new Directory('file:///mirror/sessions');
    vi.spyOn(unreadable, 'list').mockImplementation(() => {
      throw new Error('the folder could not be listed');
    });
    h.deps.mirrorSessionDir = (sessionId: string) => (sessionId === 's2' ? unreadable : root);
    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });

    expect(
      h.downloadFile.mock.calls.filter(([url]) => url === `${STORAGE_ORIGIN}/f1`)
    ).toHaveLength(2);
    expect(
      h.downloadFile.mock.calls.filter(([url]) => url === `${STORAGE_ORIGIN}/f2`)
    ).toHaveLength(1);
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(['f1']);
    expect(sessionFiles(h.lastManifest(), 's2')).toEqual(['f2']);
  });

  it('skips filesystem inspection when a session has no safe stored files', async () => {
    const mirrorSessionDir = vi.fn(() => new Directory('file:///mirror/sessions'));
    const h = harness({ mirrorSessionDir });
    h.sessions.push({ id: 's1', updatedAt: T1 });
    h.store.set(
      SYNC_STATE_KEY,
      JSON.stringify({
        lastRunAt: null,
        sessions: {
          s1: {
            attempts: {},
            cursor: null,
            done: true,
            files: [{ id: '../outside', mime: 'text/plain', size: 1 }],
            lastAdvancedAt: null,
            terminal: {},
            updatedAt: T1,
          },
        },
      })
    );

    await syncArtifactMirror({ deps: h.deps });

    expect(mirrorSessionDir).not.toHaveBeenCalled();
    expect(fakeFs.stats.directoryListCalls).toBe(0);
    expect(fakeFs.stats.fileExistsChecks).toBe(0);
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual([]);
  });
});

describe('syncArtifactMirror disk verification cache', () => {
  it('skips per-session directory listings for warmed unchanged multi-session syncs', async () => {
    const h = harness({ mirrorSessionDir: mirrorSessionDirForTest });
    for (const id of ['s1', 's2', 's3']) {
      h.sessions.push({ id, updatedAt: T1 });
      setFiles(h, id, [{ id: `${id}-f1`, size: 10, url: `${STORAGE_ORIGIN}/${id}-f1` }]);
    }

    await syncArtifactMirror({ deps: h.deps });
    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    fakeFs.stats.directoryListCalls = 0;
    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      files: 0,
    });
    expect(fakeFs.stats.directoryListCalls).toBe(3);

    fakeFs.stats.directoryListCalls = 0;
    fakeFs.stats.fileExistsChecks = 0;
    h.setNow(NOW + 2 * MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });
    h.setNow(NOW + 3 * MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });

    expect(fakeFs.stats.directoryListCalls).toBe(0);
    expect(fakeFs.stats.fileExistsChecks).toBe(0);
    expect(h.downloadFile).toHaveBeenCalledTimes(3);
  });

  it('re-verifies after the non-sliding TTL and after a backwards clock jump', async () => {
    const h = harness({ mirrorSessionDir: mirrorSessionDirForTest });
    h.sessions.push({ id: 's1', updatedAt: T1 });
    seedStoredSession(h, 's1', { fileIds: ['f1'], updatedAt: T1 });

    await syncArtifactMirror({ deps: h.deps });
    fakeFs.stats.directoryListCalls = 0;
    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });
    expect(fakeFs.stats.directoryListCalls).toBe(0);

    // A hit does not extend the deadline: the original verification expires
    // fifteen minutes after it was taken.
    h.setNow(NOW + 10 * 60 * 1000);
    await syncArtifactMirror({ deps: h.deps });
    expect(fakeFs.stats.directoryListCalls).toBe(0);

    h.setNow(NOW + ARTIFACT_MIRROR_VERIFICATION_TTL_MS);
    await syncArtifactMirror({ deps: h.deps });
    expect(fakeFs.stats.directoryListCalls).toBe(1);

    fakeFs.stats.directoryListCalls = 0;
    h.setNow(NOW + ARTIFACT_MIRROR_VERIFICATION_TTL_MS + MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });
    expect(fakeFs.stats.directoryListCalls).toBe(0);

    // A clock that moved behind the verification invalidates it even though
    // the wall-clock delta is negative.
    h.setNow(NOW + ARTIFACT_MIRROR_VERIFICATION_TTL_MS - 1);
    await syncArtifactMirror({ deps: h.deps });
    expect(fakeFs.stats.directoryListCalls).toBe(1);
  });

  it('re-lists when a session revision or its stored file set changes', async () => {
    const h = harness({ mirrorSessionDir: mirrorSessionDirForTest });
    h.sessions.push({ id: 's1', updatedAt: T1 });
    seedStoredSession(h, 's1', { fileIds: ['f1'], updatedAt: T1 });

    await syncArtifactMirror({ deps: h.deps });
    fakeFs.stats.directoryListCalls = 0;
    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });
    expect(fakeFs.stats.directoryListCalls).toBe(0);

    h.sessions[0] = { id: 's1', updatedAt: T2 };
    const revisioned = JSON.parse(h.store.get(sessionStateKey('s1')) ?? '{}') as {
      updatedAt: string;
    };
    revisioned.updatedAt = T2;
    h.store.set(sessionStateKey('s1'), JSON.stringify(revisioned));
    h.setNow(NOW + 2 * MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });
    expect(fakeFs.stats.directoryListCalls).toBe(1);

    fakeFs.stats.directoryListCalls = 0;
    h.setNow(NOW + 3 * MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });
    expect(fakeFs.stats.directoryListCalls).toBe(0);

    new File('file:///mirror/sessions/s1', 'f2').create();
    const grown = JSON.parse(h.store.get(sessionStateKey('s1')) ?? '{}') as {
      files: { id: string; mime: string; size: number }[];
    };
    grown.files.push({ id: 'f2', mime: 'text/plain', size: 10 });
    h.store.set(sessionStateKey('s1'), JSON.stringify(grown));
    h.setNow(NOW + 4 * MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });
    expect(fakeFs.stats.directoryListCalls).toBe(1);

    fakeFs.stats.directoryListCalls = 0;
    h.setNow(NOW + 5 * MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });
    expect(fakeFs.stats.directoryListCalls).toBe(0);
  });

  it('bounds cached verifications to the newest session entries', async () => {
    const h = harness({ mirrorSessionDir: mirrorSessionDirForTest });
    for (let index = 0; index <= MIRROR_SESSION_LIMIT; index += 1) {
      const id = `s${index}`;
      h.sessions.push({ id, updatedAt: T1 });
      seedStoredSession(h, id, { fileIds: [`f${index}`], updatedAt: T1 });
    }

    await syncArtifactMirror({ deps: h.deps });
    fakeFs.stats.directoryListCalls = 0;
    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });

    expect(fakeFs.stats.directoryListCalls).toBe(1);
  });

  it('clears cached verifications on sync reset and mirror clear', async () => {
    const h = harness({ mirrorSessionDir: mirrorSessionDirForTest });
    h.sessions.push({ id: 's1', updatedAt: T1 });
    seedStoredSession(h, 's1', { fileIds: ['f1'], updatedAt: T1 });

    await syncArtifactMirror({ deps: h.deps });
    fakeFs.stats.directoryListCalls = 0;
    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });
    expect(fakeFs.stats.directoryListCalls).toBe(0);

    resetArtifactMirrorSyncState();
    h.setNow(NOW + 2 * MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });
    expect(fakeFs.stats.directoryListCalls).toBe(1);

    fakeFs.stats.directoryListCalls = 0;
    h.setNow(NOW + 3 * MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });
    expect(fakeFs.stats.directoryListCalls).toBe(0);

    clearArtifactMirror();
    h.setNow(NOW + 4 * MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });
    expect(fakeFs.stats.directoryListCalls).toBe(1);
  });

  it('isolates cached verifications between accounts', async () => {
    const h = harness({ mirrorSessionDir: mirrorSessionDirForTest });
    h.sessions.push({ id: 's1', updatedAt: T1 });
    seedStoredSession(h, 's1', { fileIds: ['f1'], updatedAt: T1 });
    seedStoredSession(h, 's1', { fileIds: ['f1'], updatedAt: T1, userId: 'user-2' });

    await syncArtifactMirror({ deps: h.deps });
    fakeFs.stats.directoryListCalls = 0;
    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });
    expect(fakeFs.stats.directoryListCalls).toBe(0);

    h.deps.resolveUserId = () => 'user-2';
    h.setNow(NOW + 2 * MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });
    expect(fakeFs.stats.directoryListCalls).toBe(1);

    h.deps.resolveUserId = () => USER_ID;
    h.setNow(NOW + 3 * MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });
    expect(fakeFs.stats.directoryListCalls).toBe(2);
  });

  it('never caches a failed directory listing', async () => {
    const directory = new Directory('file:///mirror/sessions/s1');
    let listAttempts = 0;
    vi.spyOn(directory, 'list').mockImplementation(() => {
      listAttempts += 1;
      throw new Error('the folder could not be listed');
    });
    const h = harness({ mirrorSessionDir: () => directory });
    h.sessions.push({ id: 's1', updatedAt: T1 });
    seedStoredSession(h, 's1', { fileIds: ['f1'], updatedAt: T1 });

    await syncArtifactMirror({ deps: h.deps });
    expect(listAttempts).toBe(1);
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(['f1']);

    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });
    expect(listAttempts).toBe(2);
    expect(sessionFiles(h.lastManifest(), 's1')).toEqual(['f1']);
  });

  it('clears cached verifications after a failed or discarded publication', async () => {
    const h = harness({ mirrorSessionDir: mirrorSessionDirForTest });
    h.sessions.push({ id: 's1', updatedAt: T1 });
    seedStoredSession(h, 's1', { fileIds: ['f1'], updatedAt: T1 });

    // Expire the first warm entry so an applySnapshot failure follows a fresh
    // verification whose pending entry would otherwise be kept.
    await syncArtifactMirror({ deps: h.deps });
    h.setNow(NOW + ARTIFACT_MIRROR_VERIFICATION_TTL_MS);
    fakeFs.stats.directoryListCalls = 0;
    const applySnapshot = h.deps.applySnapshot;
    h.deps.applySnapshot = () => {
      throw new Error('the mirror refused the snapshot');
    };
    expect(await syncArtifactMirror({ deps: h.deps })).toEqual({ status: 'failed' });
    expect(fakeFs.stats.directoryListCalls).toBe(1);

    h.deps.applySnapshot = () => {
      setSignOutActive(true);
      return false;
    };
    h.setNow(NOW + ARTIFACT_MIRROR_VERIFICATION_TTL_MS + MIRROR_SYNC_MIN_INTERVAL_MS);
    expect(await syncArtifactMirror({ deps: h.deps })).toEqual({ status: 'discarded' });
    expect(fakeFs.stats.directoryListCalls).toBe(2);

    setSignOutActive(false);
    h.deps.applySnapshot = applySnapshot;
    h.setNow(NOW + ARTIFACT_MIRROR_VERIFICATION_TTL_MS + 2 * MIRROR_SYNC_MIN_INTERVAL_MS);
    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({ status: 'synced' });
    expect(fakeFs.stats.directoryListCalls).toBe(3);
  });

  it('does not repopulate the cache from a run reset while publishing', async () => {
    const h = harness({ mirrorSessionDir: mirrorSessionDirForTest });
    h.sessions.push({ id: 's1', updatedAt: T1 });
    seedStoredSession(h, 's1', { fileIds: ['f1'], updatedAt: T1 });

    const writeStateItems = h.deps.writeStateItems;
    let entered: () => void = () => undefined;
    const written = new Promise<void>(resolve => {
      entered = resolve;
    });
    let release: () => void = () => undefined;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    h.deps.writeStateItems = async (scope, items) => {
      entered();
      await gate;
      await writeStateItems(scope, items);
    };

    const run = syncArtifactMirror({ deps: h.deps });
    await written;
    resetArtifactMirrorSyncState();
    release();
    await run;

    h.deps.writeStateItems = writeStateItems;
    fakeFs.stats.directoryListCalls = 0;
    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });
    expect(fakeFs.stats.directoryListCalls).toBe(1);
  });

  it('restarts only the affected session after expiry and keeps permanent causes', async () => {
    const h = harness({ mirrorSessionDir: mirrorSessionDirForTest });
    h.sessions.push({ id: 's1', updatedAt: T1 }, { id: 's2', updatedAt: T1 });
    seedStoredSession(h, 's1', {
      attempts: { f2: 2 },
      cursor: 'c1',
      fileIds: ['f1', 'f2'],
      terminal: { exhausted: 'attempts-exhausted', gone: 'missing' },
      updatedAt: T1,
    });
    seedStoredSession(h, 's2', { fileIds: ['f3'], updatedAt: T1 });

    await syncArtifactMirror({ deps: h.deps });
    fakeFs.stats.directoryListCalls = 0;
    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });
    expect(fakeFs.stats.directoryListCalls).toBe(0);

    fakeFs.remove('file:///mirror/sessions/s1/f2');
    setFiles(h, 's1', [{ id: 'f2', size: 20, url: `${STORAGE_ORIGIN}/f2` }]);
    h.setNow(NOW + ARTIFACT_MIRROR_VERIFICATION_TTL_MS);
    fakeFs.stats.directoryListCalls = 0;
    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      files: 1,
    });

    expect(fakeFs.stats.directoryListCalls).toBe(2);
    expect(h.downloadFile.mock.calls.map(([url]) => url)).toEqual([`${STORAGE_ORIGIN}/f2`]);
    expect(storedSession(h.store, 's1')).toMatchObject({
      attempts: {},
      files: [{ id: 'f1' }, { id: 'f2' }],
      terminal: { gone: 'missing' },
    });
    expect(sessionFiles(h.lastManifest(), 's2')).toEqual(['f3']);
  });
});

describe('syncArtifactMirror manifest stability', () => {
  it('serializes the canonical index once and reuses the bytes already read from disk', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(h, 's1', [{ id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` }]);

    await syncArtifactMirror({ deps: h.deps });
    const first = h.lastManifest();
    const firstOptions = h.appliedOptions[0];
    if (firstOptions?.bytes === undefined) {
      throw new Error('the canonical index bytes were not passed to the applier');
    }
    expect(manifestStats.serializeCalls).toBe(1);
    expect(firstOptions.currentBytes).toBeNull();
    expect(firstOptions.bytes).toContain(`"updatedAt":"${first.updatedAt}"`);

    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    manifestStats.serializeCalls = 0;
    await syncArtifactMirror({ deps: h.deps });

    const secondOptions = h.appliedOptions[1];
    if (secondOptions?.bytes === undefined) {
      throw new Error('the canonical index bytes were not passed to the applier');
    }
    expect(manifestStats.serializeCalls).toBe(1);
    expect(h.lastManifest().updatedAt).toBe(first.updatedAt);
    expect(secondOptions.bytes).toBe(firstOptions.bytes);
    expect(secondOptions.currentBytes).toBe(firstOptions.bytes);

    h.sessions[0] = { id: 's1', updatedAt: T2 };
    h.setNow(NOW + 2 * MIRROR_SYNC_MIN_INTERVAL_MS);
    manifestStats.serializeCalls = 0;
    await syncArtifactMirror({ deps: h.deps });

    const thirdOptions = h.appliedOptions[2];
    if (thirdOptions?.bytes === undefined) {
      throw new Error('the canonical index bytes were not passed to the applier');
    }
    expect(manifestStats.serializeCalls).toBe(1);
    expect(thirdOptions.currentBytes).toBe(firstOptions.bytes);
    expect(thirdOptions.bytes).not.toBe(firstOptions.bytes);
  });

  it('filters unsafe entries before serializing the canonical index', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(h, 's1', [{ id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` }]);
    // An id that is safe as a path segment but cannot name a mirror entry.
    h.sessions.push({ id: 'session with spaces', updatedAt: T1 });

    await syncArtifactMirror({ deps: h.deps });

    const options = h.appliedOptions[0];
    if (options?.bytes === undefined) {
      throw new Error('the canonical index bytes were not passed to the applier');
    }
    expect(sessionIds(h.lastManifest())).toEqual(['s1']);
    expect(options.bytes).not.toContain('session with spaces');
  });

  it('a run that finds nothing new keeps the manifest bytes and does not notify', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(h, 's1', [{ id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` }]);

    await syncArtifactMirror({ deps: h.deps });
    const first = h.lastManifest();
    expect(h.notify).toHaveBeenCalledOnce();
    expect(h.downloadFile).toHaveBeenCalledOnce();

    // The same tree a run later: the snapshot is still applied (it is the
    // idempotent tree writer that prunes stale entries) but it carries the
    // stamp already on disk, so the index bytes are untouched, and nothing is
    // announced because no listing can have changed.
    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({ status: 'synced' });

    expect(h.applied).toHaveLength(2);
    expect(h.lastManifest()).toEqual(first);
    expect(h.lastManifest().updatedAt).toBe(first.updatedAt);
    expect(h.notify).toHaveBeenCalledOnce();
    expect(h.downloadFile).toHaveBeenCalledOnce();
  });

  it('a run that only repairs the tree notifies while the index stays identical', async () => {
    // A session with no files publishes an empty file list, so re-creating its
    // folder after the platform file browser deleted it changes nothing in the
    // index: `changed` is false and no artifact was materialized. The snapshot's
    // report is the only evidence the tree moved, and an open browser that
    // showed the folder as missing has to re-read.
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });

    expect(await syncArtifactMirror({ deps: h.deps })).toEqual({
      failed: 0,
      files: 0,
      sessions: 1,
      status: 'synced',
    });
    const first = h.lastManifest();
    expect(h.notify).toHaveBeenCalledOnce();

    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    h.setRepaired(true);
    expect(await syncArtifactMirror({ deps: h.deps })).toEqual({
      failed: 0,
      files: 0,
      sessions: 1,
      status: 'synced',
    });

    expect(h.lastManifest()).toEqual(first);
    expect(h.notify).toHaveBeenCalledTimes(2);
  });

  it('a run that adds an artifact restamps and notifies', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(h, 's1', [{ id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` }]);

    await syncArtifactMirror({ deps: h.deps });
    const firstStamp = h.lastManifest().updatedAt;

    // An unchanged run leaves both the stamp and the provider alone.
    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });
    expect(h.lastManifest().updatedAt).toBe(firstStamp);
    expect(h.notify).toHaveBeenCalledOnce();

    // The session grows a second artifact, so the tree really changed: that run
    // restamps and announces once.
    h.sessions[0] = { id: 's1', updatedAt: T2 };
    setFiles(h, 's1', [
      { id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` },
      { id: 'f2', size: 10, url: `${STORAGE_ORIGIN}/f2` },
    ]);
    h.setNow(NOW + 2 * MIRROR_SYNC_MIN_INTERVAL_MS);
    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      files: 1,
    });

    expect(sessionFiles(h.lastManifest(), 's1').toSorted()).toEqual(['f1', 'f2']);
    expect(h.lastManifest().updatedAt).toBe(
      new Date(NOW + 2 * MIRROR_SYNC_MIN_INTERVAL_MS).toISOString()
    );
    expect(h.lastManifest().updatedAt).not.toBe(firstStamp);
    expect(h.notify).toHaveBeenCalledTimes(2);
  });

  it('a run that prunes a session also notifies', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 }, { id: 's2', updatedAt: T1 });
    setFiles(h, 's1', [{ id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` }]);
    setFiles(h, 's2', [{ id: 'f2', size: 10, url: `${STORAGE_ORIGIN}/f2` }]);

    await syncArtifactMirror({ deps: h.deps });
    expect(sessionIds(h.lastManifest())).toEqual(['s1', 's2']);

    // A session leaving the list page removes its folder from the tree, so the
    // run that prunes it restamps and announces.
    h.sessions.length = 1;
    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });
    expect(sessionIds(h.lastManifest())).toEqual(['s1']);
    expect(h.notify).toHaveBeenCalledTimes(2);
    const pruned = h.lastManifest();

    // The run after the prune sees the pruned index on disk and is quiet again.
    h.setNow(NOW + 2 * MIRROR_SYNC_MIN_INTERVAL_MS);
    await syncArtifactMirror({ deps: h.deps });
    expect(sessionIds(h.lastManifest())).toEqual(['s1']);
    expect(h.lastManifest().updatedAt).toBe(pruned.updatedAt);
    expect(h.notify).toHaveBeenCalledTimes(2);
  });
});

describe('syncArtifactMirror failed runs', () => {
  /** The persisted crawl state, parsed: the part a failed run must not advance. */
  function storedState(store: Map<string, string>): {
    lastRunAt: number | null;
    sessions: Record<string, unknown>;
  } {
    const raw = store.get(SYNC_META_KEY);
    if (raw === undefined) {
      throw new Error('no sync state was written');
    }
    const sessions: Record<string, unknown> = {};
    for (const [key, value] of store) {
      if (key.startsWith(SESSION_KEY_PREFIX)) {
        sessions[key.slice(SESSION_KEY_PREFIX.length)] = JSON.parse(value);
      }
    }
    return {
      lastRunAt: (JSON.parse(raw) as { lastRunAt: number | null }).lastRunAt,
      sessions,
    };
  }

  it('a failed run records the attempt so the next trigger is gated', async () => {
    // A run that throws used to leave `lastRunAt` untouched, so the next
    // foreground refresh or remount started another full crawl at once against
    // the condition that had just failed.
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    const failing = vi.fn(async () => {
      throw new Error('the session list is unreachable');
    });
    h.deps.listSessions = failing;

    expect(await syncArtifactMirror({ deps: h.deps })).toEqual({ status: 'failed' });
    expect(failing).toHaveBeenCalledTimes(1);
    expect(storedState(h.store).lastRunAt).toBe(NOW);

    // The next trigger is inside the interval, so the gate answers before any
    // list request is made.
    const working = vi.fn(async () => ({ cliSessions: [], nextCursor: null }));
    h.deps.listSessions = working;
    expect(await syncArtifactMirror({ deps: h.deps })).toEqual({
      status: 'skipped',
      reason: 'interval',
    });
    expect(working).not.toHaveBeenCalled();
    expect(failing).toHaveBeenCalledTimes(1);
  });

  it('a failed run does not persist the partial crawl state', async () => {
    // The run can advance a session's cursor and file list in memory before a
    // later step throws. None of that reached the mirror, so persisting it
    // would record a cursor that hides the page it never finished and files
    // whose bytes may not be on disk.
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(h, 's1', [{ id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` }]);
    await syncArtifactMirror({ deps: h.deps });
    const before = storedState(h.store);
    expect(Object.keys(before.sessions)).toEqual(['s1']);

    // A new page advances the crawl state, then the publication throws, so the
    // run fails after `advanceSessions` already wrote into `run.states`.
    h.sessions[0] = { id: 's1', updatedAt: T2 };
    setFiles(h, 's1', [
      { id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` },
      { id: 'f2', size: 10, url: `${STORAGE_ORIGIN}/f2` },
    ]);
    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    h.deps.applySnapshot = () => {
      throw new Error('the mirror refused the snapshot');
    };

    expect(await syncArtifactMirror({ deps: h.deps })).toEqual({ status: 'failed' });
    const after = storedState(h.store);
    // The attempt is stamped, but the crawl state is the one from before it.
    expect(after.lastRunAt).toBe(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);
    expect(after.sessions).toEqual(before.sessions);
  });

  it('a failed run writes no state after a sign-out', async () => {
    // The fence exists to stop a run that resolves after teardown from
    // repopulating what sign-out just cleared, and the attempt stamp is a write
    // like any other.
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    h.deps.listSessions = vi.fn(async () => {
      throw new Error('the session list is unreachable');
    });

    // Still signed in, the same failure does record the attempt, so the check
    // below is about the fence and not about the stamp being missing.
    expect(await syncArtifactMirror({ deps: h.deps })).toEqual({ status: 'failed' });
    expect(storedState(h.store).lastRunAt).toBe(NOW);

    h.store.clear();
    setSignOutActive(false);
    resetArtifactMirrorSyncState();
    h.deps.listSessions = vi.fn(async () => {
      setSignOutActive(true);
      throw new Error('the session list failed after sign-out');
    });

    expect(await syncArtifactMirror({ deps: h.deps })).toEqual({ status: 'failed' });
    expect(h.store.size).toBe(0);
  });
});

describe('syncArtifactMirror split state persistence', () => {
  function sessionState(overrides: Record<string, unknown> = {}) {
    return {
      attempts: {},
      cursor: null,
      done: false,
      files: [],
      lastAdvancedAt: null,
      terminal: {},
      updatedAt: T1,
      ...overrides,
    };
  }

  it('rewrites only the metadata row and changed session rows on a successful run', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 }, { id: 's2', updatedAt: T1 });
    setFiles(h, 's1', [{ id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` }]);
    setFiles(h, 's2', [{ id: 'f2', size: 10, url: `${STORAGE_ORIGIN}/f2` }]);
    await syncArtifactMirror({ deps: h.deps });

    h.writeStateItems.mockClear();
    h.removeStateItems.mockClear();
    h.readStateItems.mockClear();
    h.listStateKeys.mockClear();
    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);

    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      files: 0,
    });

    expect(h.readStateItems).toHaveBeenCalledWith(CACHE_SCOPE, [
      `${SESSION_KEY_NAME_PREFIX}s1`,
      `${SESSION_KEY_NAME_PREFIX}s2`,
    ]);
    expect(h.writeStateItems).toHaveBeenCalledOnce();
    const [, items] = h.writeStateItems.mock.calls[0] ?? [];
    expect(items?.map(item => item.k)).toEqual([META_KEY_NAME]);
    expect(h.removeStateItems).not.toHaveBeenCalled();
  });

  it('shared session state is not rewritten when only its metadata changes', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 }, { id: 's2', updatedAt: T1 });
    h.store.set(sessionStateKey('s1'), JSON.stringify(sessionState({ cursor: 'c1', done: true })));
    h.store.set(sessionStateKey('s2'), JSON.stringify(sessionState({ cursor: 'c2', done: true })));
    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);

    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      files: 0,
    });

    const [, items] = h.writeStateItems.mock.calls[0] ?? [];
    expect(items?.map(item => item.k)).toEqual([META_KEY_NAME]);
    expect(storedSession(h.store, 's1').cursor).toBe('c1');
    expect(storedSession(h.store, 's2').cursor).toBe('c2');
  });

  it('interval-gated skips read only the metadata row', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    setFiles(h, 's1', [{ id: 'f1', size: 10, url: `${STORAGE_ORIGIN}/f1` }]);
    await syncArtifactMirror({ deps: h.deps });

    h.readState.mockClear();
    h.readStateItems.mockClear();
    h.listStateKeys.mockClear();
    h.writeStateItems.mockClear();
    h.removeStateItems.mockClear();
    h.listSessions.mockClear();
    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS - 1);

    expect(await syncArtifactMirror({ deps: h.deps })).toEqual({
      status: 'skipped',
      reason: 'interval',
    });
    expect(h.readState).toHaveBeenCalledOnce();
    expect(h.readState).toHaveBeenCalledWith(CACHE_SCOPE, META_KEY_NAME);
    expect(h.listSessions).not.toHaveBeenCalled();
    expect(h.readStateItems).not.toHaveBeenCalled();
    expect(h.listStateKeys).not.toHaveBeenCalled();
    expect(h.writeStateItems).not.toHaveBeenCalled();
    expect(h.removeStateItems).not.toHaveBeenCalled();
  });

  it('failed run stamps only metadata and still migrates legacy state on the next success', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 });
    h.store.set(
      SYNC_STATE_KEY,
      JSON.stringify({
        lastRunAt: null,
        sessions: { s1: sessionState({ cursor: 'c1', done: true }) },
      })
    );
    h.deps.listSessions = vi.fn(async () => {
      throw new Error('the session list is unreachable');
    });

    expect(await syncArtifactMirror({ deps: h.deps })).toEqual({ status: 'failed' });
    expect(h.writeStateItems).toHaveBeenCalledOnce();
    const [, failedItems] = h.writeStateItems.mock.calls[0] ?? [];
    expect(failedItems).toEqual([{ k: META_KEY_NAME, value: JSON.stringify({ lastRunAt: NOW }) }]);
    expect(h.store.has(SYNC_STATE_KEY)).toBe(true);
    expect([...h.store.keys()].filter(key => key.startsWith(SESSION_KEY_PREFIX))).toEqual([]);
    expect(h.removeStateItems).not.toHaveBeenCalled();

    h.deps.listSessions = vi.fn(async () => ({
      cliSessions: [{ session_id: 's1', title: 'Session s1', updated_at: T1 }],
      nextCursor: null,
    }));
    h.writeStateItems.mockClear();
    h.readStateItems.mockClear();
    h.removeStateItems.mockClear();
    h.setNow(NOW + MIRROR_SYNC_MIN_INTERVAL_MS);

    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      files: 0,
    });
    expect(h.readStateItems).toHaveBeenCalledWith(CACHE_SCOPE, [`${SESSION_KEY_NAME_PREFIX}s1`]);
    const [, migratedItems] = h.writeStateItems.mock.calls[0] ?? [];
    expect(migratedItems?.map(item => item.k)).toEqual([
      META_KEY_NAME,
      `${SESSION_KEY_NAME_PREFIX}s1`,
    ]);
    expect(h.removeStateItems).toHaveBeenCalledWith(CACHE_SCOPE, [LEGACY_KEY_NAME]);
    expect(h.store.has(SYNC_STATE_KEY)).toBe(false);
    expect(storedSession(h.store, 's1')).toMatchObject({ cursor: 'c1', done: true });
  });

  it('prunes malformed persisted session keys without probing their paths', async () => {
    const mirrorSessionDir = vi.fn(
      (sessionId: string) => new Directory(`file:///mirror/sessions/${sessionId}`)
    );
    const h = harness({ mirrorSessionDir });
    h.sessions.push({ id: 's1', updatedAt: T1 });
    h.store.set(sessionStateKey('../outside'), JSON.stringify(sessionState()));
    h.store.set(sessionStateKey('a/b'), JSON.stringify(sessionState()));

    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      sessions: 1,
    });

    expect(h.readStateItems).toHaveBeenCalledWith(CACHE_SCOPE, [`${SESSION_KEY_NAME_PREFIX}s1`]);
    expect(h.removeStateItems).toHaveBeenCalledWith(CACHE_SCOPE, [
      `${SESSION_KEY_NAME_PREFIX}../outside`,
      `${SESSION_KEY_NAME_PREFIX}a/b`,
    ]);
    expect(mirrorSessionDir.mock.calls.map(([sessionId]) => sessionId)).not.toContain('../outside');
    expect(mirrorSessionDir.mock.calls.map(([sessionId]) => sessionId)).not.toContain('a/b');
  });

  it('resets only a corrupt session row without rewriting unchanged sessions', async () => {
    const h = harness();
    h.sessions.push({ id: 's1', updatedAt: T1 }, { id: 's2', updatedAt: T1 });
    h.store.set(
      sessionStateKey('s1'),
      JSON.stringify(sessionState({ cursor: 'c1', done: true, lastAdvancedAt: 5 }))
    );
    h.store.set(sessionStateKey('s2'), '{not-json');

    expect(await syncArtifactMirror({ deps: h.deps })).toMatchObject({
      status: 'synced',
      files: 0,
    });

    expect(storedSession(h.store, 's1')).toMatchObject({
      cursor: 'c1',
      done: true,
      lastAdvancedAt: 5,
    });
    expect(storedSession(h.store, 's2')).toMatchObject({ cursor: null, done: true });
    const [, items] = h.writeStateItems.mock.calls[0] ?? [];
    expect(items?.map(item => item.k)).toEqual([META_KEY_NAME, `${SESSION_KEY_NAME_PREFIX}s2`]);
  });
});
