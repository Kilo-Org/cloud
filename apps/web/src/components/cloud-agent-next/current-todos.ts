import type { Part, StoredMessage, ToolPart } from './types';
import * as todoPresentation from './tool-todos';

export type CurrentTodos = ReturnType<typeof todoPresentation.getTodoPresentation> & {
  sourcePartId: string;
};

export const CURRENT_TODOS_CACHE_TTL_MS = 60_000;
export const CURRENT_TODOS_MESSAGE_CACHE_MAX_ENTRIES = 256;
export const CURRENT_TODOS_PRESENTATION_CACHE_MAX_ENTRIES = 256;
export const CURRENT_TODOS_SCAN_CACHE_MAX_ENTRIES = 16;

type TodoSourceMetadata = { todos?: unknown; view?: unknown };

type MessageTodoCacheEntry = {
  part: ToolPart | null;
  partIndex: number;
  partState: ToolPart['state'] | null;
  partsLength: number;
  lastPart: Part | undefined;
  expiresAt: number;
};

type PresentationCacheEntry = {
  value: CurrentTodos;
  partId: string;
  state: ToolPart['state'];
  inputTodos: unknown;
  metadata: TodoSourceMetadata | undefined;
  metadataTodos: unknown;
  metadataView: unknown;
  expiresAt: number;
};

type ScanSnapshot = {
  messages: readonly StoredMessage[];
  messageCount: number;
  partsRefs: (readonly Part[] | undefined)[];
  partsLengths: number[];
  lastParts: (Part | undefined)[];
  resolved: (ToolPart | null)[];
  resolvedIndexes: number[];
  resolvedStates: (ToolPart['state'] | undefined)[];
  expiresAt: number;
};

const messageTodoCache = new Map<readonly Part[], MessageTodoCacheEntry>();
const presentationCache = new Map<ToolPart, PresentationCacheEntry>();
const scanCache = new Map<string, ScanSnapshot>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function todoSourceMetadata(part: ToolPart): TodoSourceMetadata | undefined {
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

function isTodoCandidate(part: Part | null | undefined): part is ToolPart {
  return (
    part != null &&
    part.type === 'tool' &&
    part.tool === 'todowrite' &&
    part.state.status !== 'error' &&
    hasTodoSource(part)
  );
}

function touchEntry<K, V>(map: Map<K, V>, key: K, value: V) {
  map.delete(key);
  map.set(key, value);
}

function setBoundedEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number) {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

function isValidMessageEntry(
  parts: readonly Part[],
  entry: MessageTodoCacheEntry,
  now: number
): boolean {
  if (entry.expiresAt <= now) return false;
  if (entry.partsLength !== parts.length) return false;
  if (entry.lastPart !== parts[parts.length - 1]) return false;
  if (entry.partIndex >= 0) {
    const cachedPart = parts[entry.partIndex];
    if (cachedPart !== entry.part) return false;
    if (cachedPart?.state !== entry.partState) return false;
  }
  return true;
}

function resolveLatestTodoForParts(parts: readonly Part[]): {
  part: ToolPart | null;
  partIndex: number;
} {
  const now = Date.now();
  const cached = messageTodoCache.get(parts);
  if (cached) {
    if (isValidMessageEntry(parts, cached, now)) {
      touchEntry(messageTodoCache, parts, cached);
      return { part: cached.part, partIndex: cached.partIndex };
    }
    messageTodoCache.delete(parts);
  }

  let partIndex = -1;
  let found: ToolPart | null = null;
  for (let index = parts.length - 1; index >= 0; index--) {
    const part = parts[index];
    if (!isTodoCandidate(part)) continue;
    partIndex = index;
    found = part;
    break;
  }

  const entry: MessageTodoCacheEntry = {
    part: found,
    partIndex,
    partState: found?.state ?? null,
    partsLength: parts.length,
    lastPart: parts[parts.length - 1],
    expiresAt: now + CURRENT_TODOS_CACHE_TTL_MS,
  };
  setBoundedEntry(messageTodoCache, parts, entry, CURRENT_TODOS_MESSAGE_CACHE_MAX_ENTRIES);
  return { part: found, partIndex };
}

export function findLatestTodoPart(messages: readonly StoredMessage[]): ToolPart | null {
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex--) {
    const parts = messages[messageIndex]?.parts;
    if (!parts) continue;
    const { part } = resolveLatestTodoForParts(parts);
    if (part) return part;
  }
  return null;
}

