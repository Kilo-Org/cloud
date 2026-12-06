import { withDORetry } from '@kilocode/worker-utils';
import {
  BundleRequestSchema,
  JWKS_PATH,
  STS_BUNDLE_HTTP_PATH,
  STS_CLOUDFLARE_DEPLOY_TOKEN_HTTP_PATH,
  STS_CLOUDFLARE_DEPLOY_TOKEN_REVOKE_HTTP_PATH,
  STS_DB_MIGRATION_LEASE_HTTP_PATH,
  STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH,
  STS_FETCHED_AT_HEADER,
  STS_GITHUB_APP_TOKEN_HTTP_PATH,
  STS_STALE_HEADER,
  STS_TOKEN_HTTP_PATH,
  bundleResultHttpStatus,
  cloudflareDeployTokenResultHttpStatus,
  cloudflareDeployTokenRevokeResultHttpStatus,
  dbMigrationLeaseResultHttpStatus,
  dbMigrationLeaseRevokeResultHttpStatus,
  githubAppTokenResultHttpStatus,
  mintResultHttpStatus,
  type BundleRequest,
  type BundleResult,
  type CloudflareDeployTokenResult,
  type CloudflareDeployTokenRevokeResult,
  type DbMigrationLeaseResult,
  type DbMigrationLeaseRevokeResult,
  type GithubAppTokenResult,
  type MintResult,
} from '@kilocode/sts-contracts';
import { recordDenial } from './audit/denials';
import { serveBundle } from './broker';
import { serveStsFavicon } from './favicon';
import {
  BUNDLE_REQUEST_MAX_BODY_BYTES,
  DB_MIGRATION_LEASE_REQUEST_MAX_BODY_BYTES,
  DEPLOY_TOKEN_REQUEST_MAX_BODY_BYTES,
  GITHUB_APP_TOKEN_REQUEST_MAX_BODY_BYTES,
  JWKS_SNAPSHOT_CACHE_MS,
  TOKEN_JWKS_CACHE_MS,
  TOKEN_KEY_SET_DEADLINE_MS,
  TOKEN_REQUEST_MAX_BODY_BYTES,
  VERIFIER_RETRY_AFTER_SECONDS,
  WEBHOOK_MAX_BODY_BYTES,
} from './constants';
import {
  recordDbMigrationLeaseDenial,
  serveDbMigrationLease,
  serveDbMigrationLeaseRevoke,
} from './db-migration-leases/serve';
import {
  recordDeployTokenDenial,
  serveDeployToken,
  serveDeployTokenRevoke,
} from './deploy-tokens/serve';
import { recordGithubAppTokenDenial, serveGithubAppToken } from './github-app-tokens/serve';
import { getRefresherStub, getSignerStub, getTokenKeySetStub } from './dos/stubs';
import { errorName } from './dos/common';
import type { ManagerJwks } from './dos/SignerDO';
import type { TokenKeySetRead } from './dos/TokenKeySetDO';
import { MANAGER_JWKS_PATH, readConfig, type Env, type StsConfig } from './env';
import { JWKS_SNAPSHOT_PATH } from './jwks-snapshot';
import {
  IdentityVerifier,
  attestationExpired,
  type DeniedReason,
  type GithubRun,
  type IdentityProvider,
} from './identity/verify';
import { WebhookGate, type WebhookOutcome } from './infisical/webhook';
import type { PolicyIndex } from './policy/load';
import { callWithDeadline, deadlineFailureReason, plainCopy } from './rpc';
import { defaultMintAuthority, serveMint, type MintAuthority } from './tokens/mint';
import type { TokenJwk } from './tokens/key-ring';

/** Infisical posts `secrets.modified` for this environment here (README). */
export const MANAGER_WEBHOOK_PATH = '/manager-webhook';

/** The key set changes only when the signer key does, so an isolate serves it from memory. */
const JWKS_CACHE_MS = 5 * 60 * 1000;

/**
 * Plain data only, never a promise: workerd ties a promise to the request that created it, so a
 * request awaiting another request's pending call stalls when that request ends first.
 */
let jwksCache: { environment: string; jwks: ManagerJwks; expiresAt: number } | null = null;

/**
 * The service-token key set, plain data as above, with the revoked-kid list it was built under: a
 * change of that list (an emergency removal) rebuilds it, so the replacement keys show at once.
 */
let tokenJwksCache: {
  environment: string;
  revokedKids: string;
  keys: TokenJwk[];
  expiresAt: number;
} | null = null;

let gateCache: { environment: string; gate: WebhookGate } | null = null;

