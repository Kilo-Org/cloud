import {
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
  type JSONWebKeySet,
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

// Check every RSA entry before JOSE caches the response or looks up a caller's kid.
const GoogleJwksSchema = z.object({
  keys: z
    .array(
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
      })
    )
    .min(1)
    .refine(keys => {
      const kids = new Set<string>();
      for (const { alg, kid, n } of keys) {
        if (alg !== undefined && !ALGORITHMS.includes(alg)) continue;
        if (kids.has(kid) || !hasUsableRsaModulus(n)) return false;
        kids.add(kid);
      }
      return kids.size > 0;
    }, 'Expected usable RSA signing keys with unique key IDs'),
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
      /** A GitHub token's `job_workflow_ref`, `run_id` and `run_attempt`, for the delivery row only; refusals omit them. */
      run: GithubRun | null;
    }
  | { status: 'denied'; reason: DeniedReason; subject?: VerifiedSubject }
  /** A provider's discovery document or key set could not be fetched; the caller retries. */
  | { status: 'unavailable'; stage: 'discovery' | 'jwks'; outcome: 'timeout' | 'unavailable' };

/** Every supported provider signs workload tokens with RS256. */
const ALGORITHMS = ['RS256'];
const CLOCK_TOLERANCE_SECONDS = 60;

/** Google requires `exp > now`; the other providers keep the verifier's clock tolerance. */
export function attestationExpired(
  provider: IdentityProvider,
  attestationExp: number,
  nowSeconds: number
): boolean {
  return nowSeconds >= attestationExp + (provider === 'gcp' ? 0 : CLOCK_TOLERANCE_SECONDS);
}
// Leave room for the 5 s signer hop inside the HTTP client's 10 s request timeout.
const VERCEL_JWKS_BUDGET_MS = 4_000;
const VERCEL_JWKS_FIRST_ATTEMPT_MS = 1_500;

/** A provider endpoint failed: network error, timeout, non-200, or a body that is not JSON. */
class ProviderUnavailableError extends Error {
  constructor(
    readonly outcome: 'timeout' | 'unavailable' = 'unavailable',
    readonly retryable = false,
    readonly stage: 'discovery' | 'jwks' = 'jwks'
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
  constructor() {
    super('unavailable', false, 'discovery');
  }
}

function providerJsonResponse(
  text: string,
  schema?: z.ZodType,
  stage: 'discovery' | 'jwks' = 'jwks'
): Response {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new ProviderUnavailableError('unavailable', false, stage);
  }
  if (schema !== undefined && !schema.safeParse(body).success) {
    throw new ProviderUnavailableError('unavailable', false, stage);
  }
  return new Response(text, { status: 200, headers: { 'content-type': 'application/json' } });
}

function claim(payload: JWTPayload, name: string): string | null {
  const value = payload[name];
  return typeof value === 'string' ? value : null;
}

/** GitHub's run ids are decimal; anything else (or longer than 20 digits) is left out. */
const RUN_NUMBER = /^[0-9]{1,20}$/;

/**
 * The run a verified GitHub token came from; bounded flat strings for the delivery row.
 * `BundleDO.getBundle` parses it, because RPC hands over whatever its caller sent.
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
 * Cached for the isolate (all bounded and round-robin evicted): key sets and discovered key
 * endpoints for 10 minutes, and for 30 s the refusal of a discovery document whose `jwks_uri`
 * leaves the issuer's HTTPS origin (a deterministic answer). Any other failed lookup is not
 * cached (design 7), so the next request recovers.
 *
 * No promise is shared across requests: workerd ties a promise to the request that created it, so
 * a request awaiting another request's pending discovery stalls or fails when that request ends
 * first. Concurrent cold requests coalesce through plain-data in-flight markers: the owner marks
 * its marker alive on a timer that workerd stops with the request, so followers wait for a healthy
 * slow owner and one follower takes over the fetch only when that heartbeat stops. Followers are
 * capped per issuer and bounded by one overall deadline, and re-check the cache and refused-origin
 * guard on every pass. jose's local key set holds plain data once fetched.
 */
const JWKS_CACHE_MS = 10 * 60_000;
const DISCOVERED_JWKS_URI_CACHE_MS = 10 * 60_000;
const UNTRUSTED_JWKS_URI_CACHE_MS = 30_000;
const UNKNOWN_KID_REFRESH_COOLDOWN_MS = 30_000;
const IN_FLIGHT_MAX_AGE_MS = 30_000;
const COALESCED_FETCH_DEADLINE_MS = PROVIDER_FETCH_TIMEOUT_MS * 2;
const COALESCED_HEARTBEAT_MS = 100;
const COALESCED_ABANDONED_MS = 1_000;
const COALESCED_POLL_MS = 20;
const MAX_COALESCED_WAITERS = 128;
const MAX_CACHED_ISSUERS = 128;

