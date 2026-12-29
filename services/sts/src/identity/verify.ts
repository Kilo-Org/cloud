import {
  Base64Url32Schema,
  TOKEN_CLOCK_SKEW_SECONDS,
  isPublicJwk,
  isVercelCustomEnvironment,
  isVercelExchangedFunctionToken,
  type CallerDeniedReason,
  type StsEnvironment,
  type WorkloadName,
} from '@kilocode/sts-contracts';
import { readBoundedBody, withTimeoutSignal } from '@kilocode/worker-utils';
import {
  base64url,
  createLocalJWKSet,
  decodeJwt,
  decodeProtectedHeader,
  errors,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from 'jose';
import { z } from 'zod';
import {
  FLY_OIDC_ISSUER_PREFIX,
  GCP_OIDC_ISSUER,
  GCP_OIDC_JWKS_URL,
  GCP_OIDC_MAX_LIFETIME_SECONDS,
  GITHUB_OIDC_ISSUER,
  PROVIDER_FETCH_TIMEOUT_MS,
} from '../constants';
import type { IssuerClaims, PolicyIndex } from '../policy/load';
import { currentTraceContext, withTraceRequestInit } from '../trace';
import {
  JobWorkflowRefSchema,
  VERCEL_ISSUER_PREFIX,
  githubLegacySubject,
  githubSubject,
  issuerForPolicyIdentity,
  type GithubIdentity,
  type Policy,
  type VercelEnvironment,
} from '../policy/schema';

export { issuerForPolicyIdentity };

/** Discovery and JWKS documents are small; a larger provider body is a provider fault. */
const PROVIDER_BODY_MAX_BYTES = 256 * 1024;

async function readProviderText(response: Response): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > PROVIDER_BODY_MAX_BYTES) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error('provider response body too large');
  }
  if (response.body === null) return '';
  const read = await readBoundedBody(response.body, PROVIDER_BODY_MAX_BYTES);
  if (!read.ok) throw new Error('provider response body could not be read');
  return new TextDecoder().decode(read.bytes);
}

const DiscoverySchema = z.object({
  issuer: z.string().min(1),
  // `discoverJwks` refuses any URI off the issuer's HTTPS origin, plain HTTP included.
  jwks_uri: z.url(),
});

const RsaPublicParameterSchema = z.string().regex(/^[A-Za-z0-9_-]+$/);

const RSA_MIN_MODULUS_BYTES = 256;

function hasUsableRsaModulus(n: string): boolean {
  let modulus: Uint8Array;
  try {
    modulus = base64url.decode(n);
  } catch {
    return false;
  }
  // Ignore leading zeroes; exactly 256 bytes need the high bit for a 2048-bit modulus.
  let significantBytes = modulus.length;
  for (const byte of modulus) {
    if (byte !== 0) {
      return (
        significantBytes > RSA_MIN_MODULUS_BYTES ||
        (significantBytes === RSA_MIN_MODULUS_BYTES && byte >= 128)
      );
    }
    significantBytes -= 1;
  }
  return false;
}

const ProviderKeySchema = z
  .looseObject({
    kty: z.string().min(1),
    kid: z.string().min(1).optional(),
    alg: z.string().min(1).optional(),
    use: z.string().min(1).optional(),
    n: z.unknown().optional(),
    e: z.unknown().optional(),
    crv: z.unknown().optional(),
    x: z.unknown().optional(),
    y: z.unknown().optional(),
  })
  .refine(key => isPublicJwk(key), 'JWKS must not contain private or symmetric key material');

function isUsableProviderKey(key: z.infer<typeof ProviderKeySchema>): boolean {
  if (key.use !== undefined && key.use !== 'sig') return false;
  if (key.alg !== undefined && !ALGORITHMS.includes(key.alg)) return false;
  if (key.kty === 'RSA') {
    return (
      (key.alg === undefined || key.alg === 'RS256') &&
      typeof key.n === 'string' &&
      RsaPublicParameterSchema.safeParse(key.n).success &&
      typeof key.e === 'string' &&
      RsaPublicParameterSchema.safeParse(key.e).success &&
      hasUsableRsaModulus(key.n)
    );
  }
  if (key.kty === 'EC') {
    return (
      (key.alg === undefined || key.alg === 'ES256') &&
      key.crv === 'P-256' &&
      typeof key.x === 'string' &&
      Base64Url32Schema.safeParse(key.x).success &&
      typeof key.y === 'string' &&
      Base64Url32Schema.safeParse(key.y).success
    );
  }
  if (key.kty === 'OKP') {
    return (
      (key.alg === undefined || key.alg === 'EdDSA') &&
      key.crv === 'Ed25519' &&
      typeof key.x === 'string' &&
      Base64Url32Schema.safeParse(key.x).success
    );
  }
  return false;
}

// Validate every provider's JWKS before JOSE caches it: refuse private/symmetric members, weak RSA
// moduli (< 2048 bits), duplicate kids among usable signing keys, or sets with zero usable keys.
const ProviderJwksSchema = z.object({
  keys: z
    .array(ProviderKeySchema)
    .min(1)
    .refine(keys => {
      const kids = new Set<string>();
      let usable = 0;
      for (const key of keys) {
        if (key.use !== undefined && key.use !== 'sig') continue;
        if (key.alg !== undefined && !ALGORITHMS.includes(key.alg)) continue;
        if (key.kty === 'RSA') {
          if (
            typeof key.n !== 'string' ||
            !RsaPublicParameterSchema.safeParse(key.n).success ||
            !hasUsableRsaModulus(key.n)
          ) {
            return false;
          }
        }
        if (!isUsableProviderKey(key)) continue;
        if (key.kid !== undefined) {
          if (kids.has(key.kid)) return false;
          kids.add(key.kid);
        }
        usable += 1;
      }
      return usable > 0;
    }, 'Expected usable signing keys with unique key IDs and >=2048-bit RSA moduli'),
});

