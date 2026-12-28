import type { ChildSessionHydrationState } from '@kilocode/cloud-agent-sdk';
import type { SessionStatus } from '@kilocode/cloud-agent-sdk/schemas';
import type { Part, StoredMessage, ToolPart } from './types';
import { isMessageStreaming, isToolPart } from './types';

export function isBackgroundChildTask(taskToolPart?: ToolPart): boolean {
  const state = taskToolPart?.state;
  return (
    state?.status === 'completed' &&
    ((isRecord(state.metadata) && state.metadata['status'] === 'running') ||
      (isRecord(state.input) && state.input['background'] === true))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function getChildSessionTaskStatus({
  taskToolPart,
  childMessages,
  sessionStatus,
  childError,
  hydrationState,
}: {
  taskToolPart?: ToolPart;
  childMessages: StoredMessage[];
  sessionStatus?: SessionStatus;
  childError?: string | null;
  hydrationState?: ChildSessionHydrationState;
}): ToolPart['state']['status'] | 'unavailable' | undefined {
  const taskStatus = taskToolPart?.state.status;
  if (taskStatus === 'pending' || taskStatus === 'error') return taskStatus;
  if (
    sessionStatus?.type === 'busy' ||
    sessionStatus?.type === 'retry' ||
    sessionStatus?.type === 'question' ||
    sessionStatus?.type === 'permission'
  )
    return 'running';

  const latestMessage = childMessages.at(-1);
  if (childError || (latestMessage?.info.role === 'assistant' && latestMessage.info.error))
    return 'error';
  if (taskStatus === 'running') return taskStatus;
  if (sessionStatus?.type === 'idle' || sessionStatus?.type === 'scheduled') return 'completed';
  if (latestMessage) {
    if (
      latestMessage.info.role === 'user' ||
      isMessageStreaming(latestMessage) ||
      latestMessage.info.finish === 'tool-calls'
    )
      return 'running';
    return 'completed';
  }

  // A completed background tool acknowledges dispatch, not child completion.
  if (isBackgroundChildTask(taskToolPart) && hydrationState)
    return hydrationState.status === 'idle' || hydrationState.status === 'loading'
      ? 'running'
      : 'unavailable';
  return taskStatus;
}

export type ToolPartCountSnapshot = {
  length: number;
  prefixParts: readonly (readonly Part[])[];
  tailParts: readonly Part[];
  prefixCount: number;
  tailCount: number;
  total: number;
};

const EMPTY_PARTS: readonly Part[] = [];
const EMPTY_TOOL_PART_COUNT_SNAPSHOT: ToolPartCountSnapshot = {
  length: 0,
  prefixParts: [],
  tailParts: EMPTY_PARTS,
  prefixCount: 0,
  tailCount: 0,
  total: 0,
};

function countToolParts(parts: readonly Part[]): number {
  let count = 0;
  for (let i = 0; i < parts.length; i++) {
    if (isToolPart(parts[i])) count++;
  }
  return count;
}

function createFullToolPartCountSnapshot(childMessages: StoredMessage[]): ToolPartCountSnapshot {
  const length = childMessages.length;
  if (length === 0) return EMPTY_TOOL_PART_COUNT_SNAPSHOT;
  const prefixParts = new Array<readonly Part[]>(length - 1);
  let prefixCount = 0;
  for (let i = 0; i < length - 1; i++) {
    const parts = childMessages[i].parts;
    prefixParts[i] = parts;
    prefixCount += countToolParts(parts);
  }
  const tailParts = childMessages[length - 1].parts;
  const tailCount = countToolParts(tailParts);
  return { length, prefixParts, tailParts, prefixCount, tailCount, total: prefixCount + tailCount };
}

export function updateToolPartCountSnapshot(
  previous: ToolPartCountSnapshot | null,
  childMessages: StoredMessage[]
): ToolPartCountSnapshot {
  const length = childMessages.length;
  if (length === 0) return EMPTY_TOOL_PART_COUNT_SNAPSHOT;
  if (!previous) return createFullToolPartCountSnapshot(childMessages);

  if (length === previous.length) {
    let prefixMatches = true;
    for (let i = 0; i < length - 1; i++) {
      if (childMessages[i].parts !== previous.prefixParts[i]) {
        prefixMatches = false;
        break;
      }
    }
    if (prefixMatches) {
      const tailParts = childMessages[length - 1].parts;
      if (tailParts === previous.tailParts) return previous;
      const tailCount = countToolParts(tailParts);
      return {
        length,
        prefixParts: previous.prefixParts,
        tailParts,
        prefixCount: previous.prefixCount,
        tailCount,
        total: previous.prefixCount + tailCount,
      };
    }
  } else if (length > previous.length) {
    let prefixMatches = true;
    for (let i = 0; i < previous.length - 1; i++) {
      if (childMessages[i].parts !== previous.prefixParts[i]) {
        prefixMatches = false;
        break;
      }
    }
    if (prefixMatches && previous.length > 0) {
      prefixMatches = childMessages[previous.length - 1].parts === previous.tailParts;
    }
    if (prefixMatches) {
      const prefixParts =
        previous.length > 0 ? previous.prefixParts.concat([previous.tailParts]) : [];
      let prefixCount = previous.total;
      let tailParts: readonly Part[] = EMPTY_PARTS;
      let tailCount = 0;
      for (let i = previous.length; i < length; i++) {
        const parts = childMessages[i].parts;
        const count = countToolParts(parts);
        if (i === length - 1) {
          tailParts = parts;
          tailCount = count;
        } else {
          prefixParts.push(parts);
          prefixCount += count;
        }
      }
      return {
        length,
        prefixParts,
        tailParts,
        prefixCount,
        tailCount,
        total: prefixCount + tailCount,
      };
    }
  }

  return createFullToolPartCountSnapshot(childMessages);
}
