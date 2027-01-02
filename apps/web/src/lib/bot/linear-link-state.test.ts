import { describe, expect, test } from '@jest/globals';
import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import {
  attachLinearBotLinkCookie,
  clearLinearBotLinkCookie,
  consumeLinearBotLinkState,
  createLinearBotLinkState,
  LINEAR_BOT_LINK_COOKIE,
  LINEAR_BOT_LINK_COOKIE_PATH,
  rememberLinearBotLinkState,
  verifyLinearBotLinkCookie,
  verifyLinearBotLinkState,
} from './linear-link-state';
import {
  startUpstashRestTestServer,
  type UpstashRestTestServer,
} from '@/tests/helpers/upstash-rest-server.helper';

const USER_ID = 'kilo-user-1';
const PLATFORM_INTEGRATION_ID = 'pi_linear_1';
const ORGANIZATION_ID = 'org-linear-123';

function signPayload(payload: object): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto
    .createHmac('sha256', getEnvVariable('NEXTAUTH_SECRET'))
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

describe('linear bot-link state', () => {
  test('round trips a payload', async () => {
    const state = await createLinearBotLinkState({
      userId: USER_ID,
      platformIntegrationId: PLATFORM_INTEGRATION_ID,
      organizationId: ORGANIZATION_ID,
    });
    expect(await verifyLinearBotLinkState(state)).toEqual({
      userId: USER_ID,
      platformIntegrationId: PLATFORM_INTEGRATION_ID,
      organizationId: ORGANIZATION_ID,
      callbackPath: '/linear/link',
    });
  });

  test('returns null for null state', async () => {
    expect(await verifyLinearBotLinkState(null)).toBeNull();
  });

  test('returns null for malformed state', async () => {
    expect(await verifyLinearBotLinkState('garbage')).toBeNull();
  });

  test('returns null when the signature is tampered with', async () => {
    const state = await createLinearBotLinkState({
      userId: USER_ID,
      platformIntegrationId: PLATFORM_INTEGRATION_ID,
      organizationId: ORGANIZATION_ID,
    });
    const dotIndex = state.indexOf('.');
    expect(
      await verifyLinearBotLinkState(
        `${state.slice(0, dotIndex)}.${'A'.repeat(state.length - dotIndex - 1)}`
      )
    ).toBeNull();
  });

  test('returns null when the kind discriminator is missing', async () => {
    // A correctly-signed payload that does not declare kind: 'linear-bot-link'
    // must be rejected. This guards against confusing install-flow states with
    // bot-link states.
    const stateWithoutKind = signPayload({
      userId: USER_ID,
      platformIntegrationId: PLATFORM_INTEGRATION_ID,
      organizationId: ORGANIZATION_ID,
      callbackPath: '/linear/link',
      iat: Math.floor(Date.now() / 1000),
      nonce: 'nonce',
    });
    expect(await verifyLinearBotLinkState(stateWithoutKind)).toBeNull();
  });

  test('returns null when the kind discriminator is wrong', async () => {
    const stateWithWrongKind = signPayload({
      kind: 'github-bot-link',
      userId: USER_ID,
      platformIntegrationId: PLATFORM_INTEGRATION_ID,
      organizationId: ORGANIZATION_ID,
      callbackPath: '/linear/link',
      iat: Math.floor(Date.now() / 1000),
      nonce: 'nonce',
    });
    expect(await verifyLinearBotLinkState(stateWithWrongKind)).toBeNull();
  });

  test('returns null for expired states', async () => {
    const realNow = Date.now;
    try {
      Date.now = () => 1_000_000_000_000;
      const state = await createLinearBotLinkState({
        userId: USER_ID,
        platformIntegrationId: PLATFORM_INTEGRATION_ID,
        organizationId: ORGANIZATION_ID,
      });
      Date.now = () => 1_000_000_000_000 + 11 * 60 * 1000;
      expect(await verifyLinearBotLinkState(state)).toBeNull();
    } finally {
      Date.now = realNow;
    }
  });

  test('returns null when callbackPath is not a path', async () => {
    const state = signPayload({
      kind: 'linear-bot-link',
      userId: USER_ID,
      platformIntegrationId: PLATFORM_INTEGRATION_ID,
      organizationId: ORGANIZATION_ID,
      callbackPath: 'https://evil.example.com',
      iat: Math.floor(Date.now() / 1000),
      nonce: 'nonce',
    });
    expect(await verifyLinearBotLinkState(state)).toBeNull();
  });
});

