/* eslint-disable max-lines -- incremental snapshot derivation keeps transcript alignment and model-source reuse together. */
import { type StoredMessage } from '@kilocode/cloud-agent-sdk';

import { type SessionModelOption } from '@/lib/hooks/use-session-model-options';

import { type ChildSessionModelResolver } from './child-session-model';
import { type ResolvedModel, resolveMessageDisplayModel } from './message-model-label';
import { partRendersContent } from './message-visibility';
import { friendlyModelName } from './session-model-display';

const EMPTY_MODEL_OPTIONS: SessionModelOption[] = [];

export type ChildSessionSheetMessageInput = {
  sessionId: string;
  messages: StoredMessage[];
  modelOptions?: SessionModelOption[];
};

export type ChildSessionSheetMessageSnapshot = {
  sessionId: string;
  messages: StoredMessage[];
  visible: boolean[];
  rowMessages: StoredMessage[];
  modelSource: StoredMessage | null;
  modelSourceIndex: number;
  modelResolved?: ResolvedModel | null;
  modelOptions: SessionModelOption[] | undefined;
  modelLabel: string | null;
};

type MessageSegment = { prevStart: number; nextStart: number; length: number };
type MessageGap = { start: number; end: number };
type MessageDiff = { segments: MessageSegment[]; fullyEqual: boolean };
type ModelMessageMatch = {
  message: StoredMessage;
  index: number;
  resolved: ResolvedModel;
};

export function areStoredMessageListsEqual(
  first: readonly StoredMessage[],
  second: readonly StoredMessage[]
): boolean {
  if (first === second) {
    return true;
  }
  if (first.length !== second.length) {
    return false;
  }
  for (let index = 0; index < first.length; index += 1) {
    if (first[index] !== second[index]) {
      return false;
    }
  }
  return true;
}

function messageRenders(message: StoredMessage | undefined): boolean {
  return message ? message.parts.some(partRendersContent) : false;
}

function diffMessageLists(
  previous: readonly StoredMessage[],
  next: readonly StoredMessage[]
): MessageDiff {
  const prevLength = previous.length;
  const nextLength = next.length;
  const maxOverlap = Math.min(prevLength, nextLength);
  let prefix = 0;
  while (prefix < maxOverlap && previous[prefix] === next[prefix]) {
    prefix += 1;
  }
  if (prevLength === nextLength && prefix === prevLength) {
    const segments = prefix > 0 ? [{ prevStart: 0, nextStart: 0, length: prefix }] : [];
    return { segments, fullyEqual: true };
  }
  let suffix = 0;
  while (
    suffix < maxOverlap - prefix &&
    previous[prevLength - 1 - suffix] === next[nextLength - 1 - suffix]
  ) {
    suffix += 1;
  }
  const segments: MessageSegment[] = [];
  if (prefix > 0) {
    segments.push({ prevStart: 0, nextStart: 0, length: prefix });
  }
  if (suffix > 0) {
    segments.push({
      prevStart: prevLength - suffix,
      nextStart: nextLength - suffix,
      length: suffix,
    });
  }
  if (segments.length === 0) {
    // A page may be prepended and appended together; anchor on the previous
    // first row to recover the overlap in the middle.
    const anchor = previous[0];
    let best: MessageSegment | null = null;
    for (let nextStart = 1; nextStart < nextLength; nextStart += 1) {
      if (anchor !== undefined && next[nextStart] === anchor) {
        let length = 1;
        while (
          length < prevLength &&
          nextStart + length < nextLength &&
          previous[length] === next[nextStart + length]
        ) {
          length += 1;
        }
        if (best === null || length > best.length) {
          best = { prevStart: 0, nextStart, length };
        }
      }
    }
    if (best !== null) {
      segments.push(best);
    }
  }
  return { segments, fullyEqual: false };
}

function getGaps(
  length: number,
  segments: readonly MessageSegment[],
  key: 'prevStart' | 'nextStart'
): MessageGap[] {
  const gaps: MessageGap[] = [];
  let cursor = 0;
  for (const segment of segments) {
    const start = segment[key];
    gaps.push({ start: cursor, end: start });
    cursor = start + segment.length;
  }
  gaps.push({ start: cursor, end: length });
  return gaps;
}

function countVisibleInRange(visible: readonly boolean[], start: number, length: number): number {
  let count = 0;
  for (let index = start; index < start + length; index += 1) {
    count += visible[index] ? 1 : 0;
  }
  return count;
}

