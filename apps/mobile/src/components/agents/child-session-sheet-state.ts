import {
  type ChildSessionHydrationState,
  type KiloSessionId,
  type StoredMessage,
} from '@kilocode/cloud-agent-sdk';

import { type SessionModelOption } from '@/lib/hooks/use-session-model-options';

import { resolveMessageDisplayModel } from './message-model-label';
import { partRendersContent } from './message-visibility';
import { friendlyModelName } from './session-model-display';

type ChildSessionSheetState = 'loading' | 'empty' | 'error' | 'content';

type ChildSessionModelSource = {
  message: StoredMessage;
  providerID: string;
  modelID: string;
  index: number;
};

export type ChildSessionTranscriptDerivation = {
  rowMessages: StoredMessage[];
  modelLabel: string | null;
};

export type ChildSessionTranscriptCache = {
  update: (
    sessionId: string,
    messages: StoredMessage[],
    modelOptions: SessionModelOption[]
  ) => ChildSessionTranscriptDerivation;
};

/** Element-wise reference equality for transcripts of immutable message rows. */
export function sameStoredMessages(
  previous: readonly StoredMessage[],
  next: readonly StoredMessage[]
): boolean {
  if (previous === next) {
    return true;
  }
  if (previous.length !== next.length) {
    return false;
  }
  for (let index = 0; index < next.length; index += 1) {
    if (previous[index] !== next[index]) {
      return false;
    }
  }
  return true;
}

function findModelSourceInRange(
  messages: readonly StoredMessage[],
  start: number,
  end: number
): ChildSessionModelSource | null {
  for (let index = end - 1; index >= start; index -= 1) {
    const message = messages[index];
    const resolved = message ? resolveMessageDisplayModel(message) : null;
    if (message && resolved) {
      return {
        message,
        providerID: resolved.providerID,
        modelID: resolved.modelID,
        index,
      };
    }
  }
  return null;
}

function resolveModelLabel(
  source: ChildSessionModelSource | null,
  modelOptions: SessionModelOption[]
): string | null {
  if (!source) {
    return null;
  }
  return friendlyModelName(source.providerID, source.modelID, modelOptions);
}

/**
 * Per-instance derivation of the sheet's visible rows and model label.
 *
 * A streaming publish hands the sheet a fresh transcript array whose unchanged
 * rows keep their object identity. The cache diffs by reference, re-evaluates
 * `partRendersContent` only for the changed slice, reuses the previous visible
 * row objects, keeps the `rowMessages` array identity whenever the visible rows
 * did not change, and resolves the model label from the changed slice plus the
 * previous source instead of rescanning the transcript. The state is scoped to
 * one cache instance (one mounted sheet) and reset on session switch.
 */
