import type { Part, StoredMessage, ToolPart } from './types';
import { getTodoPresentation, invalidateTodoPresentationCache } from './tool-todos';

export type CurrentTodos = ReturnType<typeof getTodoPresentation> & {
  sourcePartId: string;
};

export const CURRENT_TODOS_CACHE_MAX_ENTRIES = 256;
export const CURRENT_TODOS_CACHE_TTL_MS = 30_000;

const CACHE_MISS = Symbol('current-todos-cache-miss');

type CacheEntry<T> = { value: T; expiresAt: number };

function createBoundedCache<K, T>() {
  const entries = new Map<K, CacheEntry<T>>();
  const pruneExpired = (now: number): void => {
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= now) entries.delete(key);
    }
  };
  return {
    read(key: K, now: number): T | typeof CACHE_MISS {
      pruneExpired(now);
      const entry = entries.get(key);
      if (!entry) return CACHE_MISS;
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    write(key: K, value: T, now: number): void {
      pruneExpired(now);
      entries.delete(key);
      entries.set(key, { value, expiresAt: now + CURRENT_TODOS_CACHE_TTL_MS });
      while (entries.size > CURRENT_TODOS_CACHE_MAX_ENTRIES) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        entries.delete(oldestKey);
      }
    },
    delete(key: K): void {
      entries.delete(key);
    },
    clear(): void {
      entries.clear();
    },
  };
}

type PartSourceSnapshot = {
  tool: string;
  state: ToolPart['state'];
  status: ToolPart['state']['status'];
  inputTodos: unknown;
  inputTodosItems: unknown[] | null;
  metadata: unknown;
  metadataTodos: unknown;
  metadataTodosItems: unknown[] | null;
  view: unknown;
  viewMode: unknown;
  viewHiddenBefore: unknown;
  viewHiddenAfter: unknown;
  viewTodos: unknown;
  viewTodosItems: unknown[] | null;
};

type CachedPart = {
  value: CurrentTodos;
  source: PartSourceSnapshot;
};

