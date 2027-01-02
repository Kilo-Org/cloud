import type { ChatEventVersion } from '../normalizer';
import type { SessionStorage } from './types';

type RowVersion = {
  version: ChatEventVersion;
  removed: boolean;
  messageId: string;
  sessionId: string;
};

export type StorageVersions = {
  rows: Map<string, RowVersion>;
  messages: Map<string, ChatEventVersion>;
  removals: Map<string, RowVersion>;
  removalFloors: Map<string, Map<string, number>>;
  rowsByMessageKey: Map<string, Set<string>>;
  sessionsByMessageId: Map<string, Set<string>>;
  knownSessionIds: Set<string>;
  rowCounts: Map<string, number>;
};

const MAX_REMOVAL_VERSIONS = 512;
const storageVersions = new WeakMap<SessionStorage, StorageVersions>();

// This module owns the row-key grammar, so callers never hand-build the keys.
export function messageVersionKey(sessionId: string, messageId: string): string {
  return `${sessionId}\u0000${messageId}`;
}

export function rowVersionKey(messageKey: string, partId: string | undefined): string {
  return partId === undefined ? messageKey : `${messageKey}\u0000${partId}`;
}

function hasTrackedState(versions: StorageVersions, sessionId: string): boolean {
  return (versions.rowCounts.get(sessionId) ?? 0) > 0 || versions.removalFloors.has(sessionId);
}

/** Drop known session ids that no longer own any row or eviction floor. */
export function pruneKnownSessionIds(versions: StorageVersions): void {
  for (const known of versions.knownSessionIds) {
    if (!hasTrackedState(versions, known)) versions.knownSessionIds.delete(known);
  }
}

function rowWins(candidate: RowVersion, existing: RowVersion): boolean {
  if (candidate.version.sourceId === existing.version.sourceId) {
    if (candidate.version.cursor !== existing.version.cursor) {
      return candidate.version.cursor > existing.version.cursor;
    }
    if (candidate.removed !== existing.removed) return candidate.removed;
    return false;
  }
  // Sources have independent cursors; prefer a tombstone so a stale live row
  // cannot resurrect a fenced message, otherwise keep the canonical row.
  return candidate.removed && !existing.removed;
}

function mergeAliasState(versions: StorageVersions, source: string, target: string): void {
  const sourcePrefix = `${source}\u0000`;
  const sourceMessageEntries: Array<[string, ChatEventVersion]> = [];
  for (const [key, version] of [...versions.messages]) {
    if (key.startsWith(sourcePrefix)) {
      sourceMessageEntries.push([key, version]);
      versions.messages.delete(key);
    }
  }
  const sourceFloors = versions.removalFloors.get(source);
  if (sourceFloors) {
    let targetFloors = versions.removalFloors.get(target);
    if (!targetFloors) {
      targetFloors = new Map();
      versions.removalFloors.set(target, targetFloors);
    }
    for (const [sourceId, cursor] of sourceFloors) {
      targetFloors.set(sourceId, Math.max(targetFloors.get(sourceId) ?? -1, cursor));
    }
    versions.removalFloors.delete(source);
  }
  const sourceRows: Array<{ key: string; partId: string | undefined; row: RowVersion }> = [];
  for (const [key, row] of [...versions.rows]) {
    if (row.sessionId !== source) continue;
    const sourceMessageKey = messageVersionKey(source, row.messageId);
    const partId = key === sourceMessageKey ? undefined : key.slice(sourceMessageKey.length + 1);
    sourceRows.push({ key, partId, row });
  }
  for (const { key, partId, row } of sourceRows) {
    versions.removals.delete(key);
    removeRow(versions, key);
    const targetKey = rowVersionKey(messageVersionKey(target, row.messageId), partId);
    const migrated = { ...row, sessionId: target };
    const existing = versions.rows.get(targetKey);
    if (!existing || rowWins(migrated, existing)) {
      setRowVersion(versions, targetKey, migrated);
    }
  }
  for (const [oldKey, version] of sourceMessageEntries) {
    const messageId = oldKey.slice(sourcePrefix.length);
    const targetKey = messageVersionKey(target, messageId);
    const existing = versions.messages.get(targetKey);
    if (!existing || (existing.sourceId === version.sourceId && version.cursor > existing.cursor)) {
      versions.messages.set(targetKey, version);
    }
  }
}

