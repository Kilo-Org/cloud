import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign as signBytes,
  type JsonWebKey,
  type KeyObject,
} from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { kilocode_users } from '@kilocode/db/schema';
import {
  SESSION_INGEST_DEV_CONNECTIONS_MANAGE_SCOPE,
  SESSION_SYNC_GRANTS_EXCHANGE_SCOPE,
  TokenResponseSchema,
} from '@kilocode/uts-contracts';
import { eq } from 'drizzle-orm';
import { z } from 'zod';

import { authDir, stsOrigin, utsOrigin } from '../../local/auth/paths';
import { assertLocalSeedDatabase, getSeedDb } from './db';

/**
 * The local seed's only route to a bearer for the local stack.
 *
 * A seed topic never signs a token: it asks this helper for one access token per operation
 * scope. The helper enrolls the synthetic account through the local UTS identity-store import,
 * then runs the real OAuth authorization-code exchange as the `kilo-cli` client (PKCE S256,
 * DPoP, a loopback redirect) against `wrangler dev` on `http://localhost:8800`. It keeps the
 * grant (refresh token and DPoP key) in an owner-only file so reruns refresh instead of
 * authorizing again.
 *
 * Every check here is a local-only gate: the issuer must be the loopback development origin,
 * the entrypoint key must be an owner-only file, and the account must exist in the loopback
 * database with a synthetic email. A production origin or a real account fails before any
 * network call.
 */

/** The fixed development issuer (`dev/local/auth/paths.ts`), never a deployment. */
export const LOCAL_UTS_ISSUER = utsOrigin;

/** The local STS that mints the Web workload's `uts:accounts.import` service token. */
export const LOCAL_STS_ORIGIN = stsOrigin;

/** The first-party client every seed operation authorizes as. */
export const LOCAL_UTS_CLIENT_ID = 'kilo-cli';

/** The UTS audience every seed operation acts on, derived from its scope. */
export const LOCAL_UTS_AUDIENCES = ['session-ingest', 'session-sync'] as const;
export type LocalUtsAudience = (typeof LOCAL_UTS_AUDIENCES)[number];

/** The scopes the seed fixtures use, one access token per scope. */
export const LOCAL_UTS_SCOPES = [
  'session-ingest:sessions.read',
  'session-ingest:sessions.write',
  'session-ingest:sessions.share',
  SESSION_INGEST_DEV_CONNECTIONS_MANAGE_SCOPE,
  SESSION_SYNC_GRANTS_EXCHANGE_SCOPE,
] as const;
export type LocalUtsScope = (typeof LOCAL_UTS_SCOPES)[number];

/** The audience a local seed scope belongs to. */
export function audienceOfLocalUtsScope(scope: LocalUtsScope): LocalUtsAudience {
  const audience = scope.slice(0, scope.indexOf(':'));
  const known = LOCAL_UTS_AUDIENCES.find(candidate => candidate === audience);
  if (known === undefined) {
    throw new Error(`no local UTS audience for ${scope}`);
  }
  return known;
}

/** Env var naming the owner-only file with the local handoff key. Never put the key in argv. */
export const LOCAL_UTS_TOKEN_FILE_ENV = 'KILO_LOCAL_UTS_ENTRYPOINT_TOKEN_FILE';
const DEFAULT_TOKEN_FILE = resolve(authDir, 'uts.fixture-handoff');
/** The owner-only Web workload identity the local STS admits. */
const DEFAULT_WEB_IDENTITY_FILE = resolve(authDir, 'web.identity');
const DEFAULT_GRANT_DIR = resolve(authDir, 'seed-grants');

/** The synthetic accounts the handoff may sign in: reserved domains only. */
const SYNTHETIC_DOMAINS = ['example.com', 'example.test'] as const;

const ACCOUNT_IMPORT_PATH = '/internal/accounts/import';
const ACCOUNT_IMPORT_SCOPE = 'uts:accounts.import';

const REQUEST_TIMEOUT_MS = 10_000;
const EXPIRY_SKEW_SECONDS = 60;

export type LocalUtsAccount = { userId: string; email: string };

export type LocalUtsAccessToken = {
  token: string;
  audience: LocalUtsAudience;
  scope: LocalUtsScope;
  /** Unix seconds, from the token's own `exp`. */
  expiresAt: number;
  subject: string;
};

