import type { Part } from '@kilocode/app-shared/opencode';
import type { ReadonlyPart } from '../types';
import type { MessageInfo } from '../types';
import type { SessionStorage, SessionSubscriptionKey } from './types';
import {
  clearStorage,
  deleteMessageFromStorage,
  deletePartFromStorage,
  type StorageContainers,
} from './lifecycle';
import type { PartsSnapshot } from './helpers';
import {
  applyMessageIdBatch,
  appendPartTextChunks,
  createPartViewCache,
  createReadonlyPartView,
  createSubscriberRegistry,
  insertSortedBy,
  isSupportedDeltaField,
  messageIdKey,
  messageIdsKey,
  publishPartsChanged,
  readPartsSnapshot,
  structuralEqual,
  upsertPartDroppingStaleSyntheticParts,
} from './helpers';

function createMemoryStorage(): SessionStorage {
  const messages = new Map<string, MessageInfo>();
  let messageIds: string[] = [];
  let pendingMessageIdOps: Map<string, boolean> | null = null;

  const parts = new Map<string, Part[]>();
  const partsSnapshot: PartsSnapshot = new Map<string, readonly ReadonlyPart[] | null>();
  // Immutable views of the stored parts, per message and kept across snapshot
  // rebuilds so a rebuild reuses the view of every part that did not change.
  const partViews = createPartViewCache();
  // Ordering evidence of the last accepted update per part, owned next to the
  // parts it describes (see `upsertPartDroppingStaleSyntheticParts`).
  const partEvidence = new Map<string, number>();

  const rawSubscribers = createSubscriberRegistry();

  let batchDepth = 0;
  let pendingMessageIdsNotification = false;
  let pendingInvalidationNotification = false;
  const pendingMessageNotifications = new Set<string>();
  const pendingPartsNotifications = new Set<string>();

  function visibleMessageIds(): string[] {
    return pendingMessageIdOps ? applyMessageIdBatch(messageIds, pendingMessageIdOps) : messageIds;
  }

  function notifyMessageIds(): void {
    pendingMessageIdsNotification = true;
  }

  function notifyMessage(messageId: string): void {
    pendingMessageNotifications.add(messageId);
  }

  function notifyParts(messageId: string): void {
    pendingPartsNotifications.add(messageId);
  }

  function notifyInvalidated(): void {
    pendingInvalidationNotification = true;
  }

  const subscribers = {
    subscribe: (key: SessionSubscriptionKey, callback: () => void) =>
      rawSubscribers.subscribe(key, callback),
    subscribeInvalidated: (callback: () => void) => rawSubscribers.subscribeInvalidated(callback),
    notify(key: SessionSubscriptionKey): void {
      if (key === messageIdsKey) {
        notifyMessageIds();
        return;
      }
      if (key.startsWith('message:')) {
        notifyMessage(key.slice('message:'.length));
        return;
      }
      if (key.startsWith('parts:')) notifyParts(key.slice('parts:'.length));
    },
    notifyMessageIds,
    notifyMessage,
    notifyParts,
    notifyInvalidated,
  };

  function recordMessageId(id: string, inserted: boolean): void {
    if (batchDepth > 0) {
      if (!pendingMessageIdOps) pendingMessageIdOps = new Map();
      pendingMessageIdOps.set(id, inserted);
      return;
    }
    messageIds = inserted
      ? insertSortedBy(messageIds, id, messageIdKey)
      : messageIds.filter(existing => existing !== id);
  }

  function flushPending(): void {
    if (batchDepth > 0) return;
    if (pendingMessageIdOps) {
      messageIds = applyMessageIdBatch(messageIds, pendingMessageIdOps);
      pendingMessageIdOps = null;
    }
    const notifyIds = pendingMessageIdsNotification;
    const notifyInvalidation = pendingInvalidationNotification;
    const messageNotifications = [...pendingMessageNotifications];
    const partsNotifications = [...pendingPartsNotifications];
    pendingMessageIdsNotification = false;
    pendingInvalidationNotification = false;
    pendingMessageNotifications.clear();
    pendingPartsNotifications.clear();
    for (const messageId of messageNotifications) rawSubscribers.notifyMessage(messageId);
    for (const messageId of partsNotifications) rawSubscribers.notifyParts(messageId);
    if (notifyIds) rawSubscribers.notifyMessageIds();
    if (notifyInvalidation) rawSubscribers.notifyInvalidated();
  }

  const containers: StorageContainers = {
    messages: {
      has: messageId => messages.has(messageId),
      remove: messageId => {
        messages.delete(messageId);
      },
      removeId: messageId => {
        recordMessageId(messageId, false);
      },
      clear: () => messages.clear(),
      ids: () => visibleMessageIds(),
      setIds: ids => {
        messageIds = [...ids];
        pendingMessageIdOps = null;
      },
    },
    parts: {
      get: messageId => parts.get(messageId),
      set: (messageId, arr) => {
        parts.set(messageId, arr);
      },
      has: messageId => parts.has(messageId),
      remove: messageId => {
        parts.delete(messageId);
      },
      messageIds: () => [...parts.keys()],
      clear: () => parts.clear(),
    },
    snapshot: partsSnapshot,
    views: partViews,
    evidence: partEvidence,
    subscribers,
    beforeStructuralChange: () => {},
    publishPartsRevision: () => {},
    publishMessagesRevision: () => {},
  };

  const storage: SessionStorage = {
    upsertMessage(info) {
      const existing = messages.get(info.id);
      if (existing && structuralEqual(existing, info)) return;
      messages.set(info.id, info);
      if (existing) {
        notifyMessage(info.id);
      } else {
        recordMessageId(info.id, true);
        notifyMessageIds();
        notifyMessage(info.id);
      }
      flushPending();
    },

    getMessageIds() {
      return [...visibleMessageIds()];
    },

    getMessageInfo(messageId) {
      return messages.get(messageId);
    },

    upsertPart(messageId, part, eventTime, authoritative) {
      const arr = parts.get(messageId) ?? [];
      const nextArr = upsertPartDroppingStaleSyntheticParts(
        messageId,
        arr,
        part,
        eventTime,
        partEvidence,
        authoritative
      );
      // A rejected update (a stale lifecycle or a preview of a stored tool)
      // hands back the caller's own array: nothing changed, so publish nothing.
      if (nextArr === arr) return;
      parts.set(messageId, nextArr);
      publishPartsChanged(partsSnapshot, subscribers, messageId);
      flushPending();
    },

    applyPartDelta(messageId, partId, field, delta) {
      if (!isSupportedDeltaField(field)) {
        return;
      }

      const arr = parts.get(messageId);
      const nextArr = appendPartTextChunks(arr, messageId, partId, [delta]);
      if (nextArr === arr) {
        return;
      }
      parts.set(messageId, nextArr);
      publishPartsChanged(partsSnapshot, subscribers, messageId);
      flushPending();
    },

    deletePart(messageId, partId) {
      deletePartFromStorage(storage, containers, messageId, partId);
      flushPending();
    },

    getParts(messageId) {
      return readPartsSnapshot(messageId, parts.get(messageId), partsSnapshot, partViews);
    },

    getPart(messageId, partId) {
      const part = parts.get(messageId)?.find(item => item.id === partId);
      return part ? createReadonlyPartView(part) : undefined;
    },

    getPartIds(messageId) {
      return (parts.get(messageId) ?? []).map(p => p.id);
    },

    subscribe: subscribers.subscribe,
    subscribeInvalidation: subscribers.subscribeInvalidated,

    clear() {
      clearStorage(storage, containers);
      flushPending();
    },

    deleteMessage(messageId) {
      deleteMessageFromStorage(storage, containers, messageId);
      flushPending();
    },

    batch<T>(fn: () => T): T {
      batchDepth += 1;
      let result: T | undefined;
      let failed = false;
      let failure: unknown;
      try {
        result = fn();
      } catch (error) {
        failed = true;
        failure = error;
      }
      batchDepth -= 1;
      if (batchDepth === 0) {
        if (failed) {
          try {
            flushPending();
          } catch (flushError) {
            console.error('[Storage] Failed to flush batch after error:', flushError);
          }
          throw failure;
        }
        flushPending();
      }
      if (failed) throw failure;
      return result as T;
    },
  };
  return storage;
}

export { createMemoryStorage };
