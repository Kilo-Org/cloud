import {
  type MessageDeliveryState,
  type Part,
  type PreparationAttempt,
  type SessionCommit,
  type StoredMessage,
  type ToolPart,
} from '@kilocode/cloud-agent-sdk';

import { partRendersContent } from './message-visibility';
import {
  type SessionTranscriptItem,
  type SessionTranscriptTimeMarker,
} from './session-transcript-types';

type MessageItem = Extract<SessionTranscriptItem, { type: 'message' }>;
type CommitItem = Extract<SessionTranscriptItem, { type: 'commit' }>;
type ToolRunItem = Extract<SessionTranscriptItem, { type: 'tool-run' }>;

/**
 * Per-row memo for the transcript items `mergeSessionTranscript` builds. The SDK
 * keeps a row's `StoredMessage` object identity across a streamed delta on
 * another row, so an unchanged message reuses the exact item object from the
 * previous build — same message object, same time marker, same delivery state —
 * and every memoized row below it keeps its identity. The marker is compared by
 * value because a prepend can move it onto a different message. WeakMaps so a
 * discarded message or attempt takes its cached item with it.
 */
type CachedMessageItem = {
  item: MessageItem;
  markerCreated: number | undefined;
  markerDayChanged: boolean | undefined;
  deliveryStatus: MessageDeliveryState['status'] | undefined;
};

const messageItemMemo = new WeakMap<StoredMessage, CachedMessageItem>();
const preparationItemMemo = new WeakMap<PreparationAttempt, SessionTranscriptItem>();
const commitItemMemo = new WeakMap<SessionCommit, CommitItem>();

/** The identity-stable `message` item for one row, rebuilt only when its inputs change. */
export function memoizedMessageItem(
  message: StoredMessage,
  timeMarker: SessionTranscriptTimeMarker | undefined,
  deliveryStatus: MessageDeliveryState['status'] | undefined
): MessageItem {
  const cached = messageItemMemo.get(message);
  if (
    cached !== undefined &&
    cached.markerCreated === timeMarker?.created &&
    cached.markerDayChanged === timeMarker?.dayChanged &&
    cached.deliveryStatus === deliveryStatus
  ) {
    return cached.item;
  }
  const item: MessageItem = {
    type: 'message',
    message,
    ...(timeMarker ? { timeMarker } : {}),
  };
  messageItemMemo.set(message, {
    item,
    markerCreated: timeMarker?.created,
    markerDayChanged: timeMarker?.dayChanged,
    deliveryStatus,
  });
  return item;
}

/** The identity-stable `preparation` item for one attempt. */
export function memoizedPreparationItem(attempt: PreparationAttempt): SessionTranscriptItem {
  const cached = preparationItemMemo.get(attempt);
  if (cached !== undefined) {
    return cached;
  }
  const item: SessionTranscriptItem = { type: 'preparation', attempt };
  preparationItemMemo.set(attempt, item);
  return item;
}

/** The identity-stable `commit` item for one auto-commit record. */
export function memoizedCommitItem(commit: SessionCommit): CommitItem {
  const cached = commitItemMemo.get(commit);
  if (cached !== undefined) {
    return cached;
  }
  const item: CommitItem = { type: 'commit', commit };
  commitItemMemo.set(commit, item);
  return item;
}

/**
 * Visible parts of one immutable `Part[]` array. The SDK keeps a message's part
 * array object across streaming deltas on other rows, so re-filtering the same
 * array on every build (and on every `collectTranscriptItemKeysByPart` commit)
 * would repeat the exact same predicate scan. WeakMap so a discarded array takes
 * its cache entry with it.
 */
const visiblePartsMemo = new WeakMap<readonly Part[], readonly Part[]>();

export function memoizedVisibleParts(parts: readonly Part[]): readonly Part[] {
  const cached = visiblePartsMemo.get(parts);
  if (cached !== undefined) {
    return cached;
  }
  const visible = parts.filter(part => partRendersContent(part));
  visiblePartsMemo.set(parts, visible);
  return visible;
}

type FragmentMemoEntry = {
  parts: readonly Part[];
  visibleCount: number;
  markerCreated: number | undefined;
  markerDayChanged: boolean | undefined;
  item: SessionTranscriptItem;
};

// Outer key: the source message. Inner key: the fragment's first part, so each
// plain stretch gets its own bounded recent-history list instead of every
// stretch sharing one fixed-size FIFO and thrashing each other.
const fragmentMemo = new WeakMap<StoredMessage, WeakMap<Part, FragmentMemoEntry[]>>();
const FRAGMENT_MEMO_MAX_ENTRIES_PER_PART = 8;

