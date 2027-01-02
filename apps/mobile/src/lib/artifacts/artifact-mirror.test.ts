/* eslint-disable max-lines -- the atomic-index invariant lives in this suite's fake filesystem, and splitting the harness into a second file would duplicate it */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  applyArtifactSnapshot,
  ARTIFACT_MIRROR_MANIFEST_FILE_NAME,
  ARTIFACT_MIRROR_REPAIR_INTERVAL_MS,
  ARTIFACT_MIRROR_REPAIR_RUN_INTERVAL,
  ARTIFACT_MIRROR_SESSIONS_DIR_NAME,
  clearArtifactMirror,
  MAX_CACHED_MIRROR_ROOTS,
  mirrorSessionDir,
  readArtifactMirror,
  readArtifactMirrorSnapshot,
} from '@/lib/artifacts/artifact-mirror';
import {
  ARTIFACT_MIRROR_MANIFEST_VERSION,
  type ArtifactMirrorManifest,
  serializeArtifactMirrorManifest,
} from '@/lib/artifacts/artifact-mirror-manifest';
import {
  currentMirrorVerificationGeneration,
  hasFreshMirrorVerification,
  rememberMirrorVerification,
} from '@/lib/artifacts/artifact-mirror-verification';
import {
  ARTIFACT_APP_GROUP_ID,
  ARTIFACT_MIRROR_DIR_NAME,
} from '@/lib/artifacts/artifact-mirror-paths';

const APP_GROUP_URI = 'file:///app-group';
const DOCUMENT_URI = 'file:///documents';
const MIRROR_ROOT = `${APP_GROUP_URI}/${ARTIFACT_MIRROR_DIR_NAME}`;
const SESSIONS_DIR = `${MIRROR_ROOT}/${ARTIFACT_MIRROR_SESSIONS_DIR_NAME}`;
const MANIFEST_URI = `${MIRROR_ROOT}/${ARTIFACT_MIRROR_MANIFEST_FILE_NAME}`;

/** How the mirror replaced the index, observed at the storage boundary. */
type IndexReplacement = {
  /** The document that became the index. */
  staged: string;
  /** What a reader at the index URI held while the replacement was staged. */
  previous: string | undefined;
  /** The operation-log position of the replacement. */
  operationIndex: number;
};

/** One node of the fake filesystem: a directory, or a file with its content. */
type FakeNode = { kind: 'directory' } | { kind: 'file'; content: string };

/**
 * In-memory stand-in for the expo-file-system classes. It keeps a real tree, so
 * the reconcile tests can assert on what exists after a sync and on the order
 * the mirror touched it. `vi.hoisted` runs before the module body, so every
 * value here is a literal.
 */
