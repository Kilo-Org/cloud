import type { SessionStorage } from './types';
import {
  canonicalSessionId,
  createStorageVersions,
  evictOldestRemoval,
  forgetMessageVersions,
  forgetPartVersion,
  messageVersionKey,
  rowVersionKey,
  setRowVersion,
  storageVersions,
} from './versions';
import type { StorageVersions } from './versions';

type Row = Parameters<typeof setRowVersion>[2];

class CountingMap<K, V> extends Map<K, V> {
  iterations = 0;

  override keys() {
    this.iterations++;
    return super.keys();
  }

  override entries() {
    this.iterations++;
    return super.entries();
  }

  override values() {
    this.iterations++;
    return super.values();
  }

  override [Symbol.iterator]() {
    this.iterations++;
    return super[Symbol.iterator]();
  }

  override forEach(callbackfn: (value: V, key: K, map: Map<K, V>) => void, thisArg?: unknown) {
    this.iterations++;
    super.forEach(callbackfn, thisArg);
  }
}

function makeRow(sessionId: string, messageId: string, removed = false, cursor = 1): Row {
  return {
    version: { sourceId: 'src', cursor } as Row['version'],
    removed,
    messageId,
    sessionId,
  };
}

function addRow(
  versions: StorageVersions,
  sessionId: string,
  messageId: string,
  partId?: string,
  removed = false
): string {
  const key = rowVersionKey(messageVersionKey(sessionId, messageId), partId);
  setRowVersion(versions, key, makeRow(sessionId, messageId, removed));
  return key;
}

function withoutRowIteration(versions: StorageVersions): CountingMap<string, Row> {
  const counted = new CountingMap<string, Row>(versions.rows);
  versions.rows = counted;
  return counted;
}

function makeStorageStub(partIds: readonly string[] = []): SessionStorage {
  return {
    getMessageInfo: () => undefined,
    getPartIds: () => partIds,
  } as unknown as SessionStorage;
}