type CachedMessage = {
  message: StoredMessage;
  value: CurrentTodos | null;
  sourcePartIndex: number;
  sourcePart?: ToolPart;
  sourcePartSource?: PartSourceSnapshot;
  partSources?: (PartSourceSnapshot | undefined)[];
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

const partCache = createBoundedCache<object, CachedPart>();
const messageCache = createBoundedCache<object, CachedMessage>();
const transcriptCache = createBoundedCache<object, CachedTranscript>();
const transcriptContinuationCache = createBoundedCache<string, CachedTranscript>();

export function invalidateCurrentTodosCache(): void {
  partCache.clear();
  messageCache.clear();
  transcriptCache.clear();
  transcriptContinuationCache.clear();
  invalidateTodoPresentationCache();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function toolStateInput(state: ToolPart['state']): Record<string, unknown> | undefined {
  const input: unknown = state.input;
  return isRecord(input) ? input : undefined;
}

function toolStateInputTodos(state: ToolPart['state']): unknown {
  return toolStateInput(state)?.todos;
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
  return todoSourceMetadata(part) !== undefined || Array.isArray(toolStateInputTodos(part.state));
}

function arrayItemsMatch(value: unknown, snapshot: unknown[] | null): boolean {
  if (!Array.isArray(value)) return snapshot === null;
  if (snapshot === null || snapshot.length !== value.length) return false;
  for (let index = 0; index < snapshot.length; index++) {
    if (value[index] !== snapshot[index]) return false;
  }
  return true;
}

function capturePartSourceSnapshot(part: ToolPart): PartSourceSnapshot {
  const state = part.state;
  const inputTodos = toolStateInputTodos(state);
  const metadata = state.status === 'pending' ? undefined : state.metadata;
  const metadataRecord = isRecord(metadata) ? metadata : undefined;
  const metadataTodos = metadataRecord?.todos;
  const view = metadataRecord?.view;
  const viewRecord = isRecord(view) ? view : undefined;
  const viewTodos = viewRecord?.todos;
  return {
    tool: part.tool,
    state,
    status: state.status,
    inputTodos,
    inputTodosItems: Array.isArray(inputTodos) ? inputTodos.slice() : null,
    metadata,
    metadataTodos,
    metadataTodosItems: Array.isArray(metadataTodos) ? metadataTodos.slice() : null,
    view,
    viewMode: viewRecord?.mode,
    viewHiddenBefore: viewRecord?.hiddenBefore,
    viewHiddenAfter: viewRecord?.hiddenAfter,
    viewTodos,
    viewTodosItems: Array.isArray(viewTodos) ? viewTodos.slice() : null,
  };
}

function matchesPartSource(part: Part, source: PartSourceSnapshot): boolean {
  if (part.type !== 'tool') return false;
  const state = part.state;
  if (part.tool !== source.tool || state !== source.state || state.status !== source.status) {
    return false;
  }
  const inputTodos = toolStateInputTodos(state);
  if (inputTodos !== source.inputTodos || !arrayItemsMatch(inputTodos, source.inputTodosItems)) {
    return false;
  }
  const metadata = state.status === 'pending' ? undefined : state.metadata;
  if (metadata !== source.metadata) return false;
  const metadataRecord = isRecord(metadata) ? metadata : undefined;
  const metadataTodos = metadataRecord?.todos;
  if (metadataTodos !== source.metadataTodos) return false;
  if (!arrayItemsMatch(metadataTodos, source.metadataTodosItems)) return false;
  const view = metadataRecord?.view;
  if (view !== source.view) return false;
  const viewRecord = isRecord(view) ? view : undefined;
  if (
    viewRecord?.mode !== source.viewMode ||
    viewRecord?.hiddenBefore !== source.viewHiddenBefore ||
    viewRecord?.hiddenAfter !== source.viewHiddenAfter
  ) {
    return false;
  }
  const viewTodos = viewRecord?.todos;
  if (viewTodos !== source.viewTodos) return false;
  return arrayItemsMatch(viewTodos, source.viewTodosItems);
}

function resolvePart(part: Part | undefined, now: number): CurrentTodos | null {
  if (!part) return null;
  if (part.type !== 'tool' || part.tool !== 'todowrite') return null;
  const input = toolStateInput(part.state);
  if (part.state.status === 'error' || !input) return null;
  const cached = partCache.read(part, now);
  if (cached !== CACHE_MISS && matchesPartSource(part, cached.source)) return cached.value;
  if (!hasTodoSource(part)) return null;

  const value: CurrentTodos = {
    ...getTodoPresentation(input.todos, todoSourceMetadata(part)),
    sourcePartId: part.id,
  };
  partCache.write(part, { value, source: capturePartSourceSnapshot(part) }, now);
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

function isSnapshotContentValid(snapshot: CachedMessage): boolean {
  if (!partsArrayMatches(snapshot.partsRef, snapshot.partsItems)) return false;
  const partSources = snapshot.partSources;
  if (partSources) {
    for (let index = 0; index < partSources.length; index++) {
      const source = partSources[index];
      if (!source) continue;
      const part = snapshot.partsRef?.[index];
      if (!part || part.type !== 'tool' || !matchesPartSource(part, source)) return false;
    }
  }
  if (snapshot.sourcePart === undefined) return snapshot.sourcePartSource === undefined;
  if (snapshot.sourcePartSource === undefined) return false;
  if (
    snapshot.sourcePartIndex < 0 ||
    snapshot.partsRef?.[snapshot.sourcePartIndex] !== snapshot.sourcePart
  ) {
    return false;
  }
  return matchesPartSource(snapshot.sourcePart, snapshot.sourcePartSource);
}

function isMessageSnapshotValid(snapshot: CachedMessage): boolean {
  return snapshot.message.parts === snapshot.partsRef && isSnapshotContentValid(snapshot);
}

function messageIdentityKey(message: StoredMessage | undefined): string | undefined {
  const info = message?.info;
  if (!info || typeof info.id !== 'string' || info.id === '') return undefined;
  if (typeof info.sessionID !== 'string') return undefined;
  const created = info.time?.created;
  if (typeof created !== 'number') return undefined;
  if (info.role === 'assistant') {
    if (typeof info.parentID !== 'string') return undefined;
    return `${info.sessionID}:${info.id}:assistant:${created}:${info.parentID}`;
  }
  if (info.role === 'user') {
    return `${info.sessionID}:${info.id}:user:${created}`;
  }
  return undefined;
}

function sameMessageIdentity(left: StoredMessage | undefined, right: StoredMessage): boolean {
  if (left === right) return true;
  if (left === undefined) return false;
  if (left.info !== undefined && left.info === right.info) return true;
  const leftKey = messageIdentityKey(left);
  return leftKey !== undefined && leftKey === messageIdentityKey(right);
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
  const previousSources = hint?.partSources;
  const previousSource = hint?.sourcePartIndex ?? -1;
  let value: CurrentTodos | null = null;
  let sourcePartIndex = -1;
  let sourcePart: ToolPart | undefined;
  let sourcePartSource: PartSourceSnapshot | undefined;
  let partSources: (PartSourceSnapshot | undefined)[] | undefined;

  const recordPartSource = (part: Part | undefined, index: number): void => {
    if (!part || part.type !== 'tool' || part.tool !== 'todowrite') return;
    partSources ??= [];
    partSources[index] = capturePartSourceSnapshot(part);
  };

  const resolvePartAt = (index: number): CurrentTodos | null => {
    const part = parts[index];
    recordPartSource(part, index);
    return resolvePart(part, now);
  };

  const reuseUnchangedPart = (index: number): boolean => {
    if (!previousItems || index >= previousItems.length || previousItems[index] !== parts[index]) {
      return false;
    }
    const previousPartSource = previousSources?.[index];
    if (previousPartSource === undefined) return true;
    const part = parts[index];
    if (
      !part ||
      part.type !== 'tool' ||
      part.tool !== 'todowrite' ||
      !matchesPartSource(part, previousPartSource)
    ) {
      return false;
    }
    partSources ??= [];
    partSources[index] = previousPartSource;
    return true;
  };

  const record = (part: Part | undefined, resolved: CurrentTodos, index: number): void => {
    value = resolved;
    sourcePartIndex = index;
    if (part && part.type === 'tool') {
      sourcePart = part;
      sourcePartSource = partSources?.[index] ?? capturePartSourceSnapshot(part);
    }
  };

  const hintSourceMatches =
    hint !== undefined &&
    hint.sourcePart !== undefined &&
    hint.sourcePartSource !== undefined &&
    matchesPartSource(hint.sourcePart, hint.sourcePartSource);

  if (
    hint &&
    previousItems !== undefined &&
    previousSource >= 0 &&
    previousSource < parts.length &&
    parts[previousSource] === previousItems[previousSource] &&
    hintSourceMatches
  ) {
    for (let index = parts.length - 1; index > previousSource; index--) {
      if (reuseUnchangedPart(index)) continue;
      const resolved = resolvePartAt(index);
      if (resolved) {
        record(parts[index], resolved, index);
        break;
      }
    }
    if (sourcePartIndex === -1) {
      value = hint.value;
      sourcePartIndex = previousSource;
      sourcePart = hint.sourcePart;
      sourcePartSource = previousSources?.[previousSource] ?? hint.sourcePartSource;
      if (sourcePartSource) {
        partSources ??= [];
        partSources[previousSource] = sourcePartSource;
      }
    }
  } else if (hint && previousItems !== undefined && previousSource === -1 && hint.value === null) {
    for (let index = parts.length - 1; index >= 0; index--) {
      if (reuseUnchangedPart(index)) continue;
      const resolved = resolvePartAt(index);
      if (resolved) {
        record(parts[index], resolved, index);
        break;
      }
    }
  } else {
    for (let index = parts.length - 1; index >= 0; index--) {
      const resolved = resolvePartAt(index);
      if (resolved) {
        record(parts[index], resolved, index);
        break;
      }
    }
  }

  return {
    message,
    value,
    sourcePartIndex,
    sourcePart,
    sourcePartSource,
    partSources,
    partsRef: parts,
    partsItems: parts.slice(),
  };
}

function refreshCachedMessage(
  cached: CachedMessage,
  message: StoredMessage,
  now: number
): CachedMessage {
  const resolved = resolveMessage(message, cached, now);
  cached.message = message;
  cached.value = resolved.value;
  cached.sourcePartIndex = resolved.sourcePartIndex;
  cached.sourcePart = resolved.sourcePart;
  cached.sourcePartSource = resolved.sourcePartSource;
  cached.partSources = resolved.partSources;
  cached.partsRef = resolved.partsRef;
  cached.partsItems = resolved.partsItems;
  return cached;
}

function transcriptContinuationKey(message: StoredMessage): string | undefined {
  return messageIdentityKey(message);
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
  let state: CachedTranscript | undefined;
  let hints: (CachedMessage | undefined)[] | undefined;
  let rebindFrom: StoredMessage | undefined;
  if (cachedState) {
    const cachedAnchor = cachedState.messagesItems[0];
    if (cachedAnchor === anchor) {
      state = cachedState;
    } else if (sameMessageIdentity(cachedAnchor, anchor)) {
      state = cachedState;
      rebindFrom = cachedAnchor;
    } else if (!fromContinuation) {
      hints = cachedState.snapshots;
    }
  }

  if (state && rebindFrom && rebindFrom !== anchor) {
    transcriptCache.delete(rebindFrom);
    messageCache.delete(rebindFrom);
  }

  const snapshots: (CachedMessage | undefined)[] = state
    ? state.snapshots
    : new Array<CachedMessage | undefined>(messages.length);
  const previous = state ? state.messagesItems : undefined;
  let validateAll = state === undefined;
  let appendFrom: number | undefined;

  if (state && previous) {
    const oldLength = previous.length;
    let appendPrefixUnchanged = oldLength < messages.length && messages[0] === previous[0];
    if (appendPrefixUnchanged) {
      for (let index = 0; index < oldLength; index++) {
        const message = messages[index];
        if (message !== previous[index]) {
          appendPrefixUnchanged = false;
          break;
        }
        if (!message) continue;
        const snapshot = snapshots[index];
        if (snapshot === undefined) continue;
        if (snapshot.message !== message || !isMessageSnapshotValid(snapshot)) {
          appendPrefixUnchanged = false;
          break;
        }
      }
    }

    if (appendPrefixUnchanged) {
      appendFrom = oldLength;
      snapshots.length = messages.length;
      previous.length = messages.length;
      for (let index = oldLength; index < messages.length; index++) {
        snapshots[index] = undefined;
        const message = messages[index];
        if (message) previous[index] = message;
      }
    } else if (oldLength > messages.length) {
      snapshots.length = messages.length;
      previous.length = messages.length;
    } else if (oldLength < messages.length) {
      validateAll = true;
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
    const sameIdentityExisting =
      existing !== undefined &&
      existing.message !== message &&
      sameMessageIdentity(existing.message, message);
    if (sameIdentityExisting) {
      const previousMessage = existing.message;
      const snapshot = refreshCachedMessage(existing, message, now);
      messageCache.delete(previousMessage);
      messageCache.write(message, snapshot, now);
      snapshots[index] = snapshot;
      return snapshot;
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
  } else if (appendFrom !== undefined) {
    for (let index = messages.length - 1; index >= appendFrom; index--) {
      const message = messages[index];
      if (!message) {
        continue;
      }
      const snapshot = resolveAt(index);
      if (snapshot?.value) {
        result = snapshot.value;
        resultIndex = index;
        break;
      }
    }
    if (resultIndex === -1) {
      const cachedSource = state.sourceIndex;
      if (cachedSource >= 0 && cachedSource < appendFrom) {
        for (let index = cachedSource; index >= 0; index--) {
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
      const existing = snapshots[index];
      if (
        refUnchanged &&
        existing !== undefined &&
        existing.message === message &&
        isMessageSnapshotValid(existing)
      ) {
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
    if (rebindFrom && rebindFrom !== anchor) {
      if (previous[0] !== anchor) previous[0] = anchor;
      const firstSnapshot = snapshots[0];
      if (firstSnapshot && firstSnapshot.message !== anchor) {
        snapshots[0] = undefined;
      }
    }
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
    for (let index = 0; index < messages.length; index++) {
      const message = messages[index];
      if (message && previous[index] !== message) previous[index] = message;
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