// Google's pinned key set additionally requires every key to carry a non-empty kid and clean shape.
const GoogleJwksSchema = z.object({
  keys: z
    .array(
      z.union([
        z.object({
          kty: z.literal('RSA'),
          kid: z.string().min(1),
          n: RsaPublicParameterSchema,
          e: RsaPublicParameterSchema,
          alg: z.string().min(1).optional(),
          use: z.literal('sig').optional(),
          key_ops: z.tuple([z.literal('verify')]).optional(),
          ext: z.literal(true).optional(),
          d: z.never().optional(),
          p: z.never().optional(),
          q: z.never().optional(),
          dp: z.never().optional(),
          dq: z.never().optional(),
          qi: z.never().optional(),
          oth: z.never().optional(),
        }),
        z.object({
          kty: z.literal('EC'),
          crv: z.literal('P-256'),
          kid: z.string().min(1),
          x: Base64Url32Schema,
          y: Base64Url32Schema,
          alg: z.literal('ES256').optional(),
          use: z.literal('sig').optional(),
          key_ops: z.tuple([z.literal('verify')]).optional(),
          ext: z.literal(true).optional(),
          d: z.never().optional(),
        }),
        z.object({
          kty: z.literal('OKP'),
          crv: z.literal('Ed25519'),
          kid: z.string().min(1),
          x: Base64Url32Schema,
          alg: z.literal('EdDSA').optional(),
          use: z.literal('sig').optional(),
          key_ops: z.tuple([z.literal('verify')]).optional(),
          ext: z.literal(true).optional(),
          d: z.never().optional(),
        }),
      ])
    )
    .min(1)
    .refine(keys => {
      const kids = new Set<string>();
      for (const key of keys) {
        if (key.alg !== undefined && !ALGORITHMS.includes(key.alg)) continue;
        if (key.kty === 'RSA' && !hasUsableRsaModulus(key.n)) return false;
        if (kids.has(key.kid)) return false;
        kids.add(key.kid);
      }
      return kids.size > 0;
    }, 'Expected usable signing keys with unique key IDs'),
});

export type IdentityProvider = 'fly' | 'github' | 'vercel' | 'gcp';
export type DeniedReason = CallerDeniedReason;

/**
 * Who a refused token came from, set only after its signature, issuer, audience and lifetime
 * verified. `actor` is the policy's workload when the token named one, otherwise the provider's
 * stable id; `claims` are the provider's stable ids, never the token.
 */
export type VerifiedSubject = {
  provider: IdentityProvider;
  actor: string;
  claims: Record<string, string>;
};

export type VerifyOutcome =
  | {
      status: 'verified';
      workload: WorkloadName;
      provider: IdentityProvider;
      /** The provider token's own `exp` and `iat`, in seconds; a minted token never outlives it. */
      attestationExp: number;
      attestationIat: number;
      /** The provider token's `jti` when present (used for single-use CI mint replay checks). */
      attestationJti?: string;
      /**
       * A GitHub token's `job_workflow_ref`, `run_id` and `run_attempt`; refusals omit them. Feeds
       * delivery and audit attribution, deploy-token and migration-role naming, per-run limits, and
       * same-run revoke ownership checks.
       */
      run: GithubRun | null;
    }
  | { status: 'denied'; reason: DeniedReason; subject?: VerifiedSubject }
  /** A provider's discovery document or key set could not be fetched; the caller retries. */
  | { status: 'unavailable'; stage: 'discovery' | 'jwks'; outcome: 'timeout' | 'unavailable' };

/** Asymmetric signing algorithms accepted from OIDC workload providers. */
const ALGORITHMS = ['RS256', 'ES256', 'EdDSA'];
/** Maximum lifetime of a cached OIDC discovery document before re-discovering `jwks_uri`. */
const DISCOVERY_JWKS_CACHE_MS = 60 * 60 * 1000;

/** Google requires `exp > now`; the other providers keep the verifier's clock tolerance. */
export function attestationExpired(
  provider: IdentityProvider,
  attestationExp: number,
  nowSeconds: number
): boolean {
  return nowSeconds >= attestationExp + (provider === 'gcp' ? 0 : TOKEN_CLOCK_SKEW_SECONDS);
}
// Leave room for the 5 s signer hop inside the HTTP client's 10 s request timeout.
const VERCEL_JWKS_BUDGET_MS = 4_000;
const VERCEL_JWKS_FIRST_ATTEMPT_MS = 1_500;

type ProviderStage = 'discovery' | 'jwks';

/** A provider endpoint failed: network error, timeout, non-200, or a body that is not JSON. */
class ProviderUnavailableError extends Error {
  constructor(
    readonly outcome: 'timeout' | 'unavailable' = 'unavailable',
    readonly retryable = false,
    public stage?: ProviderStage
  ) {
    super('provider key lookup failed');
    this.name = 'ProviderUnavailableError';
  }
}

/**
 * A discovery document named a key endpoint off the issuer's own HTTPS origin. Unlike an outage,
 * the provider answers it the same way every time, so a verifier caches the refusal for a while.
 */
class UntrustedJwksUriError extends ProviderUnavailableError {
  constructor(stage: ProviderStage = 'discovery') {
    super('unavailable', false, stage);
    this.name = 'UntrustedJwksUriError';
  }
}

function withStage(error: unknown, stage: ProviderStage): unknown {
  if (error instanceof ProviderUnavailableError && error.stage === undefined) {
    error.stage = stage;
  }
  return error;
}

/** A failed lookup kept on the plain-data in-flight marker so polling followers see it too. */
type InFlightFailure = {
  stage: ProviderStage;
  outcome: 'timeout' | 'unavailable';
  retryable: boolean;
  untrusted: boolean;
};

type InFlightMarker = {
  startedAt: number;
  expiresAt: number;
  /**
   * Monotonic count of owner heartbeats. workerd may leave `Date.now()` frozen across
   * timers, so follower liveness and wait deadlines count timer ticks instead of wall time.
   */
  heartbeats: number;
  takeover: boolean;
  settled?: { ok: true } | { ok: false; failure: InFlightFailure };
};

function failureFromError(error: unknown, fallbackStage: ProviderStage): InFlightFailure {
  if (error instanceof ProviderUnavailableError) {
    return {
      stage: error.stage ?? fallbackStage,
      outcome: error.outcome,
      retryable: error.retryable,
      untrusted: error instanceof UntrustedJwksUriError,
    };
  }
  return { stage: fallbackStage, outcome: 'unavailable', retryable: false, untrusted: false };
}

function errorFromFailure(failure: InFlightFailure): ProviderUnavailableError {
  return failure.untrusted
    ? new UntrustedJwksUriError(failure.stage)
    : new ProviderUnavailableError(failure.outcome, failure.retryable, failure.stage);
}

function stageFallback(provider: IdentityProvider): ProviderStage {
  return provider === 'vercel' || provider === 'gcp' ? 'jwks' : 'discovery';
}

/** Follower poll delays between cache checks while an owner fills a key set. */
const FOLLOWER_DELAYS_MS = [15, 30, 60, 120, 240] as const;
/** Steady follower poll interval once the initial backoff has elapsed. */
const FOLLOWER_POLL_MS = 250;
/**
 * Owner heartbeat cadence. workerd cancels an ended request's timers, so a marker whose
 * heartbeat stops is an abandoned fill; a healthy fill keeps its heartbeat advancing well past
 * the follower backoff while its provider fetch runs under its own timeout.
 */
