import {
  UTS_ENDPOINTS,
  type UtsEnvironment,
  type UtsPublicJwk,
  type UtsScopeEntry as UtsRegistryEntry,
} from '@kilocode/uts-contracts';
import type { UtsFeedBinding } from './index';

/**
 * A local UTS for tests: real Ed25519 keys, signed access tokens, a signed revocation head and its
 * list, served through the `FeedReader` entrypoint's answer shapes. Nothing here bypasses a check:
 * `@kilocode/verify` verifies every token, key set, head and list the fixture serves.
 */

/** A subject whose tokens issued before the far future are revoked (`revoked_before`). */
export const FIXTURE_REVOKED_SUBJECT = 'uts-fixture-revoked-subject';
/** A subject in `blocked_accounts`. */
export const FIXTURE_BLOCKED_SUBJECT = 'uts-fixture-blocked-subject';
/** A session id in `revoked_sids`. */
export const FIXTURE_REVOKED_SESSION = '732dd913-4c40-4996-8d1d-0cdeed6a77af';
/** The session id tokens carry unless a test names another. */
export const FIXTURE_SESSION = 'f15358d0-b1a0-4db6-bbef-4dc7c3acfe91';
/** The client id tokens carry unless a test names another. */
export const FIXTURE_CLIENT = 'kilo-cli';

const encoder = new TextEncoder();

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

type SigningKey = { kid: string; privateKey: CryptoKey; publicJwk: UtsPublicJwk };

/**
 * A fresh Ed25519 key. The public key is published in phase 3's exact key-set member shape:
 * runtimes differ in what `exportKey('jwk')` adds (Node 24 adds `alg: "Ed25519"`, `key_ops`,
 * `ext`), and a verifier must see the key as UTS publishes it.
 */
async function signingKey(kidPrefix: string): Promise<SigningKey> {
  // Workerd's typings return `CryptoKey | CryptoKeyPair` for every algorithm; Ed25519 gives a pair.
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  if (!('privateKey' in pair)) throw new Error('Ed25519 key generation returned no key pair');
  // Workerd's typings return `ArrayBuffer | JsonWebKey` for every format; a JWK export has `x`.
  const exported = await crypto.subtle.exportKey('jwk', pair.publicKey);
  if (!('x' in exported) || typeof exported.x !== 'string') {
    throw new Error('Ed25519 public key exported without x');
  }
  const kid = `${kidPrefix}${exported.x}`;
  return {
    kid,
    privateKey: pair.privateKey,
    publicJwk: { kty: 'OKP', crv: 'Ed25519', x: exported.x, kid, alg: 'EdDSA', use: 'sig' },
  };
}

async function signJws(key: SigningKey, header: object, payload: object): Promise<string> {
  const input = [{ ...header, kid: key.kid }, payload]
    .map(part => base64Url(encoder.encode(JSON.stringify(part))))
    .join('.');
  const signature = await crypto.subtle.sign('Ed25519', key.privateKey, encoder.encode(input));
  return `${input}.${base64Url(new Uint8Array(signature))}`;
}

/** Claims a test may set; every other claim gets a valid default. `undefined` drops a claim. */
export type FixtureClaims = {
  aud: string;
  scope: string;
  sub?: string;
  client_id?: string;
  sid?: string | undefined;
  org?: string | undefined;
  /** The WorkOS organization an interactive token signed through. */
  sso_org?: string | undefined;
  act?: { sub: string; client_id?: string; act?: { sub: string; client_id?: string } } | undefined;
  amr?: string[];
  cloud_session?: string;
  /** A workload request or delegation target; no user route accepts one. */
  req?: string | undefined;
  iat?: number;
  exp?: number;
  iss?: string;
  /** `true` only on a bot token, which UTS mints without `sid` (`bot-token.ts`). */
  bot_user?: true;
  sandbox_grant?: true;
  /** Only on a runtime Session Ingest token. */
  root_session_id?: string | undefined;
  workflow_grant?: true;
  /** The bot launch installation target or its reserved workspace session. */
  target?: string;
  /** The durable workflow grant a bot reservation is minted under. */
  workflow_root?: string;
  automation_runtime?: true;
  /** Overrides the generated JWT id; a bot launch derives its session id from it. */
  jti?: string;
  /** Defaults to the fixture's environment, the one `env` claim its verifier accepts. */
  env?: string | undefined;
};

