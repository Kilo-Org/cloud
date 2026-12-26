import { classifyToolActivity, type Part, type ToolActivityKey } from '@kilocode/cloud-agent-sdk';

import { i18n } from '@/i18n';

import { type BlockingInteraction } from './agent-interaction-policy';
import { isSnapshotProgressPart } from './part-types';

const toolActivityCopyKeys = {
  exploring: 'agentChat.computeStatus.exploring',
  'searching-codebase': 'agentChat.computeStatus.searchingCodebase',
  'making-edits': 'agentChat.computeStatus.makingEdits',
  'running-commands': 'agentChat.computeStatus.runningCommands',
  'searching-web': 'agentChat.computeStatus.searchingWeb',
  'planning-next-steps': 'agentChat.computeStatus.planningNextSteps',
  'delegating-work': 'agentChat.computeStatus.delegatingWork',
  'asking-question': 'agentChat.computeStatus.askingQuestion',
  'loading-skill': 'agentChat.toolCard.toolSkill',
  'considering-next-steps': 'agentChat.computeStatus.consideringNextSteps',
} as const satisfies Record<ToolActivityKey, string>;

/** Matches CLI PROGRESS_INITIALIZING typography (U+2026 ellipsis). */
export const SNAPSHOT_PROGRESS_STATUS = 'Initializing snapshot…';

export function computeStatus(part: Part): string {
  if (part.type === 'tool') {
    return i18n.t(toolActivityCopyKeys[classifyToolActivity(part.tool)]);
  }
  if (part.type === 'reasoning') {
    return i18n.t('agentChat.partDetail.thinking');
  }
  if (part.type === 'text') {
    if (isSnapshotProgressPart(part)) {
      return i18n.t('agentChat.computeStatus.initializingSnapshot');
    }
    return i18n.t('agentChat.computeStatus.writingResponse');
  }
  return i18n.t('agentChat.computeStatus.consideringNextSteps');
}

/**
 * opencode pre-creates an empty `text` part for the response block before any
 * token arrives, and its id sorts after the reasoning part (a stream looks
 * like `[step-start, reasoning, text(0)]`). Reading the raw last part would
 * therefore label the whole reasoning stream "Writing response", and the
 * spinner would never read "Thinking". Skip empty text placeholders and
 * describe the last part that actually carries activity.
 */
export function lastActivePart(parts: readonly Part[]): Part | undefined {
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const part = parts[i];
    if (part !== undefined && !(part.type === 'text' && part.text === '')) {
      return part;
    }
  }
  return undefined;
}

/** Spinner label for an assistant message's parts. */
export function computeMessageStatus(parts: readonly Part[]): string {
  const part = lastActivePart(parts);
  return part ? computeStatus(part) : i18n.t('agentChat.computeStatus.consideringNextSteps');
}

/**
 * Spinner label while the transcript asks the reader to answer before the agent
 * can continue. The pending ask owns the label: the last active part is the tool
 * call the ask blocks, so its activity label ("Running commands") would claim
 * work that has not started.
 */
export function computeBlockingAskStatus(ask: Exclude<BlockingInteraction, 'none'>): string {
  return i18n.t(
    ask === 'permission'
      ? 'agentChat.computeStatus.waitingForPermission'
      : 'agentChat.computeStatus.askingQuestion'
  );
}
