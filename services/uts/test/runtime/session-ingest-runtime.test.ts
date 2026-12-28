import {
  SESSION_INGEST_RUNTIME_TOKEN_PATH,
  type UtsAccessTokenClaims,
} from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import {
  type RuntimeTokenDeps,
  handleRuntimeTokenRequest,
} from '../../src/session-ingest-runtime/route';
import type { RuntimeTokenResult } from '../../src/session-ingest-runtime/store';
import { config } from './test-env';

/**
 * The runtime Session Ingest mint (src/session-ingest-runtime/route.ts) against a stand-in
 * statement: the token's `exp` is the statement's absolute expiry, whatever this Worker's clock.
 */

const PARENT = '0f1e2d3c-4b5a-4968-8776-655443322110';
const NOW = 1_800_000_000;

function setup(stored: RuntimeTokenResult, nowSeconds: number) {
  const signed: UtsAccessTokenClaims[] = [];
  const deps: RuntimeTokenDeps = {
    config,
    callers: async () => ({ status: 'verified', workload: 'cloud-agent-next' }),
    sign: async (_grantId, claims) => {
      signed.push(...claims);
      return { status: 'signed', tokens: claims.map(() => 'signed-token') };
    },
    mint: async () => stored,
    nowSeconds: () => nowSeconds,
  };
  const request = new Request(`https://uts.example${SESSION_INGEST_RUNTIME_TOKEN_PATH}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer sts', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      parent_id: PARENT,
      root_session_id: 'ses_0123456789abcdefghijklmnop',
      org_id: null,
    }),
  });
  return { signed, send: () => handleRuntimeTokenRequest(request, deps) };
}

const issued = (expiresAt: number, issuedAt?: number): RuntimeTokenResult => ({
  outcome: 'issued',
  tokenId: crypto.randomUUID(),
  accountId: 'runtime-owner',
  expiresAt,
  ...(issuedAt === undefined ? {} : { issuedAt }),
});

describe('runtime Session Ingest mint expiry', () => {
  it('signs the parent-capped absolute expiry', async () => {
    const { signed, send } = setup(issued(NOW + 3), NOW);
    const response = await send();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ expires_in: 3 });
    expect(signed[0]).toMatchObject({ iat: NOW, exp: NOW + 3, sid: PARENT });
  });

  it('never signs past the statement expiry when this clock lags', async () => {
    const { signed, send } = setup(issued(NOW + 300), NOW - 400);
    expect((await send()).status).toBe(200);
    expect(signed[0].exp).toBeLessThanOrEqual(NOW + 300);
    expect(signed[0].exp - signed[0].iat).toBeLessThanOrEqual(300);
  });

  it('refuses an expiry this clock already sees as past', async () => {
    const { signed, send } = setup(issued(NOW), NOW + 1);
    const response = await send();
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_grant' });
    expect(signed).toEqual([]);
  });

  // Deterministic shrunk counterexample: DB mint time at NOW, parent expiry NOW + 300,
  // Worker clock lagging 300s. Capping against the Worker clock makes exp == iat.
  it('caps the lifetime from the DB mint time when this clock lags by the cap', async () => {
    const { signed, send } = setup(issued(NOW + 300, NOW), NOW - 300);
    const response = await send();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ expires_in: 300 });
    expect(signed[0]).toMatchObject({ iat: NOW, exp: NOW + 300 });
  });

  it('caps the lifetime from the DB mint time when this clock lags beyond the cap', async () => {
    const { signed, send } = setup(issued(NOW + 300, NOW), NOW - 400);
    const response = await send();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ expires_in: 300 });
    expect(signed[0]).toMatchObject({ iat: NOW, exp: NOW + 300 });
  });

  it('caps store expiry at 300s from DB mint time when this clock leads', async () => {
    const { signed, send } = setup(issued(NOW + 1000, NOW), NOW + 200);
    const response = await send();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ expires_in: 300 });
    expect(signed[0]).toMatchObject({ iat: NOW, exp: NOW + 300 });
  });

  it('refuses a store expiry not strictly after the DB mint time', async () => {
    const { signed, send } = setup(issued(NOW - 1, NOW), NOW - 400);
    const response = await send();
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_grant' });
    expect(signed).toEqual([]);
  });
});
