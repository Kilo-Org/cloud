import { SignJWT, base64url, calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
import type { CryptoKey as JoseKey } from 'jose';
import type { RevocationListWire } from '@kilocode/verify';
import type { PatLookupBinding } from '@kilocode/uts-contracts';
import {
  KILO_API_UTS_SCOPES,
  type KiloApiUtsTransport,
} from '@kilocode/web-shared/lib/user/kilo-api-bearer';

/**
 * A local UTS for tests: real Ed25519 token and feed keys, a signed feed head over the list bytes,
 * and the bootstrap answer, served through `@kilocode/verify`'s own ports. Tests only; it never
 * reaches a deployed UTS.
 */
export const UTS_FIXTURE_ISSUER = 'https://uts.test';
export const UTS_FIXTURE_RESOURCE = 'https://app.test';

type SigningKey = { kid: string; privateKey: JoseKey; jwk: Record<string, unknown> };

async function signingKey(kidPrefix: string): Promise<SigningKey> {
  const { privateKey, publicKey } = await generateKeyPair('EdDSA', {
    crv: 'Ed25519',
    extractable: true,
  });
  const exported = await exportJWK(publicKey);
  const kid = `${kidPrefix}${await calculateJwkThumbprint(exported)}`;
  return { kid, privateKey, jwk: { ...exported, kid, alg: 'EdDSA', use: 'sig' } };
}

/** The feed a fixture serves; tests change `list`, `available` or `patLookup` before a request. */
export type UtsFixtureFeed = {
  list: RevocationListWire;
  available: boolean;
  /**
   * The mint Worker's hash-only PAT lookup, as a Workers binding exposes it. Absent means this
   * deployment holds none, so the verifier refuses every PAT with 401, as both web receivers do
   * today.
   */
  patLookup?: PatLookupBinding;
};

export function emptyRevocationList(): RevocationListWire {
  return {
    revoked_before: {},
    revoked_sids: [],
    revoked_kids: [],
    revoked_pat_ids: [],
    blocked_accounts: [],
  };
}

export type UtsFixture = {
  transport(feed: UtsFixtureFeed): KiloApiUtsTransport;
  /** A `kilo-api:profile.read` token signed by the fixture's key, with `claims` merged in. */
  token(claims?: Record<string, unknown>): Promise<string>;
  /** The same token signed by a key outside the set, under the set's `kid`. */
  foreignToken(claims?: Record<string, unknown>): Promise<string>;
};

export async function createUtsFixture(
  registeredScopes: readonly string[],
  /**
   * The registered scopes the fixture marks ineligible for a PAT, as the owner registry marks the
   * session-bound and credential scopes. Every other registered scope is PAT-eligible.
   */
  patIneligibleScopes: readonly string[] = []
): Promise<UtsFixture> {
  const patEligibleScopes = registeredScopes.filter(scope => !patIneligibleScopes.includes(scope));
  const tokenKey = await signingKey('uts-token-00-');
  const feedKey = await signingKey('uts-feed-0-');
  const foreignKey = await signingKey('uts-token-00-');

  async function sign(key: SigningKey, claims: Record<string, unknown>): Promise<string> {
    const iat = Math.floor(Date.now() / 1000);
    return await new SignJWT({
      iss: UTS_FIXTURE_ISSUER,
      aud: 'kilo-api',
      client_id: 'kilo-cli',
      jti: crypto.randomUUID(),
      scope: KILO_API_UTS_SCOPES.profileRead,
      env: 'development',
      iat,
      exp: iat + 600,
      ...claims,
    })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: tokenKey.kid })
      .sign(key.privateKey);
  }

  return {
    transport(feed) {
      const jwks = () => ({ keys: [tokenKey.jwk, feedKey.jwk] });
      // The fixture serves its signer keys straight from memory, so every answer is a fresh read:
      // the newest and the oldest keys were both read 0 seconds ago.
      const keyAges = { newest: 0, oldest: 0 };
      const listBytes = () => new TextEncoder().encode(JSON.stringify(feed.list));
      const head = async () => {
        const digest = await crypto.subtle.digest('SHA-256', listBytes());
        return await new SignJWT({ list_hash: base64url.encode(new Uint8Array(digest)) })
          .setProtectedHeader({ alg: 'EdDSA', typ: 'kilo-feed-head+jwt', kid: feedKey.kid })
          .setIssuedAt()
          .sign(feedKey.privateKey);
      };
      const up = () => {
        if (!feed.available) throw new Error('feed unavailable');
      };
      return {
        issuer: UTS_FIXTURE_ISSUER,
        environment: 'development',
        resource: UTS_FIXTURE_RESOURCE,
        jwks: async () => {
          up();
          return { body: jwks(), age: keyAges.newest, oldestAge: keyAges.oldest };
        },
        revocation: {
          head: async () => {
            up();
            return await head();
          },
          list: async () => {
            up();
            return listBytes();
          },
        },
        bootstrap: async () => {
          up();
          return { jwks: jwks(), head: await head(), list: listBytes(), keyAges };
        },
        scopeRegistry: (audience, scope) =>
          audience === 'kilo-api' && registeredScopes.includes(scope)
            ? { requiresSession: false, patEligible: patEligibleScopes.includes(scope) }
            : null,
        patLookup: feed.patLookup ?? null,
        // The fixture's feed needs no workload token.
        prewarmFeedToken: () => {},
      };
    },
    token: (claims = {}) => sign(tokenKey, claims),
    foreignToken: (claims = {}) => sign(foreignKey, claims),
  };
}