export type LocalUtsTokenOptions = {
  /** Test only: another loopback stand-in; production UTS origins are refused. */
  issuer?: string;
  /** Test only: another loopback STS stand-in. */
  stsOrigin?: string;
  /** Test only: an explicit handoff-key file instead of the worktree default. */
  tokenFile?: string;
  /** Test only: an explicit Web workload identity file. */
  identityFile?: string;
  /** Test only: another loopback grant directory. */
  grantDir?: string;
  /** Test only: a fresh cache to simulate a new process over the same grant file. */
  cache?: Map<string, LocalUtsAccessToken>;
  /** Test only: a stand-in account check instead of the loopback database read. */
  verifyAccount?: (account: LocalUtsAccount) => Promise<LocalUtsAccount>;
};

const accessTokens = new Map<string, LocalUtsAccessToken>();

type DpopKey = { privateJwk: JsonWebKey; publicJwk: JsonWebKey };

const DpopPrivateJwkSchema = z
  .object({
    kty: z.literal('OKP'),
    crv: z.literal('Ed25519'),
    x: z.string().min(1),
    d: z.string().min(1),
  })
  .passthrough();

/** The owner-only file one `(account, scope)` grant lives in. */
const StoredGrantSchema = z.object({
  version: z.literal(1),
  subject: z.string().min(1),
  email: z.string().min(1),
  scope: z.enum(LOCAL_UTS_SCOPES),
  issuer: z.string().min(1),
  dpop: DpopPrivateJwkSchema,
  refreshToken: z.string().min(1),
});
type StoredGrant = z.infer<typeof StoredGrantSchema>;

/** True only for the reserved synthetic domains the local UTS handoff admits. */
export function isSyntheticLocalEmail(email: string): boolean {
  const at = email.lastIndexOf('@');
  if (at <= 0 || email !== email.toLowerCase()) return false;
  const domain = email.slice(at + 1);
  return SYNTHETIC_DOMAINS.some(
    synthetic => domain === synthetic || domain.endsWith(`.${synthetic}`)
  );
}

export function isLocalUtsScope(value: string): value is LocalUtsScope {
  return (LOCAL_UTS_SCOPES as readonly string[]).includes(value);
}

/**
 * One access token per `(synthetic account, scope)`. Cached in-process; a persisted grant makes
 * the next process refresh it instead of authorizing again.
 */
