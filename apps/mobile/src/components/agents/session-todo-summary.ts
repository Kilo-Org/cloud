import { type StoredMessage, type ToolPart } from '@kilocode/cloud-agent-sdk';

import { isToolPart } from './part-types';
import { buildTodoListModel, type TodoListModel, type TodoTask } from './tool-list-model';

export type SessionTodoSummary = {
  /** The `todowrite` part that holds the current list; the Tasks sheet opens it. */
  partId: string;
  completed: number;
  /** Tasks that still count: every task except the cancelled ones. */
  total: number;
  /** The in-progress task, else the first pending task. */
  current: TodoTask;
};

/** Soft cap on retained message and part outcomes; oldest entries are dropped first. */
export const SESSION_TODO_SUMMARY_CACHE_MAX_ENTRIES = 256;
/** Age after which a cached outcome is discarded on the next selection. */
export const SESSION_TODO_SUMMARY_CACHE_TTL_MS = 30_000;

type FoundTodoOutcome = {
  kind: 'found';
  partId: string;
  tasks: TodoTask[];
  /** Derived once when the outcome is built, including a null summary. */
  summary: SessionTodoSummary | null;
};

type MessageTodoOutcome = { kind: 'none' } | FoundTodoOutcome;

type CacheEntry<T> = { at: number; value: T };

type CacheKey = StoredMessage | ToolPart;

type EntryCache<T> = Map<CacheKey, CacheEntry<T>>;

// Cached by object identity. The SDK keeps a row's `StoredMessage` and its
// unchanged `Part`s identity-stable across streaming publishes, so an
// unchanged row maps to the same todo outcome between selections.
const messageTodoCache: EntryCache<MessageTodoOutcome> = new Map();
const partTodoModelCache: EntryCache<TodoListModel | null> = new Map();

const NO_TODO_OUTCOME: MessageTodoOutcome = { kind: 'none' };

/**
 * Drop every cached todo outcome. Tests call this between cases; screens never
 * need it because each tracker owns its own message snapshot.
 */
export function clearSessionTodoSummaryCache(): void {
  messageTodoCache.clear();
  partTodoModelCache.clear();
}

function readCached<T>(cache: EntryCache<T>, key: CacheKey, now: number): T | undefined {
  const entry = cache.get(key);
  if (entry === undefined) {
    return undefined;
  }
  if (now - entry.at >= SESSION_TODO_SUMMARY_CACHE_TTL_MS) {
    cache.delete(key);
    return undefined;
  }
  // Refresh recency so hot transcript rows survive a stream of short-lived
  // message objects.
  cache.delete(key);
  cache.set(key, entry);
  return entry.value;
}

function writeCached<T>(cache: EntryCache<T>, key: CacheKey, entry: CacheEntry<T>): void {
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size > SESSION_TODO_SUMMARY_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next();
    if (!oldest.done) {
      cache.delete(oldest.value);
    }
  }
}

/**
 * The session's current todo list: the latest `todowrite` the model sent.
 * Each `todowrite` replaces the whole list, so only the newest one counts. A
 * failed write never replaced the list, so it is skipped. Returns null when the
 * session has no list or every task is done or cancelled.
 */
export function selectSessionTodoSummary(
  messages: readonly StoredMessage[]
): SessionTodoSummary | null {
  const now = Date.now();
  const latest = findLatestTodoList({
    messages,
    fromIndex: 0,
    toIndex: messages.length - 1,
    now,
  });
  if (latest === null) {
    return null;
  }
  return latest.outcome.summary;
}

export type SessionTodoSummaryTracker = {
  select(messages: readonly StoredMessage[]): SessionTodoSummary | null;
};

/**
 * Incremental session todo selection for a single mounted screen.
 *
 * The tracker remembers the last message snapshot and where its latest usable
 * `todowrite` lived. A streaming update only replaces the tail rows, so it
 * checks that the anchor row still holds the same identity; rows before it
 * cannot hold a newer `todowrite`, and rows after it are skipped when their
 * references are unchanged. Any prepend, deletion, truncation, anchor
 * replacement, or session switch fails the anchor check and falls back to a
 * full scan. A found outcome keeps its derived summary so an unchanged anchor
 * never rereads task statuses.
 */
