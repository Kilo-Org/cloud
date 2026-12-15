import { afterEach, describe, expect, jest, test } from '@jest/globals';
import {
  JWKS_PATH,
  STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ,
  STS_ISSUERS,
} from '@kilocode/sts-contracts';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { productionStsRoute } from './production-sts-route';

/**
 * The production-only gateway STS routes during the dedicated-zone cutover: a token naming the
 * secondary issuer verifies against the primary key set only while `STS_ISSUER_SECONDARY` names
 * it. Synthetic keys only.
 */

const SECONDARY = 'https://sts.kiloapps.io';
const KID = 'sts-test-0';
let keys: Promise<{ privateKey: CryptoKey; jwk: Record<string, unknown> }> | null = null;
function stsKeys() {
  keys ??= (async () => {
    const pair = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
    return {
      privateKey: pair.privateKey,
      jwk: { ...(await exportJWK(pair.publicKey)), kid: KID, alg: 'EdDSA', use: 'sig' },
    };
  })();
  return keys;
}

const route = () =>
  productionStsRoute({
    scopeContract: STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ,
    path: '/api/internal/auto-routing/denied-models',
    acceptModeVariable: 'AUTO_ROUTING_DENIED_MODELS_CREDENTIAL_ACCEPT',
  });

async function token(issuer: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return await new SignJWT({
    client_id: 'auto-routing',
    req: 'auto-routing',
    scope: STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ.scope,
    env: 'production',
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: KID })
    .setIssuer(issuer)
    .setAudience(STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ.audience)
    .setSubject('service:auto-routing')
    .setJti(crypto.randomUUID())
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign((await stsKeys()).privateKey);
}

const saved = { ...process.env };
const savedFetch = globalThis.fetch;

afterEach(() => {
  process.env = { ...saved };
  globalThis.fetch = savedFetch;
});

describe('productionStsRoute', () => {
  test('verifies a secondary-issuer token when STS_ISSUER_SECONDARY names it', async () => {
    process.env.VERCEL_ENV = 'production';
    process.env.STS_ISSUER_SECONDARY = SECONDARY;
    const fetched: string[] = [];
    const { jwk } = await stsKeys();
    globalThis.fetch = jest.fn(async (input: RequestInfo | URL) => {
      fetched.push(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      return Response.json({ keys: [jwk] });
    }) as typeof fetch;

    const result = await route().verify(`Bearer ${await token(SECONDARY)}`);

    expect(result?.ok).toBe(true);
    expect(fetched).toEqual([`${STS_ISSUERS.production}${JWKS_PATH}`]);
  });

  test('accepts a draining-issuer token while STS_ISSUER_SECONDARY still holds the step-2 primary (rolling release)', async () => {
    process.env.VERCEL_ENV = 'production';
    process.env.STS_ISSUER_SECONDARY = STS_ISSUERS.production;
    const { jwk } = await stsKeys();
    globalThis.fetch = jest.fn(async () => Response.json({ keys: [jwk] })) as typeof fetch;

    const result = await route().verify(`Bearer ${await token(SECONDARY)}`);

    expect(result?.ok).toBe(true);
  });

  test('fails closed on an unclean secondary even during the rolling release', async () => {
    process.env.VERCEL_ENV = 'production';
    process.env.STS_ISSUER_SECONDARY = `${STS_ISSUERS.production}/x`;
    const { jwk } = await stsKeys();
    globalThis.fetch = jest.fn(async () => Response.json({ keys: [jwk] })) as typeof fetch;

    const result = await route().verify(`Bearer ${await token(SECONDARY)}`);

    expect(result).toBeNull();
  });

  test('refuses a secondary-issuer token when STS_ISSUER_SECONDARY is unset', async () => {
    process.env.VERCEL_ENV = 'production';
    delete process.env.STS_ISSUER_SECONDARY;
    const { jwk } = await stsKeys();
    globalThis.fetch = jest.fn(async () => Response.json({ keys: [jwk] })) as typeof fetch;

    const result = await route().verify(`Bearer ${await token(SECONDARY)}`);

    expect(result?.ok).toBe(false);
  });
});