export type UtsFixture = {
  environment: UtsEnvironment;
  issuer: string;
  /** A `FeedReader` binding serving this fixture's key set, head and list. */
  feed: UtsFeedBinding;
  /** Calls answered by `feed`, by method. */
  calls: { head: number; list: number; bootstrap: number; jwks: number };
  /** While false, every `feed` method answers `unavailable`, as the feed Worker does on failure. */
  setAvailable(available: boolean): void;
  /** Sets the age of newly signed heads, including the head in the next cold bootstrap. */
  setHeadAgeSeconds(age: number): void;
  /**
   * Advances newly signed heads past the wall clock so a test can sign strictly newer heads
   * inside one wall second. Keep the total inside the verifier's future-head tolerance.
   */
  advanceHeadClockSeconds(seconds?: number): void;
  /** Replaces the extra revoked sessions in the next signed feed snapshot. */
  setRevokedSessions(sids: readonly string[]): Promise<void>;
  setRevokedKids(kids: readonly string[]): Promise<void>;
  /** Replaces the revoked PATs in the next signed feed snapshot. */
  setRevokedPats(patIds: readonly string[]): Promise<void>;
  /** Replaces the extra revoked_before cutoffs in the next signed feed snapshot. */
  setRevokedBefore(entries: Readonly<Record<string, number>>): Promise<void>;
  /** A UTS access token signed with the fixture's token key. */
  mint(claims: FixtureClaims): Promise<string>;
  /** The same token, signed with a key the key set does not hold. */
  mintWithUnknownKey(claims: FixtureClaims): Promise<string>;
};

/**
 * A fixture for `environment` (development by default: issuer `http://localhost:8800`). Each call
 * makes new keys, so tests that need a cold verifier create a new gate and fixture together.
 */