/**
 * Resolve a session id to the canonical id already tracked for its logical
 * session. Aliases then share row versions, tombstones, and eviction floors
 * instead of maintaining independent histories under different keys. When an
 * alias matcher later equates ids that both accumulated state, or when the
 * caller supplies a preferred root id, existing state is re-keyed onto the
 * chosen canonical id.
 */
export function canonicalSessionId(
  versions: StorageVersions,
  sessionId: string,
  matchesSessionId: (a: string, b: string) => boolean,
  preferredSessionId?: string
): string {
  pruneKnownSessionIds(versions);
  const preferred =
    preferredSessionId !== undefined &&
    (preferredSessionId === sessionId || matchesSessionId(preferredSessionId, sessionId))
      ? preferredSessionId
      : undefined;
  const related = new Set<string>();
  for (const known of versions.knownSessionIds) {
    if (
      known === sessionId ||
      matchesSessionId(known, sessionId) ||
      (preferred !== undefined && (known === preferred || matchesSessionId(known, preferred)))
    ) {
      related.add(known);
    }
  }
  if (preferred !== undefined) related.add(preferred);
  if (related.size === 0) {
    versions.knownSessionIds.add(sessionId);
    return sessionId;
  }
  const firstRelated = related.values().next();
  const target =
    preferred ?? (related.has(sessionId) || firstRelated.done ? sessionId : firstRelated.value);
  versions.knownSessionIds.add(target);
  for (const source of [...related]) {
    if (source === target) continue;
    mergeAliasState(versions, source, target);
    versions.knownSessionIds.delete(source);
  }
  return target;
}

export function createStorageVersions(): StorageVersions {
  return {
    rows: new Map(),
    messages: new Map(),
    removals: new Map(),
    removalFloors: new Map(),
    rowsByMessageKey: new Map(),
    sessionsByMessageId: new Map(),
    knownSessionIds: new Set(),
    rowCounts: new Map(),
  };
}

function addRowToIndexes(versions: StorageVersions, key: string, row: RowVersion): void {
  versions.rowCounts.set(row.sessionId, (versions.rowCounts.get(row.sessionId) ?? 0) + 1);
  const messageKey = messageVersionKey(row.sessionId, row.messageId);
  let rowKeys = versions.rowsByMessageKey.get(messageKey);
  if (!rowKeys) {
    rowKeys = new Set();
    versions.rowsByMessageKey.set(messageKey, rowKeys);
  }
  rowKeys.add(key);
  let sessionIds = versions.sessionsByMessageId.get(row.messageId);
  if (!sessionIds) {
    sessionIds = new Set();
    versions.sessionsByMessageId.set(row.messageId, sessionIds);
  }
  sessionIds.add(row.sessionId);
}

function removeRowFromIndexes(versions: StorageVersions, key: string, row: RowVersion): void {
  const remaining = (versions.rowCounts.get(row.sessionId) ?? 0) - 1;
  if (remaining > 0) versions.rowCounts.set(row.sessionId, remaining);
  else versions.rowCounts.delete(row.sessionId);
  const messageKey = messageVersionKey(row.sessionId, row.messageId);
  const rowKeys = versions.rowsByMessageKey.get(messageKey);
  if (!rowKeys) return;
  rowKeys.delete(key);
  if (rowKeys.size > 0) return;
  versions.rowsByMessageKey.delete(messageKey);
  const sessionIds = versions.sessionsByMessageId.get(row.messageId);
  if (!sessionIds) return;
  sessionIds.delete(row.sessionId);
  if (sessionIds.size === 0) versions.sessionsByMessageId.delete(row.messageId);
}

function removeRow(versions: StorageVersions, key: string): void {
  const row = versions.rows.get(key);
  if (!row) return;
  versions.rows.delete(key);
  removeRowFromIndexes(versions, key, row);
}

