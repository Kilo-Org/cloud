import {
  BundleRequestSchema,
  JWKS_PATH,
  SECRET_CRUD_MAX_BODY_BYTES,
  STS_AUTHORIZATION_SERVER_METADATA_PATH,
  STS_BUNDLE_HTTP_PATH,
  STS_CLOUDFLARE_DEPLOY_TOKEN_HTTP_PATH,
  STS_CLOUDFLARE_DEPLOY_TOKEN_REVOKE_HTTP_PATH,
  STS_DB_MIGRATION_LEASE_HTTP_PATH,
  STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH,
  STS_FETCHED_AT_HEADER,
  STS_GITHUB_APP_TOKEN_HTTP_PATH,
  STS_OAUTH_TOKEN_HTTP_PATH,
  STS_PROTECTED_RESOURCE_METADATA_PATH,
  STS_STALE_HEADER,
  STS_TOKEN_HTTP_PATH,
  bundleResultHttpStatus,
  cloudflareDeployTokenResultHttpStatus,
  cloudflareDeployTokenRevokeResultHttpStatus,
  dbMigrationLeaseResultHttpStatus,
  dbMigrationLeaseRevokeResultHttpStatus,
  githubAppTokenResultHttpStatus,
  MintRequestSchema,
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
import { readBoundedBody } from '@kilocode/worker-utils';
import { z } from 'zod';
import { recordDenial } from './audit/denials';
import { serveBundle } from './broker';
import { serveStsFavicon } from './favicon';
import {
  BUNDLE_REQUEST_MAX_BODY_BYTES,
  DB_MIGRATION_LEASE_REQUEST_MAX_BODY_BYTES,
  DEPLOY_TOKEN_REQUEST_MAX_BODY_BYTES,
  GITHUB_APP_TOKEN_REQUEST_MAX_BODY_BYTES,
  JWKS_SNAPSHOT_HTTP_CACHE_MS,
  TOKEN_JWKS_CACHE_MS,
  TOKEN_KEY_SET_DEADLINE_MS,
  TOKEN_REQUEST_MAX_BODY_BYTES,
  TOKEN_SIGNER_RETRY_AFTER_SECONDS,
  VERIFIER_RETRY_AFTER_SECONDS,
  WEBHOOK_MAX_BODY_BYTES,
  WEBHOOK_REFRESHER_DEADLINE_MS,
} from './constants';
import { DPOP_REPLAY_LIFETIME_SECONDS, verifyDpopProof } from '@kilocode/verify';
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
import { mintDoCapability } from './dos/capability-auth';
import { getRefresherStub, getSignerStub, getTokenKeySetStub } from './dos/stubs';
import { errorName } from './dos/common';
import type { ManagerJwks } from './dos/SignerDO';
import type { TokenKeySetRead } from './dos/TokenKeySetDO';
import { MANAGER_JWKS_PATH, readConfig, type Env, type StsConfig } from './env';
import { JWKS_SNAPSHOT_PATH } from './jwks-snapshot';
import { stsAuthorizationServerMetadata, stsProtectedResourceMetadata } from './metadata';
import { handleOAuthTokenExchange } from './oauth-token-exchange';
import {
  IdentityVerifier,
  attestationExpired,
  type DeniedReason,
  type GithubRun,
  type IdentityProvider,
} from './identity/verify';
import { WebhookGate, type WebhookOutcome } from './infisical/webhook';
import type { PolicyIndex } from './policy/load';
import { callWithDeadline, deadlineFailureReason, type DeadlineOutcome } from './rpc';
import { defaultMintAuthority, serveMint, type MintAuthority } from './tokens/mint';
import type { TokenJwk } from './tokens/key-ring';
import { handleSecretCrudRequest, isSecretCrudPath } from './secret-crud/http';
import { parseTraceContext, runWithTraceContext } from './trace';
import type { BodyReadResult } from './types';

const decoder = new TextDecoder();

/** Infisical posts `secrets.modified` for this environment here (README). */
export const MANAGER_WEBHOOK_PATH = '/manager-webhook';

/** The key set changes only when the signer key does, so an isolate serves it from memory this long. */
const JWKS_CACHE_SECONDS = 300;
const JWKS_CACHE_MS = JWKS_CACHE_SECONDS * 1000;
const JWKS_CACHE_CONTROL = `public, max-age=${JWKS_CACHE_SECONDS}`;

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

/** Test seam: drops the isolate's cached webhook gate so each test starts cold. */
export function clearWebhookGateCache(): void {
  gateCache = null;
}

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
    policyIndex: policies,
    environment: config.environment,
    audience: config.issuer,
    fetch: (input, init) => fetch(input, init),
  });
  verifierCache = { key, policies, instance };
  return instance;
}

