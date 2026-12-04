import { describe, expect, test } from '@jest/globals';
import { chatGptReminderCase, chatGptReminderWindow } from './chatgpt-reminder';

describe('chatGptReminderCase', () => {
  const base = { signsInWithChatGpt: false, hasOpenAiApiKey: false } as const;

  test('shows nothing once the subscription is connected', () => {
    expect(
      chatGptReminderCase({
        status: 'connected',
        signsInWithChatGpt: true,
        hasOpenAiApiKey: true,
      })
    ).toBeNull();
  });

  test('asks for a reconnect when the connection errored, ahead of other cases', () => {
    expect(
      chatGptReminderCase({
        status: 'error',
        signsInWithChatGpt: true,
        hasOpenAiApiKey: true,
      })
    ).toBe('reconnect');
  });

  test('flags a ChatGPT sign-in without a connected subscription', () => {
    expect(
      chatGptReminderCase({
        status: 'disconnected',
        signsInWithChatGpt: true,
        hasOpenAiApiKey: true,
      })
    ).toBe('subscription_disconnected');
  });

  test('nudges an OpenAI API key user toward ChatGPT', () => {
    expect(
      chatGptReminderCase({
        ...base,
        status: 'disconnected',
        hasOpenAiApiKey: true,
      })
    ).toBe('api_key');
  });

  test('shows nothing without any ChatGPT or OpenAI signal', () => {
    expect(chatGptReminderCase({ ...base, status: 'disconnected' })).toBeNull();
  });
});

describe('chatGptReminderWindow', () => {
  test('stays the same within a 14-day window and advances at its boundary', () => {
    const start = new Date(14 * 24 * 60 * 60 * 1000 * 1500);
    const lastMoment = new Date(start.getTime() + 14 * 24 * 60 * 60 * 1000 - 1);
    expect(chatGptReminderWindow(start)).toBe(1500);
    expect(chatGptReminderWindow(lastMoment)).toBe(1500);
    expect(chatGptReminderWindow(new Date(lastMoment.getTime() + 1))).toBe(1501);
  });
});
