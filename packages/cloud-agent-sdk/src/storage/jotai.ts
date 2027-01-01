import { atom } from 'jotai';
import type { Atom } from 'jotai';
import type { createStore } from 'jotai';
import type { Part } from '@kilocode/app-shared/opencode';
import type { MessageInfo } from '../types';
import type { SessionStorage } from './types';
import { createSessionStorage } from './session-storage';

type JotaiStore = ReturnType<typeof createStore>;

type JotaiSessionStorage = SessionStorage & {
  hasPart(messageId: string, partId: string): boolean;
  batch<T>(fn: () => T): T;
  atoms: {
    messageIds: Atom<string[]>;
    messages: Atom<Map<string, MessageInfo>>;
    messagesRevision: Atom<number>;
    messageOrderRevision: Atom<number>;
    parts: Atom<Map<string, Part[]>>;
    partsRevision: Atom<number>;
  };
};

type CommitPayload = {
  messageIds?: string[];
  messagesRevision?: boolean;
  messageOrderRevision?: boolean;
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
  // Monotonic token that advances only when message ids or ordering fields
  // change, so transcript ordering can be memoized across metadata updates.
  const messageOrderRevisionAtom = atom(0);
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
    if (payload.messageOrderRevision) set(messageOrderRevisionAtom, r => r + 1);
    if (payload.partsRevision) set(partsRevisionAtom, r => r + 1);
  });

  const storage = createSessionStorage({
    messages: messagesMap,
    parts: partsMap,
    schedule,
    commit(commit) {
      store.set(commitAtom, {
        ...(commit.messageIdsChanged ? { messageIds: commit.messageIds } : {}),
        ...(commit.messagesRevision ? { messagesRevision: true } : {}),
        ...(commit.messageOrderRevision ? { messageOrderRevision: true } : {}),
        ...(commit.partsRevision ? { partsRevision: true } : {}),
      });
    },
  }) as JotaiSessionStorage;
  storage.atoms = {
    messageIds: messageIdsAtom,
    messages: messagesAtom,
    messagesRevision: messagesRevisionAtom,
    messageOrderRevision: messageOrderRevisionAtom,
    parts: partsAtom,
    partsRevision: partsRevisionAtom,
  };
  return storage;
}

export { createJotaiStorage };
export type { JotaiSessionStorage, JotaiStore };