const fakeFs = vi.hoisted(() => {
  const nodes = new Map<string, FakeNode>();
  const operations: string[] = [];
  const listCalls: string[] = [];
  const stats = { textSyncCalls: 0 };
  // The document the mirror must replace rather than write in place, and what
  // it did to it. A case seeds fixtures through `seedFile`, which bypasses the
  // guard; `beforeEach` arms the guard for the mirror's own writes.
  let protectedIndexUri: string | null = null;
  const directIndexWrites: string[] = [];
  const indexReplacements: IndexReplacement[] = [];
  // Paths whose delete the filesystem refuses, standing in for an entry that
  // another process holds open.
  const refusedDeletes = new Set<string>();
  let rootLookupThrows = false;
  const appGroup = { id: 'group.com.kilocode.kiloapp', uri: 'file:///app-group' };

  // eslint-disable-next-line unicorn/consistent-function-scoping -- vi.hoisted runs before module scope
  function parentOf(uri: string): string {
    return uri.slice(0, Math.max(0, uri.lastIndexOf('/')));
  }

  // eslint-disable-next-line unicorn/consistent-function-scoping -- vi.hoisted runs before module scope
  function joinUri(...parts: unknown[]): string {
    let joined = '';
    for (const part of parts) {
      // A string is a URI; anything else is one of this mock's entries.
      const segment = typeof part === 'string' ? part : (part as { uri: string }).uri;
      if (segment !== '') {
        const rest = segment.replace(/^\/+/u, '');
        joined = joined === '' ? rest : `${joined.replace(/\/+$/u, '')}/${rest}`;
      }
    }
    return joined;
  }

  function createDirectory(
    uri: string,
    options: { idempotent?: boolean; intermediates?: boolean } = {}
  ): void {
    const existing = nodes.get(uri);
    if (existing) {
      if (existing.kind === 'directory' && options.idempotent === true) {
        return;
      }
      throw new Error(`already exists: ${uri}`);
    }
    const parent = parentOf(uri);
    if (parent !== '' && nodes.get(parent)?.kind !== 'directory') {
      if (options.intermediates !== true) {
        throw new Error(`missing parent: ${parent}`);
      }
      createDirectory(parent, { intermediates: true });
    }
    nodes.set(uri, { kind: 'directory' });
    operations.push(`create:${uri}`);
  }

  /** Put a file at `uri`, bypassing the in-place-write guard. */
  function writeNode(uri: string, content: string): void {
    const parent = parentOf(uri);
    if (parent !== '' && nodes.get(parent)?.kind !== 'directory') {
      throw new Error(`missing parent: ${parent}`);
    }
    nodes.set(uri, { kind: 'file', content });
    operations.push(`write:${uri}`);
  }

  function entryOf(uri: string) {
    return {
      uri,
      get name() {
        return uri.slice(uri.lastIndexOf('/') + 1);
      },
      get exists() {
        return nodes.has(uri);
      },
      create(options: { idempotent?: boolean; intermediates?: boolean } = {}) {
        createDirectory(uri, options);
      },
      list() {
        listCalls.push(uri);
        if (nodes.get(uri)?.kind !== 'directory') {
          throw new Error(`not a directory: ${uri}`);
        }
        const prefix = `${uri}/`;
        return [...nodes.keys()]
          .filter(child => child.startsWith(prefix) && !child.slice(prefix.length).includes('/'))
          .toSorted((a, b) => a.localeCompare(b))
          .map(child => entryOf(child));
      },
      writeSync(content: string) {
        if (uri === protectedIndexUri) {
          directIndexWrites.push(uri);
          throw new Error(`direct write to a protected document: ${uri}`);
        }
        writeNode(uri, content);
      },
      textSync() {
        stats.textSyncCalls += 1;
        const node = nodes.get(uri);
        if (node?.kind !== 'file') {
          throw new Error(`not a file: ${uri}`);
        }
        return node.content;
      },
      delete() {
        if (refusedDeletes.has(uri)) {
          throw new Error(`refused: ${uri}`);
        }
        if (!nodes.has(uri)) {
          throw new Error(`missing: ${uri}`);
        }
        for (const child of nodes.keys()) {
          if (child === uri || child.startsWith(`${uri}/`)) {
            nodes.delete(child);
          }
        }
        operations.push(`delete:${uri}`);
      },
      moveSync(destination: { uri: string }, options: { overwrite?: boolean } = {}) {
        const node = nodes.get(uri);
        if (node?.kind !== 'file') {
          throw new Error(`not a file: ${uri}`);
        }
        if (nodes.has(destination.uri) && options.overwrite !== true) {
          throw new Error(`exists: ${destination.uri}`);
        }
        if (destination.uri === protectedIndexUri) {
          const target = nodes.get(destination.uri);
          indexReplacements.push({
            staged: node.content,
            previous: target?.kind === 'file' ? target.content : undefined,
            operationIndex: operations.length,
          });
        }
        nodes.delete(uri);
        nodes.set(destination.uri, node);
        operations.push(`move:${uri}->${destination.uri}`);
      },
    };
  }

  const Directory = vi.fn(function DirectoryMock(...parts: unknown[]) {
    if (rootLookupThrows) {
      throw new Error(`root unavailable: ${parts.map(String).join('/')}`);
    }
    return entryOf(joinUri(...parts));
  });
  const File = vi.fn(function FileMock(...parts: unknown[]) {
    return entryOf(joinUri(...parts));
  });

  const paths: { document: string; appleSharedContainers: Record<string, string> } = {
    document: 'file:///documents',
    appleSharedContainers: { [appGroup.id]: appGroup.uri },
  };

  return {
    Directory,
    File,
    Paths: paths,
    appGroup,
    operations,
    listCalls,
    stats,
    directIndexWrites,
    indexReplacements,
    setAppGroup: (available: boolean) => {
      paths.appleSharedContainers = available ? { [appGroup.id]: appGroup.uri } : {};
    },
    /** Name the document a case protects from in-place writes. */
    protectIndex: (uri: string) => {
      protectedIndexUri = uri;
    },
    has: (uri: string) => nodes.has(uri),
    readFile: (uri: string) => {
      const node = nodes.get(uri);
      return node?.kind === 'file' ? node.content : undefined;
    },
    seedFile: (uri: string, content: string) => {
      const parent = parentOf(uri);
      if (parent !== '') {
        createDirectory(parent, { idempotent: true, intermediates: true });
      }
      writeNode(uri, content);
    },
    /** Removes a path the way the platform file browser does: outside the mirror's writes. */
    remove: (uri: string) => {
      nodes.delete(uri);
      for (const child of nodes.keys()) {
        if (child.startsWith(`${uri}/`)) {
          nodes.delete(child);
        }
      }
    },
    /** Make every delete of `uri` throw until `restoreDelete` or a reset. */
    refuseDelete: (uri: string) => {
      refusedDeletes.add(uri);
    },
    /** Let `uri` be deleted again. */
    restoreDelete: (uri: string) => {
      refusedDeletes.delete(uri);
    },
    /** Make mirror root resolution throw until `restoreRootLookup` or a reset. */
    failRootLookup: () => {
      rootLookupThrows = true;
    },
    /** Let mirror root resolution succeed again. */
    restoreRootLookup: () => {
      rootLookupThrows = false;
    },
    /** Deep, order-independent snapshot of the whole tree. */
    snapshot: () =>
      [...nodes.entries()]
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([uri, node]) => `${uri}|${node.kind === 'file' ? node.content : '<dir>'}`),
    reset: () => {
      nodes.clear();
      operations.length = 0;
      listCalls.length = 0;
      stats.textSyncCalls = 0;
      directIndexWrites.length = 0;
      indexReplacements.length = 0;
      refusedDeletes.clear();
      rootLookupThrows = false;
      paths.document = 'file:///documents';
      // The guard outlives a reset: a case that resets mid-case keeps the
      // protection, so no apply can write the index in place unnoticed.
    },
  };
});

const reactNativeMock = vi.hoisted(() => ({ Platform: { OS: 'ios' } }));

vi.mock('expo-file-system', () => ({
  Directory: fakeFs.Directory,
  File: fakeFs.File,
  Paths: fakeFs.Paths,
}));

vi.mock('react-native', () => ({ Platform: reactNativeMock.Platform }));