describe('storage version indexes', () => {
  it('evicts tombstones in O(1) without iterating rows and cleans up indexes', () => {
    const versions = createStorageVersions();
    addRow(versions, 'ses-1', 'kept', 'part-a');
    addRow(versions, 'ses-1', 'kept', 'part-b');
    const oldMessageKey = messageVersionKey('ses-1', 'old');
    const oldPartKey = addRow(versions, 'ses-1', 'old', 'part-1', true);
    addRow(versions, 'ses-1', 'other');
    versions.messages.set(oldMessageKey, makeRow('ses-1', 'old').version);
    versions.messages.set(messageVersionKey('ses-1', 'kept'), makeRow('ses-1', 'kept').version);
    versions.removals.set(oldPartKey, makeRow('ses-1', 'old', true, 7));

    const counted = withoutRowIteration(versions);
    evictOldestRemoval(versions);

    expect(counted.iterations).toBe(0);
    expect(versions.removals.has(oldPartKey)).toBe(false);
    expect(versions.rows.has(oldPartKey)).toBe(false);
    expect(versions.messages.has(oldMessageKey)).toBe(false);
    expect(versions.rowsByMessageKey.has(oldMessageKey)).toBe(false);
    expect(versions.sessionsByMessageId.get('old')).toBeUndefined();
    expect(versions.removalFloors.get('ses-1')?.get('src')).toBe(7);
    expect(versions.rowsByMessageKey.get(messageVersionKey('ses-1', 'kept'))?.size).toBe(2);
  });

  it('keeps message versions when an evicted tombstone still has another row', () => {
    const versions = createStorageVersions();
    const messageKey = messageVersionKey('ses-1', 'msg-1');
    const tombstoneKey = addRow(versions, 'ses-1', 'msg-1', 'part-removed', true);
    addRow(versions, 'ses-1', 'msg-1', 'part-live');
    versions.messages.set(messageKey, makeRow('ses-1', 'msg-1').version);
    versions.removals.set(tombstoneKey, makeRow('ses-1', 'msg-1', true, 3));

    evictOldestRemoval(versions);

    expect(versions.messages.has(messageKey)).toBe(true);
    expect(versions.rowsByMessageKey.get(messageKey)?.size).toBe(1);
    expect(versions.sessionsByMessageId.get('msg-1')?.has('ses-1')).toBe(true);
  });

  it('forgets all live rows for a message without iterating rows and retains tombstones', () => {
    const versions = createStorageVersions();
    const storage = makeStorageStub();
    const s1Live = addRow(versions, 'ses-1', 'target');
    const s1Part = addRow(versions, 'ses-1', 'target', 'part-1');
    const s1Tombstone = addRow(versions, 'ses-1', 'target', 'part-removed', true);
    const s2Live = addRow(versions, 'ses-2', 'target');
    const otherKey = addRow(versions, 'ses-1', 'other');
    const otherMessageKey = messageVersionKey('ses-1', 'other');
    const targetMessageKey = messageVersionKey('ses-1', 'target');
    const targetMessageKey2 = messageVersionKey('ses-2', 'target');
    versions.messages.set(targetMessageKey, makeRow('ses-1', 'target').version);
    versions.messages.set(targetMessageKey2, makeRow('ses-2', 'target').version);
    versions.messages.set(otherMessageKey, makeRow('ses-1', 'other').version);
    storageVersions.set(storage, versions);

    const counted = withoutRowIteration(versions);
    forgetMessageVersions(storage, 'target');

    expect(counted.iterations).toBe(0);
    expect(versions.rows.has(s1Live)).toBe(false);
    expect(versions.rows.has(s1Part)).toBe(false);
    expect(versions.rows.has(s2Live)).toBe(false);
    expect(versions.rows.has(s1Tombstone)).toBe(true);
    expect(versions.rows.has(otherKey)).toBe(true);
    // The retained tombstone keeps fencing stale removals for ses-1, while
    // ses-2 has no rows left and releases its message version.
    expect(versions.messages.has(targetMessageKey)).toBe(true);
    expect(versions.messages.has(targetMessageKey2)).toBe(false);
    expect(versions.messages.has(otherMessageKey)).toBe(true);
    expect(versions.rowsByMessageKey.get(targetMessageKey)?.has(s1Tombstone)).toBe(true);
    expect(versions.sessionsByMessageId.get('target')?.has('ses-2')).toBe(false);
    expect(versions.sessionsByMessageId.get('target')?.has('ses-1')).toBe(true);
    expect(versions.rowsByMessageKey.get(otherMessageKey)?.has(otherKey)).toBe(true);
  });

  it('forgets only the targeted part without iterating rows', () => {
    const versions = createStorageVersions();
    const storage = makeStorageStub(['part-1', 'part-2']);
    const s1Part = addRow(versions, 'ses-1', 'msg-1', 'part-1');
    const s1OtherPart = addRow(versions, 'ses-1', 'msg-1', 'part-2');
    const s1Tombstone = addRow(versions, 'ses-1', 'msg-1', 'part-removed', true);
    const s2Part = addRow(versions, 'ses-2', 'msg-1', 'part-1');
    const messageKey = messageVersionKey('ses-1', 'msg-1');
    const messageKey2 = messageVersionKey('ses-2', 'msg-1');
    versions.messages.set(messageKey, makeRow('ses-1', 'msg-1').version);
    versions.messages.set(messageKey2, makeRow('ses-2', 'msg-1').version);
    storageVersions.set(storage, versions);

    const counted = withoutRowIteration(versions);
    forgetPartVersion(storage, 'msg-1', 'part-1');

    expect(counted.iterations).toBe(0);
    expect(versions.rows.has(s1Part)).toBe(false);
    expect(versions.rows.has(s2Part)).toBe(false);
    expect(versions.rows.has(s1OtherPart)).toBe(true);
    expect(versions.rows.has(s1Tombstone)).toBe(true);
    // The storage still has another part for the message, so both message
    // versions remain even though the targeted rows were dropped.
    expect(versions.messages.has(messageKey)).toBe(true);
    expect(versions.messages.has(messageKey2)).toBe(true);
    expect(versions.sessionsByMessageId.get('msg-1')?.has('ses-2')).toBe(false);
    expect(versions.rowsByMessageKey.get(messageKey)?.size).toBe(2);
  });

  it('forgets the message version when the forgotten part was the only one', () => {
    const versions = createStorageVersions();
    const storage = makeStorageStub([]);
    const partKey = addRow(versions, 'ses-1', 'msg-1', 'part-1');
    const messageKey = messageVersionKey('ses-1', 'msg-1');
    versions.messages.set(messageKey, makeRow('ses-1', 'msg-1').version);
    storageVersions.set(storage, versions);

    forgetPartVersion(storage, 'msg-1', 'part-1');

    expect(versions.rows.has(partKey)).toBe(false);
    expect(versions.messages.has(messageKey)).toBe(false);
    expect(versions.rowsByMessageKey.has(messageKey)).toBe(false);
    expect(versions.sessionsByMessageId.has('msg-1')).toBe(false);
  });

  it('re-keys existing state when an alias matcher later equates two ids', () => {
    const versions = createStorageVersions();
    let linked = false;
    const matches = (a: string, b: string) =>
      a === b || (linked && ['route', 'native'].includes(a) && ['route', 'native'].includes(b));

    const routeKey = rowVersionKey(messageVersionKey('route', 'msg-a'), 'part-a');
    const nativeKey = rowVersionKey(messageVersionKey('native', 'msg-b'), 'part-b');
    setRowVersion(versions, routeKey, makeRow('route', 'msg-a', false, 10));
    setRowVersion(versions, nativeKey, makeRow('native', 'msg-b', false, 20));
    canonicalSessionId(versions, 'route', matches);
    canonicalSessionId(versions, 'native', matches);
    expect(versions.knownSessionIds.has('native')).toBe(true);

    linked = true;
    expect(canonicalSessionId(versions, 'route', matches)).toBe('route');
    const migratedKey = rowVersionKey(messageVersionKey('route', 'msg-b'), 'part-b');
    expect(versions.rows.has(nativeKey)).toBe(false);
    expect(versions.rows.get(migratedKey)?.sessionId).toBe('route');
    expect(versions.sessionsByMessageId.get('msg-b')).toEqual(new Set(['route']));
    expect(versions.knownSessionIds.has('native')).toBe(false);
    expect([...versions.knownSessionIds]).toEqual(['route']);
  });

  it('re-keys all aliases onto a preferred canonical root id', () => {
    const versions = createStorageVersions();
    const matches = (a: string, b: string) =>
      a === b || ['route', 'native'].includes(a) === ['route', 'native'].includes(b);
    const routeKey = rowVersionKey(messageVersionKey('route', 'msg-a'), undefined);
    setRowVersion(versions, routeKey, makeRow('route', 'msg-a', false, 10));
    canonicalSessionId(versions, 'route', matches);

    expect(canonicalSessionId(versions, 'route', matches, 'native')).toBe('native');
    const migratedKey = rowVersionKey(messageVersionKey('native', 'msg-a'), undefined);
    expect(versions.rows.get(migratedKey)?.sessionId).toBe('native');
    expect(versions.rows.has(routeKey)).toBe(false);
    expect(versions.sessionsByMessageId.get('msg-a')).toEqual(new Set(['native']));
    expect(versions.knownSessionIds.has('route')).toBe(false);
  });

  it('prunes known session ids when their last row is forgotten', () => {
    const versions = createStorageVersions();
    const storage = makeStorageStub([]);
    storageVersions.set(storage, versions);
    const matches = (a: string, b: string) => a === b;
    addRow(versions, 'ses-1', 'msg-1');
    expect(canonicalSessionId(versions, 'ses-1', matches)).toBe('ses-1');
    expect(versions.knownSessionIds.has('ses-1')).toBe(true);

    forgetMessageVersions(storage, 'msg-1');

    expect(versions.knownSessionIds.has('ses-1')).toBe(false);
  });

  it('keeps indexes consistent when overwriting an existing row key', () => {
    const versions = createStorageVersions();
    const key = rowVersionKey(messageVersionKey('ses-1', 'msg-1'), 'part-1');
    setRowVersion(versions, key, makeRow('ses-1', 'msg-1', false));
    setRowVersion(versions, key, makeRow('ses-1', 'msg-1', true));
    expect(versions.rows.size).toBe(1);
    expect(versions.rowsByMessageKey.get(messageVersionKey('ses-1', 'msg-1'))).toEqual(
      new Set([key])
    );
    expect(versions.sessionsByMessageId.get('msg-1')).toEqual(new Set(['ses-1']));

    setRowVersion(versions, key, makeRow('ses-2', 'msg-2', false));
    expect(versions.rows.size).toBe(1);
    expect(versions.rowsByMessageKey.has(messageVersionKey('ses-1', 'msg-1'))).toBe(false);
    expect(versions.sessionsByMessageId.has('msg-1')).toBe(false);
    expect(versions.rowsByMessageKey.get(messageVersionKey('ses-2', 'msg-2'))).toEqual(
      new Set([key])
    );
    expect(versions.sessionsByMessageId.get('msg-2')).toEqual(new Set(['ses-2']));
  });
});
