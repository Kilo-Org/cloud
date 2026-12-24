import type { Part, StoredMessage, ToolPart } from './types';
import { getTodoPresentation } from './tool-todos';

export type CurrentTodos = ReturnType<typeof getTodoPresentation> & {
  sourcePartId: string;
};

export const CURRENT_TODOS_CACHE_MAX_ENTRIES = 256;
export const CURRENT_TODOS_CACHE_TTL_MS = 30_000;

const CACHE_MISS = Symbol('current-todos-cache-miss');

type CacheEntry<T> = { value: T; expiresAt: number };

function createBoundedCache<K, T>() {
  const entries = new Map<K, CacheEntry<T>>();
  return {
    read(key: K, now: number): T | typeof CACHE_MISS {
      const entry = entries.get(key);
      if (!entry) return CACHE_MISS;
      if (entry.expiresAt <= now) {
        entries.delete(key);
        return CACHE_MISS;
      }
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    write(key: K, value: T, now: number): void {
      entries.delete(key);
      entries.set(key, { value, expiresAt: now + CURRENT_TODOS_CACHE_TTL_MS });
      while (entries.size > CURRENT_TODOS_CACHE_MAX_ENTRIES) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        entries.delete(oldestKey);
      }
    },
    clear(): void {
      entries.clear();
    },
  };
}

type CachedMessage = {
  message: StoredMessage;
  value: CurrentTodos | null;
  sourcePartIndex: number;
  partsRef: Part[] | undefined;
  partsItems: Part[] | undefined;
};

type CachedTranscript = {
  snapshots: (CachedMessage | undefined)[];
  messagesItems: StoredMessage[];
  messagesRef: readonly StoredMessage[];
  sourceIndex: number;
  continuationKey?: string;
};

const partCache = createBoundedCache<object, CurrentTodos>();
const messageCache = createBoundedCache<object, CachedMessage>();
const transcriptCache = createBoundedCache<object, CachedTranscript>();
const transcriptContinuationCache = createBoundedCache<string, CachedTranscript>();