export async function localUtsAccessToken(
  input: { account: LocalUtsAccount; scope: LocalUtsScope },
  options: LocalUtsTokenOptions = {}
): Promise<LocalUtsAccessToken> {
  const scope = checkScope(input.scope);
  const issuer = checkLoopbackOrigin(options.issuer ?? LOCAL_UTS_ISSUER, 'local UTS issuer');
  const localSts = checkLoopbackOrigin(options.stsOrigin ?? LOCAL_STS_ORIGIN, 'local STS origin');
  const account = await (options.verifyAccount ?? verifySyntheticLocalAccount)(input.account);
  if (!isSyntheticLocalEmail(account.email)) {
    throw new Error(
      `local UTS tokens are minted only for synthetic accounts (@${SYNTHETIC_DOMAINS.join(', @')}); received a non-synthetic account`
    );
  }

  const cache = options.cache ?? accessTokens;
  const cacheKey = `${issuer}\u0000${account.userId}\u0000${scope}`;
  const cached = cache.get(cacheKey);
  if (cached !== undefined && cached.expiresAt - EXPIRY_SKEW_SECONDS > nowSeconds()) {
    return cached;
  }

  const grantPath = grantFilePath(account, scope, issuer, options.grantDir);
  const stored = readGrant(grantPath, account, scope, issuer);

  let token = stored === null ? null : await refreshGrant(stored, issuer);
  if (token === null) {
    await ensureUtsAccount(account, issuer, localSts, options.identityFile);
    const authorized = await authorizeAccount(
      account,
      scope,
      issuer,
      readEntrypointKey(options.tokenFile)
    );
    writeGrant(grantPath, authorized.grant);
    token = authorized.token;
  }

  cache.set(cacheKey, token);
  return token;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function checkScope(scope: string): LocalUtsScope {
  if (!isLocalUtsScope(scope)) {
    throw new Error(
      `local UTS scope must be one of ${LOCAL_UTS_SCOPES.join(', ')}; received ${scope}`
    );
  }
  return scope;
}

function checkLoopbackOrigin(value: string, label: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} must be an absolute http loopback URL`);
  }
  if (
    url.protocol !== 'http:' ||
    (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') ||
    url.pathname !== '/' ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    throw new Error(`${label} refuses a non-loopback origin; received ${url.origin}`);
  }
  return url.origin;
}

async function verifySyntheticLocalAccount(account: LocalUtsAccount): Promise<LocalUtsAccount> {
  assertLocalSeedDatabase('lib:local-user-token');
  const rows = await getSeedDb()
    .select({
      id: kilocode_users.id,
      email: kilocode_users.google_user_email,
      blockedAt: kilocode_users.blocked_at,
      blockedReason: kilocode_users.blocked_reason,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, account.userId))
    .limit(1);
  const user = rows[0];
  if (!user || user.id !== account.userId) {
    throw new Error(`No local user ${account.userId}; seed app:create-user first.`);
  }
  const email = user.email.toLowerCase();
  if (email !== account.email.toLowerCase()) {
    throw new Error(
      `Local user ${account.userId} holds ${user.email}, not the requested account email.`
    );
  }
  if (user.blockedAt !== null || user.blockedReason !== null) {
    throw new Error(`Local user ${account.userId} is blocked.`);
  }
  if (!isSyntheticLocalEmail(email)) {
    throw new Error(
      `Local user ${account.userId} is not synthetic; local UTS tokens require @${SYNTHETIC_DOMAINS.join(', @')}.`
    );
  }
  return { userId: user.id, email };
}

function readEntrypointKey(explicit?: string): string {
  const configured = explicit ?? process.env[LOCAL_UTS_TOKEN_FILE_ENV] ?? DEFAULT_TOKEN_FILE;
  const path = resolve(configured);
  const stat = statSync(path);
  if ((stat.mode & 0o077) !== 0) {
    throw new Error(`${path} must be owner-only (0600); chmod it before seeding.`);
  }
  const value = readFileSync(path, 'utf8').trim();
  if (value === '') throw new Error(`${path} is empty.`);
  return value;
}

function grantFilePath(
  account: LocalUtsAccount,
  scope: LocalUtsScope,
  issuer: string,
  explicit?: string
): string {
  const directory = resolve(explicit ?? DEFAULT_GRANT_DIR);
  const name = createHash('sha256')
    .update(`${issuer}\u0000${account.userId}\u0000${scope}`)
    .digest('hex');
  return resolve(directory, `${name}.json`);
}

function readGrant(
  path: string,
  account: LocalUtsAccount,
  scope: LocalUtsScope,
  issuer: string
): StoredGrant | null {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = StoredGrantSchema.safeParse(value);
  if (!parsed.success) return null;
  const grant = parsed.data;
  if (
    grant.subject !== account.userId ||
    grant.email !== account.email ||
    grant.scope !== scope ||
    grant.issuer !== issuer
  ) {
    return null;
  }
  return grant;
}

function writeGrant(path: string, grant: StoredGrant): void {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(grant), { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

const StsTokenAnswerSchema = z.object({
  tokens: z
    .array(z.object({ status: z.literal('issued'), token: z.string().min(1) }))
    .min(1)
    .max(8),
});

async function ensureUtsAccount(
  account: LocalUtsAccount,
  issuer: string,
  sts: string,
  identityFile?: string
): Promise<void> {
  const serviceToken = await mintUtsImportToken(sts, readWebIdentity(identityFile));
  const body = {
    app_user_id: account.userId,
    primary_email: account.email,
    status: 'active',
    verified_identities: [
      {
        provider: 'google',
        provider_subject: createHash('sha256').update(`local-seed:${account.email}`).digest('hex'),
        verified_email: null,
        workos_connection_id: null,
        linked_at: '2025-01-01T00:00:00Z',
      },
    ],
    sso_authority: null,
    passkeys: [],
    source_version: 1,
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fetch(new URL(ACCOUNT_IMPORT_PATH, issuer), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${serviceToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const answer = await readJson(response);
    const outcome = answer.kind === 'json' ? answer.value.outcome : undefined;
    if (response.ok && (outcome === 'imported' || outcome === 'already_imported')) return;

    const retryable =
      response.status === 503 || (response.status === 409 && outcome === 'retry_later');
    if (retryable && attempt === 0) {
      await sleep(retryAfterSeconds(response, answer, 1));
      continue;
    }
    throw new Error(
      `UTS account import answered ${response.status}${describeAnswer(answer)}; the local identity store import is unavailable for this account`
    );
  }
}

function readWebIdentity(explicit?: string): string {
  const path = explicit ?? DEFAULT_WEB_IDENTITY_FILE;
  const stat = statSync(path);
  if ((stat.mode & 0o077) !== 0) {
    throw new Error(`${path} must be owner-only (0600); chmod it before seeding.`);
  }
  const value = readFileSync(path, 'utf8').trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) {
    throw new Error(`${path} does not hold a local STS workload identity.`);
  }
  return value;
}

async function mintUtsImportToken(sts: string, identity: string): Promise<string> {
  const request = {
    tokens: [{ audience: 'uts', scope: ACCOUNT_IMPORT_SCOPE }],
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fetch(new URL('/v1/token', sts), {
      method: 'POST',
      headers: {
        Authorization: `Bearer web.${identity}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(request),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const answer = await readJson(response);
    if (response.ok) {
      const parsed = StsTokenAnswerSchema.safeParse(
        answer.kind === 'json' ? answer.value : undefined
      );
      if (!parsed.success) throw new Error('local STS answered an unexpected body');
      const issued = parsed.data.tokens[0];
      if (issued === undefined) throw new Error('local STS issued no token');
      return issued.token;
    }
    const retryable = response.status === 503 || response.status === 429;
    if (retryable && attempt === 0) {
      await sleep(retryAfterSeconds(response, answer, 1));
      continue;
    }
    throw new Error(
      `local STS answered ${response.status}${describeAnswer(answer)} for ${ACCOUNT_IMPORT_SCOPE}`
    );
  }
  throw new Error('local STS issued no token');
}