function releaseMessageVersionIfUnreferenced(versions: StorageVersions, messageKey: string): void {
  const rowKeys = versions.rowsByMessageKey.get(messageKey);
  if (rowKeys && rowKeys.size > 0) return;
  versions.messages.delete(messageKey);
}

export function setRowVersion(versions: StorageVersions, key: string, row: RowVersion): void {
  const previous = versions.rows.get(key);
  if (previous) removeRowFromIndexes(versions, key, previous);
  versions.rows.set(key, row);
  addRowToIndexes(versions, key, row);

  versions.removals.delete(key);
  if (row.removed) {
    versions.removals.set(key, row);
    if (versions.removals.size > MAX_REMOVAL_VERSIONS) evictOldestRemoval(versions);
  }

  const messageKey = messageVersionKey(row.sessionId, row.messageId);
  const latest = versions.messages.get(messageKey);
  if (!latest || latest.sourceId !== row.version.sourceId || latest.cursor < row.version.cursor) {
    versions.messages.set(messageKey, row.version);
  }
}

function forgetMessageVersions(sessionStorage: SessionStorage, messageId: string): void {
  const versions = storageVersions.get(sessionStorage);
  if (!versions) return;
  const sessionIds = versions.sessionsByMessageId.get(messageId);
  if (!sessionIds) return;
  for (const sessionId of [...sessionIds]) {
    const messageKey = messageVersionKey(sessionId, messageId);
    const rowKeys = versions.rowsByMessageKey.get(messageKey);
    if (rowKeys) {
      for (const key of [...rowKeys]) {
        const row = versions.rows.get(key);
        if (row && !row.removed) removeRow(versions, key);
      }
    }
    releaseMessageVersionIfUnreferenced(versions, messageKey);
  }
  pruneKnownSessionIds(versions);
}

function forgetPartVersion(
  sessionStorage: SessionStorage,
  messageId: string,
  partId: string
): void {
  const versions = storageVersions.get(sessionStorage);
  if (!versions) return;
  const sessionIds = versions.sessionsByMessageId.get(messageId);
  if (!sessionIds) return;
  for (const sessionId of [...sessionIds]) {
    const messageKey = messageVersionKey(sessionId, messageId);
    const key = rowVersionKey(messageKey, partId);
    const row = versions.rows.get(key);
    if (!row || row.messageId !== messageId || row.removed) continue;
    removeRow(versions, key);
    // The part row is still in storage here, so `partId` itself is among the
    // ids: any other id means the message keeps another part.
    if (
      !sessionStorage.getMessageInfo(messageId) &&
      !sessionStorage.getPartIds(messageId).some(id => id !== partId)
    ) {
      releaseMessageVersionIfUnreferenced(versions, messageKey);
    }
  }
  pruneKnownSessionIds(versions);
}

/**
 * Evicts the oldest removal tombstone once the removal map exceeds
 * `MAX_REMOVAL_VERSIONS`. The evicted message's stored version is dropped only
 * when no row key names that message, and the per-source floor advances so an
 * older page cannot resurrect it.
 */
export function evictOldestRemoval(versions: StorageVersions): void {
  const oldest = versions.removals.entries().next().value;
  if (!oldest) return;
  const [oldKey, oldRow] = oldest;
  versions.removals.delete(oldKey);
  removeRow(versions, oldKey);
  const oldMessageKey = messageVersionKey(oldRow.sessionId, oldRow.messageId);
  releaseMessageVersionIfUnreferenced(versions, oldMessageKey);
  let sourceFloors = versions.removalFloors.get(oldRow.sessionId);
  if (!sourceFloors) {
    sourceFloors = new Map();
    versions.removalFloors.set(oldRow.sessionId, sourceFloors);
  }
  sourceFloors.set(
    oldRow.version.sourceId,
    Math.max(sourceFloors.get(oldRow.version.sourceId) ?? 0, oldRow.version.cursor)
  );
  pruneKnownSessionIds(versions);
}

export { MAX_REMOVAL_VERSIONS, storageVersions, forgetMessageVersions, forgetPartVersion };