const OWNER_HEARTBEAT_MS = 100;
/** No heartbeat for this long (of follower poll time) means the owner's context ended. */
const OWNER_STALE_MS = 500;
/** Longest a follower waits for a still-alive owner before answering retryable unavailable. */
const FOLLOWER_WAIT_MS = 12_000;

function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

function providerJsonResponse(text: string, schema?: z.ZodType): Response {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new ProviderUnavailableError();
  }
  if (schema !== undefined && !schema.safeParse(body).success) {
    throw new ProviderUnavailableError();
  }
  return new Response(text, { status: 200, headers: { 'content-type': 'application/json' } });
}

function claim(payload: JWTPayload, name: string): string | null {
  const value = payload[name];
  return typeof value === 'string' ? value : null;
}

/** The verified token claims used to select candidate policies before parsing any of them. */
function issuerClaims(payload: JWTPayload): IssuerClaims {
  return {
    sub: claim(payload, 'sub'),
    org_id: claim(payload, 'org_id'),
    app_id: claim(payload, 'app_id'),
    owner_id: claim(payload, 'owner_id'),
    project_id: claim(payload, 'project_id'),
    repository_owner_id: claim(payload, 'repository_owner_id'),
    repository_id: claim(payload, 'repository_id'),
    environment: claim(payload, 'environment'),
    job_workflow_ref:
      payload.job_workflow_ref === undefined ? undefined : claim(payload, 'job_workflow_ref'),
    workflow_ref: claim(payload, 'workflow_ref'),
  };
}

/** GitHub's run ids are decimal; anything else (or longer than 20 digits) is left out. */
const RUN_NUMBER = /^[0-9]{1,20}$/;

/**
 * The run a verified GitHub token came from; bounded flat strings used for delivery and audit
 * attribution, deploy-token and migration-role naming, per-run limits, and same-run revoke
 * ownership checks. `BundleDO.getBundle` parses it, because RPC hands over whatever its caller sent.
 */
export const GithubRunSchema = z.strictObject({
  jobWorkflowRef: JobWorkflowRefSchema,
  runId: z.string().regex(RUN_NUMBER),
  runAttempt: z.string().regex(RUN_NUMBER).optional(),
});
export type GithubRun = z.infer<typeof GithubRunSchema>;

/** Runs once the matched workflow ref equals a listed entry, which the policy schema bounds. */
function githubRun(payload: JWTPayload, jobWorkflowRef: string): GithubRun | null {
  const runId = claim(payload, 'run_id');
  if (runId === null || !RUN_NUMBER.test(runId)) return null;
  const run = { jobWorkflowRef, runId };
  const runAttempt = claim(payload, 'run_attempt');
  return runAttempt !== null && RUN_NUMBER.test(runAttempt) ? { ...run, runAttempt } : run;
}

function providerFor(issuer: string): IdentityProvider {
  if (issuer === GITHUB_OIDC_ISSUER) return 'github';
  if (issuer === GCP_OIDC_ISSUER) return 'gcp';
  if (issuer.startsWith(VERCEL_ISSUER_PREFIX)) return 'vercel';
  if (issuer.startsWith(FLY_OIDC_ISSUER_PREFIX)) return 'fly';
  throw new Error(`No identity provider for issuer ${issuer}`);
}

const STABLE_CLAIMS: Record<IdentityProvider, readonly string[]> = {
  // `run_id` and the other per-run claims stay out: they would make each refusal its own row. So
  // does `sub`, which a customized template can build from them; `sub_format` stands in for it.
  github: [
    'repository_id',
    'repository_owner_id',
    'repository',
    'environment',
    'ref',
    'event_name',
    'job_workflow_ref',
  ],
  fly: ['org_id', 'org_name', 'app_id', 'app_name', 'machine_id'],
  // Ids only: team and project names can be renamed and never authorize. `user_id` names the
  // person whose `vercel env pull` or `vercel dev` token was refused.
  vercel: ['owner_id', 'project_id', 'environment', 'custom_environment_id', 'user_id'],
  gcp: [],
};

/** GitHub's default subject: a repository, then the job's environment, its ref, or a pull request. */
const GITHUB_DEFAULT_SUBJECT = /^repo:([^:]+):(environment|ref|pull_request)(?::[^:]+)?$/;
const GITHUB_IMMUTABLE_REPOSITORY = /^[A-Za-z0-9-]+@[0-9]+\/[A-Za-z0-9._-]+@[0-9]+$/;
const GITHUB_NAME_ONLY_REPOSITORY = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

/**
 * The shape of a GitHub token's `sub`, one of a fixed set (`immutable:environment`,
 * `name-only:ref`, `custom`, ...), never the subject itself: a customized template can carry
 * per-run claims such as `run_id`, which would make each refusal its own row.
 */
function githubSubjectFormat(subject: string | null): string {
  if (subject === null) return 'absent';
  const match = GITHUB_DEFAULT_SUBJECT.exec(subject);
  const repository = match?.[1] ?? '';
  const context = match?.[2];
  if (context === undefined) return 'custom';
  if (GITHUB_IMMUTABLE_REPOSITORY.test(repository)) return `immutable:${context}`;
  if (GITHUB_NAME_ONLY_REPOSITORY.test(repository)) return `name-only:${context}`;
  return 'custom';
}

function verifiedSubject(
  provider: IdentityProvider,
  payload: JWTPayload,
  workload: string | null
): VerifiedSubject {
  const claims: Record<string, string> = {};
  for (const name of STABLE_CLAIMS[provider]) {
    const value = claim(payload, name);
    if (value !== null) claims[name] = value.slice(0, 200);
  }
  if (provider === 'github') claims.sub_format = githubSubjectFormat(claim(payload, 'sub'));
  return { provider, actor: workload ?? providerId(provider, claims), claims };
}

function providerId(provider: IdentityProvider, claims: Record<string, string>): string {
  switch (provider) {
    case 'github':
      return `github:${claims.repository_id ?? 'unknown'}`;
    case 'fly':
      return `fly:${claims.org_id ?? 'unknown'}/${claims.app_id ?? 'unknown'}`;
    case 'vercel':
      return `vercel:${claims.owner_id ?? 'unknown'}/${claims.project_id ?? 'unknown'}`;
    case 'gcp':
      return 'gcp';
  }
}

/**
 * A Vercel token's `sub` is `owner:<team slug>:project:<project name>:environment:<environment>`
 * (https://vercel.com/docs/oidc/reference). The names only have to agree with the token's own
 * claims and issuer; the ids decide the policy.
 */
