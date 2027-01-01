import type { Part, StoredMessage, ToolPart } from '@/components/cloud-agent-next/types';
import {
  isAssistantMessage,
  isCompactionPart,
  isFilePart,
  isPatchPart,
  isPartStreaming,
  isReasoningPart,
  isStepFinishPart,
  isStepStartPart,
  isSubtaskPart,
  isTextPart,
  isToolPart,
  shouldRenderReasoningPart,
} from '@/components/cloud-agent-next/types';
export { toSharedTranscriptMessages } from '@/lib/shared-session-transcript';
import {
  readBackgroundResult,
  type BackgroundResult,
} from '@kilocode/cloud-agent-sdk/background-result';
import { isSnapshotProgressPart } from '@kilocode/cloud-agent-sdk/part-utils';
import { NATIVE_PART_ID_FILE_SUFFIX } from '@kilocode/session-ingest-contracts';

export type SharedTranscriptSegment =
  | { type: 'chat'; parts: Part[] }
  | { type: 'agent-work'; parts: Part[]; summary: string };

export function groupConsecutiveAssistantMessages(messages: StoredMessage[]): StoredMessage[][] {
  const turns: StoredMessage[][] = [];
  for (const message of messages) {
    const lastTurn = turns.at(-1);
    const lastMessage = lastTurn?.at(-1);
    if (
      lastTurn &&
      lastMessage &&
      isAssistantMessage(lastMessage.info) &&
      isAssistantMessage(message.info) &&
      !lastMessage.parts.some(isCompactionPart) &&
      !message.parts.some(isCompactionPart)
    ) {
      lastTurn.push(message);
      continue;
    }
    turns.push([message]);
  }
  return turns;
}

export function readKiloV1BackgroundTaskResult(part: Part): BackgroundResult | undefined {
  if (
    !isTextPart(part) ||
    part.synthetic !== true ||
    part.metadata?.background !== true ||
    typeof part.text !== 'string'
  ) {
    return;
  }

  const header = /^<task id="(ses_[\w-]+)" state="(completed|error)">\n/.exec(part.text);
  const childID = header?.[1];
  const state = header?.[2];
  if (!header || !childID || !state) return;

  const failed = state === 'error';
  const tag = failed ? 'task_error' : 'task_result';
  const prefix = `${header[0]}<summary>Background task ${failed ? 'failed' : 'completed'}: `;
  const separator = `</summary>\n<${tag}>\n`;
  const suffix = `\n</${tag}>\n</task>`;
  if (!part.text.startsWith(prefix) || !part.text.endsWith(suffix)) return;
  const summaryEnd = part.text.indexOf(separator, prefix.length);
  if (summaryEnd === -1) return;

  return {
    kind: 'subagent',
    childID,
    agent: '',
    state,
    outcome: failed ? 'failed' : 'finished',
    description: part.text.slice(prefix.length, summaryEnd),
    output: part.text.slice(summaryEnd + separator.length, -suffix.length),
  };
}

function isHiddenSharedPart(part: Part): boolean {
  if (isSnapshotProgressPart(part)) {
    return true;
  }
  if (isStepStartPart(part) || isStepFinishPart(part) || isPatchPart(part)) {
    return true;
  }
  if (isToolPart(part) && (part.tool === 'plan_enter' || part.tool === 'plan_exit')) {
    return true;
  }
  if (isReasoningPart(part) && !shouldRenderReasoningPart(part)) {
    return true;
  }
  return false;
}

function isChatPart(part: Part): boolean {
  return isTextPart(part) || isFilePart(part);
}

/** Native v2 projects files a tool returned as `${toolPartId}_file_${index}` file parts. */
function producingToolPartId(part: Part): string | undefined {
  if (!isFilePart(part)) return undefined;
  const separator = part.id.lastIndexOf(NATIVE_PART_ID_FILE_SUFFIX);
  return separator > 0 ? part.id.slice(0, separator) : undefined;
}

function toolDurationMs(part: ToolPart): number | null {
  const { state } = part;
  if (state.status !== 'completed' && state.status !== 'error') {
    return null;
  }
  if (typeof state.time.start !== 'number' || typeof state.time.end !== 'number') {
    return null;
  }
  const duration = state.time.end - state.time.start;
  return duration > 0 ? duration : null;
}