vi.mock('expo-sharing', () => ({
  isAvailableAsync: vi.fn(),
  shareAsync: vi.fn(),
}));

const SNAPSHOT_TIME = '2026-01-01T00:00:00.000Z';

function snapshotOf(sessions: { id: string; files?: string[] }[] = []): ArtifactMirrorManifest {
  return {
    version: ARTIFACT_MIRROR_MANIFEST_VERSION,
    updatedAt: SNAPSHOT_TIME,
    sessions: sessions.map(session => ({
      id: session.id,
      title: `Session ${session.id}`,
      updatedAt: SNAPSHOT_TIME,
      files: (session.files ?? []).map(id => ({
        id,
        name: `${id}.txt`,
        mime: 'text/plain',
        size: 1,
      })),
    })),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  reactNativeMock.Platform.OS = 'ios';
  fakeFs.reset();
  fakeFs.setAppGroup(true);
  fakeFs.protectIndex(MANIFEST_URI);
  clearArtifactMirror();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('mirror entry names', () => {
  it.each(['..', '.', '../../other', 'a/b', ''])('names no folder for the session id %j', id => {
    expect(mirrorSessionDir(id)).toBeNull();
  });

  it('writes nothing outside the sessions folder for an id that climbs out of it', () => {
    applyArtifactSnapshot(snapshotOf([{ id: '../../escaped' }, { id: 's1' }]));

    expect(fakeFs.snapshot().filter(entry => entry.includes('escaped|'))).toEqual([]);
    expect(fakeFs.has(`${SESSIONS_DIR}/s1`)).toBe(true);
    // The index names only the folder that exists.
    expect(readArtifactMirror()).toEqual(snapshotOf([{ id: 's1' }]));
  });
});

describe('applyArtifactSnapshot', () => {
  it('writes into the platform container and keeps an empty session folder', () => {
    expect(fakeFs.appGroup.id).toBe(ARTIFACT_APP_GROUP_ID);

    // Nothing existed, so the first apply is what built the tree.
    expect(applyArtifactSnapshot(snapshotOf([{ id: 's1' }]))).toBe(true);

    expect(fakeFs.has(`${SESSIONS_DIR}/s1`)).toBe(true);
    expect(fakeFs.has(MANIFEST_URI)).toBe(true);
    expect(fakeFs.has(`${DOCUMENT_URI}/artifacts`)).toBe(false);

    reactNativeMock.Platform.OS = 'android';
    fakeFs.reset();
    expect(applyArtifactSnapshot(snapshotOf([{ id: 's1' }]))).toBe(true);

    expect(fakeFs.has(`${DOCUMENT_URI}/artifacts/sessions/s1`)).toBe(true);
    expect(fakeFs.has(MIRROR_ROOT)).toBe(false);
  });

  it('prunes a dropped session folder and a stale file in a live one', () => {
    const snapshot = snapshotOf([{ id: 's1', files: ['keep'] }]);
    // The first apply builds the folders, so the second one finds every
    // directory present and has nothing left to create: its report can only
    // come from the prune it performs.
    applyArtifactSnapshot(snapshot);
    fakeFs.seedFile(`${SESSIONS_DIR}/gone/stale.txt`, 'stale');
    fakeFs.seedFile(`${SESSIONS_DIR}/s1/stale.txt`, 'stale');
    fakeFs.seedFile(`${SESSIONS_DIR}/s1/keep`, 'bytes');

    expect(applyArtifactSnapshot(snapshot, { forceRepair: true })).toBe(true);

    expect(fakeFs.has(`${SESSIONS_DIR}/gone`)).toBe(false);
    expect(fakeFs.has(`${SESSIONS_DIR}/s1/stale.txt`)).toBe(false);
    expect(fakeFs.readFile(`${SESSIONS_DIR}/s1/keep`)).toBe('bytes');
  });

  it('keeps an entry the filesystem refuses to delete, then prunes it next run', () => {
    applyArtifactSnapshot(snapshotOf([{ id: 's1', files: ['keep', 'held'] }]));
    fakeFs.seedFile(`${SESSIONS_DIR}/s1/keep`, 'bytes');
    fakeFs.seedFile(`${SESSIONS_DIR}/s1/held`, 'bytes');
    fakeFs.refuseDelete(`${SESSIONS_DIR}/s1/held`);

    const next = snapshotOf([{ id: 's1', files: ['keep'] }]);
    // The refused entry is the only stale one, so nothing moved the tree and
    // the report stays false even though the index advanced.
    expect(applyArtifactSnapshot(next)).toBe(false);

    expect(fakeFs.readFile(MANIFEST_URI)).toBe(JSON.stringify(next));
    expect(readArtifactMirror()).toEqual(next);
    expect(fakeFs.has(`${SESSIONS_DIR}/s1/held`)).toBe(true);
    expect(fakeFs.readFile(`${SESSIONS_DIR}/s1/keep`)).toBe('bytes');

    // The next run still sees the entry as stale and removes it.
    fakeFs.restoreDelete(`${SESSIONS_DIR}/s1/held`);
    expect(applyArtifactSnapshot(next)).toBe(true);

    expect(fakeFs.has(`${SESSIONS_DIR}/s1/held`)).toBe(false);
  });

  it('advances the index past a session folder it cannot list', () => {
    // A file where a session folder belongs: `exists` holds, so the reconcile
    // creates nothing, and the prune's `list()` throws instead.
    fakeFs.seedFile(`${SESSIONS_DIR}/s1`, 'not a dir');
    const snapshot = snapshotOf([{ id: 's1' }]);

    expect(() => applyArtifactSnapshot(snapshot)).not.toThrow();

    expect(fakeFs.readFile(MANIFEST_URI)).toBe(JSON.stringify(snapshot));
    expect(readArtifactMirror()).toEqual(snapshot);
  });

  it('reports a repair when it re-creates a session folder the browser deleted', () => {
    // A session with no files publishes an empty list, so the index it applies
    // is identical before and after the folder comes back. Only the snapshot
    // knows the tree moved, and this is the report the sync announces on.
    const snapshot = snapshotOf([{ id: 's1' }, { id: 's2' }]);
    applyArtifactSnapshot(snapshot);
    const index = fakeFs.readFile(MANIFEST_URI);
    fakeFs.remove(`${SESSIONS_DIR}/s2`);

    expect(applyArtifactSnapshot(snapshot, { forceRepair: true })).toBe(true);

    expect(fakeFs.has(`${SESSIONS_DIR}/s2`)).toBe(true);
    expect(fakeFs.readFile(MANIFEST_URI)).toBe(index);
  });

  it('publishes the index atomically, after the session folders it describes', () => {
    const first = snapshotOf([{ id: 's1', files: ['f1'] }]);
    const second = snapshotOf([{ id: 's1', files: ['f1'] }, { id: 's2' }]);

    applyArtifactSnapshot(first);
    applyArtifactSnapshot(second);

    // A reader at the index URI holds a complete document at every moment.
    expect(fakeFs.directIndexWrites).toEqual([]);
    expect(fakeFs.indexReplacements.map(({ staged, previous }) => [staged, previous])).toEqual([
      [JSON.stringify(first), undefined],
      [JSON.stringify(second), JSON.stringify(first)],
    ]);
    // The new index becomes visible only after the folders it describes exist.
    expect(fakeFs.indexReplacements.at(-1)?.operationIndex).toBe(fakeFs.operations.length - 1);
    expect(fakeFs.readFile(MANIFEST_URI)).toBe(JSON.stringify(second));
    // No scratch document of any name survives the publish.
    expect(fakeFs.snapshot().filter(entry => entry.startsWith(MIRROR_ROOT))).toEqual([
      `${MIRROR_ROOT}|<dir>`,
      `${MANIFEST_URI}|${JSON.stringify(second)}`,
      `${SESSIONS_DIR}|<dir>`,
      `${SESSIONS_DIR}/s1|<dir>`,
      `${SESSIONS_DIR}/s2|<dir>`,
    ]);
  });

  it('keeps malformed session and file ids out of the folder tree and index', () => {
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
    const snapshot = snapshotOf([
      { id: 's1', files: ['keep', ...malformed] },
      ...malformed.map(id => ({ id, files: ['f1'] })),
    ]);

    expect(applyArtifactSnapshot(snapshot)).toBe(true);

    expect(readArtifactMirror()).toEqual(snapshotOf([{ id: 's1', files: ['keep'] }]));
    expect(fakeFs.has(`${SESSIONS_DIR}/s1`)).toBe(true);
    expect(
      fakeFs.operations.some(operation => operation.includes('..') || operation.includes('%2e'))
    ).toBe(false);
    expect(
      fakeFs
        .snapshot()
        .some(entry => entry.includes('..') || entry.includes('a/b') || entry.includes('%2e'))
    ).toBe(false);
  });

  it('skips directory walks for unchanged snapshots within the repair window', () => {
    const snapshot = snapshotOf([{ id: 's1', files: ['f1'] }, { id: 's2' }]);
    expect(applyArtifactSnapshot(snapshot)).toBe(true);
    const tree = fakeFs.snapshot();
    const operations = [...fakeFs.operations];
    fakeFs.listCalls.length = 0;

    // Every top-level mirror entry is present and the snapshot is unchanged, so
    // this run must not walk sessions or their files.
    expect(applyArtifactSnapshot(snapshot)).toBe(false);

    expect(fakeFs.listCalls).toEqual([]);
    expect(fakeFs.snapshot()).toEqual(tree);
    expect(fakeFs.operations).toEqual(operations);
  });

  it('walks again when the snapshot changes, the top-level mirror is missing, or repair is forced', () => {
    const snapshot = snapshotOf([{ id: 's1' }]);
    applyArtifactSnapshot(snapshot);

    fakeFs.listCalls.length = 0;
    expect(applyArtifactSnapshot(snapshotOf([{ id: 's1' }, { id: 's2' }]))).toBe(true);
    expect(fakeFs.listCalls.length).toBeGreaterThan(0);

    const current = snapshotOf([{ id: 's1' }, { id: 's2' }]);
    applyArtifactSnapshot(current, { forceRepair: true });
    fakeFs.seedFile(`${SESSIONS_DIR}/s1/stale`, 'stale');
    fakeFs.listCalls.length = 0;
    expect(applyArtifactSnapshot(current, { forceRepair: true })).toBe(true);
    expect(fakeFs.listCalls.length).toBeGreaterThan(0);
    expect(fakeFs.has(`${SESSIONS_DIR}/s1/stale`)).toBe(false);

    fakeFs.remove(MANIFEST_URI);
    fakeFs.listCalls.length = 0;
    expect(applyArtifactSnapshot(current)).toBe(false);
    expect(fakeFs.listCalls.length).toBeGreaterThan(0);
    expect(fakeFs.has(MANIFEST_URI)).toBe(true);

    fakeFs.remove(SESSIONS_DIR);
    fakeFs.listCalls.length = 0;
    expect(applyArtifactSnapshot(current)).toBe(true);
    expect(fakeFs.listCalls.length).toBeGreaterThan(0);
  });

  it('repairs only dirty, new, and removed session folders when a snapshot changes', () => {
    const initial = snapshotOf([
      { id: 's1', files: ['f1'] },
      { id: 's2', files: ['f2-old'] },
      { id: 's3' },
      { id: 's4' },
    ]);
    applyArtifactSnapshot(initial);
    fakeFs.seedFile(`${SESSIONS_DIR}/s2/stale`, 'stale');
    fakeFs.listCalls.length = 0;

    const changed = snapshotOf([
      { id: 's2', files: ['f2'] },
      { id: 's3' },
      { id: 's4', files: ['f4'] },
      { id: 's5' },
    ]);
    expect(applyArtifactSnapshot(changed)).toBe(true);

    expect(fakeFs.has(`${SESSIONS_DIR}/s1`)).toBe(false);
    expect(fakeFs.has(`${SESSIONS_DIR}/s2/stale`)).toBe(false);
    expect(fakeFs.has(`${SESSIONS_DIR}/s3`)).toBe(true);
    expect(fakeFs.has(`${SESSIONS_DIR}/s4`)).toBe(true);
    expect(fakeFs.has(`${SESSIONS_DIR}/s5`)).toBe(true);
    expect(fakeFs.listCalls).toEqual([
      `${SESSIONS_DIR}/s2`,
      `${SESSIONS_DIR}/s4`,
      `${SESSIONS_DIR}/s5`,
    ]);
    expect(readArtifactMirror()).toEqual(changed);
  });

  it('updates only the index when a snapshot changes outside its file sets', () => {
    const initial = snapshotOf([{ id: 's1', files: ['f1'] }, { id: 's2' }]);
    applyArtifactSnapshot(initial);
    const renamed: ArtifactMirrorManifest = {
      ...initial,
      sessions: initial.sessions.map(session => ({
        id: session.id,
        title: `${session.title} renamed`,
        updatedAt: session.updatedAt,
        files: session.files,
      })),
    };
    fakeFs.listCalls.length = 0;

    expect(applyArtifactSnapshot(renamed)).toBe(false);

    expect(fakeFs.listCalls).toEqual([]);
    expect(fakeFs.indexReplacements.at(-1)?.staged).toBe(JSON.stringify(renamed));
    expect(readArtifactMirror()).toEqual(renamed);

    // The cached bytes advanced with the index, so repeating it still skips.
    expect(applyArtifactSnapshot(renamed)).toBe(false);
    expect(fakeFs.listCalls).toEqual([]);
  });

  it('still performs periodic full repair when every snapshot changes', () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const initial = snapshotOf([
      { id: 's1', files: ['keep'] },
      { id: 's2', files: ['f0'] },
    ]);
    applyArtifactSnapshot(initial);
    fakeFs.seedFile(`${SESSIONS_DIR}/s1/stale`, 'stale');

    for (let run = 0; run < ARTIFACT_MIRROR_REPAIR_RUN_INTERVAL; run += 1) {
      now += 1;
      fakeFs.listCalls.length = 0;
      const next = snapshotOf([
        { id: 's1', files: ['keep'] },
        { id: 's2', files: [`f${run + 1}`] },
      ]);
      expect(applyArtifactSnapshot(next)).toBe(false);
      expect(fakeFs.listCalls).toEqual([`${SESSIONS_DIR}/s2`]);
    }
    expect(fakeFs.has(`${SESSIONS_DIR}/s1/stale`)).toBe(true);

    fakeFs.listCalls.length = 0;
    now += 1;
    const repairedSnapshot = snapshotOf([
      { id: 's1', files: ['keep'] },
      { id: 's2', files: ['final'] },
    ]);
    expect(applyArtifactSnapshot(repairedSnapshot)).toBe(true);
    expect(fakeFs.listCalls).toContain(SESSIONS_DIR);
    expect(fakeFs.listCalls).toContain(`${SESSIONS_DIR}/s1`);
    expect(fakeFs.has(`${SESSIONS_DIR}/s1/stale`)).toBe(false);
  });

  it('invalidates the cache and forces full repair after refusing to delete a removed session', () => {
    const initial = snapshotOf([{ id: 's1' }, { id: 's2' }]);
    applyArtifactSnapshot(initial);
    const key = 'session-verification-removed';
    rememberMirrorVerification({
      key,
      verifiedAt: 1_000,
      generation: currentMirrorVerificationGeneration(),
    });
    fakeFs.refuseDelete(`${SESSIONS_DIR}/s2`);

    const removed = snapshotOf([{ id: 's1' }]);
    expect(applyArtifactSnapshot(removed)).toBe(false);
    expect(fakeFs.has(`${SESSIONS_DIR}/s2`)).toBe(true);
    expect(hasFreshMirrorVerification(key, 1_000)).toBe(false);

    fakeFs.restoreDelete(`${SESSIONS_DIR}/s2`);
    fakeFs.listCalls.length = 0;
    expect(applyArtifactSnapshot(removed)).toBe(true);
    expect(fakeFs.has(`${SESSIONS_DIR}/s2`)).toBe(false);
    expect(fakeFs.listCalls).toContain(SESSIONS_DIR);
  });

  it('forces full repair after a changed session folder cannot be listed', () => {
    const initial = snapshotOf([{ id: 's1' }, { id: 's2', files: ['f1'] }]);
    applyArtifactSnapshot(initial);
    fakeFs.seedFile(`${SESSIONS_DIR}/s2`, 'not a dir');

    const changed = snapshotOf([{ id: 's1' }, { id: 's2', files: ['f2'] }]);
    expect(applyArtifactSnapshot(changed)).toBe(false);
    expect(fakeFs.readFile(MANIFEST_URI)).toBe(JSON.stringify(changed));

    fakeFs.listCalls.length = 0;
    expect(applyArtifactSnapshot(changed)).toBe(false);
    expect(fakeFs.listCalls).toContain(SESSIONS_DIR);
  });

  it('skips unchanged snapshots across several sync intervals within the repair window', () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const snapshot = snapshotOf([{ id: 's1' }]);
    applyArtifactSnapshot(snapshot);

    // The sync cadence is five minutes; an unchanged snapshot must skip walks
    // on the intervening syncs instead of repairing every time.
    for (let run = 0; run < 3; run += 1) {
      now += 5 * 60 * 1000;
      fakeFs.listCalls.length = 0;
      expect(applyArtifactSnapshot(snapshot)).toBe(false);
      expect(fakeFs.listCalls).toEqual([]);
    }
  });

  it('bounds the verification cache to the most recent mirror roots', () => {
    reactNativeMock.Platform.OS = 'android';
    const snapshot = snapshotOf([{ id: 's1' }]);
    for (let index = 0; index <= MAX_CACHED_MIRROR_ROOTS; index += 1) {
      fakeFs.Paths.document = `file:///documents-${index}`;
      expect(applyArtifactSnapshot(snapshot)).toBe(true);
    }

    // The oldest root fell out of the bounded cache, so it walks the tree again.
    fakeFs.Paths.document = 'file:///documents-0';
    fakeFs.listCalls.length = 0;
    expect(applyArtifactSnapshot(snapshot)).toBe(false);
    expect(fakeFs.listCalls.length).toBeGreaterThan(0);

    // The newest root is still remembered and keeps skipping the walk.
    fakeFs.Paths.document = `file:///documents-${MAX_CACHED_MIRROR_ROOTS}`;
    fakeFs.listCalls.length = 0;
    expect(applyArtifactSnapshot(snapshot)).toBe(false);
    expect(fakeFs.listCalls).toEqual([]);
  });

  it('repairs after the time window, the run-count threshold, or a backwards clock jump', () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const snapshot = snapshotOf([{ id: 's1' }]);
    applyArtifactSnapshot(snapshot);

    fakeFs.seedFile(`${SESSIONS_DIR}/s1/stale-time`, 'stale');
    fakeFs.listCalls.length = 0;
    now += ARTIFACT_MIRROR_REPAIR_INTERVAL_MS;
    expect(applyArtifactSnapshot(snapshot)).toBe(true);
    expect(fakeFs.listCalls.length).toBeGreaterThan(0);
    expect(fakeFs.has(`${SESSIONS_DIR}/s1/stale-time`)).toBe(false);

    for (let run = 0; run < ARTIFACT_MIRROR_REPAIR_RUN_INTERVAL; run += 1) {
      expect(applyArtifactSnapshot(snapshot)).toBe(false);
    }
    fakeFs.seedFile(`${SESSIONS_DIR}/s1/stale-runs`, 'stale');
    fakeFs.listCalls.length = 0;
    expect(applyArtifactSnapshot(snapshot)).toBe(true);
    expect(fakeFs.listCalls.length).toBeGreaterThan(0);
    expect(fakeFs.has(`${SESSIONS_DIR}/s1/stale-runs`)).toBe(false);

    fakeFs.seedFile(`${SESSIONS_DIR}/s1/stale-clock`, 'stale');
    fakeFs.listCalls.length = 0;
    now -= 1;
    expect(applyArtifactSnapshot(snapshot)).toBe(true);
    expect(fakeFs.listCalls.length).toBeGreaterThan(0);
    expect(fakeFs.has(`${SESSIONS_DIR}/s1/stale-clock`)).toBe(false);
  });

  it('invalidates cached disk verifications when it repairs or clears the mirror', () => {
    const snapshot = snapshotOf([{ id: 's1', files: ['keep'] }]);
    applyArtifactSnapshot(snapshot);

    const key = 'session-verification';
    rememberMirrorVerification({
      key,
      verifiedAt: 1_000,
      generation: currentMirrorVerificationGeneration(),
    });
    expect(hasFreshMirrorVerification(key, 1_000)).toBe(true);

    fakeFs.seedFile(`${SESSIONS_DIR}/s1/stale`, 'stale');
    expect(applyArtifactSnapshot(snapshot, { forceRepair: true })).toBe(true);
    expect(hasFreshMirrorVerification(key, 1_000)).toBe(false);

    const keyAfterRepair = 'session-verification-after-repair';
    rememberMirrorVerification({
      key: keyAfterRepair,
      verifiedAt: 1_000,
      generation: currentMirrorVerificationGeneration(),
    });
    clearArtifactMirror();
    expect(hasFreshMirrorVerification(keyAfterRepair, 1_000)).toBe(false);
  });

  it('invalidates the verification cache after a refused delete or clear', () => {
    const snapshot = snapshotOf([{ id: 's1', files: ['keep'] }]);
    applyArtifactSnapshot(snapshot);
    fakeFs.seedFile(`${SESSIONS_DIR}/s1/stale`, 'stale');
    fakeFs.refuseDelete(`${SESSIONS_DIR}/s1/stale`);

    expect(applyArtifactSnapshot(snapshotOf([{ id: 's1', files: [] }]))).toBe(false);
    expect(applyArtifactSnapshot(snapshotOf([{ id: 's1', files: [] }]))).toBe(false);

    fakeFs.restoreDelete(`${SESSIONS_DIR}/s1/stale`);
    fakeFs.listCalls.length = 0;
    expect(applyArtifactSnapshot(snapshotOf([{ id: 's1', files: [] }]))).toBe(true);
    expect(fakeFs.listCalls.length).toBeGreaterThan(0);
    expect(fakeFs.has(`${SESSIONS_DIR}/s1/stale`)).toBe(false);

    const empty = snapshotOf([{ id: 's1', files: [] }]);
    fakeFs.setAppGroup(false);
    clearArtifactMirror();
    fakeFs.setAppGroup(true);
    fakeFs.listCalls.length = 0;
    expect(applyArtifactSnapshot(empty)).toBe(false);
    expect(fakeFs.listCalls.length).toBeGreaterThan(0);
  });

  it('is idempotent: a second identical snapshot touches nothing', () => {
    const snapshot = snapshotOf([{ id: 's1', files: ['f1'] }, { id: 's2' }]);
    expect(applyArtifactSnapshot(snapshot)).toBe(true);
    const tree = fakeFs.snapshot();
    const operations = [...fakeFs.operations];

    // Nothing to create and nothing to prune, so the tree was left as it was.
    expect(applyArtifactSnapshot(snapshot)).toBe(false);

    expect(fakeFs.snapshot()).toEqual(tree);
    expect(fakeFs.operations).toEqual(operations);
  });

  it('is a no-op without an app group container', () => {
    fakeFs.setAppGroup(false);

    expect(applyArtifactSnapshot(snapshotOf([{ id: 's1' }]))).toBe(false);

    expect(fakeFs.snapshot()).toEqual([]);
  });

  it('never throws when the mirror root cannot be created, and reports a change', () => {
    fakeFs.seedFile(MIRROR_ROOT, 'not a directory');

    let report = false;
    expect(() => {
      report = applyArtifactSnapshot(snapshotOf([{ id: 's1' }]));
    }).not.toThrow();

    // The snapshot stopped partway, which is still a tree change to announce.
    expect(report).toBe(true);
    expect(fakeFs.readFile(MANIFEST_URI)).toBeUndefined();
  });

  it('replaces an unparseable index with a valid one', () => {
    fakeFs.seedFile(MANIFEST_URI, '{ not json');

    applyArtifactSnapshot(snapshotOf([{ id: 's1' }]));

    expect(readArtifactMirror()).toEqual(snapshotOf([{ id: 's1' }]));
  });
});

