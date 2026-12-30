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

type MessageAlignment = {
  prevStart: number;
  nextStart: number;
  length: number;
};

type ModelMessageMatch = {
  message: StoredMessage;
  index: number;
  resolved: ResolvedModel;
};

type DeriveVisibleFlagsInput = {
  previous: ChildSessionSheetMessageSnapshot;
  messages: StoredMessage[];
  alignment: MessageAlignment | null;
};

type DeriveRowMessagesInput = {
  previous: ChildSessionSheetMessageSnapshot;
  messages: StoredMessage[];
  visible: boolean[];
};

function isSameSession(
  previous: ChildSessionSheetMessageSnapshot | null,
  sessionId: string
): previous is ChildSessionSheetMessageSnapshot {
  return previous?.sessionId === sessionId;
}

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

function alignMessageLists(
  previous: readonly StoredMessage[],
  next: readonly StoredMessage[]
): MessageAlignment | null {
  const maxOverlap = Math.min(previous.length, next.length);
  if (maxOverlap === 0) {
    return null;
  }
  let prefix = 0;
  while (prefix < maxOverlap && previous[prefix] === next[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < maxOverlap &&
    previous[previous.length - 1 - suffix] === next[next.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  if (prefix >= suffix && prefix > 0) {
    return { prevStart: 0, nextStart: 0, length: prefix };
  }
  if (suffix > 0) {
    return { prevStart: previous.length - suffix, nextStart: next.length - suffix, length: suffix };
  }
  // Neither end aligned, so a page could have been prepended and appended in
  // the same update. Anchor on the previous first row to recover the overlap.
  const anchor = previous[0];
  if (!anchor) {
    return null;
  }
  let best: MessageAlignment | null = null;
  for (let nextStart = 1; nextStart < next.length; nextStart += 1) {
    if (next[nextStart] === anchor) {
      let length = 0;
      while (
        length < previous.length &&
        nextStart + length < next.length &&
        previous[length] === next[nextStart + length]
      ) {
        length += 1;
      }
      if (length > 0 && (best === null || length > best.length)) {
        best = { prevStart: 0, nextStart, length };
      }
    }
  }
  return best;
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
  alignment: MessageAlignment | null;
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
  { alignment, resolver }: IncrementalModelLookup
): ModelMessageMatch | undefined {
  if (!alignment) {
    return findLastModelMessage(messages, {
      endIndex: messages.length - 1,
      startIndexExclusive: -1,
      resolver,
    });
  }
  const { prevStart, nextStart, length } = alignment;
  const tail = findLastModelMessage(messages, {
    endIndex: messages.length - 1,
    startIndexExclusive: nextStart + length - 1,
    resolver,
  });
  if (tail !== undefined) {
    return tail;
  }
  const overlapPrevEnd = prevStart + length;
  if (
    previous.modelSource !== null &&
    previous.modelSourceIndex >= prevStart &&
    previous.modelSourceIndex < overlapPrevEnd &&
    previous.modelResolved
  ) {
    return {
      message: previous.modelSource,
      index: previous.modelSourceIndex + (nextStart - prevStart),
      resolved: previous.modelResolved,
    };
  }
  // When the previous transcript had no model-bearing row, every overlapping
  // row is known to lack one too; only a newly prepended prefix needs a scan.
  const scanEnd = previous.modelSource === null ? nextStart - 1 : nextStart + length - 1;
  return findLastModelMessage(messages, {
    endIndex: scanEnd,
    startIndexExclusive: -1,
    resolver,
  });
}

function deriveVisibleFlags({ previous, messages, alignment }: DeriveVisibleFlagsInput): boolean[] {
  if (previous.messages === messages) {
    return previous.visible;
  }
  const visible = Array.from({ length: messages.length }, () => false);
  for (let index = 0; index < messages.length; index += 1) {
    const alignedPrevIndex =
      alignment && index >= alignment.nextStart && index < alignment.nextStart + alignment.length
        ? alignment.prevStart + (index - alignment.nextStart)
        : -1;
    visible[index] =
      alignedPrevIndex >= 0
        ? (previous.visible[alignedPrevIndex] ?? messageRenders(messages[index]))
        : messageRenders(messages[index]);
  }
  return visible;
}

function deriveRowMessages({
  previous,
  messages,
  visible,
}: DeriveRowMessagesInput): StoredMessage[] {
  if (previous.messages === messages) {
    return previous.rowMessages;
  }
  const previousRows = previous.rowMessages;
  let matches = true;
  let previousCursor = 0;
  for (let index = 0; index < messages.length; index += 1) {
    if (visible[index]) {
      if (previousRows[previousCursor] !== messages[index]) {
        matches = false;
        break;
      }
      previousCursor += 1;
    }
  }
  if (matches && previousCursor === previousRows.length) {
    return previousRows;
  }
  return messages.filter((_, index) => visible[index]);
}

export function deriveChildSessionSheetMessageSnapshot(
  previous: ChildSessionSheetMessageSnapshot | null,
  input: ChildSessionSheetMessageInput,
  resolver?: ChildSessionModelResolver
): ChildSessionSheetMessageSnapshot {
  const { sessionId, messages, modelOptions } = input;
  const optionList = modelOptions ?? EMPTY_MODEL_OPTIONS;
  if (!isSameSession(previous, sessionId)) {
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
    let modelLabel: string | null = null;
    if (modelResolved !== null) {
      modelLabel = resolver
        ? resolver.resolveModelLabel(modelResolved, optionList)
        : friendlyModelName(modelResolved.providerID, modelResolved.modelID, optionList);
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

  // The manager's child getter allocates a fresh array on every call, so an
  // unchanged transcript reaches this function with new array identity. Reuse
  // the snapshot element-wise so both the snapshot and its derived arrays keep
  // their identity across unrelated renders.
  if (
    previous.modelOptions === modelOptions &&
    areStoredMessageListsEqual(previous.messages, messages)
  ) {
    return previous;
  }

  const alignment =
    previous.messages === messages ? null : alignMessageLists(previous.messages, messages);
  const visible = deriveVisibleFlags({ previous, messages, alignment });
  const rowMessages = deriveRowMessages({ previous, messages, visible });

  let modelSource: StoredMessage | null = null;
  let modelSourceIndex = -1;
  let modelResolved: ResolvedModel | null = null;
  if (previous.messages === messages) {
    modelSource = previous.modelSource;
    modelSourceIndex = previous.modelSourceIndex;
    modelResolved = previous.modelResolved ?? null;
  } else {
    const found = findIncrementalModelSource(previous, messages, { alignment, resolver });
    modelSource = found?.message ?? null;
    modelSourceIndex = found?.index ?? -1;
    modelResolved = found?.resolved ?? null;
  }

  let modelLabel: string | null = null;
  if (
    previous.modelOptions === modelOptions &&
    previous.modelSource === modelSource &&
    previous.modelResolved === modelResolved
  ) {
    modelLabel = previous.modelLabel;
  } else if (modelResolved === null) {
    modelLabel = null;
  } else {
    modelLabel = resolver
      ? resolver.resolveModelLabel(modelResolved, optionList)
      : friendlyModelName(modelResolved.providerID, modelResolved.modelID, optionList);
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
