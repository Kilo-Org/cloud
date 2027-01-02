import { type Part, type UserMessage } from '@kilocode/cloud-agent-sdk';
import { describe, expect, it, vi } from 'vitest';

import { getMessageDetailsContent } from './message-details-content';
import {
  assistantInfo,
  storedMessage,
  textPart,
  userInfo,
} from './message-details-sheet.test-helpers';
import {
  RUNTIME_CONTINUATION_PROMPTS,
  type RuntimeContinuationReason,
} from './runtime-continuation';

const setStringAsync = vi.fn();
const notificationAsync = vi.fn();
const toastSuccess = vi.fn();
const toastError = vi.fn();
const showActionSheetWithOptions = vi.fn();

vi.mock('expo-clipboard', () => ({
  setStringAsync: (...args: unknown[]) => setStringAsync(...args),
}));
vi.mock('expo-haptics', () => ({
  notificationAsync: (...args: unknown[]) => notificationAsync(...args),
  NotificationFeedbackType: { Success: 'success' },
}));
vi.mock('sonner-native', () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccess(...args),
    error: (...args: unknown[]) => toastError(...args),
  },
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  ActionSheetIOS: {
    showActionSheetWithOptions: (...args: unknown[]) => showActionSheetWithOptions(...args),
  },
}));

const PROMPT_REASONS: readonly RuntimeContinuationReason[] = [
  'interrupted',
  'restarted',
  'output-limit',
];

function syntheticTextPart(text: string): Part {
  const part = textPart(text);
  return part.type === 'text' ? { ...part, synthetic: true } : part;
}

function userMessageWithPart(
  part: Part,
  overrides: Partial<UserMessage> = {}
): ReturnType<typeof storedMessage> {
  return storedMessage(userInfo(overrides), [part]);
}

function toolPartWithCountingInput(serializations: { count: number }): Part {
  return {
    id: 'p-tool',
    sessionID: 'ses-1',
    messageID: 'msg-1',
    type: 'tool',
    callID: 'call-1',
    tool: 'bash',
    state: {
      status: 'completed',
      input: {
        command: 'echo hi',
        toJSON() {
          serializations.count += 1;
          return { command: 'echo hi' };
        },
      },
      output: 'hi',
      title: 'bash',
      metadata: {},
      time: { start: 1, end: 2 },
    },
  };
}

describe('getMessageDetailsContent deferred selectable text', () => {
  it('defers tool serialization until selectable text is read and caches it', () => {
    const serializations = { count: 0 };
    const message = storedMessage(assistantInfo(), [toolPartWithCountingInput(serializations)]);

    const content = getMessageDetailsContent(message, []);

    expect(content.canSelectText).toBe(true);
    expect(serializations.count).toBe(0);

    const firstRead = content.copyableText;
    expect(firstRead).toContain('echo hi');
    expect(serializations.count).toBe(1);

    expect(content.copyableText).toBe(firstRead);
    expect(serializations.count).toBe(1);
  });
});

describe('getMessageDetailsContent runtime continuations', () => {
  it.each(PROMPT_REASONS)('hides the %s synthetic prompt from copy and selection', reason => {
    const message = userMessageWithPart(syntheticTextPart(RUNTIME_CONTINUATION_PROMPTS[reason]));
    const content = getMessageDetailsContent(message, []);
    expect(content.copyableText).toBeNull();
    expect(content.copyText).toBeNull();
    expect(content.canSelectText).toBe(false);
  });

  it('keeps only the failure copy detail for a failed runtime continuation', () => {
    const message = userMessageWithPart(
      syntheticTextPart(RUNTIME_CONTINUATION_PROMPTS.interrupted)
    );
    const content = getMessageDetailsContent(message, [], {
      status: 'failed',
      error: 'Unauthorized: Unauthorized',
      reason: 'exhausted',
    });
    expect(content.copyableText).toBeNull();
    expect(content.canSelectText).toBe(false);
    expect(content.copyText).toBe('Unauthorized: Unauthorized');
  });

  it('keeps a typed prompt copyable and selectable', () => {
    const prompt = RUNTIME_CONTINUATION_PROMPTS.interrupted;
    const message = userMessageWithPart(textPart(prompt));
    const content = getMessageDetailsContent(message, []);
    expect(content.copyableText).toBe(prompt);
    expect(content.copyText).toBe(prompt);
    expect(content.canSelectText).toBe(true);
  });

  it('keeps an unconfirmed optimistic row copyable and selectable', () => {
    const prompt = RUNTIME_CONTINUATION_PROMPTS.interrupted;
    const message = userMessageWithPart(syntheticTextPart(prompt), { synthetic: true });
    const content = getMessageDetailsContent(message, []);
    expect(content.copyableText).toBe(prompt);
    expect(content.copyText).toBe(prompt);
    expect(content.canSelectText).toBe(true);
  });

  it('keeps a queued row copyable and selectable', () => {
    const prompt = RUNTIME_CONTINUATION_PROMPTS.restarted;
    const message = userMessageWithPart(syntheticTextPart(prompt));
    const content = getMessageDetailsContent(message, [], { status: 'queued' });
    expect(content.copyableText).toBe(prompt);
    expect(content.copyText).toBe(prompt);
    expect(content.canSelectText).toBe(true);
  });
});