describe('applyArtifactSnapshot precomputed index', () => {
  it('uses supplied canonical bytes and read bytes without re-reading or re-serializing', () => {
    const snapshot = snapshotOf([{ id: 's1', files: ['f1'] }]);
    const canonical = serializeArtifactMirrorManifest(snapshot);
    fakeFs.stats.textSyncCalls = 0;

    expect(applyArtifactSnapshot(snapshot, { bytes: canonical, currentBytes: null })).toBe(true);
    expect(fakeFs.readFile(MANIFEST_URI)).toBe(canonical);
    expect(fakeFs.stats.textSyncCalls).toBe(0);

    fakeFs.stats.textSyncCalls = 0;
    expect(applyArtifactSnapshot(snapshot, { bytes: canonical, currentBytes: canonical })).toBe(
      false
    );
    expect(fakeFs.stats.textSyncCalls).toBe(0);
    expect(fakeFs.readFile(MANIFEST_URI)).toBe(canonical);

    const changed = snapshotOf([{ id: 's1', files: ['f2'] }]);
    const changedBytes = serializeArtifactMirrorManifest(changed);
    fakeFs.stats.textSyncCalls = 0;
    expect(applyArtifactSnapshot(changed, { bytes: changedBytes, currentBytes: canonical })).toBe(
      false
    );
    expect(fakeFs.stats.textSyncCalls).toBe(0);
    expect(fakeFs.readFile(MANIFEST_URI)).toBe(changedBytes);
  });

  it('still checks the index bytes for direct callers', () => {
    const snapshot = snapshotOf([{ id: 's1', files: ['f1'] }]);
    applyArtifactSnapshot(snapshot);

    fakeFs.stats.textSyncCalls = 0;
    expect(applyArtifactSnapshot(snapshot, { forceRepair: true })).toBe(false);
    expect(fakeFs.stats.textSyncCalls).toBe(1);
  });

  it('rewrites a missing index even when supplied bytes match the pre-read snapshot', () => {
    const snapshot = snapshotOf([{ id: 's1', files: ['f1'] }]);
    const canonical = serializeArtifactMirrorManifest(snapshot);
    applyArtifactSnapshot(snapshot, { bytes: canonical, currentBytes: null });
    fakeFs.remove(MANIFEST_URI);

    fakeFs.stats.textSyncCalls = 0;
    applyArtifactSnapshot(snapshot, { bytes: canonical, currentBytes: canonical });

    expect(fakeFs.readFile(MANIFEST_URI)).toBe(canonical);
    expect(fakeFs.stats.textSyncCalls).toBe(0);
  });
});

