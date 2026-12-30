import {
  type AssistantMessage,
  type MessageDeliveryState,
  type Part,
  type StoredMessage,
  type TextPart,
  type UserMessage,
} from '@kilocode/cloud-agent-sdk';
import { describe, expect, it } from 'vitest';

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

function userInfo(overrides: Partial<UserMessage> = {}): UserMessage {
  return {
    id: 'msg-1',
    sessionID: 'ses-1',
    role: 'user',
    time: { created: 1 },
    agent: 'build',
    model: { providerID: 'openrouter', modelID: 'anthropic/claude-sonnet-4' },
    ...overrides,
  };
}

function assistantInfo(): AssistantMessage {
  return {
    id: 'msg-1',
    sessionID: 'ses-1',
    role: 'assistant',
    time: { created: 1 },
    parentID: 'm0',
    modelID: 'anthropic/claude-sonnet-4',
    providerID: 'kilo',
    mode: 'code',
    agent: 'build',
    path: { cwd: '/', root: '/' },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  };
}

function userMessage(parts: Part[], overrides: Partial<UserMessage> = {}): StoredMessage {
  return { info: userInfo(overrides), parts };
}

function assistantMessage(parts: Part[]): StoredMessage {
  return { info: assistantInfo(), parts };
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
  const prompt = RUNTIME_CONTINUATION_PROMPTS.restarted;

  it('recognizes a confirmed synthetic continuation on a user message', () => {
    const message = userMessage([textPart(prompt, { synthetic: true })]);
    expect(parseRuntimeContinuationMessage(message)).toEqual({
      reason: 'restarted',
      text: prompt,
    });
  });

  it('returns null for non-user messages', () => {
    expect(
      parseRuntimeContinuationMessage(assistantMessage([textPart(prompt, { synthetic: true })]))
    ).toBeNull();
  });

  it('returns null for unconfirmed optimistic rows', () => {
    const message = userMessage([textPart(prompt, { synthetic: true })], { synthetic: true });
    expect(parseRuntimeContinuationMessage(message)).toBeNull();
  });

  it('returns null for queued rows', () => {
    const message = userMessage([textPart(prompt, { synthetic: true })]);
    const deliveryState: MessageDeliveryState = { status: 'queued' };
    expect(parseRuntimeContinuationMessage(message, deliveryState)).toBeNull();
    expect(parseRuntimeContinuationMessage(message)).not.toBeNull();
  });

  it('returns null for typed prompts and messages with extra visible parts', () => {
    expect(parseRuntimeContinuationMessage(userMessage([textPart(prompt)]))).toBeNull();
    expect(
      parseRuntimeContinuationMessage(
        userMessage([
          textPart(prompt, { synthetic: true }),
          textPart('And add tests.', { synthetic: true }),
        ])
      )
    ).toBeNull();
  });
});