/** RFC 6750 section 2.1: `Bearer` (case-insensitive, RFC 9110 §11.1), 1*SP, and a b64token. */
const BEARER_HEADER = /^Bearer +([A-Za-z0-9\-._~+/]+=*)$/i;

function bearerToken(request: Request): string {
  const authorization = request.headers.get('authorization');
  if (authorization === null) return '';
  return BEARER_HEADER.exec(authorization)?.[1] ?? '';
}

/** Maps a mint result to its HTTP response; exported for the response-shape tests. */
export function mintResponse(result: MintResult): Response {
  return noStoreJson(result, mintResultHttpStatus(result));
}

/** A route's body read deadline: a stalled upload is refused instead of holding the request. */
const BODY_READ_TIMEOUT_MS = 5_000;

/**
 * Reads a request body up to `limit` bytes and stops reading past it, so a chunked body with no
 * Content-Length cannot make the isolate buffer it. Bounded by `timeoutMs`: a body that has not
 * finished arriving by then is cancelled and reported as `timed_out`, so a stream that never
 * settles cannot hold the request open.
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
  const read = await readBoundedBody(request.body, limit, { deadlineMs: timeoutMs });
  if (read.ok) return { status: 'ok', text: decoder.decode(read.bytes) };
  if (read.reason === 'too_large') return { status: 'too_large' };
  if (read.reason === 'timeout') return { status: 'timed_out' };
  throw new TypeError('request body read failed');
}

/** A route body read as JSON and left unchecked: the route's serve validates it itself. */
const ANY_JSON = z.unknown();

export type JsonHttpRoute<Body> = {
  readonly maxBodyBytes: number;
  readonly schema: z.ZodType<Body>;
  readonly emptyBody?: 'blank' | 'empty';
  readonly refused?: (status: 400 | 413) => Response;
};
export const TOKEN_HTTP_ROUTE = {
  maxBodyBytes: TOKEN_REQUEST_MAX_BODY_BYTES,
  schema: ANY_JSON,
} satisfies JsonHttpRoute<unknown>;
export const BUNDLE_HTTP_ROUTE = {
  maxBodyBytes: BUNDLE_REQUEST_MAX_BODY_BYTES,
  emptyBody: 'blank',
  schema: BundleRequestSchema,
  refused: (status: 400 | 413) =>
    jsonResponse({ error: status === 413 ? 'too_large' : 'invalid_request' }, status, 'no-store'),
} satisfies JsonHttpRoute<BundleRequest>;

export async function serveJsonRoute<Body>(
  request: Request,
  route: JsonHttpRoute<Body>,
  serve: (body: Body) => Promise<Response>,
  hooks?: { onTimeout?: () => void; afterRead?: () => Response | null }
): Promise<Response> {
  const refuse = (status: 400 | 413) =>
    route.refused?.(status) ?? jsonResponse({ status: 'invalid_request' }, status, 'no-store');
  const raw = await readCappedText(request, route.maxBodyBytes);
  if (raw.status === 'timed_out') {
    hooks?.onTimeout?.();
    return jsonResponse({ error: 'request_timeout' }, 408, 'no-store');
  }
  if (raw.status === 'too_large') return refuse(413);
  const refused = hooks?.afterRead?.();
  if (refused) return refused;
  const empty = route.emptyBody === 'blank' ? raw.text.trim() === '' : raw.text === '';
  let document: unknown;
  try {
    document = JSON.parse(empty && route.emptyBody ? '{}' : raw.text);
  } catch {
    return refuse(400);
  }
  const parsed = route.schema.safeParse(document);
  return parsed.success ? await serve(parsed.data) : refuse(400);
}

/**
 * Plain-data in-flight marker for a public key cache fill (never a promise: workerd ties a
 * promise to the request that created it, so a follower awaiting another request's pending
 * call stalls when that request ends first). The first miss for a key stamps the marker;
 * followers poll briefly for the cache the owner fills. If the owner fails or outlives the
 * poll window, one follower takes over and the rest answer retryable 503 instead of each
 * making their own call.
 */