type CachedJwks = {
  keyset: JWTVerifyGetKey;
  source: JSONWebKeySet;
  expiresAt: number;
};

type DiscoveredJwksUri = {
  uri: string;
  expiresAt: number;
};

type ProviderFailure = {
  untrusted: boolean;
  outcome: 'timeout' | 'unavailable';
  stage: 'discovery' | 'jwks';
};

type LoadedJwks = {
  jwks: JSONWebKeySet;
  discoveredUri?: string;
};

type InFlightMarker = {
  startedAt: number;
  aliveAt: number;
  settled: boolean;
  result: LoadedJwks | null;
  error: ProviderFailure | null;
};

type FollowOutcome =
  | { kind: 'keyset'; keyset: JWTVerifyGetKey }
  | { kind: 'error'; error: ProviderUnavailableError }
  | { kind: 'takeover' }
  | { kind: 'replaced' }
  | { kind: 'timeout' };

function setBounded<V>(map: Map<string, V>, key: string, value: V): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > MAX_CACHED_ISSUERS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function providerFailure(error: unknown): ProviderFailure {
  if (error instanceof ProviderUnavailableError) {
    return {
      untrusted: error instanceof UntrustedJwksUriError,
      outcome: error.outcome,
      stage: error.stage,
    };
  }
  return { untrusted: false, outcome: 'unavailable', stage: 'jwks' };
}

function providerFailureError(failure: ProviderFailure): ProviderUnavailableError {
  return failure.untrusted
    ? new UntrustedJwksUriError()
    : new ProviderUnavailableError(failure.outcome, false, failure.stage);
}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>(resolve => setTimeout(resolve, ms));
}