export async function createUtsFixture(
  environment: UtsEnvironment = 'development'
): Promise<UtsFixture> {
  const issuer = UTS_ENDPOINTS[environment].issuer;
  const tokenKey = await signingKey('uts-token-00-');
  const unknownKey = await signingKey('uts-token-01-');
  const feedKey = await signingKey('uts-feed-0-');
  const jwks = {
    keys: [tokenKey, feedKey].map(key => key.publicJwk),
  };
  let revokedSessions: readonly string[] = [];
  let revokedKids: readonly string[] = [];
  let revokedPats: readonly string[] = [];
  let revokedBefore: Readonly<Record<string, number>> = {};
  async function encodeList() {
    const bytes = encoder.encode(
      JSON.stringify({
        revoked_before: { [FIXTURE_REVOKED_SUBJECT]: 4_000_000_000, ...revokedBefore },
        revoked_sids: [FIXTURE_REVOKED_SESSION, ...revokedSessions],
        revoked_kids: revokedKids,
        revoked_pat_ids: revokedPats,
        blocked_accounts: [FIXTURE_BLOCKED_SUBJECT],
      })
    );
    const hash = base64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
    return { bytes, hash };
  }
  let list = await encodeList();
  const keyAges = { newest: 0, oldest: 0 };
  const calls = { head: 0, list: 0, bootstrap: 0, jwks: 0 };
  let available = true;
  let headAgeSeconds = 0;
  let headClockOffsetSeconds = 0;
  const unavailable = { status: 'unavailable', retryAfterSeconds: 5 } as const;

  const head = () =>
    signJws(
      feedKey,
      { alg: 'EdDSA', typ: 'kilo-feed-head+jwt' },
      {
        iat: Math.floor(Date.now() / 1000) - headAgeSeconds + headClockOffsetSeconds,
        list_hash: list.hash,
      }
    );

  const feed: UtsFeedBinding = {
    async head() {
      calls.head++;
      return available ? { status: 'ok', head: await head() } : unavailable;
    },
    async list(hash: string) {
      calls.list++;
      if (!available) return unavailable;
      return hash === list.hash
        ? { status: 'ok', list: list.bytes.slice() }
        : { status: 'not_found' };
    },
    async bootstrap() {
      calls.bootstrap++;
      if (!available) return unavailable;
      const { bytes } = list;
      return { status: 'ok', jwks, keyAges, head: await head(), list: bytes.slice() };
    },
    async jwks() {
      calls.jwks++;
      return available ? { status: 'ok', jwks, keyAges } : unavailable;
    },
  };

  function payload(claims: FixtureClaims): Record<string, unknown> {
    const now = Math.floor(Date.now() / 1000);
    const full: Record<string, unknown> = {
      iss: issuer,
      sub: 'uts-fixture-user',
      client_id: FIXTURE_CLIENT,
      jti: crypto.randomUUID(),
      iat: now,
      exp: now + 600,
      env: environment,
      sid: FIXTURE_SESSION,
      ...claims,
    };
    for (const [name, value] of Object.entries(full)) if (value === undefined) delete full[name];
    return full;
  }

  const header = { alg: 'EdDSA', typ: 'at+jwt' };
  return {
    environment,
    issuer,
    feed,
    calls,
    setAvailable(value) {
      available = value;
    },
    setHeadAgeSeconds(age) {
      headAgeSeconds = age;
      headClockOffsetSeconds = 0;
    },
    advanceHeadClockSeconds(seconds = 1) {
      if (headAgeSeconds >= seconds) {
        headAgeSeconds -= seconds;
        return;
      }
      const remaining = seconds - headAgeSeconds;
      headAgeSeconds = 0;
      headClockOffsetSeconds += remaining;
    },
    async setRevokedSessions(sids) {
      revokedSessions = sids;
      list = await encodeList();
    },
    async setRevokedKids(kids) {
      revokedKids = kids;
      list = await encodeList();
    },
    async setRevokedPats(patIds) {
      revokedPats = patIds;
      list = await encodeList();
    },
    async setRevokedBefore(entries) {
      revokedBefore = entries;
      list = await encodeList();
    },
    mint: claims => signJws(tokenKey, header, payload(claims)),
    mintWithUnknownKey: claims => signJws(unknownKey, header, payload(claims)),
  };
}

/**
 * A scope registry holding `scopes`, each a first-party grant scope in the shape of the phase 3
 * registry entries, so a gate under test controls its allowed clients, organization binding,
 * PAT eligibility (`patEligible`, which defaults `requiresSession` to false unless overridden),
 * and `runtimeLease` (no client, delegable, 5 minutes).
 */
export function fixtureScopeRegistry(
  scopes: Readonly<
    Record<
      string,
      {
        allowedClients: readonly string[];
        thirdPartySafe?: boolean;
        orgMember?: boolean;
        delegable?: boolean;
        runtimeLease?: boolean;
        patEligible?: boolean;
        requiresSession?: boolean;
      }
    >
  >
): (scope: string) => UtsRegistryEntry | null {
  return scope => {
    const entry = Object.hasOwn(scopes, scope) ? scopes[scope] : undefined;
    if (entry === undefined) return null;
    const orgMember = entry.orgMember === true;
    const runtimeLease = entry.runtimeLease === true;
    const patEligible = entry.patEligible === true;
    return {
      audience: scope.slice(0, scope.indexOf(':')),
      maxLifetimeSeconds: runtimeLease ? 300 : 600,
      allowedClients: entry.allowedClients,
      subjects: orgMember ? { kind: 'org_member', roles: 'any' } : { kind: 'any_user' },
      thirdPartySafe: entry.thirdPartySafe === true,
      stepUp: false,
      patEligible,
      privileged: false,
      requiresSession: entry.requiresSession ?? !patEligible,
      requiresOrgClaim: orgMember,
      delegable: entry.delegable ?? runtimeLease,
      issuance: runtimeLease ? 'runtime_lease' : 'grant',
      delegatesTo: [],
      consentText: null,
    };
  };
}