/**
 * Provider discovery and key sets are cached in the verifier, so one instance serves the isolate.
 */
let verifierCache: { key: string; policies: PolicyIndex; instance: IdentityVerifier } | null = null;

function jsonResponse(body: unknown, status: number, cacheControl: string): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': cacheControl },
  });
}

/** Maps a bundle result to its HTTP response; exported for the response-shape tests. */
export function bundleResponse(result: BundleResult): Response {
  const status = bundleResultHttpStatus(result);
  const headers = new Headers({ 'cache-control': 'no-store' });
  if (status === 401) headers.set('www-authenticate', 'Bearer');
  if (result.status === 'ok' || result.status === 'not_modified') {
    headers.set('etag', result.etag);
    headers.set(STS_STALE_HEADER, String(result.stale));
    headers.set(STS_FETCHED_AT_HEADER, result.fetchedAt);
  }
  if (result.status === 'unavailable') {
    headers.set('retry-after', String(result.retryAfterSeconds));
  }
  if (result.status === 'not_modified') return new Response(null, { status, headers });
  headers.set('content-type', 'application/json');
  return new Response(JSON.stringify(result), { status, headers });
}

function identityVerifier(config: StsConfig, policies: PolicyIndex): IdentityVerifier {
  const key = `${config.issuer}|${config.environment}`;
  const cached = verifierCache;
  if (cached !== null && cached.key === key && cached.policies === policies) {
    return cached.instance;
  }
  const instance = new IdentityVerifier({
    policies: policies.all(),
    environment: config.environment,
    audience: config.issuer,
    fetch: (input, init) => fetch(input, init),
  });
  verifierCache = { key, policies, instance };
  return instance;
}

function bearerToken(request: Request): string {
  const authorization = request.headers.get('authorization');
  if (authorization === null) return '';
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  return match?.[1]?.trim() ?? '';
}

/** Maps a mint result to its HTTP response; exported for the response-shape tests. */
export function mintResponse(result: MintResult): Response {
  const status = mintResultHttpStatus(result);
  const headers = new Headers({ 'cache-control': 'no-store', 'content-type': 'application/json' });
  if (status === 401) headers.set('www-authenticate', 'Bearer');
  if (result.status === 'unavailable') {
    headers.set('retry-after', String(result.retryAfterSeconds));
  }
  return new Response(JSON.stringify(result), { status, headers });
}

/** A route's body read deadline: a stalled upload is refused instead of holding the request. */
const BODY_READ_TIMEOUT_MS = 5_000;

/** Why a body read did not produce a document, or the document's text. */
type BodyReadResult =
  | { status: 'ok'; text: string }
  | { status: 'too_large' }
  | { status: 'timed_out' };

const BODY_TIMED_OUT = Symbol('body read timed out');

/**
 * Reads a request body up to `limit` bytes and stops reading past it, so a chunked body with no
 * Content-Length cannot make the isolate buffer it. Bounded by `timeoutMs`: a body that has not
 * finished arriving by then has its reader cancelled and is reported as `timed_out`. The deadline
 * is raced against each `read()`, so a stream that never settles cannot hold the request open.
 */
export async function readCappedText(
  request: Request,
  limit: number,
  timeoutMs = BODY_READ_TIMEOUT_MS
): Promise<BodyReadResult> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > limit) {
    void request.body?.cancel().catch(() => undefined);
    return { status: 'too_large' };
  }
  if (request.body === null) return { status: 'ok', text: '' };
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';
  const deadline = Promise.withResolvers<typeof BODY_TIMED_OUT>();
  const timer = setTimeout(() => {
    deadline.resolve(BODY_TIMED_OUT);
    // Abandon the upload; a cancel that never settles must not keep the route waiting.
    void reader.cancel().catch(() => undefined);
  }, timeoutMs);
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), deadline.promise]);
      if (next === BODY_TIMED_OUT) return { status: 'timed_out' };
      if (next.done) break;
      const chunk: unknown = next.value;
      if (!(chunk instanceof Uint8Array)) throw new TypeError('request body is not bytes');
      total += chunk.byteLength;
      if (total > limit) {
        void reader.cancel().catch(() => undefined);
        return { status: 'too_large' };
      }
      text += decoder.decode(chunk, { stream: true });
    }
  } finally {
    clearTimeout(timer);
  }
  return { status: 'ok', text: text + decoder.decode() };
}

/**
 * The body a route hands its serve: a parsed document of the route's own type, or why it is not
 * one. A route with its own schema supplies its reader; the default reads JSON and, when allowed,
 * an empty body as `{}`.
 */