function reasoningDurationMs(part: Part): number | null {
  if (!isReasoningPart(part)) {
    return null;
  }
  if (typeof part.time.start !== 'number' || typeof part.time.end !== 'number') {
    return null;
  }
  const duration = part.time.end - part.time.start;
  return duration > 0 ? duration : null;
}

function formatWorkedDuration(durationMs: number): string {
  const totalSeconds = Math.max(1, Math.round(durationMs / 1000));
  if (totalSeconds < 60) {
    return `Worked for ${totalSeconds}s`;
  }
  const minutes = Math.round(totalSeconds / 60);
  return minutes === 1 ? 'Worked for 1 minute' : `Worked for ${minutes} minutes`;
}

export function summarizeAgentWork(parts: Part[], working = false): string {
  let toolCount = 0;
  let failedToolCount = 0;
  let reasoningCount = 0;
  let subtaskCount = 0;
  let durationMs = 0;
  let hasDuration = false;

  for (const part of parts) {
    if (isToolPart(part)) {
      if (readBackgroundResult(part)?.kind !== 'notice') {
        toolCount++;
        if (part.state.status === 'error') failedToolCount++;
      }
      if (!working) {
        const duration = toolDurationMs(part);
        if (duration !== null) {
          durationMs += duration;
          hasDuration = true;
        }
      }
      continue;
    }
    if (isReasoningPart(part)) {
      if (shouldRenderReasoningPart(part)) reasoningCount++;
      if (!working) {
        const duration = reasoningDurationMs(part);
        if (duration !== null) {
          durationMs += duration;
          hasDuration = true;
        }
      }
      continue;
    }
    if (isSubtaskPart(part)) {
      subtaskCount++;
    }
  }

  const details: string[] = [];
  if (toolCount === 1) {
    details.push('1 tool call');
  } else if (toolCount > 1) {
    details.push(`${toolCount} tool calls`);
  }
  if (failedToolCount > 0) {
    details.push(`${failedToolCount} failed`);
  }
  if (reasoningCount > 0) {
    details.push('reasoning');
  }
  if (subtaskCount === 1) {
    details.push('1 subtask');
  } else if (subtaskCount > 1) {
    details.push(`${subtaskCount} subtasks`);
  }

  const worked = working ? 'Working' : hasDuration ? formatWorkedDuration(durationMs) : null;

  if (worked && details.length > 0) {
    return `${worked} · ${details.join(' · ')}`;
  }
  if (worked) {
    return worked;
  }
  if (details.length > 0) {
    return details.join(' · ');
  }
  return 'Agent work';
}

export function groupAssistantParts(
  parts: Part[],
  mode: 'shared' | 'live' = 'shared',
  streaming = false
): SharedTranscriptSegment[] {
  const segments: SharedTranscriptSegment[] = [];
  const toolSegmentTypes = new Map<string, SharedTranscriptSegment['type']>();

  for (const part of parts) {
    if (isHiddenSharedPart(part) && !(mode === 'live' && isSnapshotProgressPart(part))) {
      continue;
    }

    // Shell and subagent results need attention; passive notices stay in the work group.
    let standaloneTool = false;
    if (mode === 'live' && isToolPart(part)) {
      if (part.tool === 'question' || part.tool === 'task' || part.tool === 'suggest') {
        standaloneTool = true;
      } else {
        const backgroundResult = readBackgroundResult(part);
        standaloneTool = backgroundResult !== undefined && backgroundResult.kind !== 'notice';
      }
    }
    const toolId = producingToolPartId(part);
    // A tool's returned files stay beside that tool instead of ending its group.
    const type =
      (toolId === undefined ? undefined : toolSegmentTypes.get(toolId)) ??
      (isChatPart(part) || standaloneTool ? 'chat' : 'agent-work');
    if (isToolPart(part)) toolSegmentTypes.set(part.id, type);
    const last = segments.at(-1);
    if (last?.type === type) {
      last.parts.push(part);
      continue;
    }

    if (type === 'agent-work') {
      segments.push({ type, parts: [part], summary: '' });
    } else {
      segments.push({ type, parts: [part] });
    }
  }

  for (const segment of segments) {
    if (segment.type === 'agent-work') {
      const working = mode === 'live' && streaming && segment.parts.some(isPartStreaming);
      segment.summary = summarizeAgentWork(segment.parts, working);
    }
  }

  return segments;
}
