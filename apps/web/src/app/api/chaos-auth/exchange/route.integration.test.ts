import { NextRequest } from 'next/server';
import { eq } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { chaos_auth_codes } from '@kilocode/db/schema';
import {
  getUserFromSessionForCredentialIssuance,
  userOrRedirect,
} from '@kilocode/web-shared/lib/user/server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { getUserAuthProviders, readAccountMailboxProofQuarantine } from '@/lib/user';
import { chaosAuthCaller } from '@/lib/chaos-auth/chaos-auth-caller';
import {
  chaosAuthS256Challenge,
  createChaosAuthCode,
  hashChaosAuthCode,
} from '@/lib/chaos-auth/chaos-auth-code';
import { GET as chaosAuthGet } from '@/app/chaos-auth/route';
import { POST } from './route';

jest.mock('@/lib/chaos-auth/chaos-auth-caller', () => ({
  chaosAuthCaller: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuance: jest.fn(),
  userOrRedirect: jest.fn(),
}));

jest.mock('@/lib/user', () => ({
  getUserAuthProviders: jest.fn(),
  readAccountMailboxProofQuarantine: jest.fn(),
}));

const mockedChaosAuthCaller = jest.mocked(chaosAuthCaller);
const mockedGetUser = jest.mocked(getUserFromSessionForCredentialIssuance);
const mockedUserOrRedirect = jest.mocked(userOrRedirect);
const mockedGetUserAuthProviders = jest.mocked(getUserAuthProviders);
const mockedReadAccountMailboxProofQuarantine = jest.mocked(readAccountMailboxProofQuarantine);

const AUDIENCE = 'kilo-chaos';
const STATE = 'S'.repeat(43);
const VERIFIER = 'v'.repeat(43);
const CALLBACK_ORIGIN = 'http://localhost:3100';
const ENV_KEYS = [
  'CHAOS_AUTH_CALLBACK_ORIGIN',
  'VERCEL',
  'VERCEL_ENV',
  'VERCEL_TARGET_ENV',
] as const;
const ORIGINAL_ENV = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));

function exchangeBody(code: string, verifier = VERIFIER, audience = AUDIENCE) {
  return {
    audience,
    code,
    code_verifier: verifier,
  };
}

async function postExchange(body: unknown) {
  return POST(
    new NextRequest('http://localhost:3000/api/chaos-auth/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer synthetic' },
      body: JSON.stringify(body),
    })
  );
}

async function mintCode(
  userId: string,
  options: { audience?: string; state?: string; verifier?: string } = {}
) {
  return createChaosAuthCode({
    userId,
    audience: options.audience ?? AUDIENCE,
    state: options.state ?? STATE,
    codeChallenge: chaosAuthS256Challenge(options.verifier ?? VERIFIER),
  });
}

describe('chaos auth routes integration', () => {
  beforeEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
    process.env.CHAOS_AUTH_CALLBACK_ORIGIN = CALLBACK_ORIGIN;
    jest.clearAllMocks();
    mockedChaosAuthCaller.mockResolvedValue({ auth: 'sts', caller: 'kilo-chaos' });
    mockedGetUserAuthProviders.mockResolvedValue([]);
    mockedReadAccountMailboxProofQuarantine.mockResolvedValue({
      quarantined: false,
      handoffReceipts: [],
    });
  });

  afterAll(() => {
    for (const key of ENV_KEYS) {
      const value = ORIGINAL_ENV[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test('GET /chaos-auth form posts a real one-use code that the exchange redeems once', async () => {
    const user = await insertTestUser();
    mockedGetUser.mockResolvedValue({
      user: { id: user.id },
      browserSessionFamily: 'uts',
    } as never);
    mockedUserOrRedirect.mockResolvedValue(user as never);

    const getResponse = await chaosAuthGet(
      new NextRequest(
        `http://localhost:3000/chaos-auth?${new URLSearchParams({
          audience: AUDIENCE,
          state: STATE,
          code_challenge: chaosAuthS256Challenge(VERIFIER),
        }).toString()}`
      )
    );
    expect(getResponse.status).toBe(200);
    const html = await getResponse.text();
    const action = /<form[^>]*action="([^"]+)"/.exec(html)?.[1] ?? '';
    const code = /name="code"[^>]*value="([^"]+)"/.exec(html)?.[1] ?? '';
    const state = /name="state"[^>]*value="([^"]+)"/.exec(html)?.[1] ?? '';
    expect(action).toBe(`${CALLBACK_ORIGIN}/api/auth/kilo/callback`);
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(state).toBe(STATE);

    const first = await postExchange(exchangeBody(code));
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ user: { id: user.id } });

    const replay = await postExchange(exchangeBody(code));
    expect(replay.status).toBe(400);
    expect(await replay.json()).toEqual({ error: 'invalid_code' });
    expect(
      await db
        .select()
        .from(chaos_auth_codes)
        .where(eq(chaos_auth_codes.code_hash, hashChaosAuthCode(code)))
    ).toEqual([]);
  });

  test('does not consume the code on a verifier mismatch and redeems it with the matching verifier', async () => {
    const user = await insertTestUser();
    const code = await mintCode(user.id);

    const mismatch = await postExchange(exchangeBody(code, 'w'.repeat(43)));
    expect(mismatch.status).toBe(400);
    expect(await mismatch.json()).toEqual({ error: 'invalid_code' });

    const matched = await postExchange(exchangeBody(code));
    expect(matched.status).toBe(200);
    expect(await matched.json()).toEqual({ user: { id: user.id } });
  });

  test('refuses a code minted for a different audience', async () => {
    const user = await insertTestUser();
    const code = await mintCode(user.id, { audience: 'kilo-other' });

    const response = await postExchange(exchangeBody(code));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_code' });
  });

  test('refuses an expired code', async () => {
    const user = await insertTestUser();
    const code = await mintCode(user.id);
    const now = Date.now();
    await db
      .update(chaos_auth_codes)
      .set({
        created_at: new Date(now - 120_000).toISOString(),
        expires_at: new Date(now - 60_000).toISOString(),
      })
      .where(eq(chaos_auth_codes.code_hash, hashChaosAuthCode(code)));

    const response = await postExchange(exchangeBody(code));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_code' });
  });

  test('redeems a code once when two exchanges run concurrently', async () => {
    const user = await insertTestUser();
    const code = await mintCode(user.id);

    const responses = await Promise.all([
      postExchange(exchangeBody(code)),
      postExchange(exchangeBody(code)),
    ]);

    expect(responses.map(response => response.status).sort()).toEqual([200, 400]);
    const statuses = responses.map(response => response.status);
    const rejected = responses[statuses.indexOf(400)];
    expect(rejected && (await rejected.json())).toEqual({ error: 'invalid_code' });
    const accepted = responses[statuses.indexOf(200)];
    expect(accepted && (await accepted.json())).toEqual({ user: { id: user.id } });
  });

  test('rechecks account policy after the code is minted', async () => {
    const blocked = await insertTestUser({
      blocked_reason: 'abuse',
      blocked_at: new Date().toISOString(),
    });
    const code = await mintCode(blocked.id);

    const response = await postExchange(exchangeBody(code));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'account_unavailable' });
  });
});