type BodyRead<Body> = { status: 'ok'; body: Body } | { status: 'invalid_request' };

function jsonBody(text: string, emptyBodyIsObject: boolean): BodyRead<unknown> {
  const source = text === '' ? (emptyBodyIsObject ? '{}' : null) : text;
  if (source === null) return { status: 'invalid_request' };
  try {
    return { status: 'ok', body: JSON.parse(source) as unknown };
  } catch {
    return { status: 'invalid_request' };
  }
}

/**
 * A request that finds no fresh copy makes its own SignerDO call and stores the key set when it
 * lands; concurrent misses each make one call. A failed call is not cached.
 */
async function keySet(env: Env, config: StsConfig): Promise<Response> {
  const cached = jwksCache;
  if (
    cached !== null &&
    cached.environment === config.environment &&
    cached.expiresAt > Date.now()
  ) {
    return jsonResponse(cached.jwks, 200, 'public, max-age=300');
  }
  // Partial: only a workerd RPC result carries a disposer (see serveBundle in broker.ts).
  const fetched: ManagerJwks & Partial<Disposable> = await withDORetry(
    () => getSignerStub(env, config),
    stub => stub.getJwks(),
    'sts.getJwks'
  );
  // A plain copy (nested values are plain data after structured clone), then the result's disposer.
  const jwks: ManagerJwks = plainCopy(fetched);
  jwksCache = { environment: config.environment, jwks, expiresAt: Date.now() + JWKS_CACHE_MS };
  return jsonResponse(jwks, 200, 'public, max-age=300');
}

/**
 * The service-token key set (design 5.7): the next, current and retired-in-grace keys of every
 * token signer shard. A request that finds no fresh isolate copy makes ONE call, to the key-set
 * object (`TokenKeySetDO`), which holds the shards' keys as one document; the copy then serves
 * until `TOKEN_JWKS_CACHE_MS` after the shard reads that built that document, not after this
 * call, so the object's document and this copy together are never older than one period. A set
 * the object marks stale (a shard changed after the build read it, or a rebuild failed) answers
 * this request only and is not kept. Requests that find the copy stale at the same moment each
 * make the call (no promise is shared across requests). A kid listed in
 * `TOKEN_SIGNING_KIDS_REVOKED` is left out here as well as in the signer, so an emergency removal
 * never waits on an object, and a change of that list rebuilds the copy and the object's
 * document. The route answers `no-store`: a key-set removal is the only recall of an STS token
 * (design Q50), so no HTTP cache may hold the set, nor serve it stale while STS answers 503; only
 * the verifier's own 5-minute copy counts. A scheduled removal (a
 * retired key leaving the ring) can therefore reach verifiers up to 10 minutes later: up to 5
 * minutes from the shard read in the object's document and this copy, then up to 5 in the
 * verifier's. An emergency removal is filtered from every answer, so it reaches them within the
 * verifier's 5 minutes.
 */
async function tokenKeySetKeys(env: Env, config: StsConfig): Promise<TokenJwk[] | null> {
  const cached = tokenJwksCache;
  const revokedKids = config.revokedTokenKids.join(',');
  let keys: TokenJwk[];
  if (
    cached !== null &&
    cached.environment === config.environment &&
    cached.revokedKids === revokedKids &&
    cached.expiresAt > Date.now()
  ) {
    keys = cached.keys;
  } else {
    const outcome = await callWithDeadline(
      async (): Promise<TokenKeySetRead> =>
        await withDORetry(
          () => getTokenKeySetStub(env, config),
          async (stub): Promise<TokenKeySetRead> => await stub.read(config.revokedTokenKids),
          'sts.readTokenKeySet'
        ),
      TOKEN_KEY_SET_DEADLINE_MS
    );
    if (outcome.status !== 'answered' || outcome.value.status !== 'ok') {
      console.warn('sts: token key set could not be loaded', {
        outcome: outcome.status === 'answered' ? outcome.value.status : outcome.status,
        reason: deadlineFailureReason(outcome),
      });
      return null;
    }
    const { builtAt, stale } = outcome.value;
    // A set past its period on arrival (it aged in transit) is no set: answer as if none came.
    if (builtAt + TOKEN_JWKS_CACHE_MS <= Date.now()) {
      console.warn('sts: token key set could not be loaded', {
        outcome: 'expired_on_arrival',
        reason: 'none',
      });
      return null;
    }
    keys = outcome.value.keys.map(key => ({ ...key }));
    // A stale set answers this request only; whatever copy the isolate holds stays as it is.
    if (!stale) {
      tokenJwksCache = {
        environment: config.environment,
        revokedKids,
        keys,
        // On a clock behind the object's, the copy still expires one period after this call.
        expiresAt: Math.min(builtAt, Date.now()) + TOKEN_JWKS_CACHE_MS,
      };
    }
  }
  return keys.filter(key => !config.revokedTokenKids.includes(key.kid));
}

