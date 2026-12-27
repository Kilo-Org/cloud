import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import {
  ACCESS_TOKEN_ALGORITHM,
  ACCESS_TOKEN_TYPE,
  LOCAL_STS_ISSUER,
  SERVICE_TOKEN_LIFETIME_SECONDS,
} from '@kilocode/sts-contracts';
import { serviceClaims } from '@kilocode/sts-contracts/testing';
import { UTS_ACCOUNT_AUDIENCE, UTS_TOKEN_EXCHANGE_STS_SCOPE } from '@kilocode/uts-contracts';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { afterAll, describe, expect, it } from 'vitest';
import { devStsCallers } from '../../src/dev-clients';
import type { Env } from '../../src/env';

const KID = 'sts-dev-test-0';
const { publicKey, privateKey } = await generateKeyPair('EdDSA', {
  crv: 'Ed25519',
  extractable: true,
});
const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid: KID, alg: 'EdDSA', use: 'sig' }] };

const server: Server = createServer((request, response) => {
  if (request.url === '/.well-known/jwks.json') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(jwks));
    return;
  }
  response.writeHead(404).end();
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
if (address === null || typeof address === 'string') throw new Error('no listening port');
const jwksUrl = `http://127.0.0.1:${address.port}/.well-known/jwks.json`;
const verify = devStsCallers({ DEV_STS_JWKS_URL: jwksUrl } as unknown as Env);
if (verify === null) throw new Error('expected a development STS caller verifier');

async function token(
  workload: string,
  extra: Record<string, unknown> = {},
  options: { issuedAt?: number; lifetimeSeconds?: number } = {}
): Promise<string> {
  const claims = {
    ...serviceClaims({
      issuer: LOCAL_STS_ISSUER,
      workload,
      audience: UTS_ACCOUNT_AUDIENCE,
      scope: UTS_TOKEN_EXCHANGE_STS_SCOPE,
      environment: 'development',
      issuedAt: options.issuedAt,
      lifetimeSeconds: options.lifetimeSeconds,
    }),
    ...extra,
  };
  return await new SignJWT(claims)
    .setProtectedHeader({ alg: ACCESS_TOKEN_ALGORITHM, typ: ACCESS_TOKEN_TYPE, kid: KID })
    .sign(privateKey);
}

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
});

describe('development STS caller verifier', () => {
  it('verifies a valid development service token', async () => {
    await expect(verify(await token('web'))).resolves.toEqual({
      status: 'verified',
      caller: { workload: 'web', scope: UTS_TOKEN_EXCHANGE_STS_SCOPE },
    });
  });

  it('rejects user, delegation, and session claims outside the service-token profile', async () => {
    const disallowed = [
      { org: 'acme' },
      { act: { sub: 'service:web', client_id: 'web' } },
      { sid: 'session-1' },
      { auth_time: Math.floor(Date.now() / 1000) },
      { amr: ['pwd'] },
    ];
    for (const claim of disallowed) {
      await expect(verify(await token('web', claim))).resolves.toEqual({ status: 'invalid' });
    }
  });

  it('rejects non-positive token lifetimes', async () => {
    const now = Math.floor(Date.now() / 1000);
    await expect(
      verify(await token('web', {}, { issuedAt: now - 10, lifetimeSeconds: 0 }))
    ).resolves.toEqual({ status: 'invalid' });
  });

  it('rejects workload names outside the canonical workload profile', async () => {
    await expect(verify(await token('-web'))).resolves.toEqual({ status: 'invalid' });
  });

  it('rejects a foreign issuer, array audience, or oversized lifetime', async () => {
    await expect(verify(await token('web', { iss: 'https://sts.kilo-sts.dev' }))).resolves.toEqual({
      status: 'invalid',
    });
    await expect(verify(await token('web', { aud: [UTS_ACCOUNT_AUDIENCE] }))).resolves.toEqual({
      status: 'invalid',
    });
    await expect(
      verify(await token('web', {}, { lifetimeSeconds: SERVICE_TOKEN_LIFETIME_SECONDS + 1 }))
    ).resolves.toEqual({ status: 'invalid' });
  });
});