async function authorizeAccount(
  account: LocalUtsAccount,
  scope: LocalUtsScope,
  issuer: string,
  entrypointKey: string
): Promise<{ token: LocalUtsAccessToken; grant: StoredGrant }> {
  const dpop = newDpopKey();
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(16).toString('base64url');
  // RFC 8252: a loopback redirect on 127.0.0.1 (never `localhost`), path `/callback`, any port.
  const redirectUri = `http://127.0.0.1:${40_000 + (randomBytes(2).readUInt16BE(0) % 10_000)}/callback`;

  const authorizeUrl = new URL('/authorize', issuer);
  authorizeUrl.searchParams.set('response_type', 'code');
  authorizeUrl.searchParams.set('client_id', LOCAL_UTS_CLIENT_ID);
  authorizeUrl.searchParams.set('redirect_uri', redirectUri);
  authorizeUrl.searchParams.set('code_challenge', challenge);
  authorizeUrl.searchParams.set('code_challenge_method', 'S256');
  authorizeUrl.searchParams.set('scope', scope);
  authorizeUrl.searchParams.set('state', state);
  appendDpopHeader(authorizeUrl, dpop);

  const authorized = await fetch(authorizeUrl, {
    redirect: 'manual',
    headers: {
      Authorization: `Bearer ${entrypointKey}`,
      'x-kilo-local-account': account.userId,
      'x-kilo-local-email': account.email,
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const location = authorized.headers.get('location');
  if (authorized.status !== 302 || location === null) {
    const answer = await readJson(authorized);
    throw new Error(
      `UTS authorization answered ${authorized.status}${describeAnswer(answer)}; the local handoff did not approve the synthetic account`
    );
  }
  const back = new URL(location, issuer);
  const callback = new URL(redirectUri);
  if (back.origin !== callback.origin || back.pathname !== callback.pathname) {
    throw new Error('UTS authorization returned another callback; refusing the code');
  }
  const error = back.searchParams.get('error');
  if (error !== null) {
    throw new Error(
      `UTS authorization refused: ${error}${back.searchParams.get('error_description') === null ? '' : ` (${back.searchParams.get('error_description')})`}`
    );
  }
  if (back.searchParams.get('state') !== state) {
    throw new Error('UTS authorization returned another state; refusing the code');
  }
  const code = back.searchParams.get('code');
  if (code === null) throw new Error('UTS authorization returned no code');

  const exchange = await fetch(new URL('/token', issuer), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      DPoP: dpopProof(dpop, issuer, '/token'),
    },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: LOCAL_UTS_CLIENT_ID,
      code_verifier: verifier,
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = await tokenResponse(exchange);
  if (body.refresh_token === undefined) throw new Error('UTS issued no refresh grant');
  return {
    token: accessTokenFrom(body, scope),
    grant: {
      version: 1,
      subject: account.userId,
      email: account.email,
      scope,
      issuer,
      dpop: dpop.privateJwk,
      refreshToken: body.refresh_token,
    },
  };
}

async function refreshGrant(
  grant: StoredGrant,
  issuer: string
): Promise<LocalUtsAccessToken | null> {
  const dpop = importDpopKey(grant.dpop);
  const response = await fetch(new URL('/token', issuer), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      DPoP: dpopProof(dpop, issuer, '/token'),
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: grant.refreshToken,
      client_id: LOCAL_UTS_CLIENT_ID,
      scope: grant.scope,
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    const answer = await readJson(response);
    if (
      response.status === 400 &&
      answer.kind === 'json' &&
      answer.value.error === 'invalid_grant'
    ) {
      return null;
    }
    throw new Error(`UTS refresh answered ${response.status}${describeAnswer(answer)}`);
  }
  return accessTokenFrom(await tokenResponse(response), grant.scope);
}

async function tokenResponse(response: Response): Promise<z.infer<typeof TokenResponseSchema>> {
  const answer = await readJson(response);
  if (!response.ok) {
    throw new Error(`UTS token endpoint answered ${response.status}${describeAnswer(answer)}`);
  }
  if (answer.kind !== 'json') throw new Error('UTS token endpoint answered no JSON');
  const parsed = TokenResponseSchema.safeParse(answer.value);
  if (!parsed.success) throw new Error('UTS token endpoint answered an unexpected body');
  return parsed.data;
}

function accessTokenFrom(
  body: z.infer<typeof TokenResponseSchema>,
  requestedScope: LocalUtsScope
): LocalUtsAccessToken {
  const audience = audienceOfLocalUtsScope(requestedScope);
  const [issued] = body.issued_tokens;
  if (
    body.issued_tokens.length !== 1 ||
    issued === undefined ||
    body.scope !== requestedScope ||
    issued.scope !== requestedScope ||
    issued.audience !== audience
  ) {
    throw new Error(
      `UTS issued ${body.scope} for ${body.issued_tokens[0]?.audience ?? 'no audience'}; the seed requested exactly ${requestedScope} for ${audience}`
    );
  }
  const claims = claimsOf(body.access_token);
  return {
    token: body.access_token,
    audience,
    scope: requestedScope,
    expiresAt: typeof claims?.exp === 'number' ? claims.exp : nowSeconds() + body.expires_in,
    subject: typeof claims?.sub === 'string' ? claims.sub : '',
  };
}

function claimsOf(token: string): Record<string, unknown> | null {
  const segment = token.split('.')[1];
  if (segment === undefined) return null;
  try {
    const value: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function newDpopKey(): DpopKey {
  const { privateKey } = generateKeyPairSync('ed25519');
  const privateJwk = privateKey.export({ format: 'jwk' });
  const publicJwk = createPublicKey(privateKey).export({ format: 'jwk' });
  return { privateJwk, publicJwk };
}

function importDpopKey(jwk: JsonWebKey): DpopKey {
  const privateKey = importPrivateKey(jwk);
  return {
    privateJwk: jwk,
    publicJwk: createPublicKey(privateKey).export({ format: 'jwk' }),
  };
}

function appendDpopHeader(url: URL, dpop: DpopKey): void {
  url.searchParams.set(
    'dpop_jkt',
    createHash('sha256')
      .update(
        JSON.stringify({ crv: dpop.publicJwk.crv, kty: dpop.publicJwk.kty, x: dpop.publicJwk.x })
      )
      .digest('base64url')
  );
}

function importPrivateKey(jwk: JsonWebKey): KeyObject {
  return createPrivateKey({ key: jwk, format: 'jwk' });
}

function dpopProof(dpop: DpopKey, issuer: string, path: string): string {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
  const header = encode({ typ: 'dpop+jwt', alg: 'EdDSA', jwk: dpop.publicJwk });
  const payload = encode({
    jti: randomUUID(),
    htm: 'POST',
    htu: new URL(path, issuer).toString(),
    iat: nowSeconds(),
  });
  const signingInput = `${header}.${payload}`;
  const signature = signBytes(
    null,
    Buffer.from(signingInput, 'utf8'),
    importPrivateKey(dpop.privateJwk)
  ).toString('base64url');
  return `${signingInput}.${signature}`;
}

type Answer = { kind: 'json'; value: Record<string, unknown> } | { kind: 'empty' | 'text' };

async function readJson(response: Response): Promise<Answer> {
  const text = await response.text();
  if (text === '') return { kind: 'empty' };
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null
      ? { kind: 'json', value: value as Record<string, unknown> }
      : { kind: 'text' };
  } catch {
    return { kind: 'text' };
  }
}

function describeAnswer(answer: Answer): string {
  if (answer.kind !== 'json') return '';
  const error = answer.value.error;
  const description = answer.value.error_description;
  if (typeof error !== 'string') return '';
  return typeof description === 'string' ? ` (${error}: ${description})` : ` (${error})`;
}

function retryAfterSeconds(response: Response, answer: Answer, fallback: number): number {
  const header = Number(response.headers.get('retry-after'));
  if (Number.isInteger(header) && header > 0) return Math.min(header, 5);
  if (answer.kind === 'json') {
    const value = Number(answer.value.retry_after);
    if (Number.isInteger(value) && value > 0) return Math.min(value, 5);
  }
  return fallback;
}

function sleep(seconds: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, seconds * 1000);
  return promise;
}