/**
 * The ordinary key-set route: the same filtered keys the snapshot signs, or 503 when the key-set
 * object could not load a fresh set.
 */
async function tokenKeySet(env: Env, config: StsConfig): Promise<Response> {
  const keys = await tokenKeySetKeys(env, config);
  return keys === null ? unavailableResponse() : jsonResponse({ keys }, 200, 'no-store');
}

let signedSnapshotCache:
  | { issuer: string; version: string; revokedKids: string; jws: string; expiresAt: number }
  | undefined;

/**
 * `GET /.well-known/jwks-snapshot`: the same filtered key set the ordinary route serves, signed
 * by the key-set object's dedicated Ed25519 key as a compact JWS (`application/jose`), with
 * `issued_at` fixed before any key read and `expires_at` exactly the contract's maximum lifetime
 * later. An environment without a key version serves the route off (404); an enabled route whose
 * key-set object cannot sign answers 503, never a partial or unsigned body.
 */
async function jwksSnapshot(env: Env, config: StsConfig): Promise<Response> {
  const keyVersion = config.jwksSnapshotKeyVersion;
  if (keyVersion === null) {
    return new Response('not found', { status: 404, headers: { 'cache-control': 'no-store' } });
  }

  const revokedKids = config.revokedTokenKids.join(',');
  const cached = signedSnapshotCache;
  if (
    cached?.issuer === config.issuer &&
    cached.version === keyVersion &&
    cached.revokedKids === revokedKids &&
    cached.expiresAt > Date.now()
  ) {
    return snapshotResponse(cached.jws);
  }

  const result = await callWithDeadline(
    () =>
      withDORetry(
        () => getTokenKeySetStub(env, config),
        stub => stub.signSnapshot(keyVersion, config.revokedTokenKids),
        'sts.signJwksSnapshot'
      ),
    TOKEN_KEY_SET_DEADLINE_MS
  );
  if (result.status !== 'answered' || typeof result.value?.jws !== 'string') {
    console.warn('sts: jwks snapshot is unavailable');
    return unavailableResponse();
  }
  const { jws, cacheUntil } = result.value;
  if (cacheUntil !== undefined && cacheUntil > Date.now()) {
    signedSnapshotCache = {
      issuer: config.issuer,
      version: keyVersion,
      revokedKids,
      jws,
      expiresAt: Math.min(cacheUntil, Date.now() + JWKS_SNAPSHOT_CACHE_MS),
    };
  }
  return snapshotResponse(jws);
}

function snapshotResponse(jws: string): Response {
  return new Response(jws, {
    status: 200,
    headers: { 'content-type': 'application/jose', 'cache-control': 'no-store' },
  });
}

/** Maps a mint route's answer; a verifier refusal is the same 401 as a bad token. */
function mintRouteResponse(result: MintResult | RouteRefusal): Response {
  switch (result.status) {
    case 'denied':
      return mintResponse({ status: 'identity_rejected' });
    case 'invalid_request':
      return mintResponse({ status: 'invalid_request' });
    default:
      return mintResponse(result);
  }
}

/** Maps a bundle route's answer, keeping its own 400 and `unavailable` shapes. */
function bundleRouteResponse(result: BundleResult | RouteRefusal): Response {
  switch (result.status) {
    case 'denied':
      return bundleResponse({ status: 'denied', reason: result.reason });
    case 'invalid_request':
      return jsonResponse({ error: 'invalid_request' }, 400, 'no-store');
    case 'unavailable':
      return 'reason' in result
        ? bundleResponse(result)
        : bundleResponse({
            status: 'unavailable',
            reason: 'internal',
            retryAfterSeconds: result.retryAfterSeconds,
          });
    default:
      return bundleResponse(result);
  }
}

/**
 * `POST /v1/token`: a provider OIDC token in `Authorization`, a mint request as the body. A verified
 * identity the verifier refused is refused whole and audited as one token denial with the
 * verifier's own reason; its name never reaches the policy check. The body is read only after the
 * token verified.
 */