export function createSessionTodoSummaryTracker(): SessionTodoSummaryTracker {
  let previousMessages: readonly StoredMessage[] | null = null;
  let anchorIndex = -1;
  let anchorOutcome: FoundTodoOutcome | null = null;

  function select(messages: readonly StoredMessage[]): SessionTodoSummary | null {
    const now = Date.now();
    const previous = previousMessages;

    if (
      previous !== null &&
      previous !== messages &&
      anchorOutcome !== null &&
      anchorIndex >= 0 &&
      anchorIndex < previous.length &&
      messages.length > anchorIndex &&
      previous[anchorIndex] === messages[anchorIndex]
    ) {
      const found = findLatestTodoList({
        messages,
        fromIndex: anchorIndex + 1,
        toIndex: messages.length - 1,
        now,
        skipUnchangedFrom: previous,
      });
      previousMessages = messages;
      if (found === null) {
        return anchorOutcome.summary;
      }
      anchorIndex = found.index;
      anchorOutcome = found.outcome;
      return found.outcome.summary;
    }

    if (
      previous !== null &&
      previous !== messages &&
      anchorOutcome === null &&
      messages.length >= previous.length &&
      prefixMatches(previous, messages, previous.length - 1)
    ) {
      const found = findLatestTodoList({
        messages,
        fromIndex: previous.length,
        toIndex: messages.length - 1,
        now,
        skipUnchangedFrom: previous,
      });
      previousMessages = messages;
      if (found === null) {
        anchorIndex = -1;
        return null;
      }
      anchorIndex = found.index;
      anchorOutcome = found.outcome;
      return found.outcome.summary;
    }

    const found = findLatestTodoList({
      messages,
      fromIndex: 0,
      toIndex: messages.length - 1,
      now,
    });
    previousMessages = messages;
    if (found === null) {
      anchorIndex = -1;
      anchorOutcome = null;
      return null;
    }
    anchorIndex = found.index;
    anchorOutcome = found.outcome;
    return found.outcome.summary;
  }

  return { select };
}

function prefixMatches(
  previous: readonly StoredMessage[],
  current: readonly StoredMessage[],
  lastIndex: number
): boolean {
  if (lastIndex >= current.length) {
    return false;
  }
  for (let index = 0; index <= lastIndex; index += 1) {
    if (previous[index] !== current[index]) {
      return false;
    }
  }
  return true;
}

type FindLatestTodoListOptions = {
  messages: readonly StoredMessage[];
  fromIndex: number;
  toIndex: number;
  now: number;
  skipUnchangedFrom?: readonly StoredMessage[];
};

function findLatestTodoList({
  messages,
  fromIndex,
  toIndex,
  now,
  skipUnchangedFrom,
}: FindLatestTodoListOptions): { index: number; outcome: FoundTodoOutcome } | null {
  for (let messageIndex = toIndex; messageIndex >= fromIndex; messageIndex -= 1) {
    const unchanged =
      skipUnchangedFrom !== undefined &&
      messageIndex < skipUnchangedFrom.length &&
      messages[messageIndex] === skipUnchangedFrom[messageIndex];
    if (!unchanged) {
      const message = messages[messageIndex];
      if (message !== undefined) {
        const outcome = selectMessageTodoOutcome(message, now);
        if (outcome.kind === 'found') {
          return { index: messageIndex, outcome };
        }
      }
    }
  }
  return null;
}

function selectMessageTodoOutcome(message: StoredMessage, now: number): MessageTodoOutcome {
  const cached = readCached(messageTodoCache, message, now);
  if (cached !== undefined) {
    return cached;
  }
  const outcome = computeMessageTodoOutcome(message, now);
  writeCached(messageTodoCache, message, { at: now, value: outcome });
  return outcome;
}

function computeMessageTodoOutcome(message: StoredMessage, now: number): MessageTodoOutcome {
  const parts = message.parts;
  for (let partIndex = parts.length - 1; partIndex >= 0; partIndex -= 1) {
    const part = parts[partIndex];
    if (
      part !== undefined &&
      isToolPart(part) &&
      part.tool === 'todowrite' &&
      part.state.status !== 'error'
    ) {
      const model = selectPartTodoModel(part, now);
      if (model !== null) {
        return {
          kind: 'found',
          partId: part.id,
          tasks: model.tasks,
          summary: summarizeTodoList(part.id, model.tasks),
        };
      }
    }
  }
  return NO_TODO_OUTCOME;
}

function selectPartTodoModel(part: ToolPart, now: number): TodoListModel | null {
  const cached = readCached(partTodoModelCache, part, now);
  if (cached !== undefined) {
    return cached;
  }
  const model = buildTodoListModel(part);
  writeCached(partTodoModelCache, part, { at: now, value: model });
  return model;
}

function summarizeTodoList(partId: string, tasks: readonly TodoTask[]): SessionTodoSummary | null {
  let completed = 0;
  let total = 0;
  let inProgress: TodoTask | undefined = undefined;
  let pending: TodoTask | undefined = undefined;

  for (const task of tasks) {
    const { status } = task;
    if (status === 'completed') {
      completed += 1;
      total += 1;
    } else if (status === 'cancelled') {
      // Cancelled tasks stay out of the total.
    } else {
      total += 1;
      if (status === 'in_progress') {
        inProgress ??= task;
      } else {
        pending ??= task;
      }
    }
  }

  const current = inProgress ?? pending;
  if (current === undefined) {
    return null;
  }
  return { partId, completed, total, current };
}