export function getCurrentTodosForPart(part: ToolPart | null | undefined): CurrentTodos | null {
  if (!isTodoCandidate(part)) return null;

  const now = Date.now();
  const metadata = todoSourceMetadata(part);
  const inputTodos = part.state.input.todos;
  const metadataTodos = metadata?.todos;
  const metadataView = metadata?.view;

  const cached = presentationCache.get(part);
  if (cached) {
    if (
      cached.expiresAt > now &&
      cached.partId === part.id &&
      cached.state === part.state &&
      cached.inputTodos === inputTodos &&
      cached.metadata === metadata &&
      cached.metadataTodos === metadataTodos &&
      cached.metadataView === metadataView
    ) {
      touchEntry(presentationCache, part, cached);
      return cached.value;
    }
    presentationCache.delete(part);
  }

  const value: CurrentTodos = {
    ...todoPresentation.getTodoPresentation(inputTodos, metadata),
    sourcePartId: part.id,
  };
  const entry: PresentationCacheEntry = {
    value,
    partId: part.id,
    state: part.state,
    inputTodos,
    metadata,
    metadataTodos,
    metadataView,
    expiresAt: now + CURRENT_TODOS_CACHE_TTL_MS,
  };
  setBoundedEntry(presentationCache, part, entry, CURRENT_TODOS_PRESENTATION_CACHE_MAX_ENTRIES);
  return value;
}

function scanCacheKey(messages: readonly StoredMessage[]): string {
  const first = messages[0];
  if (!first) return ':empty';
  return `${String(first.info.sessionID)}:${first.info.id}`;
}

export function scanCurrentTodos(messages: readonly StoredMessage[]): CurrentTodos | null {
  const now = Date.now();
  const key = scanCacheKey(messages);
  let snapshot = scanCache.get(key);
  if (snapshot) {
    if (snapshot.expiresAt > now) {
      touchEntry(scanCache, key, snapshot);
    } else {
      scanCache.delete(key);
      snapshot = undefined;
    }
  }

  if (!snapshot) {
    snapshot = {
      messages,
      messageCount: 0,
      partsRefs: [],
      partsLengths: [],
      lastParts: [],
      resolved: [],
      resolvedIndexes: [],
      resolvedStates: [],
      expiresAt: now + CURRENT_TODOS_CACHE_TTL_MS,
    };
  }

  const sharedLimit = Math.min(snapshot.messageCount, messages.length);
  let commonPrefix = 0;
  for (; commonPrefix < sharedLimit; commonPrefix++) {
    const message = messages[commonPrefix];
    const previousMessage = snapshot.messages[commonPrefix];
    const parts = message?.parts;
    const resolvedPart = snapshot.resolved[commonPrefix];
    if (
      message !== previousMessage ||
      parts !== snapshot.partsRefs[commonPrefix] ||
      (parts?.length ?? 0) !== snapshot.partsLengths[commonPrefix] ||
      parts?.[(parts?.length ?? 0) - 1] !== snapshot.lastParts[commonPrefix] ||
      (resolvedPart?.state ?? undefined) !== snapshot.resolvedStates[commonPrefix] ||
      (resolvedPart !== null &&
        parts?.[snapshot.resolvedIndexes[commonPrefix] ?? -1] !== resolvedPart)
    ) {
      break;
    }
  }

  snapshot.resolved.length = commonPrefix;
  snapshot.resolvedIndexes.length = commonPrefix;
  snapshot.resolvedStates.length = commonPrefix;
  snapshot.partsRefs.length = commonPrefix;
  snapshot.partsLengths.length = commonPrefix;
  snapshot.lastParts.length = commonPrefix;

  for (let index = commonPrefix; index < messages.length; index++) {
    const parts = messages[index]?.parts;
    const resolved = parts ? resolveLatestTodoForParts(parts) : { part: null, partIndex: -1 };
    snapshot.resolved.push(resolved.part);
    snapshot.resolvedIndexes.push(resolved.partIndex);
    snapshot.resolvedStates.push(resolved.part?.state);
    snapshot.partsRefs.push(parts);
    snapshot.partsLengths.push(parts?.length ?? 0);
    snapshot.lastParts.push(parts?.[parts.length - 1]);
  }

  snapshot.messages = messages;
  snapshot.messageCount = messages.length;
  snapshot.expiresAt = now + CURRENT_TODOS_CACHE_TTL_MS;
  setBoundedEntry(scanCache, key, snapshot, CURRENT_TODOS_SCAN_CACHE_MAX_ENTRIES);

  for (let index = snapshot.messageCount - 1; index >= 0; index--) {
    const part = snapshot.resolved[index];
    if (!part) continue;
    const todos = getCurrentTodosForPart(part);
    if (todos) return todos;
  }
  return null;
}

export function clearCurrentTodosCache(): void {
  messageTodoCache.clear();
  presentationCache.clear();
  scanCache.clear();
}

export function getCurrentTodos(messages: readonly StoredMessage[]): CurrentTodos | null {
  return scanCurrentTodos(messages);
}