async function tokenRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  config: StsConfig,
  authority: MintAuthority
): Promise<Response> {
  return await oidcRoute<unknown, MintResult>(request, ctx, config, authority.policies, {
    route: 'token',
    maxBodyBytes: TOKEN_REQUEST_MAX_BODY_BYTES,
    denyIdentity: (subject, reason, waitUntil) => {
      const hop = recordDenial(env, config, {
        kind: 'token',
        channel: 'http',
        reason,
        actor: subject.workload,
        claims: subject.claims,
      });
      if (hop !== null) waitUntil(hop);
    },
    serve: (caller, body, waitUntil) =>
      serveMint(env, config, {
        caller: {
          channel: 'http',
          workload: caller.workload,
          identity: caller.provider,
          ...(caller.vercelTarget === undefined ? {} : { vercelTarget: caller.vercelTarget }),
          attestationExp: caller.attestationExp,
          claims: caller.claims,
        },
        request: body,
        waitUntil,
        authority,
      }),
    respond: mintRouteResponse,
  });
}

/**
 * `POST /v1/bundle`: a provider OIDC token in `Authorization`, a bundle request as the body. Same
 * prefix as every route; the body is validated as a bundle request before the hop.
 */
async function bundleRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  config: StsConfig,
  authority: MintAuthority
): Promise<Response> {
  return await oidcRoute<BundleRequest, BundleResult>(request, ctx, config, authority.policies, {
    route: 'bundle',
    maxBodyBytes: BUNDLE_REQUEST_MAX_BODY_BYTES,
    tooLargeResponse: () => jsonResponse({ error: 'too_large' }, 413, 'no-store'),
    readBody: text => {
      if (text.trim() === '') return { status: 'ok', body: {} };
      let document: unknown;
      try {
        document = JSON.parse(text);
      } catch {
        return { status: 'invalid_request' };
      }
      const parsed = BundleRequestSchema.safeParse(document);
      return parsed.success ? { status: 'ok', body: parsed.data } : { status: 'invalid_request' };
    },
    denyIdentity: (subject, reason, waitUntil) => {
      const hop = recordDenial(env, config, {
        kind: 'bundle',
        channel: 'http',
        reason,
        actor: subject.workload,
        claims: subject.claims,
      });
      if (hop !== null) waitUntil(hop);
    },
    serve: (caller: VerifiedHttpCaller, body: BundleRequest) =>
      serveBundle(env, config, caller.workload, body, {
        channel: 'http',
        run: caller.run,
        vercelTarget: caller.vercelTarget,
      }),
    respond: bundleRouteResponse,
  });
}

/** Maps a deploy-token answer to its HTTP response; exported for the response-shape tests. */
export function deployTokenResponse(result: CloudflareDeployTokenResult): Response {
  return noStoreJson(result, cloudflareDeployTokenResultHttpStatus(result));
}

/** Maps a deploy-token revoke answer to its HTTP response. */
export function deployTokenRevokeResponse(result: CloudflareDeployTokenRevokeResult): Response {
  return noStoreJson(result, cloudflareDeployTokenRevokeResultHttpStatus(result));
}

/** Maps a GitHub App token answer to its HTTP response; exported for the response-shape tests. */
export function githubAppTokenResponse(result: GithubAppTokenResult): Response {
  return noStoreJson(result, githubAppTokenResultHttpStatus(result));
}

/** Maps a DB migration lease answer to its HTTP response; exported for response-shape tests. */
export function dbMigrationLeaseResponse(result: DbMigrationLeaseResult): Response {
  return noStoreJson(result, dbMigrationLeaseResultHttpStatus(result));
}

/** Maps a DB migration lease revoke answer to its HTTP response. */
export function dbMigrationLeaseRevokeResponse(result: DbMigrationLeaseRevokeResult): Response {
  return noStoreJson(result, dbMigrationLeaseRevokeResultHttpStatus(result));
}

function noStoreJson(result: object, status: number): Response {
  const headers = new Headers({ 'cache-control': 'no-store', 'content-type': 'application/json' });
  if (status === 401) headers.set('www-authenticate', 'Bearer');
  if ('retryAfterSeconds' in result) headers.set('retry-after', String(result.retryAfterSeconds));
  return new Response(JSON.stringify(result), { status, headers });
}

/** The answers a route gives before its own logic runs. */
type RouteRefusal =
  | { status: 'denied'; reason: DeniedReason }
  | { status: 'unavailable'; retryAfterSeconds: number }
  | { status: 'invalid_request' };

/** A caller whose provider token verified and named a policy. */
type VerifiedHttpCaller = {
  workload: string;
  provider: IdentityProvider;
  run: GithubRun | null;
  vercelTarget?: string;
  attestationExp: number;
  claims: Record<string, string>;
};

