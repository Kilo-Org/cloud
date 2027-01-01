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

/**
 * Resolve a session id to the canonical id already tracked for its logical
 * session. Aliases then share row versions, tombstones, and eviction floors
 * instead of maintaining independent histories under different keys.
 */
export function canonicalSessionId(
  versions: StorageVersions,
  sessionId: string,
  matchesSessionId: (a: string, b: string) => boolean
): string {
  for (const known of versions.knownSessionIds) {
    if (known === sessionId || matchesSessionId(known, sessionId)) return known;
  }
  versions.knownSessionIds.add(sessionId);
  return sessionId;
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
  };
}

function addRowToIndexes(versions: StorageVersions, key: string, row: RowVersion): void {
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
}

export { MAX_REMOVAL_VERSIONS, storageVersions, forgetMessageVersions, forgetPartVersion };
