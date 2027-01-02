import {
  isSnapshotProgressPart,
  type Part,
  type TextPart,
  type ToolPart,
} from '@kilocode/cloud-agent-sdk';
import { readToolDetailMarker } from '@kilocode/cloud-agent-sdk/tool-part-detail';

import { i18n } from '@/i18n';

import { humanTextParts, isReasoningPart, isTextPart, isToolPart } from './part-types';
import { toolPartInput } from './tool-part-input';

type CopyableMessage = {
  parts: readonly Part[];
};

function formatToolInput(input: Readonly<Record<string, unknown>>): string {
  const keys = Object.keys(input);
  if (keys.length === 0) {
    return '';
  }
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return i18n.t('agentChat.collectCopyableText.unserializableInput');
  }
}

/** True when a bounded preview shortened the input or output copied below. */
function hasTruncatedCopyPayload(part: ToolPart): boolean {
  const marker = readToolDetailMarker(part);
  return (
    marker?.omitted.some(
      path =>
        path === 'input' ||
        path.startsWith('input.') ||
        path === 'output' ||
        path.startsWith('output.') ||
        path === 'content' ||
        path.startsWith('content.')
    ) ?? false
  );
}

function collectToolPartText(part: ToolPart): string {
  const payload: string[] = [];
  const inputText = formatToolInput(toolPartInput(part));
  if (inputText) {
    payload.push(inputText);
  }
  if (part.state.status === 'completed' && part.state.output) {
    payload.push(part.state.output);
  }
  if (part.state.status === 'error' && part.state.error) {
    payload.push(i18n.t('agentChat.collectCopyableText.errorPrefix', { error: part.state.error }));
  }
  if (hasTruncatedCopyPayload(part)) {
    payload.push(i18n.t('common.contentTruncated'));
  }
  // No payload yet (pending/running without output): nothing worth copying.
  if (payload.length === 0) {
    return '';
  }
  return [part.tool, ...payload].join('\n');
}

/**
 * The message's own prose. The Copy message action reads only these parts:
 * the thinking block the transcript shows above a reply and the tool calls it
 * shows between its paragraphs are transcript chrome, not message text, so
 * they never reach the clipboard ahead of or around the reply. Synthetic
 * server context is chrome too and is dropped when a human text part exists.
 */
export function messageTextParts(parts: readonly Part[]): TextPart[] {
  return humanTextParts(parts);
}

/** The single per-part eligibility rule shared by collection and visibility. */
function isCopyablePart(part: Part): boolean {
  if (isTextPart(part)) {
    return !isSnapshotProgressPart(part) && part.text.length > 0;
  }
  if (isReasoningPart(part)) {
    return part.text.length > 0;
  }
  if (isToolPart(part)) {
    return (
      Object.keys(toolPartInput(part)).length > 0 ||
      (part.state.status === 'completed' && Boolean(part.state.output)) ||
      (part.state.status === 'error' && Boolean(part.state.error)) ||
      hasTruncatedCopyPayload(part)
    );
  }
  return false;
}

function copyablePartText(part: Part): string {
  if (isTextPart(part)) {
    return part.text;
  }
  if (isReasoningPart(part)) {
    return part.text;
  }
  return isToolPart(part) ? collectToolPartText(part) : '';
}

/**
 * Collects every copyable part kind of a message: text prose, reasoning text,
 * and tool invocations with their input/output. The Copy message paths read it
 * over `messageTextParts`, so what they put on the clipboard is the message
 * text alone.
 */
export function collectCopyableText(message: CopyableMessage): string {
  return message.parts
    .filter(part => isCopyablePart(part))
    .map(part => copyablePartText(part))
    .join('\n\n');
}

/**
 * Whether `collectCopyableText` would return any text, without building it.
 *
 * The message bubble only needs the boolean to decide whether the copy action
 * is available. Calling `collectCopyableText(...).length > 0` joins every part
 * — including a streaming reasoning/text part that can hold hundreds of
 * kilobytes — on every streamed publish. This short-circuits on the first
 * part with copyable content instead of allocating the joined string.
 */
export function hasCopyableText(message: CopyableMessage): boolean {
  return message.parts.some(isCopyablePart);
}
