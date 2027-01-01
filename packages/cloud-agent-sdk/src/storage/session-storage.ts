import type { Part } from '@kilocode/app-shared/opencode';
import type { MessageInfo, ReadonlyPart } from '../types';
import type { SessionStorage, SessionSubscriptionKey } from './types';
import {
  clearStorage,
  deleteMessageFromStorage,
  deletePartFromStorage,
  type StorageLifecycle,
} from './lifecycle';
import type { PartsSnapshot } from './helpers';
import {
  applyMessageIdBatch,
  appendPartTextChunks,
  createLazyTextPartView,
  createPartViewCache,
  createReadonlyPartView,
  createSeedTextPart,
  createSubscriberRegistry,
  insertSortedBy,
  isSupportedDeltaField,
  mergePendingPartIds,
  messageIdKey,
  messageIdsKey,
  publishPartsChanged,
  readPartsSnapshot,
  sameMessageOrderInputs,
  structurallyEqual,
  upsertPartDroppingStaleSyntheticParts,
} from './helpers';

type StorageCommit = {
  messageIds: string[];
  messageIdsChanged: boolean;
  messagesRevision: boolean;
  messageOrderRevision: boolean;
  partsRevision: boolean;
};

type SessionStorageOptions = {
  messages?: Map<string, MessageInfo>;
  parts?: Map<string, Part[]>;
  schedule?: (cb: () => void) => void;
  commit?: (commit: StorageCommit) => void;
};

type SessionStorageCore = SessionStorage & {
  hasPart(messageId: string, partId: string): boolean;
  batch<T>(fn: () => T): T;
};