/**
 * How a route reads its body: its own reader, typed to the body its `serve` takes, or the default
 * JSON reader. A route picks one; the two never combine.
 */
type RouteBodyHandler<Body, Result> =
  | {
      readBody: (text: string) => BodyRead<Body>;
      emptyBodyIsObject?: never;
      serve: (
        caller: VerifiedHttpCaller,
        body: Body,
        waitUntil: (promise: Promise<unknown>) => void
      ) => Promise<Result>;
    }
  | {
      readBody?: never;
      emptyBodyIsObject?: boolean;
      serve: (
        caller: VerifiedHttpCaller,
        body: unknown,
        waitUntil: (promise: Promise<unknown>) => void
      ) => Promise<Result>;
    };

/**
 * Every route that authenticates a provider OIDC token in `Authorization` and then reads a JSON
 * body: `/v1/token`, `/v1/bundle`, the Cloudflare deploy-token mint and revoke, the GitHub App
 * token, and the DB migration lease mint and revoke. A token that did not verify is refused and
 * only logged; a verified identity the verifier refused is audited as a denial of the route's
 * kind with the verifier's reason; and the body (at most `maxBodyBytes`) is read only after the
 * token verified. `Body` is the route's parsed body: its own reader produces it, or the default
 * JSON reader yields `unknown`.
 */
async function oidcRoute<Body, Result>(
  request: Request,
  ctx: ExecutionContext,
  config: StsConfig,
  policies: PolicyIndex,
  route: {
    route: string;
    maxBodyBytes: number;
    /** A body above `maxBodyBytes`; the default is the CI routes' 413 shape. */
    tooLargeResponse?: () => Response;
    denyIdentity: (
      subject: { workload: string; claims: Record<string, string> },
      reason: DeniedReason,
      waitUntil: (promise: Promise<unknown>) => void
    ) => void;
    respond: (result: Result | RouteRefusal) => Response;
  } & RouteBodyHandler<Body, Result>
): Promise<Response> {
  const waitUntil = (promise: Promise<unknown>) => ctx.waitUntil(promise);
  const { respond } = route;
  const token = bearerToken(request);
  if (token.length === 0) {
    // A CI job with no token would otherwise get a 401 with no trace of it anywhere.
    console.warn(`sts: ${route.route} request refused: no bearer token`, {
      stage: 'authorization',
      outcome: 'missing',
      issuer: config.issuer,
    });
    return respond({ status: 'denied', reason: 'identity_rejected' });
  }

  const started = performance.now();
  const outcome = await identityVerifier(config, policies).verify(token);
  if (outcome.status === 'unavailable') {
    console.warn(`sts: ${route.route} request refused: provider lookup failed`, {
      stage: outcome.stage,
      outcome: outcome.outcome,
      issuer: config.issuer,
      elapsedMs: Math.round(performance.now() - started),
      retryAfterSeconds: VERIFIER_RETRY_AFTER_SECONDS,
    });
    return respond({ status: 'unavailable', retryAfterSeconds: VERIFIER_RETRY_AFTER_SECONDS });
  }
  if (outcome.status === 'denied') {
    const { subject } = outcome;
    if (subject === undefined) {
      console.warn(`sts: ${route.route} request refused: token not verified`, {
        environment: config.environment,
        reason: outcome.reason,
      });
    } else {
      route.denyIdentity(
        { workload: subject.actor, claims: { provider: subject.provider, ...subject.claims } },
        outcome.reason,
        waitUntil
      );
    }
    return respond({ status: 'denied', reason: outcome.reason });
  }
  const caller: VerifiedHttpCaller = {
    workload: outcome.workload,
    provider: outcome.provider,
    run: outcome.run,
    ...(outcome.vercelTarget === undefined ? {} : { vercelTarget: outcome.vercelTarget }),
    attestationExp: outcome.attestationExp,
    claims: { provider: outcome.provider },
  };

  const body = await readCappedText(request, route.maxBodyBytes);
  if (body.status === 'timed_out') {
    // The body never finished arriving: the caller may retry the whole request.
    console.warn(`sts: ${route.route} request refused: body read timed out`, {
      stage: 'body',
      outcome: 'timed_out',
    });
    return jsonResponse({ error: 'request_timeout' }, 408, 'no-store');
  }
  if (body.status === 'too_large') {
    return route.tooLargeResponse === undefined
      ? jsonResponse({ status: 'invalid_request' }, 413, 'no-store')
      : route.tooLargeResponse();
  }
  // The attestation may have aged out while the body arrived (a slow upload): recheck with the
  // verifier's clock tolerance before a CI credential starts its own request clock.
  if (attestationExpired(caller.attestationExp, Math.floor(Date.now() / 1000))) {
    console.warn(`sts: ${route.route} request refused: attestation expired during the read`, {
      stage: 'attestation',
      outcome: 'expired',
      environment: config.environment,
    });
    route.denyIdentity(
      { workload: caller.workload, claims: caller.claims },
      'identity_rejected',
      waitUntil
    );
    return respond({ status: 'denied', reason: 'identity_rejected' });
  }
  if (route.readBody !== undefined) {
    const parsed = route.readBody(body.text);
    if (parsed.status !== 'ok') return respond(parsed);
    return respond(await route.serve(caller, parsed.body, waitUntil));
  }
  const parsed = jsonBody(body.text, route.emptyBodyIsObject ?? false);
  if (parsed.status !== 'ok') return respond(parsed);
  return respond(await route.serve(caller, parsed.body, waitUntil));
}

