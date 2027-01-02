import { type StoredMessage } from '@kilocode/cloud-agent-sdk';
import {
  type ChildSessionCallbackPayload,
  parseChildSessionCallbackPrompt as parseSharedChildSessionCallbackPrompt,
} from '@kilocode/app-shared/cloud-agent';

import { hasNonWhitespaceText, humanTextParts } from './part-types';

export type ChildSessionCallback = ChildSessionCallbackPayload;
export type ChildSessionCallbackStatus = ChildSessionCallback['status'];

/**
 * Returns the first string that draws visible characters. A provider or server
 * can leave an empty or whitespace-only field beside a populated fallback, so
 * callers select copy presentability the same way the transcript does.
 */
export function firstNonWhitespaceText(
  ...values: readonly (string | undefined)[]
): string | undefined {
  return values.find(value => value !== undefined && hasNonWhitespaceText(value));
}

/**
 * Reads a child-session completion callback prompt. Ordinary user text,
 * malformed JSON, unknown top-level keys, and unsupported versions return null
 * so the transcript keeps rendering them as normal user messages.
 */
export function parseChildSessionCallbackPrompt(text: string): ChildSessionCallback | null {
  return parseSharedChildSessionCallbackPrompt(text);
}

/**
 * Selects the callback's human-facing copy: the child's result when present,
 * otherwise its error, otherwise the structured failure message. The wrapper
 * and JSON payload are transport framing, never clipboard content.
 */
export function childSessionCallbackCopyText(payload: ChildSessionCallback): string | undefined {
  return firstNonWhitespaceText(payload.result, payload.errorMessage, payload.failure?.message);
}

/**
 * Reads a stored user message as a child-session callback using the same text
 * join the transcript renders, so copy paths can apply the callback's selected
 * copy instead of the machine-generated wrapper and JSON.
 */
export function parseChildSessionCallbackMessage(
  message: Pick<StoredMessage, 'info' | 'parts'>
): ChildSessionCallback | null {
  if (message.info.role !== 'user') {
    return null;
  }
  const text = humanTextParts(message.parts)
    .map(part => part.text)
    .join('\n\n');
  return parseChildSessionCallbackPrompt(text);
}
