import { ServiceTokenClaimsSchema } from '@kilocode/sts-contracts';
import { UTS_FEED_AUDIENCE, UTS_FEED_READ_SCOPE } from '@kilocode/uts-contracts';
import {
  createLocalJWKSet,
  decodeJwt,
  decodeProtectedHeader,
  jwtVerify,
  type JSONWebKeySet,
} from 'jose';
import { afterEach, describe, expect, it } from 'vitest';
import { startFakeSts, type FakeSts } from '../../scripts/fake-sts';

const running: FakeSts[] = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map(sts => sts.close()));
});

async function start(): Promise<FakeSts> {
  const sts = await startFakeSts(0);
  running.push(sts);
  return sts;
}

async function jwks(sts: FakeSts): Promise<JSONWebKeySet> {
  const response = await fetch(`${sts.issuer}/.well-known/jwks.json`);
  expect(response.status).toBe(200);
  return (await response.json()) as JSONWebKeySet;
}

describe('startFakeSts', () => {
  it('mints a token validated by the shared service-token claims schema', async () => {
    const sts = await start();
    const token = await sts.token();
    const now = Math.floor(Date.now() / 1000);

    expect(decodeProtectedHeader(token)).toEqual({
      alg: 'EdDSA',
      typ: 'at+jwt',
      kid: 'sts-e2e-0',
    });
    const payload = decodeJwt(token);
    expect(ServiceTokenClaimsSchema.safeParse(payload).success).toBe(true);
    expect(payload.iss).toBe(sts.issuer);
    expect(payload.sub).toBe('service:web');
    expect(payload.client_id).toBe('web');
    expect(payload.req).toBe('web');
    expect(payload.aud).toBe(UTS_FEED_AUDIENCE);
    expect(payload.scope).toBe(UTS_FEED_READ_SCOPE);
    expect(payload.env).toBe('development');
    expect(payload.exp! - payload.iat!).toBe(300);
    expect(payload.iat!).toBeGreaterThanOrEqual(now - 2);
    expect(payload.jti).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it('honours workload, audience, scope, and environment overrides', async () => {
    const sts = await start();
    const payload = decodeJwt(
      await sts.token({
        workload: 'feed',
        audience: 'other-audience',
        scope: 'other:read',
        environment: 'production',
      })
    );

    expect(payload.sub).toBe('service:feed');
    expect(payload.client_id).toBe('feed');
    expect(payload.req).toBe('feed');
    expect(payload.aud).toBe('other-audience');
    expect(payload.scope).toBe('other:read');
    expect(payload.env).toBe('production');
    expect(ServiceTokenClaimsSchema.safeParse(payload).success).toBe(true);
  });

  it('keeps expired tokens with the legacy issued and expiration times', async () => {
    const sts = await start();
    const now = Math.floor(Date.now() / 1000);
    const payload = decodeJwt(await sts.token({ expired: true }));

    expect(payload.iat).toBeGreaterThanOrEqual(now - 302);
    expect(payload.iat).toBeLessThanOrEqual(now - 298);
    expect(payload.exp! - payload.iat!).toBe(180);
    expect(payload.exp!).toBeLessThan(now);
    await expect(
      jwtVerify(await sts.token({ expired: true }), createLocalJWKSet(await jwks(sts)))
    ).rejects.toThrow();
  });

  it('signs foreign-key tokens with the same kid but a different key', async () => {
    const sts = await start();
    const keys = createLocalJWKSet(await jwks(sts));
    const token = await sts.token({ foreignKey: true });

    expect(decodeProtectedHeader(token).kid).toBe('sts-e2e-0');
    await expect(jwtVerify(token, keys)).rejects.toThrow();
  });

  it('serves its key set and counts fetches', async () => {
    const sts = await start();
    expect(sts.keySetFetches()).toBe(0);
    await jwks(sts);
    await jwks(sts);
    expect(sts.keySetFetches()).toBe(2);
  });
});