type SingleFlightMarker = {
  key: string;
  startedAt: number;
  ownerDone: boolean;
  takeover: boolean;
};

type SingleFlightSlot = { current: SingleFlightMarker | null };

/** Follower poll delays between cache checks while an owner fills a public key cache (465 ms max). */
const SINGLE_FLIGHT_FOLLOWER_DELAYS_MS = [15, 30, 60, 120, 240] as const;

const keySetFlight: SingleFlightSlot = { current: null };
const tokenKeySetFlight: SingleFlightSlot = { current: null };

/**
 * Serves a cached public key value or fills it through one plain-data single-flight marker:
 * concurrent misses poll the cache on a bounded timer (never the owner's promise), exit early
 * when the owner finishes or a replacement owner appears, and allow at most one follower per
 * polling cohort to take over. Failed or uncacheable fills return null without writing the cache.
 * A slot a failed owner cleared only lets one follower take over when the caller passes
 * `takeoverAfterOwnerFailure`; otherwise waiting followers answer retryable unavailable.
 */
async function loadSingleFlight<T>(
  slot: SingleFlightSlot,
  key: string,
  readCache: () => T | null,
  load: () => Promise<T | null>,
  options: { takeoverAfterOwnerFailure: boolean }
): Promise<T | null> {
  const hit = readCache();
  if (hit !== null) return hit;

  const inFlightAtArrival = slot.current;
  if (
    inFlightAtArrival?.key === key &&
    !inFlightAtArrival.ownerDone &&
    Date.now() - inFlightAtArrival.startedAt < TOKEN_KEY_SET_DEADLINE_MS
  ) {
    for (const pollMs of SINGLE_FLIGHT_FOLLOWER_DELAYS_MS) {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, pollMs);
      await promise;
      const filled = readCache();
      if (filled !== null) return filled;
      const marker = slot.current;
      // A replacement owner took over the same key: keep polling for its fill, but remember
      // this cohort already spent its one takeover so it cannot fan out if the replacement fails.
      if (
        marker !== null &&
        marker !== inFlightAtArrival &&
        marker.key === key &&
        !marker.ownerDone
      ) {
        inFlightAtArrival.takeover = true;
      }
      if (
        marker?.key !== key ||
        marker.ownerDone ||
        Date.now() - marker.startedAt >= TOKEN_KEY_SET_DEADLINE_MS
      ) {
        break;
      }
    }
    const filled = readCache();
    if (filled !== null) return filled;
    // At most one follower per polling cohort takes over; leave a different active owner
    // alone rather than overwrite its marker, and send the rest to retryable 503. A failed
    // owner's cleared slot only permits a takeover where the caller opts in.
    if (
      inFlightAtArrival.takeover ||
      (slot.current === null && !options.takeoverAfterOwnerFailure) ||
      (slot.current !== null && slot.current !== inFlightAtArrival)
    ) {
      return null;
    }
    inFlightAtArrival.takeover = true;
  }

  // Owner path: stamp the marker before the first await so concurrent followers see it.
  // A stalled predecessor's marker is replaced; its `finally` clears only its own stamp.
  const marker: SingleFlightMarker = {
    key,
    startedAt: Date.now(),
    ownerDone: false,
    takeover: false,
  };
  slot.current = marker;
  try {
    return await load();
  } finally {
    marker.ownerDone = true;
    if (slot.current === marker) slot.current = null;
  }
}

/**
 * A request that finds no fresh copy makes its own SignerDO call and stores the key set when it
 * lands. Concurrent misses coalesce through `loadSingleFlight`: followers poll briefly for the
 * owner's fill and answer retryable 503 past the poll window instead of each making a call.
 * A failed call is not cached.
 */
async function keySet(env: Env, config: StsConfig): Promise<Response> {
  const jwks = await loadSingleFlight(
    keySetFlight,
    config.environment,
    () => {
      const cached = jwksCache;
      return cached !== null &&
        cached.environment === config.environment &&
        cached.expiresAt > Date.now()
        ? cached.jwks
        : null;
    },
    async () => {
      const outcome = await callWithDeadline(
        async () =>
          await getSignerStub(env, config).getJwks(
            await mintDoCapability(env, 'SignerDO', 'getJwks', config.environment)
          ),
        TOKEN_KEY_SET_DEADLINE_MS
      );
      if (outcome.status !== 'answered') return null;
      const jwks = outcome.value;
      jwksCache = { environment: config.environment, jwks, expiresAt: Date.now() + JWKS_CACHE_MS };
      return jwks;
    },
    { takeoverAfterOwnerFailure: false }
  );
  return jwks === null ? unavailableResponse() : jsonResponse(jwks, 200, JWKS_CACHE_CONTROL);
}