function webhookGate(config: StsConfig): WebhookGate {
  const cached = gateCache;
  if (cached !== null && cached.environment === config.environment) return cached.gate;
  const gate = new WebhookGate({ now: () => Date.now() });
  gateCache = { environment: config.environment, gate };
  return gate;
}

/**
 * The Worker checks size and signature itself; only a verified `secrets.modified` for this
 * environment costs a refresher hop. Once the isolate holds the secret, a forged request costs at
 * most one secret reload per isolate per minute; before that, each request that finds no secret
 * loads it (WebhookGate).
 */
async function managerWebhook(request: Request, env: Env, config: StsConfig): Promise<Response> {
  const signature = request.headers.get('x-infisical-signature');
  if (signature === null || !/^t=\d{1,16};[0-9a-f]{64}$/.test(signature)) {
    return jsonResponse({ error: 'invalid_signature' }, 401, 'no-store');
  }
  const body = await readCappedText(request, WEBHOOK_MAX_BODY_BYTES);
  if (body.status === 'timed_out') {
    return jsonResponse({ error: 'request_timeout' }, 408, 'no-store');
  }
  if (body.status === 'too_large') return jsonResponse({ error: 'too_large' }, 413, 'no-store');
  let outcome: WebhookOutcome;
  try {
    outcome = await webhookGate(config).verify(body.text, signature, {
      loadSecret: () =>
        withDORetry(
          () => getRefresherStub(env, config),
          stub => stub.webhookSecret(),
          'sts.webhookSecret'
        ),
      projectId: config.manager.projectId,
      environmentSlug: config.manager.environmentSlug,
    });
  } catch (error) {
    console.warn('sts: manager webhook secret could not be loaded', {
      reason: errorName(error),
    });
    return unavailableResponse();
  }
  if (outcome.status === 'rejected') {
    return jsonResponse({ error: 'invalid_signature' }, 401, 'no-store');
  }
  if (outcome.status === 'refresh') {
    try {
      await withDORetry(
        () => getRefresherStub(env, config),
        stub => stub.requestWebhookRefresh(),
        'sts.requestWebhookRefresh'
      );
    } catch (error) {
      console.warn('sts: manager webhook refresh request failed', {
        reason: errorName(error),
      });
      return unavailableResponse();
    }
  }
  return jsonResponse({ status: outcome.status }, 200, 'no-store');
}

function unavailableResponse(): Response {
  return new Response(JSON.stringify({ error: 'temporarily_unavailable' }), {
    status: 503,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'retry-after': String(VERIFIER_RETRY_AFTER_SECONDS),
    },
  });
}

/**
 * Every HTTP route. `authority` (the policies and scope registry) is the shipped one in a
 * deployment; a test fixture passes its own.
 */