function isConsistentVercelToken(payload: JWTPayload, teamSlug: string): boolean {
  const owner = claim(payload, 'owner');
  const project = claim(payload, 'project');
  const environment = claim(payload, 'environment');
  if (owner !== teamSlug || project === null || environment === null) return false;
  return claim(payload, 'sub') === `owner:${owner}:project:${project}:environment:${environment}`;
}

/**
 * True when a Vercel token's environment is one the policy lists. A custom environment's token
 * (one carrying `custom_environment_id`) never matches.
 */
function isListedVercelEnvironment(
  payload: JWTPayload,
  listed: readonly VercelEnvironment[]
): boolean {
  if (isVercelCustomEnvironment(payload)) return false;
  const environment = claim(payload, 'environment');
  return listed.some(entry => entry === environment);
}

/**
 * The bindings of the one policy a GitHub token's environment and workflow file selected: the exact
 * subject, a listed ref, a listed event (an allowlist, so an event no policy lists is refused), and
 * a workflow entry pinned to the run's own ref. A called reusable workflow's `job_workflow_ref`
 * names the ref it was called at, while `ref` is the calling run's: an entry pinned to one listed
 * ref never admits a run on another.
 */
function meetsGithubBindings(
  payload: JWTPayload,
  identity: GithubIdentity,
  jobWorkflowRef: string
): boolean {
  const ref = claim(payload, 'ref');
  if (ref === null || !identity.refs.includes(ref)) return false;
  if (!jobWorkflowRef.endsWith(`@${ref}`)) return false;
  if (identity.runnerEnvironments !== undefined) {
    const runner = claim(payload, 'runner_environment');
    if (!identity.runnerEnvironments.some(listed => listed === runner)) return false;
  }
  // GitHub sends `ref_protected` as the string "true" or "false".
  if (identity.requireRefProtected === true && claim(payload, 'ref_protected') !== 'true') {
    return false;
  }
  const event = claim(payload, 'event_name');
  const events = identity.jobWorkflowEvents?.[jobWorkflowRef] ?? identity.events;
  if (!events.some(listed => listed === event)) return false;
  const subject = claim(payload, 'sub');
  if (identity.repoContextRef !== undefined) {
    return (
      identity.environment !== undefined &&
      claim(payload, 'repository') === identity.repository &&
      subject === `${githubSubject(identity, ref)}:ref:${ref}`
    );
  }
  if (subject === githubSubject(identity, ref)) return true;
  // Kilo-Org/kilocode only (the loader refuses the flag elsewhere): its default subject, with the
  // repository and owner id claims already matched above. Why and how to upgrade:
  // GITHUB_LEGACY_SUBJECT_REPOSITORY in ../policy/schema.
  return identity.legacySubject === true && subject === githubLegacySubject(identity, ref);
}

/** Classifies a failed `jwtVerify`: a dependency failure is retryable, anything else is a rejection. */
function isDependencyFailure(error: unknown): boolean {
  return (
    error instanceof ProviderUnavailableError ||
    error instanceof errors.JWKSTimeout ||
    error instanceof errors.JWKSInvalid
  );
}

/**
 * Verifies provider workload tokens and maps them to a policy. Each policy's own fields decide the
 * issuer and the claim bindings, so an unlisted identity can never match. The audience is the
 * single one the verifier is built with: this STS's issuer.
 *
 * The isolate caches plain data per issuer: the discovered `jwks_uri` for an hour, a validated key
 * set for ten minutes (refreshed after a 30 s rotation cooldown for an unknown kid), and for 30 s
 * the refusal of a discovery document whose `jwks_uri` leaves the issuer's HTTPS origin. Every
 * cache is bounded to a fixed issuer count and transient failures are not cached, so the next
 * request recovers.
 *
 * No promise is shared across requests: workerd ties a promise to the request that created it, so
 * a request awaiting another request's pending I/O stalls when that request ends first. Concurrent
 * cold misses and rotation refreshes coalesce on a plain-data in-flight marker instead; followers
 * poll request-local timers and reuse the populated entry, without fanning out.
 */
const JWKS_CACHE_MS = 10 * 60 * 1000;
const UNTRUSTED_JWKS_URI_CACHE_MS = 30_000;
const JWKS_ROTATION_COOLDOWN_MS = 30_000;
const IN_FLIGHT_TTL_MS = 30_000;
/** Fixed cap on each per-issuer cache so arbitrary issuers cannot grow isolate memory. */
const MAX_CACHED_ISSUERS = 64;

type JwksCacheEntry = {
  resolver: JWTVerifyGetKey;
  fetchedAt: number;
  expiresAt: number;
};

type LocalJwks = Parameters<typeof createLocalJWKSet>[0];

function setBounded<T>(
  map: Map<string, T>,
  key: string,
  value: T,
  expiresAt: (value: T) => number,
  now = Date.now()
): void {
  if (map.has(key)) map.delete(key);
  while (map.size >= MAX_CACHED_ISSUERS) {
    let evicted = false;
    for (const [candidate, existing] of map) {
      if (expiresAt(existing) <= now) {
        map.delete(candidate);
        evicted = true;
        break;
      }
    }
    if (evicted) continue;
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, value);
}

export class IdentityVerifier {
  private readonly discoveredUri = new Map<string, { uri: string; expiresAt: number }>();
  private readonly jwksCache = new Map<string, JwksCacheEntry>();
  private readonly untrustedJwksUntil = new Map<string, number>();
  private readonly inFlight = new Map<string, InFlightMarker>();
  private readonly policiesByIssuer = new Map<string, Policy[]>();
  private readonly policiesForIssuer: ((issuer: string) => Policy[]) | null;
  private readonly policyIndex: Pick<
    PolicyIndex,
    'hasIssuer' | 'byIssuerClaims' | 'matchedGithubRepository'
  > | null;

  constructor(
    private readonly options: {
      environment: StsEnvironment;
      /** The `aud` value a token may carry: this STS's issuer. */
      audience: string;
      fetch: typeof fetch;
    } & (
      | { policies: Policy[] }
      /**
       * Lazily resolves the policies naming one issuer, validating only those files.
       * The shipped index supplies this (`PolicyIndex.byIssuer`) so a cold verifier
       * never parses policies for other issuers.
       */
      | { policiesForIssuer: (issuer: string) => Policy[] }
      /**
       * Resolves candidate policies from verified token claims after the issuer check and
       * signature verification, parsing only the policies whose raw binding matches.
       */
      | {
          policyIndex: Pick<
            PolicyIndex,
            'hasIssuer' | 'byIssuerClaims' | 'matchedGithubRepository'
          >;
        }
    )
  ) {
    if (options.audience.length === 0) {
      throw new Error('IdentityVerifier requires an audience');
    }
    if ('policyIndex' in options) {
      this.policyIndex = options.policyIndex;
      this.policiesForIssuer = null;
    } else if ('policiesForIssuer' in options) {
      this.policyIndex = null;
      this.policiesForIssuer = options.policiesForIssuer;
    } else {
      this.policyIndex = null;
      this.policiesForIssuer = null;
      for (const policy of options.policies) {
        const issuer = issuerForPolicyIdentity(policy.identity);
        if (issuer === null) continue;
        const bucket = this.policiesByIssuer.get(issuer);
        if (bucket === undefined) this.policiesByIssuer.set(issuer, [policy]);
        else bucket.push(policy);
      }
    }
  }

