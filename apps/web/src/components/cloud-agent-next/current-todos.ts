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
  partsItems: (Part | undefined)[] | undefined;
  processedFrom: number;
};

type CachedTranscript = {
  snapshots: (CachedMessage | undefined)[];
  anchor: StoredMessage;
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

type PartResolution = {
  value: CurrentTodos | null;
  source?: PartSourceSnapshot;
};

function isTodoWritePart(part: Part | undefined): part is ToolPart {
  return part !== undefined && part.type === 'tool' && part.tool === 'todowrite';
}

function resolvePartWithSource(
  part: Part | undefined,
  now: number,
  knownSource?: PartSourceSnapshot,
  mismatchedSource?: PartSourceSnapshot
): PartResolution {
  if (!part || part.type !== 'tool' || part.tool !== 'todowrite') return { value: null };
  const state = part.state;
  const input = toolStateInput(state);
  if (knownSource !== undefined) {
    if (state.status === 'error' || !input) return { value: null, source: knownSource };
    const cached = partCache.read(part, now);
    if (cached !== CACHE_MISS) {
      if (cached.source === knownSource) return { value: cached.value, source: knownSource };
      if (matchesPartSource(part, cached.source)) {
        return { value: cached.value, source: cached.source };
      }
    }
    if (!hasTodoSource(part)) return { value: null, source: knownSource };
    const value: CurrentTodos = {
      ...getTodoPresentation(input.todos, todoSourceMetadata(part)),
      sourcePartId: part.id,
    };
    partCache.write(part, { value, source: knownSource }, now);
    return { value, source: knownSource };
  }

  if (state.status === 'error' || !input) {
    return { value: null, source: capturePartSourceSnapshot(part) };
  }
  const cached = partCache.read(part, now);
  if (
    cached !== CACHE_MISS &&
    cached.source !== mismatchedSource &&
    matchesPartSource(part, cached.source)
  ) {
    return { value: cached.value, source: cached.source };
  }
  if (!hasTodoSource(part)) {
    return { value: null, source: capturePartSourceSnapshot(part) };
  }
  const value: CurrentTodos = {
    ...getTodoPresentation(input.todos, todoSourceMetadata(part)),
    sourcePartId: part.id,
  };
  const source = capturePartSourceSnapshot(part);
  partCache.write(part, { value, source }, now);
  return { value, source };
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

type ResolvedMessage = {
  snapshot: CachedMessage;
  changed: boolean;
};

function resolveMessage(
  message: StoredMessage,
  hint: CachedMessage | undefined,
  now: number,
  existing?: CachedMessage
): ResolvedMessage {
  const parts = message.parts;
  const snapshot = existing ?? {
    message,
    value: null,
    sourcePartIndex: -1,
    partsRef: undefined,
    partsItems: undefined,
    processedFrom: 0,
  };
  const messageChanged = snapshot.message !== message;
  snapshot.message = message;

  if (!parts) {
    const changed =
      messageChanged ||
      snapshot.partsRef !== undefined ||
      snapshot.value !== null ||
      snapshot.sourcePartIndex !== -1 ||
      snapshot.sourcePart !== undefined ||
      snapshot.sourcePartSource !== undefined ||
      snapshot.partsItems !== undefined ||
      snapshot.partSources !== undefined ||
      snapshot.processedFrom !== 0;
    snapshot.value = null;
    snapshot.sourcePartIndex = -1;
    snapshot.sourcePart = undefined;
    snapshot.sourcePartSource = undefined;
    snapshot.partsRef = undefined;
    snapshot.partsItems = undefined;
    snapshot.partSources = undefined;
    snapshot.processedFrom = 0;
    return { snapshot, changed };
  }

  const previousItems = hint?.partsItems;
  const previousSources = hint?.partSources;
  const previousProcessedFrom = hint?.processedFrom ?? 0;
  const previousSourceIndex = hint?.sourcePartIndex ?? -1;
  const previousSourcePart = hint?.sourcePart;
  const previousSourcePartSource = hint?.sourcePartSource;
  const previousValue = hint?.value ?? null;
  const previousLength = previousItems?.length ?? 0;

  const reuseArrays = existing !== undefined && hint === existing;
  const partsItems: (Part | undefined)[] =
    reuseArrays && previousItems !== undefined ? previousItems : parts.slice();
  let partSources: (PartSourceSnapshot | undefined)[] | undefined =
    reuseArrays && previousSources !== undefined ? previousSources : undefined;

  let value: CurrentTodos | null = null;
  let sourcePartIndex = -1;
  let sourcePart: ToolPart | undefined;
  let sourcePartSource: PartSourceSnapshot | undefined;
  let processedFrom = 0;
  let changed =
    messageChanged ||
    snapshot.partsRef !== parts ||
    (reuseArrays && previousLength !== parts.length);

  const setPartSource = (index: number, source: PartSourceSnapshot | undefined): void => {
    if (source) {
      partSources ??= [];
      partSources[index] = source;
    } else if (partSources && partSources[index] !== undefined) {
      partSources[index] = undefined;
    }
  };

  const recordResolution = (
    index: number,
    part: Part | undefined,
    resolved: PartResolution
  ): boolean => {
    setPartSource(index, resolved.source);
    if (resolved.value && part && part.type === 'tool') {
      value = resolved.value;
      sourcePartIndex = index;
      sourcePart = part;
      sourcePartSource = resolved.source ?? capturePartSourceSnapshot(part);
      setPartSource(index, sourcePartSource);
      return true;
    }
    return false;
  };

  let sourceMismatchIndex = -1;
  let sourceMismatchPart: ToolPart | undefined;
  let sourceMismatchSource: PartSourceSnapshot | undefined;

  const canInspectSource =
    previousSourceIndex >= 0 &&
    previousSourceIndex < parts.length &&
    previousSourcePart !== undefined &&
    previousSourcePartSource !== undefined &&
    parts[previousSourceIndex] === previousSourcePart;

  if (canInspectSource && previousSourcePart && previousSourcePartSource) {
    const index = previousSourceIndex;
    const part = previousSourcePart;
    const source = previousSourcePartSource;
    if (matchesPartSource(part, source)) {
      value = previousValue;
      sourcePartIndex = index;
      sourcePart = part;
      sourcePartSource = source;
      partsItems[index] = part;
      setPartSource(index, source);
      processedFrom = index;

      // Walk the suffix from newest to oldest so newer sources win. This is a bounded
      // identity/discriminator scan per delta; unchanged parts are not re-resolved and their
      // todo payloads are never read.
      for (let suffixIndex = parts.length - 1; suffixIndex > index; suffixIndex--) {
        const suffixPart = parts[suffixIndex];
        const sameItem =
          previousItems !== undefined &&
          suffixIndex < previousLength &&
          previousItems[suffixIndex] === suffixPart;
        const previousSource = previousSources?.[suffixIndex];
        if (sameItem && suffixIndex >= previousProcessedFrom) {
          if (previousSource === undefined) {
            if (!isTodoWritePart(suffixPart)) continue;
          } else if (isTodoWritePart(suffixPart) && matchesPartSource(suffixPart, previousSource)) {
            setPartSource(suffixIndex, previousSource);
            continue;
          }
          const resolved = resolvePartWithSource(suffixPart, now, undefined, previousSource);
          partsItems[suffixIndex] = suffixPart;
          changed = true;
          if (recordResolution(suffixIndex, suffixPart, resolved)) {
            processedFrom = suffixIndex;
            break;
          }
          continue;
        }
        const resolved = resolvePartWithSource(suffixPart, now);
        partsItems[suffixIndex] = suffixPart;
        changed = true;
        if (recordResolution(suffixIndex, suffixPart, resolved)) {
          processedFrom = suffixIndex;
          break;
        }
      }
    } else {
      sourceMismatchIndex = index;
      sourceMismatchPart = part;
      sourceMismatchSource = source;
      changed = true;
    }
  } else if (previousSourceIndex >= 0) {
    changed = true;
  }

  if (sourcePartIndex === -1) {
    for (let index = parts.length - 1; index >= 0; index--) {
      const part = parts[index];
      const sameItem =
        previousItems !== undefined && index < previousLength && previousItems[index] === part;
      const previousSource = previousSources?.[index];
      const skipMatch = index === sourceMismatchIndex && part === sourceMismatchPart;
      if (sameItem && index >= previousProcessedFrom) {
        if (previousSource === undefined) {
          if (!isTodoWritePart(part)) continue;
        } else if (!skipMatch && isTodoWritePart(part) && matchesPartSource(part, previousSource)) {
          const resolved = resolvePartWithSource(part, now, previousSource);
          if (resolved.source) setPartSource(index, resolved.source);
          if (recordResolution(index, part, resolved)) {
            processedFrom = index;
            break;
          }
          continue;
        }
      }
      const resolved = resolvePartWithSource(
        part,
        now,
        undefined,
        skipMatch ? sourceMismatchSource : previousSource
      );
      partsItems[index] = part;
      changed = true;
      if (recordResolution(index, part, resolved)) {
        processedFrom = index;
        break;
      }
    }
    if (sourcePartIndex === -1) processedFrom = 0;
  }

  partsItems.length = parts.length;
  if (partSources) partSources.length = parts.length;
  if (processedFrom > 0) {
    // Indices before the resolved source were not inspected this call; release retained
    // part and snapshot references so replaced objects cannot stay pinned by the cache.
    partsItems.fill(undefined, 0, processedFrom);
    partSources?.fill(undefined, 0, processedFrom);
  }

  snapshot.value = value;
  snapshot.sourcePartIndex = sourcePartIndex;
  snapshot.sourcePart = sourcePart;
  snapshot.sourcePartSource = sourcePartSource;
  snapshot.partSources = partSources;
  snapshot.partsRef = parts;
  snapshot.partsItems = partsItems;
  snapshot.processedFrom = processedFrom;

  return { snapshot, changed };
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
    const cachedAnchor = cachedState.anchor;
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
  if (snapshots.length > messages.length) {
    snapshots.length = messages.length;
  } else if (snapshots.length < messages.length) {
    snapshots.length = messages.length;
  }

  const resolveAt = (
    index: number,
    message: StoredMessage,
    fallbackHint: CachedMessage | undefined
  ): CachedMessage => {
    const existing = snapshots[index];
    if (existing && existing.message === message) {
      const resolved = resolveMessage(message, existing, now, existing);
      snapshots[index] = resolved.snapshot;
      if (resolved.changed) messageCache.write(message, resolved.snapshot, now);
      return resolved.snapshot;
    }
    if (existing && sameMessageIdentity(existing.message, message)) {
      const previousMessage = existing.message;
      const resolved = resolveMessage(message, existing, now, existing);
      messageCache.delete(previousMessage);
      messageCache.write(message, resolved.snapshot, now);
      snapshots[index] = resolved.snapshot;
      return resolved.snapshot;
    }
    const cachedMessage = messageCache.read(message, now);
    if (cachedMessage !== CACHE_MISS) {
      const resolved = resolveMessage(message, cachedMessage, now, cachedMessage);
      snapshots[index] = resolved.snapshot;
      if (resolved.changed) messageCache.write(message, resolved.snapshot, now);
      return resolved.snapshot;
    }
    const hint = existing ?? fallbackHint;
    const resolved = resolveMessage(message, hint, now);
    messageCache.write(message, resolved.snapshot, now);
    snapshots[index] = resolved.snapshot;
    return resolved.snapshot;
  };

  let result: CurrentTodos | null = null;
  let resultIndex = -1;

  if (state) {
    let lowerBound = state.sourceIndex;
    if (lowerBound < 0 || lowerBound >= messages.length) lowerBound = 0;
    let completed = true;

    for (let index = messages.length - 1; index >= lowerBound; index--) {
      const message = messages[index];
      if (!message) continue;
      const snapshot = resolveAt(index, message, hints?.[index]);
      if (snapshot.value) {
        result = snapshot.value;
        resultIndex = index;
        completed = false;
        break;
      }
    }

    if (completed && lowerBound > 0) {
      for (let index = lowerBound - 1; index >= 0; index--) {
        const message = messages[index];
        if (!message) continue;
        const snapshot = resolveAt(index, message, hints?.[index]);
        if (snapshot.value) {
          result = snapshot.value;
          resultIndex = index;
          break;
        }
      }
    }
  } else {
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (!message) continue;
      const snapshot = resolveAt(index, message, hints?.[index]);
      if (snapshot.value) {
        result = snapshot.value;
        resultIndex = index;
        break;
      }
    }
  }

  if (state) {
    if (rebindFrom && rebindFrom !== anchor) {
      const firstSnapshot = snapshots[0];
      if (firstSnapshot && firstSnapshot.message !== anchor) {
        snapshots[0] = undefined;
      }
    }
    if (snapshots.length !== messages.length) snapshots.length = messages.length;
    state.anchor = anchor;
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
      anchor,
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