function sameParts(left: readonly Part[], right: readonly Part[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}

/**
 * The identity-stable `message` fragment for one message's plain stretch, or
 * the original input item when the stretch is the whole message (unsplit).
 * Keyed by the immutable source message and the fragment's first part, and
 * compared by part references and marker values so a streaming delta on another
 * row reuses the exact item.
 */
export function memoizedMessageFragment({
  message,
  parts,
  visibleCount,
  marker,
  sourceItem,
}: {
  message: StoredMessage;
  parts: readonly Part[];
  visibleCount: number;
  marker: SessionTranscriptTimeMarker | undefined;
  sourceItem: MessageItem | undefined;
}): SessionTranscriptItem {
  const firstPart = parts[0];
  const entriesByPart = firstPart === undefined ? undefined : fragmentMemo.get(message);
  const entries = firstPart === undefined ? undefined : entriesByPart?.get(firstPart);
  if (entries !== undefined) {
    for (const entry of entries) {
      if (
        entry.visibleCount === visibleCount &&
        entry.markerCreated === marker?.created &&
        entry.markerDayChanged === marker?.dayChanged &&
        sameParts(entry.parts, parts)
      ) {
        return entry.item;
      }
    }
  }
  const isWholeMessage = parts.length === visibleCount;
  let item: SessionTranscriptItem = isWholeMessage
    ? { type: 'message', message, ...(marker ? { timeMarker: marker } : {}) }
    : {
        type: 'message',
        message,
        parts: parts as Part[],
        ...(marker ? { timeMarker: marker } : {}),
      };
  if (
    isWholeMessage &&
    sourceItem !== undefined &&
    sourceItem.parts === undefined &&
    sourceItem.timeMarker?.created === marker?.created &&
    sourceItem.timeMarker?.dayChanged === marker?.dayChanged
  ) {
    item = sourceItem;
  }
  if (firstPart !== undefined) {
    const byPart = entriesByPart ?? new WeakMap<Part, FragmentMemoEntry[]>();
    const nextEntries = byPart.get(firstPart) ?? [];
    nextEntries.push({
      parts,
      visibleCount,
      markerCreated: marker?.created,
      markerDayChanged: marker?.dayChanged,
      item,
    });
    if (nextEntries.length > FRAGMENT_MEMO_MAX_ENTRIES_PER_PART) {
      nextEntries.shift();
    }
    byPart.set(firstPart, nextEntries);
    if (entriesByPart === undefined) {
      fragmentMemo.set(message, byPart);
    }
  }
  return item;
}

type ToolRunMemoEntry = {
  parts: readonly ToolPart[];
  messageId: string;
  markerCreated: number | undefined;
  markerDayChanged: boolean | undefined;
  item: ToolRunItem;
};

const toolRunMemo = new WeakMap<ToolPart, ToolRunMemoEntry[]>();
const TOOL_RUN_MEMO_MAX_ENTRIES = 4;

/**
 * The identity-stable `tool-run` item for one run of tool parts. Weak-keyed by
 * the run's first tool part (its default key source) and compared across the
 * full part sequence plus marker so an unchanged run keeps object identity.
 */
export function memoizedToolRunItem(
  messageId: string,
  parts: readonly ToolPart[],
  marker: SessionTranscriptTimeMarker | undefined
): ToolRunItem {
  const first = parts[0];
  if (first !== undefined) {
    const entries = toolRunMemo.get(first);
    if (entries !== undefined) {
      for (const entry of entries) {
        if (
          entry.messageId === messageId &&
          entry.markerCreated === marker?.created &&
          entry.markerDayChanged === marker?.dayChanged &&
          sameParts(entry.parts, parts)
        ) {
          return entry.item;
        }
      }
    }
  }
  const item: ToolRunItem = {
    type: 'tool-run',
    id: `tool-run:${first?.id ?? ''}`,
    messageId,
    parts: parts as ToolPart[],
    ...(marker ? { timeMarker: marker } : {}),
  };
  if (first !== undefined) {
    const nextEntries = toolRunMemo.get(first) ?? [];
    nextEntries.push({
      parts,
      messageId,
      markerCreated: marker?.created,
      markerDayChanged: marker?.dayChanged,
      item,
    });
    if (nextEntries.length > TOOL_RUN_MEMO_MAX_ENTRIES) {
      nextEntries.shift();
    }
    toolRunMemo.set(first, nextEntries);
  }
  return item;
}

const adoptedToolRunMemo = new WeakMap<ToolRunItem, Map<string, ToolRunItem>>();
const ADOPTED_TOOL_RUN_MEMO_MAX_ENTRIES = 4;

/** The identity-stable adopted-key clone for a tool run. */
export function memoizedToolRunItemWithId(item: ToolRunItem, id: string): ToolRunItem {
  if (id === item.id) {
    return item;
  }
  const byId = adoptedToolRunMemo.get(item);
  const cached = byId?.get(id);
  if (cached !== undefined) {
    return cached;
  }
  const adopted: ToolRunItem = { ...item, id };
  if (byId !== undefined) {
    byId.set(id, adopted);
    if (byId.size > ADOPTED_TOOL_RUN_MEMO_MAX_ENTRIES) {
      const oldest = byId.keys().next().value;
      if (oldest !== undefined) {
        byId.delete(oldest);
      }
    }
  } else {
    adoptedToolRunMemo.set(item, new Map([[id, adopted]]));
  }
  return adopted;
}