  /** Drops every cached provider fact for one issuer, forcing fresh discovery and keys. */
  invalidateIssuer(issuer: string): void {
    this.discoveredUri.delete(issuer);
    this.jwksCache.delete(issuer);
    this.untrustedJwksUntil.delete(issuer);
    this.inFlight.delete(issuer);
  }

  private async providerFetch(
    url: string,
    init?: RequestInit,
    schema?: z.ZodType
  ): Promise<Response> {
    const text = await withTimeoutSignal(
      PROVIDER_FETCH_TIMEOUT_MS,
      async signal => {
        let response: Response;
        try {
          // Never follow a redirect: a 3xx is not 200, so it answers as a provider outage below.
          response = await this.options.fetch(
            url,
            withTraceRequestInit({ ...init, signal, redirect: 'manual' }, currentTraceContext())
          );
        } catch {
          throw new ProviderUnavailableError(signal.aborted ? 'timeout' : 'unavailable');
        }
        if (response.status !== 200) {
          // Cancelling an errored body can itself reject; that must not turn a provider outage into a
          // rejection. Same as `vercelJwksResponse`.
          void response.body?.cancel().catch(() => undefined);
          throw new ProviderUnavailableError();
        }
        try {
          return await readProviderText(response);
        } catch {
          // A body-stream failure after 200 headers is a provider fault, not a caller rejection.
          throw new ProviderUnavailableError(signal.aborted ? 'timeout' : 'unavailable');
        }
      },
      init?.signal
    );
    return providerJsonResponse(text, schema);
  }

  private async vercelJwksResponse(url: string, init: RequestInit): Promise<Response> {
    let response: Response;
    try {
      response = await this.options.fetch(
        url,
        withTraceRequestInit({ ...init, redirect: 'manual' }, currentTraceContext())
      );
    } catch {
      throw new ProviderUnavailableError(init.signal?.aborted ? 'timeout' : 'unavailable', true);
    }
    const status = response.status;
    if (status !== 200) {
      void response.body?.cancel().catch(() => undefined);
      throw new ProviderUnavailableError(
        'unavailable',
        status === 502 || status === 503 || status === 504
      );
    }
    let text: string;
    try {
      text = await readProviderText(response);
    } catch {
      throw new ProviderUnavailableError(init.signal?.aborted ? 'timeout' : 'unavailable', true);
    }
    return providerJsonResponse(text, ProviderJwksSchema);
  }