/**
 * The service-token key set (design 5.7): the next, current and retired-in-grace keys of every
 * token signer shard. A request that finds no fresh isolate copy makes ONE call, to the key-set
 * object (`TokenKeySetDO`), which holds the shards' keys as one document; the copy then serves
 * until `TOKEN_JWKS_CACHE_MS` after the shard reads that built that document, not after this
 * call, so the object's document and this copy together are never older than one period. A set
 * the object marks stale (a shard changed after the build read it, or a rebuild failed) answers
 * this request only and is not kept. Requests that find the copy stale at the same moment
 * coalesce on one owner's call through a plain-data marker (no promise crosses requests). A kid listed in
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
  const revokedKids = config.revokedTokenKids.join(',');
  const keys = await loadSingleFlight(
    tokenKeySetFlight,
    `${config.environment}\0${revokedKids}`,
    () => {
      const cached = tokenJwksCache;
      return cached !== null &&
        cached.environment === config.environment &&
        cached.revokedKids === revokedKids &&
        cached.expiresAt > Date.now()
        ? cached.keys
        : null;
    },
    async () => {
      const outcome = await callWithDeadline(
        async (): Promise<TokenKeySetRead> =>
          await getTokenKeySetStub(env, config).read(
            config.revokedTokenKids,
            await mintDoCapability(env, 'TokenKeySetDO', 'read', config.environment)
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
      const builtKeys = outcome.value.keys.map(key => ({ ...key }));
      // A stale set answers this request only; whatever copy the isolate holds stays as it is.
      if (!stale) {
        tokenJwksCache = {
          environment: config.environment,
          revokedKids,
          keys: builtKeys,
          // On a clock behind the object's, the copy still expires one period after this call.
          expiresAt: Math.min(builtAt, Date.now()) + TOKEN_JWKS_CACHE_MS,
        };
      }
      return builtKeys;
    },
    { takeoverAfterOwnerFailure: false }
  );
  return keys === null ? null : keys.filter(key => !config.revokedTokenKids.includes(key.kid));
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

const signedSnapshotFlight: SingleFlightSlot = { current: null };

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
  const jws = await loadSingleFlight(
    signedSnapshotFlight,
    `${config.issuer}\0${keyVersion}\0${revokedKids}`,
    () => {
      const cached = signedSnapshotCache;
      return cached?.issuer === config.issuer &&
        cached.version === keyVersion &&
        cached.revokedKids === revokedKids &&
        cached.expiresAt > Date.now()
        ? cached.jws
        : null;
    },
    async () => {
      const result = await callWithDeadline(
        async () =>
          await getTokenKeySetStub(env, config).signSnapshot(
            keyVersion,
            config.revokedTokenKids,
            await mintDoCapability(env, 'TokenKeySetDO', 'signSnapshot', config.environment)
          ),
        TOKEN_KEY_SET_DEADLINE_MS
      );
      if (result.status !== 'answered' || typeof result.value?.jws !== 'string') {
        console.warn('sts: jwks snapshot is unavailable');
        return null;
      }
      const { jws, cacheUntil } = result.value;
      if (cacheUntil !== undefined && cacheUntil > Date.now()) {
        signedSnapshotCache = {
          issuer: config.issuer,
          version: keyVersion,
          revokedKids,
          jws,
          expiresAt: Math.min(cacheUntil, Date.now() + JWKS_SNAPSHOT_HTTP_CACHE_MS),
        };
      }
      return jws;
    },
    { takeoverAfterOwnerFailure: true }
  );
  return jws === null ? unavailableResponse() : snapshotResponse(jws);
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

export type DpopReplayOutcome = 'accepted' | 'replayed' | 'workload_capacity' | 'isolate_capacity';

export type PartitionedDpopReplayCache = {
  consume(workloadKey: string, jti: string, jkt: string): DpopReplayOutcome;
};

function decrementWorkloadCount(counts: Map<string, number>, workloadKey: string): void {
  const remaining = (counts.get(workloadKey) ?? 0) - 1;
  if (remaining <= 0) counts.delete(workloadKey);
  else counts.set(workloadKey, remaining);
}

/**
 * Per-isolate bounded DPoP `(jkt, jti)` replay cache for `POST /v1/token` (RFC 9449 §11.1).
 * Replay uniqueness is isolate-wide, while each workload key (`environment:workload`) has its own
 * live-entry quota so one workload cannot saturate the shared cache for the others. Entries are
 * pruned in insertion order, and an expired entry releases its owning workload's quota.
 */
