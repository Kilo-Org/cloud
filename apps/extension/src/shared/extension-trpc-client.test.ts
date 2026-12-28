/* eslint-disable @typescript-eslint/no-unsafe-type-assertion, vitest/prefer-describe-function-title, jest/no-hooks -- vitest mock calls destructuring requires typed casts; prefer-describe-function-title conflicts with jest/valid-title; hooks used for standard test setup */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { AccountCredential } from './account-credential';
import { createExtensionTrpcClient } from './extension-trpc-client';

const mockFetch = vi.fn();

vi.stubGlobal('fetch', mockFetch);

const FAKE_BASE_URL = 'https://api.example.com';
const FAKE_SESSION_ID = 'test-session-id';
const PROMPT_PAYLOAD = {
  cloudAgentSessionId: FAKE_SESSION_ID,
  messageId: 'msg_123456789abc123456789ABCDE',
  payload: { mode: 'plan' as const, model: 'test-model', prompt: 'hello', type: 'prompt' as const },
};
const PROMPT_FIRST = {
  cloudAgentSessionId: FAKE_SESSION_ID,
  messageId: 'msg_123456789abc123456789ABC01',
  payload: { mode: 'plan' as const, model: 'test-model', prompt: 'first', type: 'prompt' as const },
};
const PROMPT_SECOND = {
  cloudAgentSessionId: FAKE_SESSION_ID,
  messageId: 'msg_123456789abc123456789ABC02',
  payload: {
    mode: 'plan' as const,
    model: 'test-model',
    prompt: 'second',
    type: 'prompt' as const,
  },
};

const credentialWith = (
  tokenFor: AccountCredential['tokenFor']
): AccountCredential & { tokenFor: ReturnType<typeof vi.fn> } => ({
  apiBaseUrl: 'https://api.example.com',
  identity: 'test-account',
  tokenFor: vi.fn(tokenFor),
});

/**
 * Builds a realistic tRPC JSON response for an unbatched call and causes the
 * next fetch invocation to resolve with it.
 */
const respondWithTRPCResult = (payload: unknown): void => {
  mockFetch.mockResolvedValueOnce(
    Response.json(
      {
        result: { data: payload },
      },
      {
        headers: {
          'content-type': 'application/json',
        },
        status: 200,
      }
    )
  );
};

describe('createExtensionTrpcClient', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends one unbatched request to .../api/trpc/<procedure>', async () => {
    respondWithTRPCResult({ ok: true });

    const client = createExtensionTrpcClient({
      apiBaseUrl: FAKE_BASE_URL,
      credential: credentialWith(() => Promise.resolve('my-token')),
    });

    await client['cloudAgentNext']['sendMessage'].mutate(PROMPT_PAYLOAD);

    const [url] = mockFetch.mock.calls[0] as [string];
    expect(url).toBe(`${FAKE_BASE_URL}/api/trpc/cloudAgentNext.sendMessage`);
  });

  it('trims trailing slash from apiBaseUrl', async () => {
    respondWithTRPCResult({ ok: true });

    const client = createExtensionTrpcClient({
      apiBaseUrl: `${FAKE_BASE_URL}/`,
      credential: credentialWith(() => Promise.resolve('my-token')),
    });

    await client['cloudAgentNext']['sendMessage'].mutate(PROMPT_PAYLOAD);

    const [url] = mockFetch.mock.calls[0] as [string];
    expect(url).toBe(`${FAKE_BASE_URL}/api/trpc/cloudAgentNext.sendMessage`);
  });

  it('sends the write scope token for a Cloud Agent mutation', async () => {
    respondWithTRPCResult({ ok: true });
    const credential = credentialWith(() => Promise.resolve('my-bearer-token'));

    const client = createExtensionTrpcClient({ apiBaseUrl: FAKE_BASE_URL, credential });

    await client['cloudAgentNext']['sendMessage'].mutate(PROMPT_PAYLOAD);

    expect(credential.tokenFor).toHaveBeenCalledWith(
      'kilo-api:cloud-agent.sessions.write',
      'cloudAgentNext.sendMessage'
    );
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers['Authorization']).toBe('Bearer my-bearer-token');
  });

  it('sends the read scope token for a Cloud Agent query', async () => {
    respondWithTRPCResult({ sessions: [] });
    const credential = credentialWith(() => Promise.resolve('read-token'));

    const client = createExtensionTrpcClient({ apiBaseUrl: FAKE_BASE_URL, credential });

    await client['activeSessions']['list'].query({});

    expect(credential.tokenFor).toHaveBeenCalledWith(
      'kilo-api:cloud-agent.sessions.read',
      'activeSessions.list'
    );
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer read-token');
  });

  it('sends the preference scopes for their own procedures', async () => {
    respondWithTRPCResult({ favorites: [], lastSelected: null });
    respondWithTRPCResult({ success: true });
    const credential = credentialWith(scope => Promise.resolve(`${scope}-token`));

    const client = createExtensionTrpcClient({ apiBaseUrl: FAKE_BASE_URL, credential });

    await client['modelPreferences']['get'].query({});
    await client['modelPreferences']['addFavorite'].mutate({ model: 'kilo/model' });

    expect(credential.tokenFor.mock.calls).toStrictEqual([
      ['kilo-api:model-preferences.read', 'modelPreferences.get'],
      ['kilo-api:model-preferences.write', 'modelPreferences.addFavorite'],
    ]);
  });

  it('asks for a token per request so a rotated token is used', async () => {
    respondWithTRPCResult({ ok: true });
    respondWithTRPCResult({ ok: true });

    let callCount = 0;
    const credential = credentialWith(() => {
      callCount += 1;
      return Promise.resolve(`token-${callCount}`);
    });

    const client = createExtensionTrpcClient({ apiBaseUrl: FAKE_BASE_URL, credential });

    await client['cloudAgentNext']['sendMessage'].mutate(PROMPT_FIRST);
    await client['cloudAgentNext']['sendMessage'].mutate(PROMPT_SECOND);

    expect(credential.tokenFor).toHaveBeenCalledTimes(2);

    const [, init1] = mockFetch.mock.calls[0] as [string, RequestInit];
    const headers1 = init1.headers as Record<string, string>;
    expect(headers1['Authorization']).toBe('Bearer token-1');

    const [, init2] = mockFetch.mock.calls[1] as [string, RequestInit];
    const headers2 = init2.headers as Record<string, string>;
    expect(headers2['Authorization']).toBe('Bearer token-2');
  });
});
