import { STS_ISSUERS, STS_SESSION_INGEST_RPC_CLOUD_AGENT } from '@kilocode/sts-contracts';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from './app';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));
vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn() }));
vi.mock('./dos/SessionIngestDO', () => ({ getSessionIngestDO: vi.fn() }));
vi.mock('./dos/SessionAccessCacheDO', () => ({ getSessionAccessCacheDO: vi.fn() }));

const ROUTE = '/internal/session/ses_12345678901234567890123456/export';
const issuer = STS_ISSUERS.production;
const { audience, scope } = STS_SESSION_INGEST_RPC_CLOUD_AGENT;

describe('GET /internal/session/:sessionId/export STS admission (SI-STS-01)', () => {
  let privateKey: CryptoKey;
  let kid: string;
  let jwks: { keys: Record<string, unknown>[] };

  beforeAll(async () => {
    const pair = await generateKeyPair('EdDSA', { extractable: true });
    privateKey = pair.privateKey;
    const exported = await exportJWK(pair.publicKey);
    kid = await calculateJwkThumbprint(exported);
    jwks = { keys: [{ ...exported, kid, alg: 'EdDSA', use: 'sig' }] };
  });

  beforeEach(() => {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === `${issuer}/.well-known/jwks.json`) return Response.json(jwks);
      throw new Error('Unexpected JWKS request');
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function token(overrides: Record<string, unknown> = {}, signingKey = privateKey) {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      iss: issuer,
      aud: audience,
      sub: 'service:cloud-agent-next',
      client_id: 'cloud-agent-next',
      req: 'cloud-agent-next',
      scope,
      env: 'production',
      iat: now,
      exp: now + 300,
      jti: crypto.randomUUID(),
      ...overrides,
    })
      .setProtectedHeader({ typ: 'at+jwt', kid, alg: 'EdDSA' })
      .sign(signingKey);
  }

  /**
   * Omits `X-Kilo-User-Id`, so an admitted request stops at the handler's 400 before any
   * storage read: 400 proves admission, 401 proves refusal.
   */
  function requestExport(mode: string, headers: Record<string, string> = {}) {
    return app.request(
      ROUTE,
      { headers },
      {
        WORKER_ENV: 'production',
        SESSION_INGEST_RPC_AUTH_MODE: mode,
        STS_ENVIRONMENT: 'production',
      } as never,
      { props: { caller: 'cloud-agent-next' }, waitUntil: () => undefined } as never
    );
  }

  it.each(['expand', 'enforce'])('admits a valid STS token in %s mode', async mode => {
    const response = await requestExport(mode, {
      'X-Kilo-Service-Authorization': `Bearer ${await token()}`,
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'Missing X-Kilo-User-Id' });
  });

  describe.each(['expand', 'enforce'])('in %s mode', mode => {
    it.each([
      ['a wrong scope', () => token({ scope: 'different:scope' })],
      ['a wrong workload', () => token({ sub: 'service:web', client_id: 'web', req: 'web' })],
      [
        'an unrelated signing key',
        async () => token({}, (await generateKeyPair('EdDSA')).privateKey),
      ],
    ] as const)('refuses a token with %s', async (_label, mint) => {
      const response = await requestExport(mode, {
        'X-Kilo-Service-Authorization': `Bearer ${await mint()}`,
      });
      expect(response.status).toBe(401);
    });

    it('refuses a malformed service authorization header', async () => {
      const response = await requestExport(mode, {
        'X-Kilo-Service-Authorization': 'Basic not-a-bearer',
      });
      expect(response.status).toBe(401);
    });
  });

  it('refuses a tokenless call in enforce mode', async () => {
    const response = await requestExport('enforce');
    expect(response.status).toBe(401);
  });

  it('admits a tokenless call in expand mode and logs internal_rpc_legacy_tokenless', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const response = await requestExport('expand');
    expect(response.status).toBe(400);
    const events = log.mock.calls
      .map(([line]) => String(line))
      .filter(line => line.startsWith('{'))
      .map(line => JSON.parse(line) as unknown);
    expect(events).toContainEqual({
      event: 'internal_rpc_legacy_tokenless',
      receiver: 'session-ingest',
      route: 'internalSessionExport',
      caller: 'cloud-agent-next',
    });
  });

  it('defaults to expand when the mode is unset', async () => {
    const response = await app.request(
      ROUTE,
      {},
      { WORKER_ENV: 'production' } as never,
      { props: { caller: 'cloud-agent-next' }, waitUntil: () => undefined } as never
    );
    expect(response.status).toBe(400);
  });
});
