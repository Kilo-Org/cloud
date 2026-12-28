import { UTS_CLIENT_ASSERTION_TYPE, UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
import { describe, expect, it, vi } from 'vitest';
import { type WebClientKeys, webClientKeys } from '../../src/bff/client-auth';
import type { UtsConfig } from '../../src/env';
import type { GrantStore } from '../../src/grants/store';
import { type RevokeDeps, handleRevoke } from '../../src/oauth/revoke';
import { handleUserinfo } from '../../src/oauth/userinfo';

/**
 * The refusal windows of /revoke client assertions and /userinfo. The windows live in module
 * state, so each test uses its own address.
 */

const config: UtsConfig = {
  environment: 'development',
  endpoints: UTS_ENDPOINTS.development,
  jurisdiction: 'none',
  relyingParty: { rpId: 'localhost', origins: ['http://localhost'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};
const ISSUER = config.endpoints.issuer;

async function webClient() {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA', { extractable: true });
  const exported = await exportJWK(publicKey);
  const kid = `kilo-web-${await calculateJwkThumbprint(exported)}`;
  const jwks = JSON.stringify({ keys: [{ ...exported, alg: 'EdDSA', use: 'sig', kid }] });
  const now = Math.floor(Date.now() / 1000);
  const assertion = await new SignJWT({
    iss: 'kilo-web',
    sub: 'kilo-web',
    aud: ISSUER,
    iat: now,
    exp: now + 120,
    jti: `jti-${crypto.randomUUID()}`,
  })
    .setProtectedHeader({ alg: 'EdDSA', kid, typ: 'client-authentication+jwt' })
    .sign(privateKey);
  return { keys: await webClientKeys({ KILO_WEB_CLIENT_JWKS: jwks }), assertion };
}

function revokeRequest(
  address: string,
  assertion: string,
  token: string | null = 'not-a-credential'
): Request {
  return new Request(`${ISSUER}/revoke`, {
    method: 'POST',
    headers: { 'CF-Connecting-IP': address },
    body: new URLSearchParams({
      client_assertion_type: UTS_CLIENT_ASSERTION_TYPE,
      client_assertion: assertion,
      ...(token === null ? {} : { token }),
    }),
  });
}

function revokeDeps(keys: () => Promise<WebClientKeys>, consumeJti: () => Promise<boolean>) {
  const store = { consumeJti } as unknown as GrantStore;
  const deps: RevokeDeps = {
    config,
    grants: async work => work(store),
    publish: async () => 'published',
    web: { keys },
  };
  return deps;
}

describe('/revoke client assertion refusals', () => {
  it('stops verifying forged assertions from one address past 120 a minute', async () => {
    const { keys } = await webClient();
    const readKeys = vi.fn(async () => keys);
    const deps = revokeDeps(readKeys, async () => true);
    for (let forged = 0; forged < 120; forged++) {
      const response = await handleRevoke(revokeRequest('203.0.113.10', 'forged'), deps);
      expect(response.status).toBe(400);
    }
    const limited = await handleRevoke(revokeRequest('203.0.113.10', 'forged'), deps);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
    // The limited request does not even load the keys.
    expect(readKeys).toHaveBeenCalledTimes(120);
    expect((await handleRevoke(revokeRequest('203.0.113.11', 'forged'), deps)).status).toBe(400);
  });

  it('stops the replay writes of one valid assertion past 120 a minute', async () => {
    const { keys, assertion } = await webClient();
    const consumeJti = vi.fn(async () => false);
    const deps = revokeDeps(async () => keys, consumeJti);
    for (let replay = 0; replay < 120; replay++) {
      const response = await handleRevoke(revokeRequest('203.0.113.12', assertion), deps);
      expect(response.status).toBe(400);
    }
    const limited = await handleRevoke(revokeRequest('203.0.113.12', assertion), deps);
    expect(limited.status).toBe(429);
    expect(consumeJti).toHaveBeenCalledTimes(120);
  });

  it('admits at most 120 concurrent replays, each holding its slot through the replay check', async () => {
    const { keys, assertion } = await webClient();
    const gate = Promise.withResolvers<boolean>();
    const consumeJti = vi.fn(() => gate.promise);
    const deps = revokeDeps(async () => keys, consumeJti);
    const replays = Array.from({ length: 130 }, () =>
      handleRevoke(revokeRequest('203.0.113.14', assertion), deps)
    );
    await vi.waitFor(() => expect(consumeJti).toHaveBeenCalledTimes(120));
    // All 120 are authenticated and wait for the replay check. A slot released before that check
    // would admit this second batch.
    const later = Array.from({ length: 10 }, () =>
      handleRevoke(revokeRequest('203.0.113.14', assertion), deps)
    );
    expect((await Promise.all(later)).map(response => response.status)).toEqual(
      Array.from({ length: 10 }, () => 429)
    );
    expect(consumeJti).toHaveBeenCalledTimes(120);
    gate.resolve(false);
    const statuses = (await Promise.all(replays)).map(response => response.status);
    expect(statuses.filter(status => status === 400)).toHaveLength(120);
    expect(statuses.filter(status => status === 429)).toHaveLength(10);
    expect(consumeJti).toHaveBeenCalledTimes(120);
  });

  it.each([
    ['no token', null, 'invalid_request', '203.0.113.15'],
    ['an access token', 'eyJhbGciOiJub25lIn0.e30.c2ln', 'unsupported_token_type', '203.0.113.16'],
  ] as const)('spends no slot on a request naming %s', async (_label, token, error, address) => {
    const { keys, assertion } = await webClient();
    const readKeys = vi.fn(async () => keys);
    const deps = revokeDeps(readKeys, async () => true);
    // Concurrent, so even a slot held only for a moment would turn the calls past 120 into 429.
    const refusals = await Promise.all(
      Array.from({ length: 130 }, () =>
        handleRevoke(revokeRequest(address, assertion, token), deps)
      )
    );
    for (const refused of refusals) {
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ error });
    }
    expect(readKeys).not.toHaveBeenCalled();
    expect((await handleRevoke(revokeRequest(address, assertion), deps)).status).toBe(200);
  });

  it('never spends the window on authenticated calls or an outage', async () => {
    const { keys, assertion } = await webClient();
    const working = revokeDeps(
      async () => keys,
      async () => true
    );
    const down = revokeDeps(
      async () => ({ status: 'misconfigured' }),
      async () => true
    );
    const unreadable = revokeDeps(
      async () => {
        throw new Error('keys unavailable');
      },
      async () => true
    );
    for (let call = 0; call < 130; call++) {
      const served = await handleRevoke(revokeRequest('203.0.113.13', assertion), working);
      expect(served.status).toBe(200);
      const failed = await handleRevoke(revokeRequest('203.0.113.13', assertion), down);
      expect(failed.status).toBe(503);
      const unread = await handleRevoke(revokeRequest('203.0.113.13', assertion), unreadable);
      expect(unread.status).toBe(500);
    }
  });
});

describe('/userinfo refusals', () => {
  const userinfoRequest = (address: string) =>
    new Request(`${ISSUER}/userinfo`, {
      headers: { 'CF-Connecting-IP': address, Authorization: 'Bearer not-a-token' },
    });

  it('answers 429 once one address spent its 120 refused tokens of the minute', async () => {
    const deps = {
      config,
      keys: async () => ({ status: 'unknown' as const }),
      readUserinfo: async () => {
        throw new Error('unexpected userinfo read');
      },
      nowSeconds: () => Math.floor(Date.now() / 1000),
    };
    for (let refused = 0; refused < 120; refused++) {
      expect((await handleUserinfo(userinfoRequest('203.0.113.20'), deps)).status).toBe(401);
    }
    const limited = await handleUserinfo(userinfoRequest('203.0.113.20'), deps);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect((await handleUserinfo(userinfoRequest('203.0.113.21'), deps)).status).toBe(401);
  });
});