export function invalidateCurrentTodosCache(): void {
  partCache.clear();
  messageCache.clear();
  transcriptCache.clear();
  transcriptContinuationCache.clear();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function todoSourceMetadata(part: ToolPart): { todos?: unknown; view?: unknown } | undefined {
  if (part.state.status === 'pending') return undefined;
  const metadata = part.state.metadata;
  if (!metadata) return undefined;
  const view = metadata.view;
  if (Array.isArray(metadata.todos) || (isRecord(view) && Array.isArray(view.todos))) {
    return metadata;
  }
  return undefined;
}

function hasTodoSource(part: ToolPart): boolean {
  return todoSourceMetadata(part) !== undefined || Array.isArray(part.state.input.todos);
}

function resolvePart(part: Part | undefined, now: number): CurrentTodos | null {
  if (!part) return null;
  const cached = partCache.read(part, now);
  if (cached !== CACHE_MISS) return cached;
  if (part.type !== 'tool' || part.tool !== 'todowrite') return null;
  if (part.state.status === 'error') return null;
  if (!hasTodoSource(part)) return null;

  const value: CurrentTodos = {
    ...getTodoPresentation(part.state.input.todos, todoSourceMetadata(part)),
    sourcePartId: part.id,
  };
  partCache.write(part, value, now);
  return value;
}

function partsArrayMatches(partsRef: Part[] | undefined, partsItems: Part[] | undefined): boolean {
  if (!partsRef || !partsItems) return !partsRef && !partsItems;
  if (partsRef.length !== partsItems.length) return false;
  for (let index = 0; index < partsItems.length; index++) {
    if (partsRef[index] !== partsItems[index]) return false;
  }
  return true;
}

function isMessageSnapshotValid(snapshot: CachedMessage): boolean {
  return (
    snapshot.message.parts === snapshot.partsRef &&
    partsArrayMatches(snapshot.partsRef, snapshot.partsItems)
  );
}

function resolveMessage(
  message: StoredMessage,
  hint: CachedMessage | undefined,
  now: number
): CachedMessage {
  const parts = message.parts;
  if (!parts) {
    return {
      message,
      value: null,
      sourcePartIndex: -1,
      partsRef: undefined,
      partsItems: undefined,
    };
  }

  const previousItems = hint?.partsItems;
  const previousSource = hint?.sourcePartIndex ?? -1;
  let value: CurrentTodos | null = null;
  let sourcePartIndex = -1;

  if (
    hint &&
    previousItems !== undefined &&
    previousSource >= 0 &&
    previousSource < parts.length &&
    parts[previousSource] === previousItems[previousSource]
  ) {
    for (let index = parts.length - 1; index > previousSource; index--) {
      const part = parts[index];
      if (index < previousItems.length && previousItems[index] === part) continue;
      const resolved = resolvePart(part, now);
      if (resolved) {
        value = resolved;
        sourcePartIndex = index;
        break;
      }
    }
    if (sourcePartIndex === -1) {
      value = hint.value;
      sourcePartIndex = previousSource;
    }
  } else if (hint && previousItems !== undefined && previousSource === -1 && hint.value === null) {
    for (let index = parts.length - 1; index >= 0; index--) {
      const part = parts[index];
      if (index < previousItems.length && previousItems[index] === part) continue;
      const resolved = resolvePart(part, now);
      if (resolved) {
        value = resolved;
        sourcePartIndex = index;
        break;
      }
    }
  } else {
    for (let index = parts.length - 1; index >= 0; index--) {
      const resolved = resolvePart(parts[index], now);
      if (resolved) {
        value = resolved;
        sourcePartIndex = index;
        break;
      }
    }
  }

  return {
    message,
    value,
    sourcePartIndex,
    partsRef: parts,
    partsItems: parts.slice(),
  };
}

function transcriptContinuationKey(message: StoredMessage): string | undefined {
  const info = message.info;
  if (!info?.id) return undefined;
  return `${info.sessionID}:${info.id}`;
}

export function getCurrentTodos(messages: readonly StoredMessage[]): CurrentTodos | null {
  const anchor = messages[0];
  if (!anchor) return null;

  const now = Date.now();
  let cached = transcriptCache.read(anchor, now);
  let fromContinuation = false;
  if (cached === CACHE_MISS) {
    const continuationKey = transcriptContinuationKey(anchor);
    if (continuationKey) {
      const continuation = transcriptContinuationCache.read(continuationKey, now);
      if (continuation !== CACHE_MISS) {
        cached = continuation;
        fromContinuation = true;
      }
    }
  }

  const cachedState = cached === CACHE_MISS ? undefined : cached;
  const reuseState =
    cachedState !== undefined && !(fromContinuation && cachedState.messagesItems[0] !== anchor);
  const state = reuseState && cachedState ? cachedState : undefined;
  const snapshots: (CachedMessage | undefined)[] = state
    ? state.snapshots
    : new Array<CachedMessage | undefined>(messages.length);
  const hints = state ? undefined : cachedState?.snapshots;
  const previous = state ? state.messagesItems : undefined;
  let validateAll = state === undefined;

  if (state && previous) {
    const oldLength = previous.length;
    const sameArrayRef = state.messagesRef === messages;
    if (oldLength === messages.length) {
      let allEqual = true;
      for (let index = messages.length - 1; index >= 0; index--) {
        if (messages[index] !== previous[index]) {
          allEqual = false;
          break;
        }
      }
      if (allEqual && sameArrayRef) {
        validateAll = true;
      }
    } else if (sameArrayRef) {
      validateAll = true;
      snapshots.length = messages.length;
      if (oldLength > messages.length) {
        previous.length = messages.length;
      } else {
        previous.length = messages.length;
        for (let index = oldLength; index < messages.length; index++) {
          const message = messages[index];
          if (message) previous[index] = message;
        }
      }
    } else if (oldLength > messages.length) {
      snapshots.length = messages.length;
      previous.length = messages.length;
    } else {
      snapshots.length = messages.length;
      previous.length = messages.length;
      for (let index = oldLength; index < messages.length; index++) {
        snapshots[index] = undefined;
        const message = messages[index];
        if (message) previous[index] = message;
      }
    }
    if (snapshots.length !== messages.length) {
      snapshots.length = messages.length;
    }
  }

  const validateTail = !validateAll && state !== undefined;

  let result: CurrentTodos | null = null;
  let resultIndex = -1;

  const syncRef = (index: number, message: StoredMessage) => {
    if (previous && previous[index] !== message) previous[index] = message;
  };

  const resolveAt = (index: number): CachedMessage | undefined => {
    const message = messages[index];
    if (!message) return undefined;
    const existing = snapshots[index];
    if (existing && existing.message === message && isMessageSnapshotValid(existing)) {
      return existing;
    }
    const cachedMessage = messageCache.read(message, now);
    if (cachedMessage !== CACHE_MISS && isMessageSnapshotValid(cachedMessage)) {
      if (snapshots[index] !== cachedMessage) snapshots[index] = cachedMessage;
      return cachedMessage;
    }
    const hint = cachedMessage !== CACHE_MISS ? cachedMessage : (existing ?? hints?.[index]);
    const snapshot = resolveMessage(message, hint, now);
    messageCache.write(message, snapshot, now);
    if (snapshots[index] !== snapshot) snapshots[index] = snapshot;
    return snapshot;
  };

  if (validateAll || !state || !previous) {
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (!message) {
        continue;
      }
      syncRef(index, message);
      const snapshot = resolveAt(index);
      if (snapshot?.value) {
        result = snapshot.value;
        resultIndex = index;
        break;
      }
    }
  } else {
    const previousSource = state.sourceIndex;
    const lowerBound = previousSource >= 0 && previousSource < messages.length ? previousSource : 0;
    let completed = true;

    for (let index = messages.length - 1; index >= lowerBound; index--) {
      const message = messages[index];
      if (!message) {
        continue;
      }
      const refUnchanged = previous[index] === message;
      const forceTail = validateTail && index === messages.length - 1;
      const existing = snapshots[index];
      if (refUnchanged && existing !== undefined && !forceTail) {
        if (existing.value) {
          result = existing.value;
          resultIndex = index;
          completed = false;
          break;
        }
        continue;
      }
      syncRef(index, message);
      const snapshot = resolveAt(index);
      if (snapshot?.value) {
        result = snapshot.value;
        resultIndex = index;
        completed = false;
        break;
      }
    }

    if (completed) {
      for (let index = lowerBound - 1; index >= 0; index--) {
        const message = messages[index];
        if (!message) {
          continue;
        }
        syncRef(index, message);
        const snapshot = resolveAt(index);
        if (snapshot?.value) {
          result = snapshot.value;
          resultIndex = index;
          break;
        }
      }
    }
  }

  if (state && previous) {
    if (snapshots.length !== messages.length) snapshots.length = messages.length;
    if (previous.length !== messages.length) {
      if (previous.length > messages.length) {
        previous.length = messages.length;
      } else {
        const syncFrom = previous.length;
        previous.length = messages.length;
        for (let index = syncFrom; index < messages.length; index++) {
          const message = messages[index];
          if (message) previous[index] = message;
        }
      }
    }
    state.messagesRef = messages;
    state.sourceIndex = resultIndex;
    if (!state.continuationKey) {
      const continuationKey = transcriptContinuationKey(anchor);
      if (continuationKey) state.continuationKey = continuationKey;
    }
    transcriptCache.write(anchor, state, now);
    if (state.continuationKey) {
      transcriptContinuationCache.write(state.continuationKey, state, now);
    }
  } else {
    const continuationKey = cachedState?.continuationKey ?? transcriptContinuationKey(anchor);
    const nextState: CachedTranscript = {
      snapshots,
      messagesItems: messages.slice(),
      messagesRef: messages,
      sourceIndex: resultIndex,
      continuationKey,
    };
    transcriptCache.write(anchor, nextState, now);
    if (continuationKey) {
      transcriptContinuationCache.write(continuationKey, nextState, now);
    }
  }

  return result;
}
