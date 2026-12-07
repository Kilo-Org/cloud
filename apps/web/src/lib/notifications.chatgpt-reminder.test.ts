import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { captureException } from '@sentry/nextjs';
import { eq } from 'drizzle-orm';
import { byok_api_keys, kilocode_users, user_auth_provider, type User } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { isFeatureFlagEnabled } from '@kilocode/web-shared/lib/posthog-feature-flags';
import { getOpenAiChatGptConnection } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';
import type { OpenAiChatGptConnection } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/types';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { testByokEnvelope } from '@kilocode/web-shared/tests/helpers/byok-kms.helper';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { generateChatGptReminderNotification } from './notifications';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/posthog-feature-flags', () => ({
  isFeatureFlagEnabled: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store', () => ({
  getOpenAiChatGptConnection: jest.fn(),
}));

const flagEnabled = jest.mocked(isFeatureFlagEnabled);
const getConnection = jest.mocked(getOpenAiChatGptConnection);

const NOW = new Date('2026-12-03T12:00:00Z');
const WINDOW = Math.floor(NOW.getTime() / (24 * 60 * 60 * 1000) / 14);

function connection(status: OpenAiChatGptConnection['status']): OpenAiChatGptConnection {
  return {
    access_token: 'access',
    refresh_token: 'refresh',
    expires_at: 1_800_000_000,
    scope: 'openid profile email offline_access',
    token_type: 'Bearer',
    issuer: 'https://auth.openai.com',
    client_id: 'client-id',
    subject: 'subject-1',
    email: 'user@example.com',
    connected_at: '2026-11-01T00:00:00.000Z',
    status,
  };
}

describe('ChatGPT reminder notification', () => {
  let user: User;

  async function signInWithChatGpt() {
    await db.insert(user_auth_provider).values({
      kilo_user_id: user.id,
      provider: 'openai',
      provider_account_id: `openai-${user.id}`,
      email: user.google_user_email,
      avatar_url: '',
      hosted_domain: null,
    });
  }

  async function addOpenAiKey() {
    await db.insert(byok_api_keys).values({
      kilo_user_id: user.id,
      provider_id: 'openai',
      encrypted_api_key_envelope: testByokEnvelope('sk-test'),
      created_by: user.id,
    });
  }

  beforeEach(async () => {
    jest.resetAllMocks();
    flagEnabled.mockResolvedValue(true);
    getConnection.mockResolvedValue(null);
    user = await insertTestUser();
  });

  afterEach(async () => {
    await db.delete(byok_api_keys).where(eq(byok_api_keys.kilo_user_id, user.id));
    await db.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, user.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
  });

  test('reminds a ChatGPT sign-in to connect the subscription, linking to the BYOK page', async () => {
    await signInWithChatGpt();
    expect(await generateChatGptReminderNotification(user, null, NOW)).toEqual([
      {
        id: `chatgpt-reminder-subscription_disconnected-${WINDOW}`,
        title: "Your ChatGPT subscription isn't connected",
        message: expect.any(String),
        action: { actionText: 'Connect subscription', actionURL: `${APP_URL}/byok` },
        showIn: ['extension', 'cli'],
      },
    ]);
  });

  test('nudges an OpenAI API key user', async () => {
    await addOpenAiKey();
    const [n] = await generateChatGptReminderNotification(user, null, NOW);
    expect(n?.id).toBe(`chatgpt-reminder-api_key-${WINDOW}`);
  });

  test('asks for a reconnect when the connection errored', async () => {
    await signInWithChatGpt();
    getConnection.mockResolvedValue(connection('error'));
    const [n] = await generateChatGptReminderNotification(user, null, NOW);
    expect(n?.id).toBe(`chatgpt-reminder-reconnect-${WINDOW}`);
  });

  test('shows nothing once connected, or without any ChatGPT or OpenAI signal', async () => {
    expect(await generateChatGptReminderNotification(user, null, NOW)).toEqual([]);
    await signInWithChatGpt();
    getConnection.mockResolvedValue(connection('connected'));
    expect(await generateChatGptReminderNotification(user, null, NOW)).toEqual([]);
  });

  test('shows nothing when the flag is off', async () => {
    await signInWithChatGpt();
    flagEnabled.mockResolvedValue(false);
    expect(await generateChatGptReminderNotification(user, null, NOW)).toEqual([]);
    expect(getConnection).not.toHaveBeenCalled();
  });

  test('shows nothing for an organization request, without any lookup', async () => {
    await signInWithChatGpt();
    expect(await generateChatGptReminderNotification(user, 'org-1', NOW)).toEqual([]);
    expect(flagEnabled).not.toHaveBeenCalled();
    expect(getConnection).not.toHaveBeenCalled();
  });

  test('rotates the id when the two-week window rolls over', async () => {
    await signInWithChatGpt();
    const later = new Date(NOW.getTime() + 14 * 24 * 60 * 60 * 1000);
    const [first] = await generateChatGptReminderNotification(user, null, NOW);
    const [second] = await generateChatGptReminderNotification(user, null, later);
    expect(second?.id).toBe(`chatgpt-reminder-subscription_disconnected-${WINDOW + 1}`);
    expect(second?.id).not.toBe(first?.id);
  });

  test('a failed lookup yields no reminder instead of failing', async () => {
    await signInWithChatGpt();
    const error = new Error('db down');
    getConnection.mockRejectedValue(error);
    expect(await generateChatGptReminderNotification(user, null, NOW)).toEqual([]);
    expect(captureException).toHaveBeenCalledWith(error, {
      tags: { source: 'chatgpt_reminder_notification' },
    });
  });
});