export function createChildSessionTranscriptCache(): ChildSessionTranscriptCache {
  let sessionId: string | null = null;
  let previousMessages: StoredMessage[] = [];
  let previousRowMessages: StoredMessage[] = [];
  // `visibleCounts[i]` is how many of `previousMessages[0..i)` have content.
  let visibleCounts: number[] = [0];
  let modelSource: ChildSessionModelSource | null = null;
  let modelOptionsRef: SessionModelOption[] | null = null;
  let modelLabel: string | null = null;

  return {
    update(nextSessionId, messages, modelOptions) {
      if (sessionId !== nextSessionId) {
        sessionId = nextSessionId;
        previousMessages = [];
        previousRowMessages = [];
        visibleCounts = [0];
        modelSource = null;
        modelOptionsRef = null;
        modelLabel = null;
      }

      const optionsChanged = modelOptionsRef !== modelOptions;
      modelOptionsRef = modelOptions;

      const previous = previousMessages;
      const previousLength = previous.length;
      const nextLength = messages.length;
      let suffix = 0;
      const maxSuffix = Math.min(previousLength, nextLength);
      while (
        suffix < maxSuffix &&
        previous[previousLength - 1 - suffix] === messages[nextLength - 1 - suffix]
      ) {
        suffix += 1;
      }

      if (suffix === previousLength && previousLength === nextLength) {
        if (optionsChanged) {
          modelLabel = resolveModelLabel(modelSource, modelOptions);
        }
        return { rowMessages: previousRowMessages, modelLabel };
      }

      let prefix = 0;
      const maxPrefix = Math.min(previousLength - suffix, nextLength - suffix);
      while (prefix < maxPrefix && previous[prefix] === messages[prefix]) {
        prefix += 1;
      }

      const oldSuffixStart = previousLength - suffix;
      const newMiddleEnd = nextLength - suffix;
      const prefixCount = visibleCounts[prefix] ?? 0;
      const suffixCountStart = visibleCounts[oldSuffixStart] ?? 0;
      const oldMiddleVisible = previousRowMessages.slice(prefixCount, suffixCountStart);
      const reuseCounts = nextLength === previousLength;
      let suffixDeltas: number[] | null = null;
      if (reuseCounts && suffix > 0) {
        suffixDeltas = Array.from({ length: suffix }, () => 0);
        for (let offset = 0; offset < suffix; offset += 1) {
          const oldIndex = oldSuffixStart + offset;
          suffixDeltas[offset] =
            (visibleCounts[oldIndex + 1] ?? 0) - (visibleCounts[oldIndex] ?? 0);
        }
      }

      const middleRows: StoredMessage[] = [];
      const middleVisibility: boolean[] = [];
      for (let index = prefix; index < newMiddleEnd; index += 1) {
        const message = messages[index];
        const visible = message ? message.parts.some(partRendersContent) : false;
        middleVisibility.push(visible);
        if (visible && message) {
          middleRows.push(message);
        }
      }

      const visibleUnchanged =
        oldMiddleVisible.length === middleRows.length &&
        oldMiddleVisible.every((message, index) => message === middleRows[index]);
      if (!visibleUnchanged) {
        previousRowMessages = [
          ...previousRowMessages.slice(0, prefixCount),
          ...middleRows,
          ...previousRowMessages.slice(suffixCountStart),
        ];
      }

      const nextVisibleCounts = reuseCounts
        ? visibleCounts
        : Array.from({ length: nextLength + 1 }, () => 0);
      if (!reuseCounts) {
        for (let index = 0; index <= prefix; index += 1) {
          nextVisibleCounts[index] = visibleCounts[index] ?? 0;
        }
      }
      let count = prefixCount;
      for (let index = prefix; index < newMiddleEnd; index += 1) {
        if (middleVisibility[index - prefix]) {
          count += 1;
        }
        nextVisibleCounts[index + 1] = count;
      }
      for (let offset = 0; offset < suffix; offset += 1) {
        const newIndex = newMiddleEnd + offset;
        const delta = suffixDeltas
          ? (suffixDeltas[offset] ?? 0)
          : (visibleCounts[oldSuffixStart + offset + 1] ?? 0) -
            (visibleCounts[oldSuffixStart + offset] ?? 0);
        count += delta;
        nextVisibleCounts[newIndex + 1] = count;
      }
      visibleCounts = nextVisibleCounts;

      const previousSource = modelSource;
      let nextSource: ChildSessionModelSource | null = null;
      if (previousSource && previousSource.index >= oldSuffixStart && suffix > 0) {
        const shift = nextLength - previousLength;
        nextSource = {
          message: previousSource.message,
          providerID: previousSource.providerID,
          modelID: previousSource.modelID,
          index: previousSource.index + shift,
        };
      } else {
        nextSource =
          findModelSourceInRange(messages, prefix, newMiddleEnd) ??
          (previousSource && previousSource.index < prefix
            ? previousSource
            : findModelSourceInRange(messages, 0, prefix));
      }
      const sourceChanged =
        previousSource?.message !== nextSource?.message ||
        previousSource?.providerID !== nextSource?.providerID ||
        previousSource?.modelID !== nextSource?.modelID;
      modelSource = nextSource;
      if (optionsChanged || sourceChanged) {
        modelLabel = resolveModelLabel(nextSource, modelOptions);
      }

      previousMessages = messages;
      return { rowMessages: previousRowMessages, modelLabel };
    },
  };
}

export type ChildSessionSheetIdentity = {
  sessionId: KiloSessionId;
  title: string;
};

/**
 * Controls when the native Modal is mounted and when it is visible. Keeping
 * the sheet mounted after close lets `visible` transition from true → false
 * so the native pageSheet dismissal animation runs.
 */
export type ChildSessionSheetMountState = {
  sheet: ChildSessionSheetIdentity | null;
  visible: boolean;
};

export function getChildSessionSheetState(
  hydrationState: ChildSessionHydrationState,
  messageCount: number,
  sessionError?: string | null
): ChildSessionSheetState {
  if (messageCount > 0) {
    return 'content';
  }
  if (hydrationState.status === 'error') {
    return 'error';
  }
  if (sessionError) {
    return 'error';
  }
  if (hydrationState.status === 'ready') {
    return 'empty';
  }
  return 'loading';
}

export function openChildSessionSheet(
  _current: ChildSessionSheetMountState,
  next: ChildSessionSheetIdentity
): ChildSessionSheetMountState {
  return { sheet: next, visible: true };
}

export function closeChildSessionSheet(
  current: ChildSessionSheetMountState
): ChildSessionSheetMountState {
  return { sheet: current.sheet, visible: false };
}

/**
 * Release the sheet identity after the native dismiss animation finishes.
 * Callers are responsible for scheduling this from the close callback.
 * A visible sheet is never released: if a reopen landed before the scheduled
 * release runs, the reopen wins and the release is a no-op.
 */
export function releaseChildSessionSheet(
  current: ChildSessionSheetMountState
): ChildSessionSheetMountState {
  if (!current.sheet || current.visible) {
    return current;
  }
  return { sheet: null, visible: false };
}
