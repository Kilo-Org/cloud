import { describe, expect, test } from '@jest/globals';
import { chatGptReminderCase, isChatGptReminderPath } from './chatgpt-reminder';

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

describe('isChatGptReminderPath', () => {
  test('excludes the BYOK page and organization pages', () => {
    expect(isChatGptReminderPath('/byok')).toBe(false);
    expect(isChatGptReminderPath('/organizations/abc/usage')).toBe(false);
    expect(isChatGptReminderPath('/profile')).toBe(true);
  });
});