function messageModel(
  message: StoredMessage,
  resolver: ChildSessionModelResolver | undefined
): ResolvedModel | null {
  return resolver ? resolver.resolveMessageModel(message) : resolveMessageDisplayModel(message);
}

type ModelScan = {
  endIndex: number;
  startIndexExclusive: number;
  resolver: ChildSessionModelResolver | undefined;
};
type IncrementalModelLookup = {
  segments: readonly MessageSegment[];
  resolver: ChildSessionModelResolver | undefined;
};

function findLastModelMessage(
  messages: readonly StoredMessage[],
  { endIndex, startIndexExclusive, resolver }: ModelScan
): ModelMessageMatch | undefined {
  for (let index = endIndex; index > startIndexExclusive; index -= 1) {
    const message = messages[index];
    if (message) {
      const resolved = messageModel(message, resolver);
      if (resolved !== null) {
        return { message, index, resolved };
      }
    }
  }
  return undefined;
}

function findIncrementalModelSource(
  previous: ChildSessionSheetMessageSnapshot,
  messages: readonly StoredMessage[],
  { segments, resolver }: IncrementalModelLookup
): ModelMessageMatch | undefined {
  const nextGaps = getGaps(messages.length, segments, 'nextStart');
  const scanGap = (gap: MessageGap | undefined) =>
    gap === undefined
      ? undefined
      : findLastModelMessage(messages, {
          endIndex: gap.end - 1,
          startIndexExclusive: gap.start - 1,
          resolver,
        });
  for (let segmentIndex = segments.length - 1; segmentIndex >= 0; segmentIndex -= 1) {
    const gapMatch = scanGap(nextGaps[segmentIndex + 1]);
    if (gapMatch !== undefined) {
      return gapMatch;
    }
    const segment = segments[segmentIndex];
    if (segment !== undefined && previous.modelSource !== null) {
      const prevIndex = previous.modelSourceIndex;
      if (prevIndex >= segment.prevStart && prevIndex < segment.prevStart + segment.length) {
        const resolved =
          previous.modelResolved !== undefined
            ? previous.modelResolved
            : messageModel(previous.modelSource, resolver);
        if (resolved !== null) {
          return {
            message: previous.modelSource,
            index: segment.nextStart + prevIndex - segment.prevStart,
            resolved,
          };
        }
      }
      if (prevIndex >= segment.prevStart) {
        const segmentMatch = findLastModelMessage(messages, {
          endIndex: segment.nextStart + segment.length - 1,
          startIndexExclusive: segment.nextStart - 1,
          resolver,
        });
        if (segmentMatch !== undefined) {
          return segmentMatch;
        }
      }
    }
  }
  return scanGap(nextGaps[0]);
}

function deriveVisibleAndRows(
  previous: ChildSessionSheetMessageSnapshot,
  messages: StoredMessage[],
  segments: readonly MessageSegment[]
) {
  const prevGaps = getGaps(previous.messages.length, segments, 'prevStart');
  const nextGaps = getGaps(messages.length, segments, 'nextStart');
  const visible = Array.from({ length: messages.length }, () => false);
  for (const segment of segments) {
    for (let offset = 0; offset < segment.length; offset += 1) {
      visible[segment.nextStart + offset] = previous.visible[segment.prevStart + offset] === true;
    }
  }
  const newGapRows: StoredMessage[][] = [];
  const oldGapCounts: number[] = [];
  let rowsChanged = false;
  for (let gapIndex = 0; gapIndex < nextGaps.length; gapIndex += 1) {
    const nextGap = nextGaps[gapIndex] ?? { start: 0, end: 0 };
    const prevGap = prevGaps[gapIndex] ?? { start: 0, end: 0 };
    const gapRows: StoredMessage[] = [];
    for (let index = nextGap.start; index < nextGap.end; index += 1) {
      const message = messages[index];
      const renders = messageRenders(message);
      visible[index] = renders;
      if (renders && message !== undefined) {
        gapRows.push(message);
      }
    }
    let oldCount = 0;
    let same = true;
    for (let index = prevGap.start; index < prevGap.end; index += 1) {
      if (previous.visible[index]) {
        same &&= gapRows[oldCount] === previous.messages[index];
        oldCount += 1;
      }
    }
    same = same && oldCount === gapRows.length;
    newGapRows.push(gapRows);
    oldGapCounts.push(oldCount);
    rowsChanged ||= !same;
  }
  if (!rowsChanged) {
    return { visible, rowMessages: previous.rowMessages };
  }

  const pieces: StoredMessage[][] = [newGapRows[0] ?? []];
  let cursor = 0;
  for (const [segmentIndex, segment] of segments.entries()) {
    cursor += oldGapCounts[segmentIndex] ?? 0;
    const count = countVisibleInRange(previous.visible, segment.prevStart, segment.length);
    pieces.push(previous.rowMessages.slice(cursor, cursor + count));
    cursor += count;
    pieces.push(newGapRows[segmentIndex + 1] ?? []);
  }
  return { visible, rowMessages: pieces.flat() };
}