  private async vercelJwksAttempt(
    url: string,
    init: RequestInit,
    timeoutMs: number
  ): Promise<Response> {
    const controller = new AbortController();
    const expiry = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      expiry.reject(new ProviderUnavailableError('timeout', true));
      controller.abort();
    }, timeoutMs);
    try {
      // Fetch can resolve at headers. Race the full read as well as aborting the outbound request.
      const response = this.vercelJwksResponse(url, { ...init, signal: controller.signal });
      // The abort after the timeout can still reject the read after the race below settled.
      void response.catch(() => undefined);
      return await Promise.race([expiry.promise, response]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async vercelJwksFetch(url: string, init: RequestInit): Promise<Response> {
    const deadline = performance.now() + VERCEL_JWKS_BUDGET_MS;
    try {
      return await this.vercelJwksAttempt(url, init, VERCEL_JWKS_FIRST_ATTEMPT_MS);
    } catch (error) {
      if (!(error instanceof ProviderUnavailableError) || !error.retryable) throw error;
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0) throw new ProviderUnavailableError('timeout');
      return await this.vercelJwksAttempt(url, init, remaining);
    }
  }

  private async discoverJwks(issuer: string): Promise<string> {
    let response: Response;
    try {
      response = await this.providerFetch(`${issuer}/.well-known/openid-configuration`);
    } catch (error) {
      throw withStage(error, 'discovery');
    }
    const document = DiscoverySchema.safeParse(await response.json());
    if (!document.success || document.data.issuer !== issuer) {
      throw new ProviderUnavailableError('unavailable', false, 'discovery');
    }
    // The discovered key endpoint must stay on the issuer's own HTTPS origin (the origin includes
    // the scheme, so this also refuses plain HTTP): a document that points key fetches elsewhere
    // (the SSRF / key-substitution surface) is a provider outage answer, never a caller rejection.
    let jwksOrigin: string;
    try {
      jwksOrigin = new URL(document.data.jwks_uri).origin;
    } catch {
      throw new UntrustedJwksUriError('discovery');
    }
    const issuerUrl = new URL(issuer);
    if (issuerUrl.protocol !== 'https:' || jwksOrigin !== issuerUrl.origin) {
      throw new UntrustedJwksUriError('discovery');
    }
    return document.data.jwks_uri;
  }

  private freshDiscovery(issuer: string): string | null {
    const cached = this.discoveredUri.get(issuer);
    if (cached === undefined) return null;
    if (cached.expiresAt > Date.now()) return cached.uri;
    this.discoveredUri.delete(issuer);
    return null;
  }

  private rememberDiscovery(issuer: string, uri: string): void {
    const now = Date.now();
    setBounded(
      this.discoveredUri,
      issuer,
      { uri, expiresAt: now + DISCOVERY_JWKS_CACHE_MS },
      entry => entry.expiresAt,
      now
    );
  }

  private freshJwks(issuer: string): JwksCacheEntry | null {
    const cached = this.jwksCache.get(issuer);
    if (cached === undefined) return null;
    if (cached.expiresAt > Date.now()) return cached;
    this.jwksCache.delete(issuer);
    return null;
  }

  private recordUntrusted(issuer: string): void {
    const now = Date.now();
    setBounded(
      this.untrustedJwksUntil,
      issuer,
      now + UNTRUSTED_JWKS_URI_CACHE_MS,
      until => until,
      now
    );
  }

  private async fetchJwksDocument(
    url: string,
    provider: IdentityProvider,
    init?: RequestInit
  ): Promise<LocalJwks> {
    try {
      const response =
        provider === 'vercel'
          ? await this.vercelJwksFetch(url, init ?? {})
          : await this.providerFetch(
              url,
              init,
              provider === 'gcp' ? GoogleJwksSchema : ProviderJwksSchema
            );
      const body: unknown = await response.json();
      return body as LocalJwks;
    } catch (error) {
      throw withStage(error, 'jwks');
    }
  }

  private createJwksEntry(issuer: string, jwks: LocalJwks): JwksCacheEntry {
    let local: JWTVerifyGetKey;
    try {
      local = createLocalJWKSet(jwks);
    } catch {
      throw new ProviderUnavailableError('unavailable', false, 'jwks');
    }
    // Only the resolver (not signature verification) sees key-import failures from the JWKS.
    const created: JWTVerifyGetKey = async (header, token) => {
      try {
        return await local(header, token);
      } catch (error) {
        if (
          error instanceof errors.JWKSTimeout ||
          error instanceof errors.JWKSNoMatchingKey ||
          error instanceof errors.JWKSMultipleMatchingKeys
        ) {
          throw error;
        }
        // Do not keep a downloaded set with an unusable matching key.
        if (this.jwksCache.get(issuer)?.resolver === created) this.jwksCache.delete(issuer);
        throw new ProviderUnavailableError('unavailable', false, 'jwks');
      }
    };
    const now = Date.now();
    return { resolver: created, fetchedAt: now, expiresAt: now + JWKS_CACHE_MS };
  }

  private async fetchJwksForOwner(
    issuer: string,
    provider: IdentityProvider,
    isCurrentOwner: () => boolean
  ): Promise<LocalJwks> {
    // Vercel and Google use pinned key endpoints. JOSE's fetch does not follow redirects.
    if (provider === 'vercel') {
      return await this.fetchJwksDocument(`${issuer}/.well-known/jwks`, provider);
    }
    if (provider === 'gcp') {
      return await this.fetchJwksDocument(GCP_OIDC_JWKS_URL, provider);
    }
    const discovered = this.freshDiscovery(issuer);
    if (discovered !== null) {
      return await this.fetchJwksDocument(discovered, provider);
    }
    const canonical = `${issuer}/.well-known/jwks`;
    const controller = new AbortController();
    // Start the speculative canonical JWKS fetch beside discovery, reusing its response when the
    // document names the same URI. On any other outcome the abort and result are ignored.
    const speculative = this.fetchJwksDocument(canonical, provider, {
      signal: controller.signal,
    }).then(
      jwks => ({ ok: true as const, jwks }),
      (error: unknown) => ({ ok: false as const, error })
    );
    let jwksUri: string;
    try {
      jwksUri = await this.discoverJwks(issuer);
    } catch (error) {
      controller.abort();
      throw withStage(error, 'discovery');
    }
    if (isCurrentOwner()) this.rememberDiscovery(issuer, jwksUri);
    if (jwksUri === canonical) {
      const result = await speculative;
      if (!result.ok) throw withStage(result.error, 'jwks');
      return result.jwks;
    }
    controller.abort();
    return await this.fetchJwksDocument(jwksUri, provider);
  }

  private activeMarker(issuer: string): InFlightMarker | null {
    const marker = this.inFlight.get(issuer);
    if (marker === undefined) return null;
    if (marker.expiresAt <= Date.now()) {
      if (this.inFlight.get(issuer) === marker) this.inFlight.delete(issuer);
      return null;
    }
    return marker.settled === undefined ? marker : null;
  }

  private async followInFlight(
    issuer: string,
    marker: InFlightMarker,
    filled: () => JwksCacheEntry | null
  ): Promise<JwksCacheEntry | 'takeover' | 'unavailable'> {
    const observe = (): JwksCacheEntry | 'unavailable' => {
      const entry = filled();
      if (entry !== null) return entry;
      if (marker.settled !== undefined) {
        if (marker.settled.ok) return 'unavailable';
        throw errorFromFailure(marker.settled.failure);
      }
      return 'unavailable';
    };
    let waitedMs = 0;
    let staleMs = 0;
    let lastHeartbeats = marker.heartbeats;
    for (let attempt = 0; ; attempt += 1) {
      const pollMs =
        attempt < FOLLOWER_DELAYS_MS.length
          ? (FOLLOWER_DELAYS_MS[attempt] ?? FOLLOWER_POLL_MS)
          : FOLLOWER_POLL_MS;
      await delay(pollMs);
      waitedMs += pollMs;
      // Check the filled cache before any takeover/settled state so a follower picks up the
      // replacement owner's entry even when its old marker was taken over while it slept.
      const entry = filled();
      if (entry !== null) return entry;
      if (marker.settled !== undefined) return observe();
      if (marker.takeover) return 'unavailable';
      if (this.inFlight.get(issuer) !== marker) return 'unavailable';
      if (marker.heartbeats !== lastHeartbeats) {
        lastHeartbeats = marker.heartbeats;
        staleMs = 0;
      } else {
        staleMs += pollMs;
      }
      if (marker.expiresAt <= Date.now() || staleMs > OWNER_STALE_MS) {
        // One follower takes over an abandoned owner's fill; the rest return retryable
        // unavailable. A healthy owner's timer advances its heartbeat past the follower backoff.
        marker.takeover = true;
        return 'takeover';
      }
      if (waitedMs >= FOLLOWER_WAIT_MS) return 'unavailable';
    }
  }

  private async ownJwks(issuer: string, provider: IdentityProvider): Promise<JwksCacheEntry> {
    const now = Date.now();
    const marker: InFlightMarker = {
      startedAt: now,
      expiresAt: now + IN_FLIGHT_TTL_MS,
      heartbeats: 0,
      takeover: false,
    };
    setBounded(this.inFlight, issuer, marker, item => item.expiresAt, now);
    let heartbeatTimer: ReturnType<typeof setTimeout>;
    const heartbeat = (): void => {
      if (this.inFlight.get(issuer) !== marker) return;
      marker.heartbeats += 1;
      heartbeatTimer = setTimeout(heartbeat, OWNER_HEARTBEAT_MS);
    };
    heartbeatTimer = setTimeout(heartbeat, OWNER_HEARTBEAT_MS);
    try {
      const jwks = await this.fetchJwksForOwner(
        issuer,
        provider,
        () => this.inFlight.get(issuer) === marker
      );
      const entry = this.createJwksEntry(issuer, jwks);
      if (this.inFlight.get(issuer) === marker) {
        setBounded(this.jwksCache, issuer, entry, item => item.expiresAt);
        this.inFlight.delete(issuer);
      }
      return entry;
    } catch (error) {
      if (this.inFlight.get(issuer) === marker) {
        marker.settled = { ok: false, failure: failureFromError(error, stageFallback(provider)) };
      }
      throw error;
    } finally {
      clearTimeout(heartbeatTimer);
    }
  }

  private async coalescedJwks(
    issuer: string,
    provider: IdentityProvider,
    filled: () => JwksCacheEntry | null,
    unavailableStage: ProviderStage = stageFallback(provider)
  ): Promise<JwksCacheEntry> {
    const hit = filled();
    if (hit !== null) return hit;
    const marker = this.activeMarker(issuer);
    if (marker !== null) {
      const outcome = await this.followInFlight(issuer, marker, filled);
      if (outcome !== 'takeover') {
        if (outcome === 'unavailable') {
          throw new ProviderUnavailableError('unavailable', true, unavailableStage);
        }
        return outcome;
      }
      const filledByReplacement = filled();
      if (filledByReplacement !== null) return filledByReplacement;
    }
    return await this.ownJwks(issuer, provider);
  }

  /** Throws while a just-discovered untrusted `jwks_uri` is negatively cached for this issuer. */
  private requireTrustedJwksUri(issuer: string): void {
    const untrustedUntil = this.untrustedJwksUntil.get(issuer);
    if (untrustedUntil === undefined) return;
    if (untrustedUntil > Date.now()) throw new UntrustedJwksUriError('discovery');
    this.untrustedJwksUntil.delete(issuer);
  }

  private async jwksFor(issuer: string, provider: IdentityProvider): Promise<JwksCacheEntry> {
    const cached = this.freshJwks(issuer);
    if (cached !== null) return cached;
    this.requireTrustedJwksUri(issuer);
    try {
      const entry = await this.coalescedJwks(issuer, provider, () => this.freshJwks(issuer));
      this.untrustedJwksUntil.delete(issuer);
      return entry;
    } catch (error) {
      if (error instanceof UntrustedJwksUriError) this.recordUntrusted(issuer);
      throw error;
    }
  }

  private async refreshJwks(
    issuer: string,
    provider: IdentityProvider,
    stale: JwksCacheEntry
  ): Promise<JwksCacheEntry> {
    // A rotation refresh must obey the same refusal cache as a cold miss; otherwise an
    // unknown-kid token repeats discovery and the speculative fetch for every cached key set.
    this.requireTrustedJwksUri(issuer);
    try {
      const refreshed = await this.coalescedJwks(
        issuer,
        provider,
        () => {
          const current = this.freshJwks(issuer);
          return current !== null && current !== stale ? current : null;
        },
        'jwks'
      );
      this.untrustedJwksUntil.delete(issuer);
      return refreshed;
    } catch (error) {
      if (error instanceof UntrustedJwksUriError) this.recordUntrusted(issuer);
      throw error;
    }
  }

  private async verifyPayload(
    token: string,
    issuer: string,
    provider: IdentityProvider,
    entry: JwksCacheEntry
  ): Promise<JWTPayload> {
    const options = {
      issuer,
      ...(provider === 'gcp' ? {} : { audience: this.options.audience }),
      algorithms: ALGORITHMS,
      clockTolerance: TOKEN_CLOCK_SKEW_SECONDS,
    };
    try {
      return (await jwtVerify(token, entry.resolver, options)).payload;
    } catch (error) {
      if (
        !(error instanceof errors.JWKSNoMatchingKey) ||
        Date.now() - entry.fetchedAt < JWKS_ROTATION_COOLDOWN_MS
      ) {
        throw error;
      }
      const refreshed = await this.refreshJwks(issuer, provider, entry);
      return (await jwtVerify(token, refreshed.resolver, options)).payload;
    }
  }

  async verify(token: string): Promise<VerifyOutcome> {
    // Cheap shape checks first, before any discovery or JWKS fetch: a malformed or
    // wrong-algorithm token must not cost a provider call.
    if (token.length > 16_384 || token.split('.').length !== 3) {
      return { status: 'denied', reason: 'identity_rejected' };
    }
    let unverified: JWTPayload;
    try {
      const header = decodeProtectedHeader(token);
      if (header.alg === undefined || !ALGORITHMS.includes(header.alg)) {
        return { status: 'denied', reason: 'identity_rejected' };
      }
      // RFC 8725 3.11: every supported provider types its ID token `JWT` (case-insensitive,
      // RFC 7519 5.1), so an explicitly typed other JWT (`at+jwt`, `secevent+jwt`, ...) is never
      // a workload token. No provider uses JOSE `crit` extensions, so refuse any.
      if (header.typ !== undefined && header.typ.toUpperCase() !== 'JWT') {
        return { status: 'denied', reason: 'identity_rejected' };
      }
      if (header.crit !== undefined) return { status: 'denied', reason: 'identity_rejected' };
      unverified = decodeJwt(token);
    } catch {
      return { status: 'denied', reason: 'identity_rejected' };
    }
    const issuer = claim(unverified, 'iss');
    if (issuer === null) return { status: 'denied', reason: 'identity_rejected' };

    let candidates: Policy[] | null = null;
    if (this.policyIndex !== null) {
      // Check the issuer from raw document metadata only: an unknown issuer is refused before
      // any provider fetch or policy parse, while a known issuer waits for signature verification
      // before any candidate policy is Zod-parsed.
      if (!this.policyIndex.hasIssuer(issuer)) {
        return { status: 'denied', reason: 'identity_rejected' };
      }
    } else {
      candidates = this.policiesForIssuer?.(issuer) ?? this.policiesByIssuer.get(issuer) ?? [];
      if (candidates.length === 0) {
        return { status: 'denied', reason: 'identity_rejected' };
      }
    }

    const provider = providerFor(issuer);
    let stage: 'discovery' | 'jwks' = stageFallback(provider);
    let payload: JWTPayload;
    try {
      const entry = await this.jwksFor(issuer, provider);
      stage = 'jwks';
      payload = await this.verifyPayload(token, issuer, provider, entry);
    } catch (error) {
      if (isDependencyFailure(error)) {
        return {
          status: 'unavailable',
          stage:
            error instanceof ProviderUnavailableError && error.stage !== undefined
              ? error.stage
              : stage,
          outcome:
            error instanceof ProviderUnavailableError
              ? error.outcome
              : error instanceof errors.JWKSTimeout
                ? 'timeout'
                : 'unavailable',
        };
      }
      return { status: 'denied', reason: 'identity_rejected' };
    }

    const { exp, iat } = payload;
    // jose checks `exp` and `nbf` but not a future `iat`; both times must be present.
    if (exp === undefined || iat === undefined) {
      return { status: 'denied', reason: 'identity_rejected' };
    }
    const now = Math.floor(Date.now() / 1000);
    if (iat > now + TOKEN_CLOCK_SKEW_SECONDS) {
      return { status: 'denied', reason: 'identity_rejected' };
    }
    // RFC 8725 §3.9 / RFC 10070: every workload provider binds to this STS issuer as a single
    // string, never a multi-audience array.
    if (!(typeof payload.aud === 'string' && payload.aud === this.options.audience)) {
      return { status: 'denied', reason: 'identity_rejected' };
    }
    if (
      provider === 'gcp' &&
      (!Number.isInteger(iat) ||
        !Number.isInteger(exp) ||
        attestationExpired(provider, exp, now) ||
        exp <= iat ||
        exp - iat > GCP_OIDC_MAX_LIFETIME_SECONDS)
    ) {
      return { status: 'denied', reason: 'identity_rejected' };
    }
    const rawJti = claim(payload, 'jti');
    const attestationJti =
      rawJti !== null && rawJti.length > 0 && rawJti.length <= 256 ? rawJti : undefined;
    const verified = (workload: WorkloadName): Extract<VerifyOutcome, { status: 'verified' }> => ({
      status: 'verified',
      workload,
      provider,
      attestationExp: exp,
      attestationIat: iat,
      ...(attestationJti === undefined ? {} : { attestationJti }),
      run: null,
    });
    const rejected = (
      workload: string | null,
      reason: DeniedReason,
      callerWorkflow?: 'missing' | 'mismatch'
    ): VerifyOutcome => {
      const subject = verifiedSubject(provider, payload, workload);
      if (callerWorkflow !== undefined) subject.claims.caller_workflow = callerWorkflow;
      return { status: 'denied', reason, subject };
    };
    if (provider === 'vercel') {
      // A person's `vercel env pull` or `vercel dev` token carries `user_id`; a deployment's
      // function token does not. Refused in every environment, naming the person.
      if (payload.user_id !== undefined) return rejected(null, 'identity_rejected');
      if (!isVercelExchangedFunctionToken(payload, issuer)) {
        return rejected(null, 'identity_rejected');
      }
    }
    if (this.policyIndex !== null) {
      candidates = this.policyIndex.byIssuerClaims(issuer, issuerClaims(payload));
    }
    let mismatchedWorkload: string | null = null;
    // A GitHub token named a policy's repository but no policy for its environment and workflow.
    let unmatchedRepository =
      this.policyIndex !== null &&
      provider === 'github' &&
      this.policyIndex.matchedGithubRepository(
        claim(payload, 'repository_owner_id') ?? '',
        claim(payload, 'repository_id') ?? ''
      );
    for (const policy of candidates ?? []) {
      const identity = policy.identity;
      switch (identity.kind) {
        case 'fly-oidc': {
          if (claim(payload, 'org_id') !== identity.orgId) continue;
          if (claim(payload, 'app_id') !== identity.appId) continue;
          if (claim(payload, 'org_name') !== identity.org) continue;
          if (claim(payload, 'app_name') !== identity.app) continue;
          if (!policy.environments.includes(this.options.environment)) {
            mismatchedWorkload = policy.workload;
            continue;
          }
          return verified(policy.workload);
        }
        case 'gcp-oidc': {
          if (payload.sub !== identity.subject) continue;
          if (
            payload.azp !== identity.subject ||
            payload.email_verified !== true ||
            payload.email !== identity.serviceAccountEmail
          ) {
            return rejected(policy.workload, 'identity_rejected');
          }
          if (!policy.environments.includes(this.options.environment)) {
            mismatchedWorkload = policy.workload;
            continue;
          }
          return verified(policy.workload);
        }
        case 'github-oidc': {
          if (claim(payload, 'repository_id') !== identity.repositoryId) continue;
          if (claim(payload, 'repository_owner_id') !== identity.repositoryOwnerId) continue;
          // The loader admits one policy per repository, GitHub environment and workflow file, so
          // at most one policy gets past these two checks.
          const jobWorkflowRef =
            identity.directWorkflow === true && payload.job_workflow_ref === undefined
              ? claim(payload, 'workflow_ref')
              : claim(payload, 'job_workflow_ref');
          if (
            claim(payload, 'environment') !== (identity.environment ?? null) ||
            jobWorkflowRef === null ||
            !identity.jobWorkflowRefs.includes(jobWorkflowRef)
          ) {
            unmatchedRepository = true;
            continue;
          }
          // From here the token names this policy's workflow: a failed binding is a rejection,
          // not an unknown workload.
          if (
            identity.directWorkflow === true &&
            claim(payload, 'workflow_ref') !== jobWorkflowRef
          ) {
            return rejected(policy.workload, 'identity_rejected');
          }
          if (identity.callerWorkflowRefs !== undefined) {
            const callerWorkflowRef = claim(payload, 'workflow_ref');
            if (
              callerWorkflowRef === null ||
              !identity.callerWorkflowRefs.includes(callerWorkflowRef)
            ) {
              return rejected(
                policy.workload,
                'identity_rejected',
                callerWorkflowRef === null ? 'missing' : 'mismatch'
              );
            }
          }
          if (identity.repoContextRef !== undefined) {
            const callerWorkflowRef = claim(payload, 'workflow_ref');
            if (callerWorkflowRef !== identity.repoContextRef.callerWorkflowRef) {
              return rejected(
                policy.workload,
                'identity_rejected',
                callerWorkflowRef === null ? 'missing' : 'mismatch'
              );
            }
          }
          if (!meetsGithubBindings(payload, identity, jobWorkflowRef)) {
            return rejected(policy.workload, 'identity_rejected');
          }
          if (!policy.environments.includes(this.options.environment)) {
            mismatchedWorkload = policy.workload;
            continue;
          }
          return { ...verified(policy.workload), run: githubRun(payload, jobWorkflowRef) };
        }
        case 'vercel-oidc': {
          if (claim(payload, 'owner_id') !== identity.teamId) continue;
          if (claim(payload, 'project_id') !== identity.projectId) continue;
          // From here the token names this policy's project: a failed binding is a rejection.
          if (!isConsistentVercelToken(payload, identity.teamSlug)) {
            return rejected(policy.workload, 'identity_rejected');
          }
          if (!isListedVercelEnvironment(payload, identity.environments)) {
            return rejected(policy.workload, 'identity_rejected');
          }
          if (!policy.environments.includes(this.options.environment)) {
            mismatchedWorkload = policy.workload;
            continue;
          }
          return verified(policy.workload);
        }
        case 'worker-binding':
          continue;
      }
    }

    if (mismatchedWorkload !== null) return rejected(mismatchedWorkload, 'environment_mismatch');
    return rejected(null, unmatchedRepository ? 'identity_rejected' : 'unknown_workload');
  }
}