export function createPartitionedDpopReplayCache(
  maxEntries = 50_000,
  maxEntriesPerWorkload = 10_000
): PartitionedDpopReplayCache {
  const seen = new Map<string, { expiresAt: number; workloadKey: string }>();
  const workloadCounts = new Map<string, number>();
  return {
    consume(workloadKey, jti, jkt) {
      const nowSeconds = Math.floor(Date.now() / 1000);
      const entryKey = `${jkt}.${jti}`;
      const existing = seen.get(entryKey);
      if (existing !== undefined) {
        if (existing.expiresAt > nowSeconds) return 'replayed';
        seen.delete(entryKey);
        decrementWorkloadCount(workloadCounts, existing.workloadKey);
      }
      for (const [key, entry] of seen) {
        if (entry.expiresAt > nowSeconds) break;
        seen.delete(key);
        decrementWorkloadCount(workloadCounts, entry.workloadKey);
      }
      if (seen.size >= maxEntries) return 'isolate_capacity';
      if ((workloadCounts.get(workloadKey) ?? 0) >= maxEntriesPerWorkload) {
        return 'workload_capacity';
      }
      seen.set(entryKey, {
        expiresAt: nowSeconds + DPOP_REPLAY_LIFETIME_SECONDS,
        workloadKey,
      });
      workloadCounts.set(workloadKey, (workloadCounts.get(workloadKey) ?? 0) + 1);
      return 'accepted';
    },
  };
}

let stsDpopReplay = createPartitionedDpopReplayCache();

/**
 * Test seam: drops the isolate's DPoP replay cache so each test starts cold. Optional capacities
 * let a test reach the capacity refusal paths without filling the default bounds.
 */