function resolveLabelForModel(
  model: ResolvedModel,
  modelOptions: readonly SessionModelOption[],
  resolver: ChildSessionModelResolver | undefined
): string {
  return resolver
    ? resolver.resolveModelLabel(model, modelOptions)
    : friendlyModelName(model.providerID, model.modelID, modelOptions);
}

type ReuseSnapshotInput = {
  previous: ChildSessionSheetMessageSnapshot;
  messages: StoredMessage[];
  modelOptions: SessionModelOption[] | undefined;
  resolver: ChildSessionModelResolver | undefined;
};

function reuseSnapshot({
  previous,
  messages,
  modelOptions,
  resolver,
}: ReuseSnapshotInput): ChildSessionSheetMessageSnapshot {
  if (previous.modelOptions === modelOptions) {
    return previous;
  }
  const optionList = modelOptions ?? EMPTY_MODEL_OPTIONS;
  let modelResolved: ResolvedModel | null = null;
  if (previous.modelResolved !== undefined) {
    modelResolved = previous.modelResolved;
  } else if (previous.modelSource === null) {
    modelResolved = null;
  } else {
    modelResolved = messageModel(previous.modelSource, resolver);
  }
  return {
    ...previous,
    messages,
    modelOptions,
    modelResolved,
    modelLabel:
      modelResolved === null ? null : resolveLabelForModel(modelResolved, optionList, resolver),
  };
}

export function deriveChildSessionSheetMessageSnapshot(
  previous: ChildSessionSheetMessageSnapshot | null,
  input: ChildSessionSheetMessageInput,
  resolver?: ChildSessionModelResolver
): ChildSessionSheetMessageSnapshot {
  const { sessionId, messages, modelOptions } = input;
  const optionList = modelOptions ?? EMPTY_MODEL_OPTIONS;
  if (!previous || previous.sessionId !== sessionId) {
    const visible = messages.map(message => messageRenders(message));
    const rowMessages = messages.filter((_, index) => visible[index]);
    const found = findLastModelMessage(messages, {
      endIndex: messages.length - 1,
      startIndexExclusive: -1,
      resolver,
    });
    const modelSource = found?.message ?? null;
    const modelSourceIndex = found?.index ?? -1;
    const modelResolved = found?.resolved ?? null;
    const modelLabel =
      modelResolved === null ? null : resolveLabelForModel(modelResolved, optionList, resolver);
    return {
      sessionId,
      messages,
      visible,
      rowMessages,
      modelSource,
      modelSourceIndex,
      modelResolved,
      modelOptions,
      modelLabel,
    };
  }
  if (previous.messages === messages) {
    return reuseSnapshot({ previous, messages, modelOptions, resolver });
  }

  const diff = diffMessageLists(previous.messages, messages);
  // The manager's child getter allocates a fresh array on every call, so an
  // unchanged transcript reaches this function with new array identity. Reuse
  // the snapshot element-wise so its derived arrays keep their identity.
  if (diff.fullyEqual) {
    return reuseSnapshot({ previous, messages, modelOptions, resolver });
  }

  const { visible, rowMessages } = deriveVisibleAndRows(previous, messages, diff.segments);
  const found = findIncrementalModelSource(previous, messages, {
    segments: diff.segments,
    resolver,
  });
  const modelSource = found?.message ?? null;
  const modelSourceIndex = found?.index ?? -1;
  const modelResolved = found?.resolved ?? null;
  let modelLabel: string | null = null;
  if (
    previous.modelOptions === modelOptions &&
    previous.modelSource === modelSource &&
    previous.modelResolved === modelResolved
  ) {
    modelLabel = previous.modelLabel;
  } else if (modelResolved !== null) {
    modelLabel = resolveLabelForModel(modelResolved, optionList, resolver);
  }
  return {
    sessionId,
    messages,
    visible,
    rowMessages,
    modelSource,
    modelSourceIndex,
    modelResolved,
    modelOptions,
    modelLabel,
  };
}