export async function handleRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  authority: MintAuthority = defaultMintAuthority
): Promise<Response> {
  const config = readConfig(env);
  const { pathname } = new URL(request.url);

  const favicon = serveStsFavicon(request.method, pathname);
  if (favicon !== null) return favicon;

  if (request.method === 'GET' && pathname === MANAGER_JWKS_PATH) {
    return await keySet(env, config);
  }
  if (request.method === 'GET' && pathname === JWKS_PATH) {
    return await tokenKeySet(env, config);
  }
  if (request.method === 'GET' && pathname === JWKS_SNAPSHOT_PATH) {
    return await jwksSnapshot(env, config);
  }
  if (request.method === 'POST' && pathname === STS_TOKEN_HTTP_PATH) {
    return await tokenRequest(request, env, ctx, config, authority);
  }
  if (request.method === 'POST' && pathname === STS_BUNDLE_HTTP_PATH) {
    return await bundleRequest(request, env, ctx, config, authority);
  }
  if (request.method === 'POST' && pathname === STS_CLOUDFLARE_DEPLOY_TOKEN_HTTP_PATH) {
    const { policies } = authority;
    return await oidcRoute<unknown, CloudflareDeployTokenResult>(request, ctx, config, policies, {
      route: 'deploy token',
      maxBodyBytes: DEPLOY_TOKEN_REQUEST_MAX_BODY_BYTES,
      emptyBodyIsObject: true,
      denyIdentity: (subject, reason, waitUntil) =>
        recordDeployTokenDenial(env, config, subject, waitUntil, reason, 'create'),
      serve: (caller, body, waitUntil) =>
        serveDeployToken(env, config, {
          caller: { ...caller, identity: caller.provider },
          request: body,
          policies,
          waitUntil,
        }),
      respond: deployTokenResponse,
    });
  }
  if (request.method === 'POST' && pathname === STS_CLOUDFLARE_DEPLOY_TOKEN_REVOKE_HTTP_PATH) {
    return await oidcRoute<unknown, CloudflareDeployTokenRevokeResult>(
      request,
      ctx,
      config,
      authority.policies,
      {
        route: 'deploy token revoke',
        maxBodyBytes: DEPLOY_TOKEN_REQUEST_MAX_BODY_BYTES,
        denyIdentity: (subject, reason, waitUntil) =>
          recordDeployTokenDenial(env, config, subject, waitUntil, reason, 'revoke'),
        serve: (caller, body, waitUntil) =>
          serveDeployTokenRevoke(env, config, {
            caller: { ...caller, identity: caller.provider },
            request: body,
            waitUntil,
          }),
        respond: deployTokenRevokeResponse,
      }
    );
  }
  if (request.method === 'POST' && pathname === STS_GITHUB_APP_TOKEN_HTTP_PATH) {
    const { policies } = authority;
    return await oidcRoute<unknown, GithubAppTokenResult>(request, ctx, config, policies, {
      route: 'github app token',
      maxBodyBytes: GITHUB_APP_TOKEN_REQUEST_MAX_BODY_BYTES,
      emptyBodyIsObject: true,
      denyIdentity: (subject, reason, waitUntil) =>
        recordGithubAppTokenDenial(env, config, subject, waitUntil, reason),
      serve: (caller, body, waitUntil) =>
        serveGithubAppToken(env, config, {
          caller: { ...caller, identity: caller.provider },
          request: body,
          policies,
          waitUntil,
        }),
      respond: githubAppTokenResponse,
    });
  }
  if (request.method === 'POST' && pathname === STS_DB_MIGRATION_LEASE_HTTP_PATH) {
    const { policies } = authority;
    return await oidcRoute<unknown, DbMigrationLeaseResult>(request, ctx, config, policies, {
      route: 'db migration lease',
      maxBodyBytes: DB_MIGRATION_LEASE_REQUEST_MAX_BODY_BYTES,
      emptyBodyIsObject: true,
      denyIdentity: (subject, reason, waitUntil) =>
        recordDbMigrationLeaseDenial(env, config, subject, waitUntil, reason, 'create'),
      serve: (caller, body, waitUntil) =>
        serveDbMigrationLease(env, config, {
          caller: { ...caller, identity: caller.provider },
          request: body,
          policies,
          waitUntil,
        }),
      respond: dbMigrationLeaseResponse,
    });
  }
  if (request.method === 'POST' && pathname === STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH) {
    return await oidcRoute<unknown, DbMigrationLeaseRevokeResult>(
      request,
      ctx,
      config,
      authority.policies,
      {
        route: 'db migration lease revoke',
        maxBodyBytes: DB_MIGRATION_LEASE_REQUEST_MAX_BODY_BYTES,
        denyIdentity: (subject, reason, waitUntil) =>
          recordDbMigrationLeaseDenial(env, config, subject, waitUntil, reason, 'revoke'),
        serve: (caller, body, waitUntil) =>
          serveDbMigrationLeaseRevoke(env, config, {
            caller: { ...caller, identity: caller.provider },
            request: body,
            waitUntil,
          }),
        respond: dbMigrationLeaseRevokeResponse,
      }
    );
  }
  if (request.method === 'POST' && pathname === MANAGER_WEBHOOK_PATH) {
    return await managerWebhook(request, env, config);
  }
  return new Response('not found', { status: 404 });
}
