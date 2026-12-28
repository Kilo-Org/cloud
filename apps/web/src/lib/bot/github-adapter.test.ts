import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import crypto from 'node:crypto';
import { createGitHubAdapter } from '@chat-adapter/github';
import { getGitHubAdapter } from './github-adapter';

jest.mock(
  '@chat-adapter/github',
  () => ({
    createGitHubAdapter: jest.fn((config: unknown) => ({ name: 'github', config })),
  }),
  { virtual: true }
);

// The jest moduleNameMapper stubs this module with an always-accepting verifier; the adapter
// must be exercised against the real one.
jest.mock('@/lib/integrations/platforms/github/adapter', () =>
  jest.requireActual('../integrations/platforms/github/adapter')
);

const BODY = JSON.stringify({ action: 'opened' });

function signedRequest(secret: string): Request {
  const signature = `sha256=${crypto.createHmac('sha256', secret).update(BODY).digest('hex')}`;
  return new Request('https://example.test/api/webhooks/github', {
    method: 'POST',
    headers: { 'x-hub-signature-256': signature },
    body: BODY,
  });
}

function lastVerifier(): (request: Request, body: string) => Promise<unknown> {
  const config = jest.mocked(createGitHubAdapter).mock.lastCall?.[0];
  const verifier = config?.webhookVerifier;
  if (!verifier) throw new Error('GitHub adapter was not created with a webhook verifier');
  return async (request, body) => await verifier(request, body);
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.replaceProperty(process, 'env', {
    ...process.env,
    GITHUB_APP_ID: 'fixture-github-app-id',
    // A distinct key per test defeats the module's adapter cache.
    GITHUB_APP_PRIVATE_KEY: `fixture-key-${crypto.randomUUID()}`,
    GITHUB_APP_WEBHOOK_SECRET: 'active-secret',
    GITHUB_APP_WEBHOOK_SECRET_PREVIOUS: 'previous-secret',
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('getGitHubAdapter', () => {
  test('refuses to build an adapter without the active webhook secret', async () => {
    process.env.GITHUB_APP_WEBHOOK_SECRET = '';

    await expect(getGitHubAdapter()).rejects.toThrow('GitHub adapter credentials unavailable');
    expect(createGitHubAdapter).not.toHaveBeenCalled();
  });

  test('verifies deliveries signed with the active or previous secret', async () => {
    await getGitHubAdapter();
    const verify = lastVerifier();

    await expect(verify(signedRequest('active-secret'), BODY)).resolves.toBe(true);
    await expect(verify(signedRequest('previous-secret'), BODY)).resolves.toBe(true);
    await expect(verify(signedRequest('other-secret'), BODY)).resolves.toBe(false);
  });

  test('surfaces an unconfigured secret instead of answering a silent false', async () => {
    await getGitHubAdapter();
    const verify = lastVerifier();
    process.env.GITHUB_APP_WEBHOOK_SECRET = '';

    await expect(verify(signedRequest('previous-secret'), BODY)).rejects.toThrow(
      'GitHub standard app webhook secret is not configured'
    );
  });

  test('resolves the canonical standard bot user id for the environment', async () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
    await getGitHubAdapter();
    expect(jest.mocked(createGitHubAdapter).mock.lastCall?.[0]?.botUserId).toBe(240665456);

    (process.env as Record<string, string | undefined>).NODE_ENV = 'development';
    delete process.env.GITHUB_APP_BOT_USER_ID;
    await getGitHubAdapter();
    expect(jest.mocked(createGitHubAdapter).mock.lastCall?.[0]?.botUserId).toBe(367816113);

    process.env.GITHUB_APP_BOT_USER_ID = '555555555';
    await getGitHubAdapter();
    expect(jest.mocked(createGitHubAdapter).mock.lastCall?.[0]?.botUserId).toBe(555555555);
  });
});