function createSessionStorage(options: SessionStorageOptions = {}): SessionStorageCore {
  const schedule = options.schedule ?? ((cb: () => void) => cb());

  const messages = options.messages ?? new Map<string, MessageInfo>();
  const parts = options.parts ?? new Map<string, Part[]>();
  const partsSnapshot: PartsSnapshot = new Map<string, readonly ReadonlyPart[] | null>();
  // Immutable views of the stored parts, per message and kept across snapshot
  // rebuilds so a rebuild reuses the view of every part that did not change.
  const partViews = createPartViewCache();
  // Ordering evidence of the last accepted update per part, owned next to the
  // parts it describes (see `upsertPartDroppingStaleSyntheticParts`).
  const partEvidence = new Map<string, number>();
  const rawSubscribers = createSubscriberRegistry();

  // The last committed ordered message id list. Mutations outside a batch
  // update it eagerly; inside a batch they record operations in
  // `pendingMessageIdOps` and fold them once when the batch exits.
  let messageIds: string[] = [];
  let pendingMessageIdOps: Map<string, boolean> | null = null;
  let pendingMessageIdsChanged = false;
  let pendingMessagesRevision = false;
  let pendingMessageOrderRevision = false;
  let pendingPartsRevision = false;

  let batchDepth = 0;
  let pendingMessageIdsNotification = false;
  const pendingMessageNotifications = new Set<string>();
  const pendingPartsNotifications = new Set<string>();

  /** Visible ids, including operations recorded earlier in an open batch. */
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

  // Lifecycle steps and helpers call through this registry. Inside a batch it
  // queues deduplicated notifications; flushPending drains them on exit.
  const subscribers = {
    subscribe: (key: SessionSubscriptionKey, callback: () => void) =>
      rawSubscribers.subscribe(key, callback),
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
  };

  function markMessagesRevision(): void {
    pendingMessagesRevision = true;
  }

  function markMessageOrderRevision(): void {
    pendingMessageOrderRevision = true;
  }

  function markPartsRevision(): void {
    pendingPartsRevision = true;
  }

  function recordMessageId(id: string, inserted: boolean): void {
    pendingMessageIdsChanged = true;
    markMessageOrderRevision();
    if (batchDepth > 0) {
      if (!pendingMessageIdOps) pendingMessageIdOps = new Map();
      pendingMessageIdOps.set(id, inserted);
      return;
    }
    messageIds = inserted
      ? insertSortedBy(messageIds, id, messageIdKey)
      : messageIds.filter(existing => existing !== id);
  }

  function replaceMessageIds(ids: string[]): void {
    messageIds = ids;
    pendingMessageIdOps = null;
    pendingMessageIdsChanged = true;
    markMessageOrderRevision();
  }

  function flushPending(): void {
    if (batchDepth > 0) return;
    if (pendingMessageIdOps) {
      messageIds = applyMessageIdBatch(messageIds, pendingMessageIdOps);
      pendingMessageIdOps = null;
    }
    const commitMessageIds = pendingMessageIdsChanged;
    const commitMessagesRevision = pendingMessagesRevision;
    const commitMessageOrderRevision = pendingMessageOrderRevision;
    const commitPartsRevision = pendingPartsRevision;
    const notifyIds = pendingMessageIdsNotification;
    const messageNotifications = [...pendingMessageNotifications];
    const partsNotifications = [...pendingPartsNotifications];
    pendingMessageIdsChanged = false;
    pendingMessagesRevision = false;
    pendingMessageOrderRevision = false;
    pendingPartsRevision = false;
    pendingMessageIdsNotification = false;
    pendingMessageNotifications.clear();
    pendingPartsNotifications.clear();

    if (
      commitMessageIds ||
      commitMessagesRevision ||
      commitMessageOrderRevision ||
      commitPartsRevision
    ) {
      options.commit?.({
        messageIds,
        messageIdsChanged: commitMessageIds,
        messagesRevision: commitMessagesRevision,
        messageOrderRevision: commitMessageOrderRevision,
        partsRevision: commitPartsRevision,
      });
    }
    for (const messageId of messageNotifications) rawSubscribers.notifyMessage(messageId);
    for (const messageId of partsNotifications) rawSubscribers.notifyParts(messageId);
    if (notifyIds) rawSubscribers.notifyMessageIds();
  }

  // Coalesced delta publication. `applyPartDelta` buffers the incoming chunk
  // and schedules one flush; the flush applies every buffered chunk for a part
  // with a single concatenation, then bumps the parts revision once and
  // notifies once per dirty id. Structural operations flush pending work first.
  const dirtyPartIds = new Set<string>();
  // Buffered stream chunks, keyed messageId -> partId -> chunks. Buffering is
  // what bounds the work per token: a `message.part.delta` costs one array push
  // here, not a re-copy of the whole accumulated text (which is O(n) per token
  // and quadratic over a long reasoning/text stream).
  const pendingTextDeltas = new Map<string, Map<string, string[]>>();
  let flushScheduled = false;

  /**
   * Apply and consume the buffered chunks for one message without publishing.
   * Used by `getParts` so a direct reader sees the deltas already received
   * (the chat processor's empty-text guard) even though the publication — and
   * its revision bump / subscriber notify — is still coalesced to the frame.
   */
  function applyPendingTextDeltas(messageId: string): boolean {
    const byPart = pendingTextDeltas.get(messageId);
    if (!byPart) return false;
    pendingTextDeltas.delete(messageId);
    let changed = false;
    for (const [partId, chunks] of byPart) {
      const arr = parts.get(messageId);
      const nextArr = appendPartTextChunks(arr, messageId, partId, chunks);
      if (nextArr !== arr) {
        parts.set(messageId, nextArr);
        changed = true;
      }
    }
    // Applied chunks are part of the parts map, so any cached snapshot for
    // this message is stale. Record the message as dirty so the coalesced
    // publication still notifies subscribers even when a reader drained the
    // buffered chunks before the scheduled flush ran.
    if (changed) {
      partsSnapshot.set(messageId, null);
      dirtyPartIds.add(messageId);
    }
    return changed;
  }

  function flushPendingDeltas(): void {
    // Clear the scheduled flag unconditionally: a structural operation may
    // force this flush while a frame is still queued, and the queued frame
    // must be a harmless no-op rather than a second application of the same
    // buffered chunks.
    flushScheduled = false;
    if (dirtyPartIds.size === 0 && pendingTextDeltas.size === 0) return;
    for (const messageId of [...pendingTextDeltas.keys()]) {
      applyPendingTextDeltas(messageId);
    }
    const dirty = new Set(dirtyPartIds);
    dirtyPartIds.clear();
    // Every buffered delta was a no-op (e.g. targeting a non-text part), so
    // there is nothing to publish and no revision bump to commit.
    if (dirty.size === 0) return;
    markPartsRevision();
    for (const messageId of dirty) {
      publishPartsChanged(partsSnapshot, subscribers, messageId);
    }
    flushPending();
  }

  function scheduleFlush(): void {
    if (flushScheduled) return;
    flushScheduled = true;
    schedule(flushPendingDeltas);
  }

  const lifecycle: StorageLifecycle = {
    messages,
    parts,
    snapshot: partsSnapshot,
    views: partViews,
    evidence: partEvidence,
    subscribers,
    messageIds: () => visibleMessageIds(),
    removeMessageId: messageId => {
      recordMessageId(messageId, false);
    },
    setMessageIds: ids => {
      replaceMessageIds([...ids]);
    },
    beforeStructuralChange: flushPendingDeltas,
    publishPartsRevision: markPartsRevision,
    publishMessagesRevision: markMessagesRevision,
  };

  const storage: SessionStorageCore = {
    upsertMessage(info) {
      flushPendingDeltas();
      const existing = messages.get(info.id);
      if (existing && structurallyEqual(existing, info)) return;
      messages.set(info.id, info);
      markMessagesRevision();
      if (existing) {
        if (!sameMessageOrderInputs(existing, info)) markMessageOrderRevision();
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
      flushPendingDeltas();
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
      markPartsRevision();
      publishPartsChanged(partsSnapshot, subscribers, messageId);
      flushPending();
    },

    applyPartDelta(messageId, partId, field, delta) {
      if (!isSupportedDeltaField(field)) {
        return;
      }

      let byPart = pendingTextDeltas.get(messageId);
      if (!byPart) {
        byPart = new Map();
        pendingTextDeltas.set(messageId, byPart);
      }
      const chunks = byPart.get(partId);
      if (chunks) {
        chunks.push(delta);
      } else {
        byPart.set(partId, [delta]);
      }

      // The cached snapshot is invalidated when `applyPendingTextDeltas`
      // actually mutates the parts, so a no-op delta leaves it intact.
      scheduleFlush();
    },

    deletePart(messageId, partId) {
      deletePartFromStorage(storage, lifecycle, messageId, partId);
      flushPending();
    },

    getParts(messageId) {
      applyPendingTextDeltas(messageId);
      return readPartsSnapshot(messageId, parts.get(messageId), partsSnapshot, partViews);
    },

    getPart(messageId, partId) {
      // Read without draining `pendingTextDeltas`: draining here would force a
      // full text re-concatenation and array copy per interleaved presence
      // check, defeating delta coalescing. The buffered chunks for this part
      // are materialized lazily if the returned view's text is read.
      const chunks = pendingTextDeltas.get(messageId)?.get(partId);
      const part = parts.get(messageId)?.find(item => item.id === partId);
      if (!part) {
        if (!chunks) return undefined;
        const count = chunks.length;
        const seed = createSeedTextPart(messageId, partId, '');
        return createLazyTextPartView(seed, () => chunks.slice(0, count).join(''));
      }
      if (!chunks || !('text' in part) || typeof part.text !== 'string') {
        return createReadonlyPartView(part);
      }
      const count = chunks.length;
      const baseText = part.text;
      return createLazyTextPartView(part, () => baseText + chunks.slice(0, count).join(''));
    },

    hasPart(messageId, partId) {
      if (pendingTextDeltas.get(messageId)?.has(partId)) return true;
      return parts.get(messageId)?.some(item => item.id === partId) ?? false;
    },

    getPartIds(messageId) {
      const storedIds = (parts.get(messageId) ?? []).map(p => p.id);
      const pending = pendingTextDeltas.get(messageId);
      return pending ? mergePendingPartIds(storedIds, pending) : storedIds;
    },

    subscribe: subscribers.subscribe,

    clear() {
      clearStorage(storage, lifecycle);
      flushPending();
    },

    deleteMessage(messageId) {
      deleteMessageFromStorage(storage, lifecycle, messageId);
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

export { createSessionStorage };
export type { SessionStorageOptions, StorageCommit };