describe('readArtifactMirror', () => {
  it('reads back the snapshot that was applied', () => {
    const snapshot = snapshotOf([{ id: 's1', files: ['f1'] }, { id: 's2' }]);

    applyArtifactSnapshot(snapshot);

    expect(readArtifactMirror()).toEqual(snapshot);
    expect(readArtifactMirrorSnapshot()).toEqual({
      bytes: serializeArtifactMirrorManifest(snapshot),
      manifest: snapshot,
    });
  });

  it('reads a missing, unparseable, unknown-version, or unreadable manifest as absent', () => {
    expect(readArtifactMirror()).toBeNull();

    fakeFs.seedFile(MANIFEST_URI, '{ not json');
    expect(readArtifactMirror()).toBeNull();
    expect(readArtifactMirrorSnapshot()).toBeNull();

    fakeFs.seedFile(MANIFEST_URI, '{"version":2,"updatedAt":"","sessions":[]}');
    expect(readArtifactMirror()).toBeNull();

    fakeFs.seedFile(MANIFEST_URI, JSON.stringify(snapshotOf([{ id: 's1' }])));
    fakeFs.setAppGroup(false);
    expect(readArtifactMirror()).toBeNull();
  });
});

describe('mirrorSessionDir', () => {
  it('returns the session folder, or null without an app group container', () => {
    expect(mirrorSessionDir('s1')?.uri).toBe(`${SESSIONS_DIR}/s1`);

    fakeFs.setAppGroup(false);

    expect(mirrorSessionDir('s1')).toBeNull();
  });

  it('returns null for ids that are not safe single path segments', () => {
    for (const id of [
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
    ]) {
      expect(mirrorSessionDir(id)).toBeNull();
    }
  });
});

