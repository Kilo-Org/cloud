import { afterEach, describe, expect, jest, test } from '@jest/globals';
import {
  JWKS_PATH,
  STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ,
  STS_ISSUERS,
} from '@kilocode/sts-contracts';
import { UTS_THIRD_PARTY_OAUTH_DOCS_URL } from '@kilocode/uts-contracts';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { productionStsRoute } from './production-sts-route';

/**
 * The production-only gateway STS routes: only a token naming the production STS issuer verifies
 * against its key set. Synthetic keys only.
 */

const FOREIGN = 'https://sts.example.test';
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
    observationLabel: 'auto_routing_denied_models',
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
  test('derives its resource and metadata URL from the canonical production gateway origin', () => {
    const { resource, metadataUrl } = route();

    expect(resource).toBe('https://ai-gateway.kilo.ai/api/internal/auto-routing/denied-models');
    expect(metadataUrl).toBe(
      'https://ai-gateway.kilo.ai/.well-known/oauth-protected-resource/api/internal/auto-routing/denied-models'
    );
  });

  test('serves the shared protected-resource metadata document in production', async () => {
    process.env.VERCEL_ENV = 'production';

    const response = route().metadata();

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=300');
    expect(await response.json()).toEqual({
      resource: 'https://ai-gateway.kilo.ai/api/internal/auto-routing/denied-models',
      authorization_servers: [STS_ISSUERS.production],
      scopes_supported: [STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ.scope],
      bearer_methods_supported: ['header'],
      resource_documentation: UTS_THIRD_PARTY_OAUTH_DOCS_URL,
    });
  });

  test('returns a bare 404 for metadata outside production', () => {
    process.env.VERCEL_ENV = 'preview';

    const response = route().metadata();

    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toBeNull();
  });

  test('verifies a production-issuer token against the production key set', async () => {
    process.env.VERCEL_ENV = 'production';
    const fetched: string[] = [];
    const { jwk } = await stsKeys();
    globalThis.fetch = jest.fn(async (input: RequestInfo | URL) => {
      fetched.push(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      return Response.json({ keys: [jwk] });
    }) as typeof fetch;

    const result = await route().verify(`Bearer ${await token(STS_ISSUERS.production)}`);

    expect(result?.ok).toBe(true);
    expect(fetched).toEqual([`${STS_ISSUERS.production}${JWKS_PATH}`]);
  });

  test('refuses a foreign-issuer token', async () => {
    process.env.VERCEL_ENV = 'production';
    const { jwk } = await stsKeys();
    globalThis.fetch = jest.fn(async () => Response.json({ keys: [jwk] })) as typeof fetch;

    const result = await route().verify(`Bearer ${await token(FOREIGN)}`);

    expect(result?.ok).toBe(false);
  });

  test('authenticate refuses a verified caller whose workload does not match', async () => {
    process.env.VERCEL_ENV = 'production';
    const { jwk } = await stsKeys();
    globalThis.fetch = jest.fn(async () => Response.json({ keys: [jwk] })) as typeof fetch;
    const failures: unknown[] = [];

    const result = await route().authenticate(
      new Request('https://ai-gateway.test/api/internal/auto-routing/denied-models', {
        headers: { authorization: `Bearer ${await token(STS_ISSUERS.production)}` },
      }),
      {
        workload: 'other-workload',
        legacy: async () => null,
        refuse: failure => {
          failures.push(failure);
          return Response.json(failure, { status: 403 });
        },
        accept: () => null,
      }
    );

    expect(result).toBeInstanceOf(Response);
    expect(failures).toEqual([{ reason: 'workload' }]);
  });
});