export function clearDpopReplayCache(maxEntries?: number, maxEntriesPerWorkload?: number): void {
  stsDpopReplay = createPartitionedDpopReplayCache(maxEntries, maxEntriesPerWorkload);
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
    ...TOKEN_HTTP_ROUTE,
    denyIdentity: (subject, reason, waitUntil) =>
      recordDenial(env, config, waitUntil, {
        kind: 'token',
        channel: 'http',
        reason,
        actor: subject.workload,
        claims: subject.claims,
      }),
    serve: async (caller, body, waitUntil) => {
      const dpopHeader = request.headers.get('dpop');
      let mintBody = body;
      let beforeSign: (() => MintResult | null) | undefined;
      if (dpopHeader !== null) {
        if (typeof body !== 'object' || body === null || Array.isArray(body)) {
          return { status: 'invalid_request' };
        }
        const record = body as Record<string, unknown>;
        const parsed = MintRequestSchema.safeParse(record);
        if (!parsed.success) return { status: 'invalid_request' };
        const checked = await verifyDpopProof({
          proof: dpopHeader,
          method: request.method,
          url: `${config.issuer}${STS_TOKEN_HTTP_PATH}`,
        });
        if (!checked.ok) {
          console.warn(
            JSON.stringify({
              event: 'sts.token.dpop_refused',
              reason: checked.reason,
              workload: caller.workload,
            })
          );
          recordDenial(env, config, waitUntil, {
            kind: 'token',
            channel: 'http',
            reason: 'identity_rejected',
            actor: caller.workload,
            claims: caller.claims,
          });
          return { status: 'invalid_request' };
        }
        if (parsed.data.dpopJkt !== undefined && parsed.data.dpopJkt !== checked.jkt) {
          return { status: 'invalid_request' };
        }
        mintBody = { ...parsed.data, dpopJkt: checked.jkt };
        const workloadKey = `${config.environment}:${caller.workload}`;
        beforeSign = () => {
          const outcome = stsDpopReplay.consume(workloadKey, checked.jti, checked.jkt);
          if (outcome === 'accepted') return null;
          if (outcome === 'replayed') {
            console.warn(
              JSON.stringify({
                event: 'sts.token.dpop_refused',
                reason: 'dpop_replayed',
                workload: caller.workload,
              })
            );
            recordDenial(env, config, waitUntil, {
              kind: 'token',
              channel: 'http',
              reason: 'identity_rejected',
              actor: caller.workload,
              claims: caller.claims,
            });
            return { status: 'invalid_request' };
          }
          console.warn(
            JSON.stringify({
              event: 'sts.token.dpop_refused',
              reason: 'replay_cache_full',
              scope: outcome === 'workload_capacity' ? 'workload' : 'isolate',
              workload: caller.workload,
            })
          );
          return { status: 'unavailable', retryAfterSeconds: TOKEN_SIGNER_RETRY_AFTER_SECONDS };
        };
      } else if (
        typeof body === 'object' &&
        body !== null &&
        !Array.isArray(body) &&
        'dpopJkt' in body
      ) {
        // HTTP callers must prove possession of the DPoP key via a `DPoP` header; bare `dpopJkt`
        // in JSON is permitted only on trusted Worker service bindings.
        return { status: 'invalid_request' };
      }
      return await serveMint(env, config, {
        caller: {
          channel: 'http',
          workload: caller.workload,
          identity: caller.identity,
          attestationExp: caller.attestationExp,
          claims: caller.claims,
        },
        request: mintBody,
        waitUntil,
        authority,
        ...(beforeSign === undefined ? {} : { beforeSign }),
      });
    },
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
    ...BUNDLE_HTTP_ROUTE,
    denyIdentity: (subject, reason, waitUntil) =>
      recordDenial(env, config, waitUntil, {
        kind: 'bundle',
        channel: 'http',
        reason,
        actor: subject.workload,
        claims: subject.claims,
      }),
    serve: (caller, body) =>
      serveBundle(env, config, caller.workload, body, {
        channel: 'http',
        run: caller.run,
        policies: authority.policies,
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
  identity: IdentityProvider;
  run: GithubRun | null;
  attestationExp: number;
  attestationJti?: string;
  claims: Record<string, string>;
};

/**
 * Every route that authenticates a provider OIDC token in `Authorization` and then reads a JSON
 * body: `/v1/token`, `/v1/bundle`, the Cloudflare deploy-token mint and revoke, the GitHub App
 * token, and the DB migration lease mint and revoke. A token that did not verify is refused and
 * only logged; a verified identity the verifier refused is audited as a denial of the route's
 * kind with the verifier's reason; and the body (at most `maxBodyBytes`) is read only after the
 * token verified. `schema` checks the parsed body (`ANY_JSON` leaves it to the route's serve).
 */
async function oidcRoute<Body, Result>(
  request: Request,
  ctx: ExecutionContext,
  config: StsConfig,
  policies: PolicyIndex,
  route: {
    route: string;
    /** Fail closed when a verified GitHub OIDC token lacks a `jti` on single-use CI mint routes. */
    requireGithubJti?: boolean;
    denyIdentity: (
      subject: { workload: string; claims: Record<string, string> },
      reason: DeniedReason,
      waitUntil: (promise: Promise<unknown>) => void
    ) => void;
    serve: (
      caller: VerifiedHttpCaller,
      body: Body,
      waitUntil: (promise: Promise<unknown>) => void
    ) => Promise<Result>;
    respond: (result: Result | RouteRefusal) => Response;
  } & JsonHttpRoute<Body>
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
  if (
    route.requireGithubJti === true &&
    outcome.provider === 'github' &&
    outcome.attestationJti === undefined
  ) {
    route.denyIdentity(
      { workload: outcome.workload, claims: { provider: outcome.provider } },
      'identity_rejected',
      waitUntil
    );
    return respond({ status: 'denied', reason: 'identity_rejected' });
  }
  const caller: VerifiedHttpCaller = {
    workload: outcome.workload,
    identity: outcome.provider,
    run: outcome.run,
    attestationExp: outcome.attestationExp,
    ...(outcome.attestationJti === undefined ? {} : { attestationJti: outcome.attestationJti }),
    claims: { provider: outcome.provider },
  };

  return await serveJsonRoute(
    request,
    route,
    async body => respond(await route.serve(caller, body, waitUntil)),
    {
      onTimeout: () =>
        console.warn(`sts: ${route.route} request refused: body read timed out`, {
          stage: 'body',
          outcome: 'timed_out',
        }),
      afterRead: () =>
        attestationExpired(caller.identity, caller.attestationExp, Math.floor(Date.now() / 1000))
          ? (console.warn(
              `sts: ${route.route} request refused: attestation expired during the read`,
              { stage: 'attestation', outcome: 'expired', environment: config.environment }
            ),
            route.denyIdentity(
              { workload: caller.workload, claims: caller.claims },
              'identity_rejected',
              waitUntil
            ),
            route.respond({ status: 'denied', reason: 'identity_rejected' }))
          : null,
    }
  );
}

function webhookGate(config: StsConfig): WebhookGate {
  const cached = gateCache;
  if (cached !== null && cached.environment === config.environment) return cached.gate;
  const gate = new WebhookGate({ now: () => Date.now() });
  gateCache = { environment: config.environment, gate };
  return gate;
}

/** Marks a webhook secret load failure already logged with its structured outcome. */
class LoggedWebhookRefresherFailure extends Error {
  constructor() {
    super('refresher RPC did not answer before its deadline or failed');
    this.name = 'LoggedWebhookRefresherFailure';
  }
}

function logWebhookRefresherFailure(
  rpc: 'webhookSecret' | 'requestWebhookRefresh',
  outcome: Exclude<DeadlineOutcome<unknown>, { status: 'answered' }>
): void {
  console.warn(
    rpc === 'webhookSecret'
      ? 'sts: manager webhook secret could not be loaded'
      : 'sts: manager webhook refresh request failed',
    {
      outcome: outcome.status,
      reason: deadlineFailureReason(outcome),
    }
  );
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
      loadSecret: async () => {
        const result = await callWithDeadline(
          async () =>
            await getRefresherStub(env, config).webhookSecret(
              await mintDoCapability(env, 'RefresherDO', 'webhookSecret', config.environment)
            ),
          WEBHOOK_REFRESHER_DEADLINE_MS
        );
        if (result.status !== 'answered') {
          logWebhookRefresherFailure('webhookSecret', result);
          throw new LoggedWebhookRefresherFailure();
        }
        return result.value;
      },
      projectId: config.manager.projectId,
      environmentSlug: config.manager.environmentSlug,
    });
  } catch (error) {
    if (!(error instanceof LoggedWebhookRefresherFailure)) {
      console.warn('sts: manager webhook secret could not be loaded', {
        outcome: 'failed',
        reason: errorName(error),
      });
    }
    return unavailableResponse();
  }
  if (outcome.status === 'rejected') {
    return jsonResponse({ error: 'invalid_signature' }, 401, 'no-store');
  }
  if (outcome.status === 'refresh') {
    const result = await callWithDeadline(
      async () =>
        await getRefresherStub(env, config).requestWebhookRefresh(
          await mintDoCapability(env, 'RefresherDO', 'requestWebhookRefresh', config.environment)
        ),
      WEBHOOK_REFRESHER_DEADLINE_MS
    );
    if (result.status !== 'answered') {
      logWebhookRefresherFailure('requestWebhookRefresh', result);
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
  return await runWithTraceContext(parseTraceContext(request.headers), () =>
    handleRequestInContext(request, env, ctx, authority)
  );
}

async function handleRequestInContext(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  authority: MintAuthority
): Promise<Response> {
  const config = readConfig(env);
  const { pathname } = new URL(request.url);

  const favicon = serveStsFavicon(request.method, pathname);
  if (favicon !== null) return favicon;

  const isMetadataMethod = request.method === 'GET' || request.method === 'HEAD';
  if (isMetadataMethod && pathname === MANAGER_JWKS_PATH) {
    return headlessResponse(request, await keySet(env, config));
  }
  if (isMetadataMethod && pathname === JWKS_PATH) {
    return headlessResponse(request, await tokenKeySet(env, config));
  }
  if (isMetadataMethod && pathname === JWKS_SNAPSHOT_PATH) {
    return headlessResponse(request, await jwksSnapshot(env, config));
  }
  if (
    pathname === STS_AUTHORIZATION_SERVER_METADATA_PATH ||
    pathname === STS_PROTECTED_RESOURCE_METADATA_PATH
  ) {
    if (!isMetadataMethod) {
      return new Response(null, {
        status: 405,
        headers: { allow: 'GET, HEAD', 'cache-control': 'no-store' },
      });
    }
    const metadata =
      pathname === STS_AUTHORIZATION_SERVER_METADATA_PATH
        ? stsAuthorizationServerMetadata(config)
        : stsProtectedResourceMetadata(config);
    return headlessResponse(request, jsonResponse(metadata, 200, JWKS_CACHE_CONTROL));
  }
  if (pathname === STS_OAUTH_TOKEN_HTTP_PATH) {
    return await handleOAuthTokenExchange({
      request,
      env,
      ctx,
      config,
      authority,
      verifier: identityVerifier(config, authority.policies),
      readBody: (req, limit) => readCappedText(req, limit),
    });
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
      requireGithubJti: true,
      maxBodyBytes: DEPLOY_TOKEN_REQUEST_MAX_BODY_BYTES,
      emptyBody: 'empty',
      schema: ANY_JSON,
      denyIdentity: (subject, reason, waitUntil) =>
        recordDeployTokenDenial(env, config, subject, waitUntil, reason, 'create'),
      serve: (caller, body, waitUntil) =>
        serveDeployToken(env, config, {
          caller,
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
        schema: ANY_JSON,
        denyIdentity: (subject, reason, waitUntil) =>
          recordDeployTokenDenial(env, config, subject, waitUntil, reason, 'revoke'),
        serve: (caller, body, waitUntil) =>
          serveDeployTokenRevoke(env, config, { caller, request: body, waitUntil }),
        respond: deployTokenRevokeResponse,
      }
    );
  }
  if (request.method === 'POST' && pathname === STS_GITHUB_APP_TOKEN_HTTP_PATH) {
    const { policies } = authority;
    return await oidcRoute<unknown, GithubAppTokenResult>(request, ctx, config, policies, {
      route: 'github app token',
      requireGithubJti: true,
      maxBodyBytes: GITHUB_APP_TOKEN_REQUEST_MAX_BODY_BYTES,
      emptyBody: 'empty',
      schema: ANY_JSON,
      denyIdentity: (subject, reason, waitUntil) =>
        recordGithubAppTokenDenial(env, config, subject, waitUntil, reason),
      serve: (caller, body, waitUntil) =>
        serveGithubAppToken(env, config, {
          caller,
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
      requireGithubJti: true,
      maxBodyBytes: DB_MIGRATION_LEASE_REQUEST_MAX_BODY_BYTES,
      emptyBody: 'empty',
      schema: ANY_JSON,
      denyIdentity: (subject, reason, waitUntil) =>
        recordDbMigrationLeaseDenial(env, config, subject, waitUntil, reason, 'create'),
      serve: (caller, body, waitUntil) =>
        serveDbMigrationLease(env, config, {
          caller,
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
        schema: ANY_JSON,
        denyIdentity: (subject, reason, waitUntil) =>
          recordDbMigrationLeaseDenial(env, config, subject, waitUntil, reason, 'revoke'),
        serve: (caller, body, waitUntil) =>
          serveDbMigrationLeaseRevoke(env, config, { caller, request: body, waitUntil }),
        respond: dbMigrationLeaseRevokeResponse,
      }
    );
  }
  if (request.method === 'POST' && isSecretCrudPath(pathname)) {
    return await handleSecretCrudRequest({
      request,
      env,
      config,
      policies: authority.policies,
      loadTokenJwks: () => tokenKeySetKeys(env, config),
      readBody: () => readCappedText(request, SECRET_CRUD_MAX_BODY_BYTES),
      waitUntil: promise => ctx.waitUntil(promise),
    });
  }
  if (request.method === 'POST' && pathname === MANAGER_WEBHOOK_PATH) {
    return await managerWebhook(request, env, config);
  }
  if (pathname === MANAGER_JWKS_PATH || pathname === JWKS_PATH || pathname === JWKS_SNAPSHOT_PATH) {
    return new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } });
  }
  if (
    pathname === STS_TOKEN_HTTP_PATH ||
    pathname === STS_BUNDLE_HTTP_PATH ||
    pathname === STS_CLOUDFLARE_DEPLOY_TOKEN_HTTP_PATH ||
    pathname === STS_CLOUDFLARE_DEPLOY_TOKEN_REVOKE_HTTP_PATH ||
    pathname === STS_GITHUB_APP_TOKEN_HTTP_PATH ||
    pathname === STS_DB_MIGRATION_LEASE_HTTP_PATH ||
    pathname === STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH ||
    pathname === MANAGER_WEBHOOK_PATH ||
    isSecretCrudPath(pathname)
  ) {
    return new Response(null, { status: 405, headers: { allow: 'POST' } });
  }
  return new Response('not found', { status: 404 });
}

/** HEAD mirrors a GET response's status and headers without a body. */
function headlessResponse(request: Request, response: Response): Response {
  if (request.method !== 'HEAD') return response;
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