export class IdentityVerifier {
  private readonly jwks = new Map<string, CachedJwks>();
  private readonly discoveredJwksUri = new Map<string, DiscoveredJwksUri>();
  private readonly untrustedJwksUntil = new Map<string, number>();
  private readonly unknownKidRefreshUntil = new Map<string, number>();
  private readonly inFlight = new Map<string, InFlightMarker>();
  private readonly waiters = new Map<string, Map<symbol, number>>();
  private readonly policiesByIssuer = new Map<string, Policy[]>();
  private readonly policiesForIssuer: ((issuer: string) => Policy[]) | null;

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
    )
  ) {
    if (options.audience.length === 0) {
      throw new Error('IdentityVerifier requires an audience');
    }
    if ('policiesForIssuer' in options) {
      this.policiesForIssuer = options.policiesForIssuer;
    } else {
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

  private async providerFetch(
    url: string,
    init?: RequestInit,
    schema?: z.ZodType,
    stage: 'discovery' | 'jwks' = 'jwks'
  ): Promise<Response> {
    const text = await withTimeoutSignal(
      PROVIDER_FETCH_TIMEOUT_MS,
      async signal => {
        let response: Response;
        try {
          // Never follow a redirect: a 3xx is not 200, so it answers as a provider outage below.
          response = await this.options.fetch(url, { ...init, signal, redirect: 'manual' });
        } catch {
          throw new ProviderUnavailableError(
            signal.aborted ? 'timeout' : 'unavailable',
            false,
            stage
          );
        }
        if (response.status !== 200) {
          // Cancelling an errored body can itself reject; that must not turn a provider outage into a
          // rejection. Same as `vercelJwksResponse`.
          void response.body?.cancel().catch(() => undefined);
          throw new ProviderUnavailableError('unavailable', false, stage);
        }
        try {
          return await readProviderText(response);
        } catch {
          // A body-stream failure after 200 headers is a provider fault, not a caller rejection.
          throw new ProviderUnavailableError(
            signal.aborted ? 'timeout' : 'unavailable',
            false,
            stage
          );
        }
      },
      init?.signal
    );
    return providerJsonResponse(text, schema, stage);
  }

  private async vercelJwksResponse(url: string, init: RequestInit): Promise<Response> {
    let response: Response;
    try {
      response = await this.options.fetch(url, { ...init, redirect: 'manual' });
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
    return providerJsonResponse(text);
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
    const response = await this.providerFetch(
      `${issuer}/.well-known/openid-configuration`,
      undefined,
      undefined,
      'discovery'
    );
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
      throw new UntrustedJwksUriError();
    }
    const issuerUrl = new URL(issuer);
    if (issuerUrl.protocol !== 'https:' || jwksOrigin !== issuerUrl.origin) {
      throw new UntrustedJwksUriError();
    }
    return document.data.jwks_uri;
  }

  /** Clears an issuer's cached key data, or every issuer's when omitted. */
  invalidateJwks(issuer?: string): void {
    if (issuer === undefined) {
      this.jwks.clear();
      this.discoveredJwksUri.clear();
      this.untrustedJwksUntil.clear();
      this.unknownKidRefreshUntil.clear();
      this.inFlight.clear();
      this.waiters.clear();
      return;
    }
    this.jwks.delete(issuer);
    this.discoveredJwksUri.delete(issuer);
    this.untrustedJwksUntil.delete(issuer);
    this.unknownKidRefreshUntil.delete(issuer);
    this.inFlight.delete(issuer);
    this.waiters.delete(issuer);
  }

  private liveJwks(issuer: string): JWTVerifyGetKey | undefined {
    const entry = this.jwks.get(issuer);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.jwks.delete(issuer);
      return undefined;
    }
    return entry.keyset;
  }

  private liveDiscoveredJwksUri(issuer: string): string | undefined {
    const entry = this.discoveredJwksUri.get(issuer);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.discoveredJwksUri.delete(issuer);
      return undefined;
    }
    return entry.uri;
  }

  private liveInFlight(issuer: string): InFlightMarker | undefined {
    const marker = this.inFlight.get(issuer);
    if (marker === undefined) return undefined;
    if (marker.settled || Date.now() - marker.startedAt > IN_FLIGHT_MAX_AGE_MS) {
      this.inFlight.delete(issuer);
      return undefined;
    }
    return marker;
  }

  private startInFlight(issuer: string): InFlightMarker {
    const now = Date.now();
    const marker: InFlightMarker = {
      startedAt: now,
      aliveAt: now,
      settled: false,
      result: null,
      error: null,
    };
    setBounded(this.inFlight, issuer, marker);
    return marker;
  }

  private admitWaiter(issuer: string, waiter: symbol, deadline: number): boolean {
    const now = Date.now();
    let slots = this.waiters.get(issuer);
    if (slots === undefined) {
      slots = new Map<symbol, number>();
      setBounded(this.waiters, issuer, slots);
    }
    for (const [held, expiresAt] of slots) {
      if (expiresAt <= now) slots.delete(held);
    }
    if (slots.size >= MAX_COALESCED_WAITERS) return false;
    slots.set(waiter, deadline);
    return true;
  }

  private releaseWaiter(issuer: string, waiter: symbol): void {
    const slots = this.waiters.get(issuer);
    if (slots === undefined) return;
    slots.delete(waiter);
    if (slots.size === 0) this.waiters.delete(issuer);
  }

  private assertNotUntrusted(issuer: string): void {
    const until = this.untrustedJwksUntil.get(issuer);
    if (until === undefined) return;
    if (until > Date.now()) throw new UntrustedJwksUriError();
    this.untrustedJwksUntil.delete(issuer);
  }

  private buildKeyset(
    issuer: string,
    provider: IdentityProvider,
    jwks: JSONWebKeySet
  ): JWTVerifyGetKey {
    let local: JWTVerifyGetKey;
    try {
      local = createLocalJWKSet(jwks);
    } catch {
      throw new ProviderUnavailableError();
    }
    if (provider !== 'gcp') return local;
    // Only the resolver (not signature verification) sees key-import failures from the JWKS.
    const created: JWTVerifyGetKey = async (header, token) => {
      try {
        return await local(header, token);
      } catch (error) {
        if (
          error instanceof ProviderUnavailableError ||
          error instanceof errors.JWKSTimeout ||
          error instanceof errors.JWKSNoMatchingKey ||
          error instanceof errors.JWKSMultipleMatchingKeys
        ) {
          throw error;
        }
        // Do not keep a downloaded set with an unusable matching key.
        if (this.jwks.get(issuer)?.source === jwks) this.jwks.delete(issuer);
        throw new ProviderUnavailableError();
      }
    };
    return created;
  }

  private async readKeyset(response: Response): Promise<JSONWebKeySet> {
    try {
      return (await response.json()) as JSONWebKeySet;
    } catch {
      throw new ProviderUnavailableError();
    }
  }

  private async fetchJwks(issuer: string, provider: IdentityProvider): Promise<LoadedJwks> {
    if (provider === 'gcp') {
      // Google uses a pinned key endpoint validated against its schema.
      const response = await this.providerFetch(GCP_OIDC_JWKS_URL, undefined, GoogleJwksSchema);
      return { jwks: await this.readKeyset(response) };
    }
    if (provider === 'vercel') {
      // Vercel uses a pinned key endpoint with its bounded retry budget.
      const response = await this.vercelJwksFetch(`${issuer}/.well-known/jwks`, {});
      return { jwks: await this.readKeyset(response) };
    }
    const standardUri = `${issuer}/.well-known/jwks`;
    const cachedUri = this.liveDiscoveredJwksUri(issuer);
    if (cachedUri !== undefined) {
      const response = await this.providerFetch(cachedUri);
      return { jwks: await this.readKeyset(response) };
    }
    // Cold discovery: fetch the standard key endpoint alongside discovery, validate discovery
    // first, and consume the speculative response only when discovery names that same endpoint.
    const controller = new AbortController();
    const speculative = (async () => {
      try {
        const response = await this.providerFetch(standardUri, { signal: controller.signal });
        return { ok: true as const, jwks: await this.readKeyset(response) };
      } catch (error) {
        return { ok: false as const, error };
      }
    })();
    let jwksUri: string;
    try {
      jwksUri = await this.discoverJwks(issuer);
    } catch (error) {
      controller.abort();
      void speculative;
      throw error;
    }
    if (jwksUri === standardUri) {
      const result = await speculative;
      if (!result.ok) throw result.error;
      return { jwks: result.jwks, discoveredUri: jwksUri };
    }
    controller.abort();
    void speculative;
    const response = await this.providerFetch(jwksUri);
    return { jwks: await this.readKeyset(response), discoveredUri: jwksUri };
  }

  private async runOwner(
    issuer: string,
    provider: IdentityProvider,
    marker: InFlightMarker
  ): Promise<JWTVerifyGetKey> {
    // workerd stops this timer when the owner's request ends, so silence marks an abandoned owner
    // without mistaking a healthy slow provider fetch for one.
    const heartbeat = setInterval(() => {
      if (marker.settled || this.inFlight.get(issuer) !== marker) {
        clearInterval(heartbeat);
        return;
      }
      marker.aliveAt = Date.now();
    }, COALESCED_HEARTBEAT_MS);
    try {
      const loaded = await this.fetchJwks(issuer, provider);
      const keyset = this.buildKeyset(issuer, provider, loaded.jwks);
      const now = Date.now();
      if (this.inFlight.get(issuer) === marker) {
        setBounded(this.jwks, issuer, {
          keyset,
          source: loaded.jwks,
          expiresAt: now + JWKS_CACHE_MS,
        });
        if (loaded.discoveredUri !== undefined) {
          setBounded(this.discoveredJwksUri, issuer, {
            uri: loaded.discoveredUri,
            expiresAt: now + DISCOVERED_JWKS_URI_CACHE_MS,
          });
        }
        setBounded(this.unknownKidRefreshUntil, issuer, now + UNKNOWN_KID_REFRESH_COOLDOWN_MS);
      }
      marker.result = loaded;
      marker.settled = true;
      return keyset;
    } catch (error) {
      const failure = providerFailure(error);
      marker.error = failure;
      marker.settled = true;
      if (failure.untrusted) {
        setBounded(this.untrustedJwksUntil, issuer, Date.now() + UNTRUSTED_JWKS_URI_CACHE_MS);
      }
      throw error instanceof ProviderUnavailableError ? error : providerFailureError(failure);
    } finally {
      clearInterval(heartbeat);
      marker.settled = true;
      if (this.inFlight.get(issuer) === marker) this.inFlight.delete(issuer);
    }
  }

  private async follow(
    issuer: string,
    provider: IdentityProvider,
    marker: InFlightMarker,
    deadline: number
  ): Promise<FollowOutcome> {
    for (;;) {
      if (marker.settled) {
        if (marker.error !== null) {
          return { kind: 'error', error: providerFailureError(marker.error) };
        }
        if (marker.result !== null) {
          return { kind: 'keyset', keyset: this.buildKeyset(issuer, provider, marker.result.jwks) };
        }
        return { kind: 'replaced' };
      }
      if (this.inFlight.get(issuer) !== marker) {
        if (marker.settled) continue;
        return { kind: 'replaced' };
      }
      const now = Date.now();
      if (now >= deadline) return { kind: 'timeout' };
      const abandonedAt = marker.aliveAt + COALESCED_ABANDONED_MS;
      if (now >= abandonedAt) return { kind: 'takeover' };
      const wakeAt = Math.min(now + COALESCED_POLL_MS, deadline, abandonedAt);
      await sleep(Math.max(0, wakeAt - now));
    }
  }

  private async jwksFor(
    issuer: string,
    provider: IdentityProvider,
    refresh = false
  ): Promise<JWTVerifyGetKey> {
    const deadline = Date.now() + COALESCED_FETCH_DEADLINE_MS;
    let waiter: symbol | null = null;
    try {
      for (;;) {
        if (!refresh) {
          const cached = this.liveJwks(issuer);
          if (cached !== undefined) return cached;
        }
        this.assertNotUntrusted(issuer);
        const current = this.liveInFlight(issuer);
        if (current === undefined) {
          if (waiter !== null) {
            this.releaseWaiter(issuer, waiter);
            waiter = null;
          }
          const marker = this.startInFlight(issuer);
          return await this.runOwner(issuer, provider, marker);
        }
        if (waiter === null) {
          const candidate = Symbol();
          if (!this.admitWaiter(issuer, candidate, deadline)) {
            throw new ProviderUnavailableError(
              'unavailable',
              false,
              refresh ? 'jwks' : 'discovery'
            );
          }
          waiter = candidate;
        }
        const outcome = await this.follow(issuer, provider, current, deadline);
        if (outcome.kind === 'keyset') return outcome.keyset;
        if (outcome.kind === 'error') throw outcome.error;
        if (outcome.kind === 'timeout') {
          throw new ProviderUnavailableError('unavailable', false, refresh ? 'jwks' : 'discovery');
        }
        if (
          outcome.kind === 'takeover' &&
          this.inFlight.get(issuer) === current &&
          !current.settled &&
          Date.now() - current.aliveAt >= COALESCED_ABANDONED_MS
        ) {
          if (waiter !== null) {
            this.releaseWaiter(issuer, waiter);
            waiter = null;
          }
          const marker = this.startInFlight(issuer);
          return await this.runOwner(issuer, provider, marker);
        }
      }
    } finally {
      if (waiter !== null) this.releaseWaiter(issuer, waiter);
    }
  }

  private takeUnknownKidRefresh(issuer: string): boolean {
    const now = Date.now();
    const until = this.unknownKidRefreshUntil.get(issuer);
    if (until !== undefined && until > now) return false;
    setBounded(this.unknownKidRefreshUntil, issuer, now + UNKNOWN_KID_REFRESH_COOLDOWN_MS);
    return true;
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

    const candidates = this.policiesForIssuer?.(issuer) ?? this.policiesByIssuer.get(issuer) ?? [];
    if (candidates.length === 0) {
      return { status: 'denied', reason: 'identity_rejected' };
    }

    const provider = providerFor(issuer);
    const verifyOptions = {
      issuer,
      ...(provider === 'gcp' ? {} : { audience: this.options.audience }),
      algorithms: ALGORITHMS,
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
    };
    let stage: 'discovery' | 'jwks' = 'discovery';
    let payload: JWTPayload;
    try {
      let jwks = await this.jwksFor(issuer, provider);
      stage = 'jwks';
      try {
        payload = (await jwtVerify(token, jwks, verifyOptions)).payload;
      } catch (error) {
        if (error instanceof errors.JWKSNoMatchingKey && this.takeUnknownKidRefresh(issuer)) {
          jwks = await this.jwksFor(issuer, provider, true);
          payload = (await jwtVerify(token, jwks, verifyOptions)).payload;
        } else {
          throw error;
        }
      }
    } catch (error) {
      if (isDependencyFailure(error)) {
        return {
          status: 'unavailable',
          stage: error instanceof ProviderUnavailableError ? error.stage : stage,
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
    if (iat > now + CLOCK_TOLERANCE_SECONDS) {
      return { status: 'denied', reason: 'identity_rejected' };
    }
    // Both profiles bind to this STS issuer as a single string, not an audience list.
    if (
      (provider === 'vercel' || provider === 'gcp') &&
      !(typeof payload.aud === 'string' && payload.aud === this.options.audience)
    ) {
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
    const verified = (workload: WorkloadName): Extract<VerifyOutcome, { status: 'verified' }> => ({
      status: 'verified',
      workload,
      provider,
      attestationExp: exp,
      attestationIat: iat,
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
    let mismatchedWorkload: string | null = null;
    // A GitHub token named a policy's repository but no policy for its environment and workflow.
    let unmatchedRepository = false;
    for (const policy of candidates) {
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