describe('clearArtifactMirror', () => {
  it('deletes the mirror, leaves the container, and never throws when gone', () => {
    applyArtifactSnapshot(snapshotOf([{ id: 's1', files: ['f1'] }]));

    clearArtifactMirror();

    expect(fakeFs.has(MIRROR_ROOT)).toBe(false);
    expect(fakeFs.has(APP_GROUP_URI)).toBe(true);
    expect(() => {
      clearArtifactMirror();
    }).not.toThrow();

    fakeFs.setAppGroup(false);

    expect(() => {
      clearArtifactMirror();
    }).not.toThrow();
  });

  it('fences reads after a failed clear even when the index cannot be deleted', () => {
    const snapshot = snapshotOf([{ id: 's1', files: ['f1'] }]);
    applyArtifactSnapshot(snapshot);
    fakeFs.refuseDelete(MIRROR_ROOT);
    fakeFs.refuseDelete(MANIFEST_URI);

    clearArtifactMirror();

    expect(fakeFs.has(MANIFEST_URI)).toBe(true);
    expect(readArtifactMirrorSnapshot()).toBeNull();
    expect(readArtifactMirror()).toBeNull();

    fakeFs.restoreDelete(MIRROR_ROOT);
    fakeFs.restoreDelete(MANIFEST_URI);
    applyArtifactSnapshot(snapshot);

    expect(readArtifactMirror()).toEqual(snapshot);
  });

  it('deletes manifest.json directly when only the root delete fails', () => {
    applyArtifactSnapshot(snapshotOf([{ id: 's1', files: ['f1'] }]));
    fakeFs.refuseDelete(MIRROR_ROOT);

    clearArtifactMirror();

    expect(fakeFs.has(MANIFEST_URI)).toBe(false);
    expect(fakeFs.has(SESSIONS_DIR)).toBe(true);
    expect(readArtifactMirror()).toBeNull();
  });

  it('keeps the fence after an incomplete apply and lifts it after a complete one', () => {
    const snapshot = snapshotOf([{ id: 's1', files: ['keep', 'stale'] }]);
    applyArtifactSnapshot(snapshot);
    fakeFs.refuseDelete(MIRROR_ROOT);
    fakeFs.refuseDelete(MANIFEST_URI);
    clearArtifactMirror();

    const next = snapshotOf([{ id: 's1', files: ['keep'] }]);
    fakeFs.seedFile(`${SESSIONS_DIR}/s1/stale`, 'stale');
    fakeFs.refuseDelete(`${SESSIONS_DIR}/s1/stale`);
    applyArtifactSnapshot(next);

    expect(readArtifactMirrorSnapshot()).toBeNull();

    fakeFs.restoreDelete(`${SESSIONS_DIR}/s1/stale`);
    applyArtifactSnapshot(next);

    expect(readArtifactMirror()).toEqual(next);
  });

  it('lifts the fence when a readable root applies a complete snapshot', () => {
    const snapshot = snapshotOf([{ id: 's1', files: ['f1'] }]);
    applyArtifactSnapshot(snapshot);
    fakeFs.failRootLookup();
    clearArtifactMirror();
    fakeFs.restoreRootLookup();

    expect(readArtifactMirror()).toBeNull();

    applyArtifactSnapshot(snapshot);

    expect(readArtifactMirror()).toEqual(snapshot);
  });

  it('lifts the fence when a readable root clears successfully', () => {
    const snapshot = snapshotOf([{ id: 's1', files: ['f1'] }]);
    applyArtifactSnapshot(snapshot);
    fakeFs.failRootLookup();
    clearArtifactMirror();
    fakeFs.restoreRootLookup();

    expect(readArtifactMirror()).toBeNull();

    clearArtifactMirror();
    fakeFs.seedFile(MANIFEST_URI, serializeArtifactMirrorManifest(snapshot));

    expect(readArtifactMirror()).toEqual(snapshot);
  });
});