describe('linear bot-link state persistence (real @upstash/redis)', () => {
  let redisServer: UpstashRestTestServer;
  const record = {
    userId: USER_ID,
    platformIntegrationId: PLATFORM_INTEGRATION_ID,
    organizationId: ORGANIZATION_ID,
  };

  beforeAll(async () => {
    redisServer = await startUpstashRestTestServer();
  });

  beforeEach(() => {
    redisServer.store.clear();
  });

  afterAll(async () => {
    await redisServer.close();
  });

  test('records state under a hashed key and consumes it exactly once', async () => {
    const state = 'signed.linear-state-once';

    await rememberLinearBotLinkState(state, record);

    const key = `linear-bot-link-state:${crypto.createHash('sha256').update(state).digest('hex')}`;
    expect(redisServer.store.get(key)).toEqual({
      value: JSON.stringify(record),
      ex: 600,
    });

    await expect(consumeLinearBotLinkState(state, record)).resolves.toBe(true);
    await expect(consumeLinearBotLinkState(state, record)).resolves.toBe(false);
  });

  test('rejects missing entries and mismatched record fields after consuming', async () => {
    const state = 'signed.linear-state-mismatch';
    await expect(consumeLinearBotLinkState(state, record)).resolves.toBe(false);

    await rememberLinearBotLinkState(state, record);
    await expect(
      consumeLinearBotLinkState(state, { ...record, userId: 'other-user' })
    ).resolves.toBe(false);
    await expect(consumeLinearBotLinkState(state, record)).resolves.toBe(false);

    await rememberLinearBotLinkState(state, record);
    await expect(
      consumeLinearBotLinkState(state, { ...record, platformIntegrationId: 'other-integration' })
    ).resolves.toBe(false);
    await expect(consumeLinearBotLinkState(state, record)).resolves.toBe(false);

    await rememberLinearBotLinkState(state, record);
    await expect(
      consumeLinearBotLinkState(state, { ...record, organizationId: 'other-org' })
    ).resolves.toBe(false);
    await expect(consumeLinearBotLinkState(state, record)).resolves.toBe(false);
  });

  test.each([
    ['malformed JSON', '{not-json'],
    ['wrong field type', JSON.stringify({ ...record, userId: 123 })],
    ['unexpected extra fields', JSON.stringify({ ...record, extra: true })],
  ])('rejects stored state with %s', async (label, raw) => {
    const state = `signed.linear-state-bad-${label}`;
    const key = `linear-bot-link-state:${crypto.createHash('sha256').update(state).digest('hex')}`;
    redisServer.store.set(key, { value: raw, ex: 600 });

    await expect(consumeLinearBotLinkState(state, record)).resolves.toBe(false);
  });
});

describe('linear bot-link browser binding cookie', () => {
  function cookieValueFromResponse(response: NextResponse): string {
    const setCookie = response.headers.get('set-cookie');
    expect(setCookie).toBeTruthy();
    const [nameValue] = (setCookie ?? '').split(';');
    const [name, value] = (nameValue ?? '').split('=');
    expect(name).toBe(LINEAR_BOT_LINK_COOKIE);
    return value ?? '';
  }

  function requestWithCookie(value: string): NextRequest {
    return new NextRequest('https://example.test/api/integrations/linear/callback', {
      headers: { cookie: `${LINEAR_BOT_LINK_COOKIE}=${value}` },
    });
  }

  test('attaches an HttpOnly SameSite=Lax cookie scoped to the callback', async () => {
    const state = 'signed.linear-cookie-state';
    const response = NextResponse.next();

    await attachLinearBotLinkCookie(response, { userId: USER_ID, state });

    const setCookie = response.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain(`Path=${LINEAR_BOT_LINK_COOKIE_PATH}`);
    expect(setCookie).toContain('Max-Age=600');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Secure');
  });

  test('accepts only the exact state and user bound to the cookie', async () => {
    const state = 'signed.linear-cookie-state';
    const response = NextResponse.next();
    await attachLinearBotLinkCookie(response, { userId: USER_ID, state });
    const request = requestWithCookie(cookieValueFromResponse(response));

    await expect(verifyLinearBotLinkCookie(request, { userId: USER_ID, state })).resolves.toBe(
      true
    );
    await expect(
      verifyLinearBotLinkCookie(request, { userId: USER_ID, state: 'different-state' })
    ).resolves.toBe(false);
    await expect(
      verifyLinearBotLinkCookie(request, { userId: 'different-user', state })
    ).resolves.toBe(false);
  });

  test('rejects a missing cookie and a cookie minted for another purpose', async () => {
    const state = 'signed.linear-cookie-state';
    const noCookie = new NextRequest('https://example.test/api/integrations/linear/callback');
    await expect(verifyLinearBotLinkCookie(noCookie, { userId: USER_ID, state })).resolves.toBe(
      false
    );

    const forged = await createLinearBotLinkState(record());
    const request = requestWithCookie(forged);
    await expect(verifyLinearBotLinkCookie(request, { userId: USER_ID, state })).resolves.toBe(
      false
    );
  });

  test('rejects an expired cookie', async () => {
    const realNow = Date.now;
    try {
      Date.now = () => 1_000_000_000_000;
      const state = 'signed.linear-cookie-expired';
      const response = NextResponse.next();
      await attachLinearBotLinkCookie(response, { userId: USER_ID, state });
      const request = requestWithCookie(cookieValueFromResponse(response));

      Date.now = () => 1_000_000_000_000 + 11 * 60 * 1000;
      await expect(verifyLinearBotLinkCookie(request, { userId: USER_ID, state })).resolves.toBe(
        false
      );
    } finally {
      Date.now = realNow;
    }
  });

  test('clears the cookie with the same path and attributes', () => {
    const response = new Response(null, { status: 200 });

    clearLinearBotLinkCookie(response);

    const setCookie = response.headers.get('set-cookie') ?? '';
    expect(setCookie).toBe(
      `${LINEAR_BOT_LINK_COOKIE}=; Path=${LINEAR_BOT_LINK_COOKIE_PATH}; Max-Age=0; HttpOnly; SameSite=Lax; Secure`
    );
  });
});

function record() {
  return {
    userId: USER_ID,
    platformIntegrationId: PLATFORM_INTEGRATION_ID,
    organizationId: ORGANIZATION_ID,
  };
}
