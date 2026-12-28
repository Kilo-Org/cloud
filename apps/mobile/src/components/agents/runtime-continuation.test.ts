import { type Part, type StoredMessage, type TextPart } from '@kilocode/cloud-agent-sdk';
import { describe, expect, it } from 'vitest';

import { assistantMessage, userMessage } from './message-bubble-test-utils';
import {
  parseRuntimeContinuation,
  parseRuntimeContinuationMessage,
  RUNTIME_CONTINUATION_PROMPTS,
  type RuntimeContinuationReason,
} from './runtime-continuation';

function textPart(
  text: string,
  flags: Partial<Pick<TextPart, 'synthetic' | 'ignored'>> = {}
): Part {
  return {
    id: 'part-1',
    sessionID: 'ses-1',
    messageID: 'msg-1',
    type: 'text',
    text,
    ...flags,
  };
}

describe('parseRuntimeContinuation', () => {
  it.each(Object.keys(RUNTIME_CONTINUATION_PROMPTS) as RuntimeContinuationReason[])(
    'recognizes the synthetic %s prompt',
    reason => {
      const text = RUNTIME_CONTINUATION_PROMPTS[reason];
      expect(parseRuntimeContinuation([textPart(text, { synthetic: true })])).toEqual({
        reason,
        text,
      });
    }
  );

  it('matches a synthetic prompt with surrounding whitespace', () => {
    const text = RUNTIME_CONTINUATION_PROMPTS.interrupted;
    expect(parseRuntimeContinuation([textPart(`\n${text}  `, { synthetic: true })])).toEqual({
      reason: 'interrupted',
      text,
    });
  });

  it('ignores an ignored text part beside the prompt', () => {
    const text = RUNTIME_CONTINUATION_PROMPTS.interrupted;
    expect(
      parseRuntimeContinuation([
        textPart('routing context', { synthetic: true, ignored: true }),
        textPart(text, { synthetic: true }),
      ])
    ).toEqual({ reason: 'interrupted', text });
  });

  it('keeps identical typed user text as a user message', () => {
    expect(
      parseRuntimeContinuation([textPart(RUNTIME_CONTINUATION_PROMPTS.interrupted)])
    ).toBeNull();
  });

  it('rejects a prompt with a second visible text part', () => {
    expect(
      parseRuntimeContinuation([
        textPart(RUNTIME_CONTINUATION_PROMPTS.interrupted, { synthetic: true }),
        textPart('extra', { synthetic: true }),
      ])
    ).toBeNull();
  });

  it('rejects a prompt with an attachment', () => {
    expect(
      parseRuntimeContinuation([
        textPart(RUNTIME_CONTINUATION_PROMPTS.interrupted, { synthetic: true }),
        {
          id: 'part-2',
          sessionID: 'ses-1',
          messageID: 'msg-1',
          type: 'file',
          mime: 'image/png',
          url: 'data:image/png;base64,',
        },
      ])
    ).toBeNull();
  });

  it('rejects unknown or partial prompt text', () => {
    expect(
      parseRuntimeContinuation([textPart('Continue from where you left off.', { synthetic: true })])
    ).toBeNull();
    expect(
      parseRuntimeContinuation([
        textPart(`${RUNTIME_CONTINUATION_PROMPTS.interrupted} And add tests.`, { synthetic: true }),
      ])
    ).toBeNull();
  });

  it('rejects empty parts', () => {
    expect(parseRuntimeContinuation([])).toBeNull();
  });
});

describe('parseRuntimeContinuationMessage', () => {
  const prompt = RUNTIME_CONTINUATION_PROMPTS.interrupted;

  function continuationMessage(): StoredMessage {
    const message = userMessage('m-continuation');
    message.parts = [textPart(prompt, { synthetic: true })];
    return message;
  }

  it('reads a confirmed user row carrying the synthetic prompt', () => {
    expect(parseRuntimeContinuationMessage(continuationMessage())).toEqual({
      reason: 'interrupted',
      text: prompt,
    });
  });

  it('returns null for non-user roles', () => {
    const message = assistantMessage('m-continuation-assistant');
    message.parts = [textPart(prompt, { synthetic: true })];
    expect(parseRuntimeContinuationMessage(message)).toBeNull();
  });

  it('returns null for client-synthesized unconfirmed rows', () => {
    const message = continuationMessage();
    const info = message.info;
    if (info.role !== 'user') {
      throw new Error('expected a user message');
    }
    message.info = { ...info, synthetic: true };
    expect(parseRuntimeContinuationMessage(message)).toBeNull();
  });

  it('returns null for queued rows', () => {
    expect(parseRuntimeContinuationMessage(continuationMessage(), { status: 'queued' })).toBeNull();
  });
});
