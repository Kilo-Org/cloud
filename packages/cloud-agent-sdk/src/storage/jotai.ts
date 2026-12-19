import { atom } from 'jotai';
import type { Atom } from 'jotai';
import type { createStore } from 'jotai';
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
  structurallyEqual,
  upsertPartDroppingStaleSyntheticParts,
} from './helpers';

type JotaiStore = ReturnType<typeof createStore>;

type JotaiSessionStorage = SessionStorage & {
  hasPart(messageId: string, partId: string): boolean;
  batch<T>(fn: () => T): T;
  atoms: {
    messageIds: Atom<string[]>;
    messages: Atom<Map<string, MessageInfo>>;
    messagesRevision: Atom<number>;
    parts: Atom<Map<string, Part[]>>;
    partsRevision: Atom<number>;
  };
};

type CommitPayload = {
  messageIds?: string[];
  messagesRevision?: boolean;
  partsRevision?: boolean;
};

function createJotaiStorage(
  store: JotaiStore,
  options?: { schedule?: (cb: () => void) => void }
): JotaiSessionStorage {
  // Coalescing scheduler. On device this is `requestAnimationFrame`; under
  // node (every vitest/jest run) it runs the callback synchronously so landed
  // assertions stay deterministic. Never default to `queueMicrotask`.
  const schedule =
    options?.schedule ??
    (typeof requestAnimationFrame === 'function'
      ? (cb: () => void) => requestAnimationFrame(() => cb())
      : (cb: () => void) => cb());

  const messageIdsAtom = atom<string[]>([]);
  // Stable messages map. The atom holds this one reference for its lifetime;
  // a row upsert writes into it in place and publishes via
  // `messagesRevisionAtom` instead of replacing the map.
  const messagesMap = new Map<string, MessageInfo>();
  const messagesAtom = atom<Map<string, MessageInfo>>(messagesMap);
  const messagesRevisionAtom = atom(0);
  // Stable parts map. The atom holds this one reference for its lifetime;
  // mutations write per-message arrays into it in place and publish via
  // `partsRevisionAtom` instead of replacing the map.
  const partsMap = new Map<string, Part[]>();
  const partsAtom = atom<Map<string, Part[]>>(partsMap);
  const partsRevisionAtom = atom(0);
  // One Jotai transaction for every multi-atom publication. A storage change
  // that touches the id list and one or both revisions commits through this
  // write atom so subscribed derived atoms evaluate once against consistent
  // state instead of once per `store.set`.
  const commitAtom = atom(null, (_get, set, payload: CommitPayload) => {
    if (payload.messageIds !== undefined) set(messageIdsAtom, payload.messageIds);
    if (payload.messagesRevision) set(messagesRevisionAtom, r => r + 1);
    if (payload.partsRevision) set(partsRevisionAtom, r => r + 1);
  });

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

  let batchDepth = 0;
  let pendingMessageIdsChanged = false;
  let pendingMessagesRevision = false;
  let pendingPartsRevision = false;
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

  function markPartsRevision(): void {
    pendingPartsRevision = true;
  }

  function recordMessageId(id: string, inserted: boolean): void {
    pendingMessageIdsChanged = true;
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
  }

  function flushPending(): void {
    if (batchDepth > 0) return;
    if (pendingMessageIdOps) {
      const next = applyMessageIdBatch(messageIds, pendingMessageIdOps);
      pendingMessageIdOps = null;
      messageIds = next;
    }
    const commitMessageIds = pendingMessageIdsChanged;
    const commitMessagesRevision = pendingMessagesRevision;
    const commitPartsRevision = pendingPartsRevision;
    const notifyIds = pendingMessageIdsNotification;
    const messageNotifications = [...pendingMessageNotifications];
    const partsNotifications = [...pendingPartsNotifications];
    pendingMessageIdsChanged = false;
    pendingMessagesRevision = false;
    pendingPartsRevision = false;
    pendingMessageIdsNotification = false;
    pendingMessageNotifications.clear();
    pendingPartsNotifications.clear();

    if (commitMessageIds || commitMessagesRevision || commitPartsRevision) {
      store.set(commitAtom, {
        ...(commitMessageIds ? { messageIds } : {}),
        ...(commitMessagesRevision ? { messagesRevision: true } : {}),
        ...(commitPartsRevision ? { partsRevision: true } : {}),
      });
    }
    for (const messageId of messageNotifications) rawSubscribers.notifyMessage(messageId);
    for (const messageId of partsNotifications) rawSubscribers.notifyParts(messageId);
    if (notifyIds) rawSubscribers.notifyMessageIds();
  }

  // Coalesced delta publication. `applyPartDelta` buffers the incoming chunk
  // and schedules one flush; the flush applies every buffered chunk for a part
  // with a single concatenation, then bumps `partsRevisionAtom` once and
  // notifies once per dirty id. Structural operations flush pending work first.
  const dirtyPartIds = new Set<string>();
  // Buffered stream chunks, keyed messageId -> partId -> chunks. Buffering is
  // what bounds the work per token: a `message.part.delta` costs one array push
  // here, not a re-copy of the whole accumulated text (which is O(n) per token
  // and quadratic over a long reasoning/text stream).
  const pendingTextDeltas = new Map<string, Map<string, string[]>>();
  let flushScheduled = false;

  /** Apply one publication's worth of buffered chunks to a single part. */
  function applyBufferedDeltaBatch(messageId: string, partId: string, chunks: string[]): void {
    partsMap.set(
      messageId,
      appendPartTextChunks(partsMap.get(messageId), messageId, partId, chunks)
    );
  }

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
    for (const [partId, chunks] of byPart) {
      applyBufferedDeltaBatch(messageId, partId, chunks);
    }
    // The buffered chunks just became part of the parts map, so any cached
    // snapshot for this message is stale.
    partsSnapshot.set(messageId, null);
    return true;
  }

  function flushPendingDeltas(): void {
    // Clear the scheduled flag unconditionally: a structural operation may
    // force this flush while a frame is still queued, and the queued frame
    // must be a harmless no-op rather than a second application of the same
    // buffered chunks.
    flushScheduled = false;
    const dirty = [...dirtyPartIds];
    dirtyPartIds.clear();
    if (dirty.length === 0 && pendingTextDeltas.size === 0) return;
    const touched = new Set(dirty);
    for (const messageId of [...pendingTextDeltas.keys()]) {
      applyPendingTextDeltas(messageId);
      touched.add(messageId);
    }
    markPartsRevision();
    for (const messageId of touched) {
      publishPartsChanged(partsSnapshot, subscribers, messageId);
    }
    flushPending();
  }

  function scheduleFlush(): void {
    if (flushScheduled) return;
    flushScheduled = true;
    schedule(flushPendingDeltas);
  }

  const containers: StorageContainers = {
    messages: {
      has: messageId => messagesMap.has(messageId),
      remove: messageId => {
        messagesMap.delete(messageId);
      },
      removeId: messageId => {
        recordMessageId(messageId, false);
      },
      clear: () => messagesMap.clear(),
      ids: () => visibleMessageIds(),
      setIds: ids => {
        replaceMessageIds([...ids]);
      },
    },
    parts: {
      get: messageId => partsMap.get(messageId),
      set: (messageId, arr) => {
        partsMap.set(messageId, arr);
      },
      has: messageId => partsMap.has(messageId),
      remove: messageId => {
        partsMap.delete(messageId);
      },
      messageIds: () => [...partsMap.keys()],
      clear: () => partsMap.clear(),
    },
    snapshot: partsSnapshot,
    views: partViews,
    evidence: partEvidence,
    subscribers,
    beforeStructuralChange: flushPendingDeltas,
    publishPartsRevision: markPartsRevision,
    publishMessagesRevision: markMessagesRevision,
  };

  const storage: JotaiSessionStorage = {
    atoms: {
      messageIds: messageIdsAtom,
      messages: messagesAtom,
      messagesRevision: messagesRevisionAtom,
      parts: partsAtom,
      partsRevision: partsRevisionAtom,
    },

    upsertMessage(info) {
      flushPendingDeltas();
      const existing = messagesMap.get(info.id);
      if (existing && structurallyEqual(existing, info)) return;
      messagesMap.set(info.id, info);
      markMessagesRevision();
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
      return messagesMap.get(messageId);
    },

    upsertPart(messageId, part, eventTime, authoritative) {
      flushPendingDeltas();
      const arr = partsMap.get(messageId) ?? [];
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
      partsMap.set(messageId, nextArr);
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

      // Invalidate the cached snapshot so a `getParts` before the flush
      // rebuilds from the freshly applied parts instead of the stale cache.
      partsSnapshot.set(messageId, null);
      dirtyPartIds.add(messageId);
      scheduleFlush();
    },

    deletePart(messageId, partId) {
      deletePartFromStorage(storage, containers, messageId, partId);
      flushPending();
    },

    getParts(messageId) {
      applyPendingTextDeltas(messageId);
      return readPartsSnapshot(messageId, partsMap.get(messageId), partsSnapshot, partViews);
    },

    getPart(messageId, partId) {
      // Read without draining `pendingTextDeltas`: draining here would force a
      // full text re-concatenation and array copy per interleaved presence
      // check, defeating delta coalescing. The buffered chunks for this part
      // are materialized lazily if the returned view's text is read.
      const chunks = pendingTextDeltas.get(messageId)?.get(partId);
      const part = partsMap.get(messageId)?.find(item => item.id === partId);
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
      return partsMap.get(messageId)?.some(item => item.id === partId) ?? false;
    },

    getPartIds(messageId) {
      const storedIds = (partsMap.get(messageId) ?? []).map(p => p.id);
      const pending = pendingTextDeltas.get(messageId);
      return pending ? mergePendingPartIds(storedIds, pending) : storedIds;
    },

    subscribe: subscribers.subscribe,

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

export { createJotaiStorage };
export type { JotaiSessionStorage, JotaiStore };
