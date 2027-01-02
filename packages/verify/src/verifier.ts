import {
  ACCESS_TOKEN_ALGORITHMS,
  AccessTokenClaimsSchema,
  isAccessTokenType,
  AudienceSchema,
  STS_ENVIRONMENTS,
  STS_SCOPE_REGISTRY,
  ScopeSchema,
  ServiceTokenClaimsSchema,
  TOKEN_CLOCK_SKEW_SECONDS,
  isRegisteredStsScope,
  orgMembershipRevocationKey,
  scopeAudience,
  type Actor,
  type StsScopeRegistry,
} from '@kilocode/sts-contracts';
import {
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
} from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';
import { createBootstrap, type Bootstrap, type UtsBootstrapSource } from './bootstrap';
import {
  DPOP_REPLAY_LIFETIME_SECONDS,
  createDpopReplayCache,
  verifyResourceDpopProof,
  type DpopReplayCacheOptions,
  type DpopReplayCheck,
  type DpopRequestInput,
} from './dpop';
import { createFailures, type FailureReason, type VerifyFailure } from './failure';
import {
  MAX_WAITERS_PER_DEPENDENCY,
  handOff,
  newCallScope,
  type CallScope,
  type WaitUntil,
} from './flight';
import {
  UTS_FEED_KID_PREFIX,
  UTS_TOKEN_KID_PREFIX,
  createKeySetCache,
  type JwksSource,
  type KeySetCache,
} from './jwks';
import {
  decodeJws,
  hasJwsExtension,
  inspectJwsPayload,
  verifySignature,
  type DecodedJws,
  type InspectedJws,
} from './jws';
import { MAX_AUTHORIZATION_LENGTH } from './limits';
import {
  hashPat,
  hashSecret,
  hasBotKeyPrefix,
  hasPatPrefix,
  parseBotKey,
  parsePat,
} from './pat-format';
import { BotKeyRecordSchema, type BotKeyConfig, type BotKeyRecord } from './bot-key';
import {
  createCredentialResolver,
  createPatResolver,
  patRecordScopes,
  type CredentialResolver,
  type PatConfig,
  type PatLookup,
  type PatRecord,
  type PatRequest,
  type PatResolver,
} from './pat';
import {
  createRevocationFeed,
  type FeedRead,
  type RevocationFeed,
  type RevocationFeedSource,
} from './revocation';

export type IssuerKind = 'sts' | 'uts';

/** The environments a verifier may run in: `development` (a local deployment) or `production`. */
const ACCEPTED_ENVIRONMENTS = STS_ENVIRONMENTS;
const AcceptedEnvironmentSchema = z.enum(ACCEPTED_ENVIRONMENTS);
export type AcceptedEnvironment = z.infer<typeof AcceptedEnvironmentSchema>;

/** A verified access token's claims: the shared RFC 9068 profile. */
const VerifiedAccessTokenClaimsSchema = AccessTokenClaimsSchema.extend({
  env: AcceptedEnvironmentSchema,
  /**
   * The WorkOS organization an SSO sign-in proved. Consumers pass it as `ssoOrganizationId` to
   * the interactive-organization admission checks.
   */
  sso_org: z.string().min(1).max(255).optional(),
  workflow_grant: z.literal(true).optional(),
  workflow_root: z.uuid().optional(),
  automation_runtime: z.literal(true).optional(),
  bot_purpose: z.string().optional(),
  bot_provider: z.string().optional(),
  workflow_source: z.uuid().optional(),
  sandbox_grant: z.literal(true).optional(),
  target: z.string().min(1).max(512).optional(),
  /** The personal runtime delegation (lease) a Cloud Agent gateway token was minted from. */
  dlg: z.uuid().optional(),
})
  .refine(
    claims =>
      claims.workflow_root === undefined ||
      (claims.workflow_grant === true &&
        claims.sid !== undefined &&
        claims.sid !== claims.workflow_root)
  )
  .refine(
    claims =>
      claims.workflow_source === undefined ||
      (claims.workflow_root !== undefined &&
        claims.workflow_source !== claims.workflow_root &&
        claims.workflow_source !== claims.sid &&
        claims.aud === KILO_GATEWAY_AUDIENCE &&
        claims.scope === KILO_GATEWAY_INFERENCE_SCOPE &&
        claims.act?.sub === 'cloud-agent-next' &&
        claims.req === 'cloud-agent-next')
  )
  .refine(
    claims =>
      claims.dlg === undefined ||
      (claims.aud === KILO_GATEWAY_AUDIENCE &&
        claims.scope === KILO_GATEWAY_INFERENCE_SCOPE &&
        claims.act?.sub === 'cloud-agent-next' &&
        claims.req === undefined &&
        claims.workflow_root === undefined)
  );
export type VerifiedAccessTokenClaims = z.infer<typeof VerifiedAccessTokenClaimsSchema>;

/** What the UTS scope registry says about one scope of one audience (phase 3 supplies it). */
export type UtsScopeEntry = {
  /** A token for this scope must name a live grant or session in `sid`. */
  requiresSession: boolean;
  /** A PAT may carry this scope. */
  patEligible: boolean;
};
/** null when the scope is not registered for that audience. */
export type UtsScopeRegistry = (audience: string, scope: string) => UtsScopeEntry | null;

export type VerifierConfig = {
  /** This service: the one audience it accepts. */
  audience: string;
  /**
   * The environment this service runs in: the one `env` claim it accepts, from either issuer. A
   * UTS-only verifier of a local deployment names `development`.
   */
  environment: AcceptedEnvironment;
  /**
   * RFC 9728 protected-resource metadata URL, sent in every 401 challenge. Omit it when this
   * service publishes no such document; its challenges then name none.
   */
  resourceMetadataUrl?: string;
  /**
   * Optional single-use DPoP `jti` replay guard (RFC 9449 §11.1). Defaults to a bounded
   * per-verifier in-memory TTL cache covering the ±60s `iat` skew window.
   */
  dpopReplay?: DpopReplayCheck;
  /**
   * Limits for the default in-memory DPoP replay cache, ignored when `dpopReplay` is set.
   * `maxEntriesPerKey` defaults to `DEFAULT_DPOP_REPLAY_MAX_ENTRIES_PER_KEY` (bounded by
   * `maxEntries`), and `maxEntries` defaults to 50,000.
   */
  dpopReplayCache?: DpopReplayCacheOptions;
  sts?: {
    /** Exact `iss` of STS tokens, such as `STS_ISSUERS.production`; `https:`, or `http:` on localhost. */
    issuer: string;
    jwks: JwksSource;
    /** Defaults to `STS_SCOPE_REGISTRY`. */
    scopeRegistry?: StsScopeRegistry;
    /**
     * How many requests may wait on another request's load of this key set: a positive integer,
     * or `Infinity` for a service that bounds each wait itself. Defaults to
     * `MAX_WAITERS_PER_DEPENDENCY`.
     */
    maxKeySetWaiters?: number;
  };
  uts?: {
    /** Exact `iss` of UTS tokens; `https:`, or `http:` on localhost. */
    issuer: string;
    /**
     * The UTS key set, for warm refreshes. It holds token keys under `UTS_TOKEN_KID_PREFIX` and
     * revocation-feed keys under `UTS_FEED_KID_PREFIX`.
     */
    jwks: JwksSource;
    scopeRegistry: UtsScopeRegistry;
    /** The revocation feed, for warm refreshes; the library verifies every head and list. */
    revocation: RevocationFeedSource;
    /**
     * The UTS bootstrap endpoint. While neither the UTS key set nor the feed holds data, one call
     * loads both; without it, a cold instance fetches the key set and then the feed.
     */
    bootstrap?: UtsBootstrapSource;
    /** Without it, a PAT is refused with 401. */
    pat?: PatConfig;
    /** Without it, an org bot key is refused with 401. */
    botKeys?: BotKeyConfig;
  };
};

/** Whether a verifier for config `C` may receive long-lived credentials, so each call passes an address. */
export type AcceptsPats<C> = 'uts' extends keyof C
  ? NonNullable<C['uts' & keyof C]> extends infer U
    ? 'pat' extends keyof U
      ? U['pat' & keyof U] extends undefined
        ? false
        : true
      : 'botKeys' extends keyof U
        ? U['botKeys' & keyof U] extends undefined
          ? false
          : true
        : false
    : false
  : false;

/** What one route accepts: exactly one issuer and exactly one scope. */
export type Route = {
  issuer: IssuerKind;
  scope: string;
  /**
   * The organization the request acts in, when the route is org-scoped: the credential must name
   * exactly this org. UTS only; STS tokens carry no org.
   */
  org?: string;
  /** The route needs a live session (`sid`), whatever its scope's registry entry says; UTS only. */
  requiresSession?: boolean;
  /**
   * Refetch the revocation feed before deciding, and refuse when no fresh head counts instead
   * of serving the held list; UTS only. A refetch can still return the head that was current
   * when a revocation committed (a feed object dates a changed list from its next backfill), so
   * a token revoked in that interval passes until the newer dated head is served — normally
   * about a second, and never past the 30 s a fetched head may be old
   * (`FEED_MAX_FETCHED_HEAD_AGE_MS`), after which this mode answers unavailable.
   */
  feed?: 'refresh';
  /**
   * When true, refuses plain Bearer access tokens (without `cnf.jkt`) and requires an RFC 9449
   * DPoP-bound access token with a valid `DPoP` proof header.
   */
  requireDpop?: boolean;
};

/**
 * Per-request input. A verifier that accepts PATs requires `clientAddress`: the platform's client
 * address header (README), or null when the request has none, which refuses any PAT.
 */
export type VerifyContext<RequireAddress extends boolean = true> = {
  /** The request's own `waitUntil`; background refreshes this request starts run under it. */
  waitUntil: WaitUntil;
  /** Optional per-request PAT lookup override so a shared isolate verifier never shares mutable request bindings. */
  patLookup?: PatLookup;
  /**
   * Explicit HTTP DPoP proof context when `verify()` is called with an `Authorization` header
   * string instead of a `Request` object. Ignored when a `Request` is passed unless provided.
   */
  dpop?: DpopRequestInput;
} & (RequireAddress extends true
  ? { clientAddress: string | null }
  : { clientAddress?: string | null });

export type Caller =
  | { kind: 'service'; workload: string }
  | {
      kind: 'user';
      subject: string;
      clientId: string;
      org: string | null;
      sessionId: string | null;
      actor: Actor | null;
    }
  | {
      kind: 'pat';
      subject: string;
      patId: string;
      org: string | null;
      scopes: readonly string[];
      ssoOrg: string | null;
    }
  | { kind: 'bot_key'; botKeyId: string; org: string; botUserId?: string | null };

export type VerifySuccess =
  | {
      ok: true;
      credential: 'access_token';
      issuerKind: IssuerKind;
      kid?: string;
      claims: VerifiedAccessTokenClaims;
      caller: Caller;
    }
  | { ok: true; credential: 'pat'; issuerKind: 'uts'; pat: PatRecord; caller: Caller }
  | {
      ok: true;
      credential: 'bot_key';
      issuerKind: 'uts';
      botKey: BotKeyRecord;
      caller: Caller;
    };

export type VerifyResult = VerifySuccess | VerifyFailure;

/**
 * A browser session as UTS answered it to `kilo-web` (`read` or the code exchange): `sid` is its
 * `session_id` and `issuedAt` its `issued_at`, never a client time.
 */
export type BrowserSessionRecord = {
  sub: string;
  sid: string;
  issuedAt: number;
  org?: string | null;
};

/**
 * The fields of a UTS access token that the caller verified earlier and kept in a capability it
 * authenticated itself: `issuedAt` is the token's `iat`, `kid` its header `kid`.
 */
export type UtsTokenRecord = BrowserSessionRecord & { kid: string };

/**
 * What a record check answers. `ok: true` only says the feed revokes nothing about the record; it
 * grants nothing. A required refresh or held-only browser session check also reports the signed
 * head time in ms.
 */
export type RecordCheckResult =
  | { ok: true; feedHeadAt?: number }
  | {
      ok: false;
      status: 401;
      reason:
        | 'invalid_session_record'
        | 'invalid_record'
        | 'revoked_session'
        | 'revoked_key'
        | 'revoked_pat'
        | 'account_blocked';
    }
  | { ok: false; status: 503; reason: 'revocation_unavailable'; retryAfterSeconds?: number };

export type BrowserSessionCheckContext = {
  waitUntil: WaitUntil;
  feed?: 'refresh' | 'held-only';
  /** Set false to distinguish a failed refresh from a denial by the freshly read feed. */
  allowHeldDenialOnRefreshFailure?: boolean;
};

export type Verifier<RequireAddress extends boolean = true> = {
  /**
   * Checks the bearer credential of `input` (a request or its `Authorization` header value)
   * against `route`. Never throws for a bad credential or an unavailable dependency; it rejects
   * only for a route this verifier cannot serve (a programming error).
   */
  verify(
    input: Request | string | null,
    route: Route,
    ctx: VerifyContext<RequireAddress>,
    inspection?: BearerInspection
  ): Promise<VerifyResult>;
  /**
   * Starts the selected issuer's cold-start fetches under `ctx.waitUntil`, without waiting for
   * them. With no selection, warms both issuers in parallel. A later `verify` joins the fetches.
   */
  warm(ctx: { waitUntil: WaitUntil; issuers?: 'both' | 'sts' | 'uts' }): void;
  /**
   * Checks a browser session against the revocation feed. A caller can require a refresh or
   * inspect only the held verified list without touching the network.
   */
  checkBrowserSession(
    record: BrowserSessionRecord,
    ctx: BrowserSessionCheckContext
  ): Promise<RecordCheckResult>;
  /**
   * Checks a UTS token record, as `checkBrowserSession` does, plus its signing key. Never feed it a
   * value the caller did not authenticate. Rejects only when the verifier has no UTS issuer.
   */
  checkUtsTokenRecord(
    record: UtsTokenRecord,
    ctx: BrowserSessionCheckContext
  ): Promise<RecordCheckResult>;
  /** Checks a previously authenticated PAT identifier without its bearer secret. */
  checkUtsPatRecord(
    record: { sub: string; patId: string },
    ctx: { waitUntil: WaitUntil; feed?: 'refresh' }
  ): Promise<RecordCheckResult>;
};

/** An issuer URL: `https:`, or `http:` on a loopback host for local development. */
const IssuerUrlSchema = z.url().refine(value => {
  const url = new URL(value);
  return (
    url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  );
}, 'must be https, or http on localhost');

const ConfigSchema = z.object({
  audience: AudienceSchema,
  environment: AcceptedEnvironmentSchema,
  resourceMetadataUrl: z
    .url()
    .refine(url => !/["\\]/.test(url), 'must not contain quotes')
    .optional(),
  sts: z
    .object({
      issuer: IssuerUrlSchema,
      maxKeySetWaiters: z.union([z.int().positive(), z.literal(Infinity)]).optional(),
    })
    .optional(),
  uts: z.object({ issuer: IssuerUrlSchema }).optional(),
  dpopReplayCache: z
    .object({
      maxEntries: z.int().positive().optional(),
      maxEntriesPerKey: z.int().positive().optional(),
    })
    .optional(),
});

export { MAX_AUTHORIZATION_LENGTH } from './limits';

const AUTH_HEADER = /^(Bearer|DPoP) +([^\s]+) *$/i;
type AuthScheme = 'bearer' | 'dpop';

type InspectedBearer = {
  authorization: string;
  scheme: AuthScheme;
  token: string;
  jws: InspectedJws | null;
};
type SignedTokenSource = string | InspectedJws | null;

const inspections = new WeakMap<BearerInspection, InspectedBearer>();

export type BearerInspection = {
  readonly scopeHint: string | null;
  /**
   * The bearer's JWS header, decoded once here so a caller can classify it and the verifier can
   * read it again without decoding the compact form a second time; null when it has none, and
   * absent only from an inspection a caller builds without one.
   */
  readonly header?: Readonly<Record<string, unknown>> | null;
};

function parseAuthHeader(authorization: string): { scheme: AuthScheme; token: string } | null {
  const match = AUTH_HEADER.exec(authorization);
  if (match === null) return null;
  return {
    scheme: match[1].toLowerCase() === 'dpop' ? 'dpop' : 'bearer',
    token: match[2],
  };
}

/** Only the verifier can read the parsed claims, and only for the exact header it inspected. */
export function inspectBearerScope(authorization: string | null): BearerInspection | null {
  if (authorization === null || authorization.length > MAX_AUTHORIZATION_LENGTH) return null;
  const parsed = parseAuthHeader(authorization);
  if (parsed === null) return null;
  const { scheme, token } = parsed;
  const jws = inspectJwsPayload(token);
  const payload = jws?.payload;
  const scope =
    typeof payload === 'object' &&
    payload !== null &&
    'scope' in payload &&
    Object.hasOwn(payload, 'scope')
      ? payload.scope
      : null;
  const inspection = {
    scopeHint: typeof scope === 'string' ? scope : null,
    header: jws === null || jws.header === null ? null : Object.freeze({ ...jws.header }),
  };
  inspections.set(inspection, { authorization, scheme, token, jws });
  return inspection;
}

const LOWERCASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** How far in the future a record's `issuedAt` may be. */
export const RECORD_FUTURE_SKEW_SECONDS = 60;

/** `issuedAt`: positive integer seconds, at most `RECORD_FUTURE_SKEW_SECONDS` in the future. */
const BrowserSessionRecordSchema = z.object({
  sub: z.string().min(1).max(255),
  sid: z.string().regex(LOWERCASE_UUID),
  issuedAt: z
    .number()
    .int()
    .positive()
    .refine(issuedAt => issuedAt <= Date.now() / 1000 + RECORD_FUTURE_SKEW_SECONDS),
  org: z.string().min(1).max(255).nullish(),
});

const UtsTokenRecordSchema = BrowserSessionRecordSchema.extend({
  kid: z.string().max(255).startsWith(UTS_TOKEN_KID_PREFIX),
});

const UtsPatRecordSchema = z.object({
  sub: z.string().min(1).max(255),
  patId: z.string().min(1).max(255),
});

type RecordRefusal = Extract<RecordCheckResult, { status: 401 }>['reason'];

const refused = (reason: RecordRefusal): RecordCheckResult => ({ ok: false, status: 401, reason });

/** Maps the first schema issue to the §7 row it breaks. */
function claimsReason(error: z.ZodError): FailureReason {
  const field = error.issues[0]?.path[0];
  switch (field) {
    case 'sub':
    case 'jti':
    case 'client_id':
      return 'identity';
    case 'aud':
      return 'audience';
    case 'iss':
      return 'issuer';
    case 'exp':
    case 'iat':
    case 'nbf':
      return 'time';
    default:
      return 'claims';
  }
}

type StsIssuer = {
  kind: 'sts';
  issuer: string;
  /** The one accepted STS `iss`. */
  acceptedIssuers: ReadonlySet<string>;
  keySet: KeySetCache;
  scopeRegistry: StsScopeRegistry;
};

type UtsIssuer = {
  kind: 'uts';
  issuer: string;
  /** The one accepted UTS `iss`. */
  acceptedIssuers: ReadonlySet<string>;
  keySet: KeySetCache;
  scopeRegistry: UtsScopeRegistry;
  feed: RevocationFeed;
  bootstrap: Bootstrap | null;
  pats: PatResolver | null;
  botKeys: CredentialResolver<BotKeyRecord> | null;
};

/** The UTS caches a verifier shares with every verifier built from the same sources. */
type UtsTrust = Pick<UtsIssuer, 'keySet' | 'feed' | 'bootstrap'>;

/**
 * The UTS trust of one source triple in this isolate: the key set, the feed and the bootstrap.
 * Two verifiers built from the same `jwks` object share theirs when their `revocation` and
 * `bootstrap` are the same objects too, as every verifier a Worker creates from one
 * `feedReaderSources(binding)` does. Entries are matched by identity, never by shape: a source
 * that differs still gets its own cache, so a test of separate caches stays separate.
 */
type UtsBootstrapCache = {
  withoutBootstrap?: UtsTrust;
  withBootstrap: WeakMap<UtsBootstrapSource, UtsTrust>;
};

const utsTrusts = new WeakMap<JwksSource, WeakMap<RevocationFeedSource, UtsBootstrapCache>>();

function utsTrustFor(uts: {
  jwks: JwksSource;
  revocation: RevocationFeedSource;
  bootstrap?: UtsBootstrapSource;
}): UtsTrust {
  let byRevocation = utsTrusts.get(uts.jwks);
  if (byRevocation === undefined) {
    byRevocation = new WeakMap();
    utsTrusts.set(uts.jwks, byRevocation);
  }
  let cache = byRevocation.get(uts.revocation);
  if (cache === undefined) {
    cache = { withBootstrap: new WeakMap() };
    byRevocation.set(uts.revocation, cache);
  }
  const bootstrapSource = uts.bootstrap ?? null;
  const found =
    bootstrapSource === null ? cache.withoutBootstrap : cache.withBootstrap.get(bootstrapSource);
  if (found !== undefined) return found;
  const keySet = createKeySetCache(uts.jwks, 'uts');
  const feed = createRevocationFeed(uts.revocation, (kid, now) => keySet.feedKey(kid, now));
  const trust: UtsTrust = {
    keySet,
    feed,
    bootstrap: bootstrapSource === null ? null : createBootstrap(bootstrapSource, keySet, feed),
  };
  if (bootstrapSource === null) cache.withoutBootstrap = trust;
  else cache.withBootstrap.set(bootstrapSource, trust);
  return trust;
}

/**
 * The STS key set of one source in this isolate. Verifiers built from the same `jwks` object (as
 * every default `httpJwksSource(issuer)` for one issuer is) share one cache: one fetch, one
 * unknown-`kid` cooldown and one background refresh. Audience, issuer, scope and claims checks
 * stay per verifier; the cache holds only the issuer's public keys. Verifiers with different
 * waiter limits do not share a cache, so neither changes the other's limit.
 */
const stsKeySets = new WeakMap<JwksSource, Map<number, KeySetCache>>();

function stsKeySetFor(
  jwks: JwksSource,
  maxWaiters: number = MAX_WAITERS_PER_DEPENDENCY
): KeySetCache {
  let byLimit = stsKeySets.get(jwks);
  if (byLimit === undefined) {
    byLimit = new Map();
    stsKeySets.set(jwks, byLimit);
  }
  let keySet = byLimit.get(maxWaiters);
  if (keySet === undefined) {
    keySet = createKeySetCache(jwks, 'sts', maxWaiters);
    byLimit.set(maxWaiters, keySet);
  }
  return keySet;
}

/**
 * A verified token kept until just before its `exp`, bounded in TTL and entry count. The claims
 * and payload stored here are never returned directly: every hit clones them.
 */
type CachedVerification<P> = {
  kid: string;
  key: CryptoKey;
  claims: VerifiedAccessTokenClaims;
  payload: P;
  expiresAt: number;
};

const STS_VERIFICATION_CACHE_MAX_ENTRIES = 64;
const UTS_VERIFICATION_CACHE_MAX_ENTRIES = 256;
const VERIFICATION_CACHE_MAX_TTL_MS = 5 * 60_000;
const VERIFICATION_CACHE_EXPIRY_MARGIN_MS = 1_000;
let stsVerificationCacheGeneration = 0;
let utsVerificationCacheGeneration = 0;

/** Invalidates every verifier's positive STS verification cache in this isolate. */
export function clearStsCache(): void {
  stsVerificationCacheGeneration += 1;
}

/** Invalidates every verifier's positive UTS verification cache in this isolate. */
export function clearUtsCache(): void {
  utsVerificationCacheGeneration += 1;
}

/**
 * One verifier per isolate: create it at module scope so its caches are shared by every request.
 * It does no I/O until the first `warm` or `verify`.
 */
export function createVerifier<C extends VerifierConfig>(config: C): Verifier<AcceptsPats<C>> {
  ConfigSchema.parse(config);
  const audience = config.audience;
  const environment = config.environment;
  const failures = createFailures(config.resourceMetadataUrl);
  const dpopReplay =
    config.dpopReplay ??
    createDpopReplayCache(
      config.dpopReplayCache?.maxEntries,
      config.dpopReplayCache?.maxEntriesPerKey
    );
  const sts: StsIssuer | null =
    config.sts === undefined
      ? null
      : {
          kind: 'sts',
          issuer: config.sts.issuer,
          acceptedIssuers: new Set([config.sts.issuer]),
          keySet: stsKeySetFor(config.sts.jwks, config.sts.maxKeySetWaiters),
          scopeRegistry: config.sts.scopeRegistry ?? STS_SCOPE_REGISTRY,
        };
  const uts: UtsIssuer | null = (() => {
    if (config.uts === undefined) return null;
    const trust = utsTrustFor(config.uts);
    return {
      kind: 'uts',
      issuer: config.uts.issuer,
      acceptedIssuers: new Set([config.uts.issuer]),
      keySet: trust.keySet,
      scopeRegistry: config.uts.scopeRegistry,
      feed: trust.feed,
      bootstrap: trust.bootstrap,
      pats:
        config.uts.pat === undefined
          ? null
          : createPatResolver({
              ...config.uts.pat,
              issuer: config.uts.issuer,
              environment,
            }),
      botKeys:
        config.uts.botKeys === undefined
          ? null
          : createCredentialResolver({
              lookup: config.uts.botKeys.lookup,
              parse: record => BotKeyRecordSchema.parse(record),
              cacheFound: true,
              shared: null,
            }),
    };
  })();

  /**
   * The scopes this verifier already validated against its one audience. Routes are fixed in route
   * code, so the same few scopes repeat on every authenticated request; the memo is bounded, and a
   * scope that fails validation never enters it, so a bad route still throws every time.
   */
  const validatedScopes = new Set<string>();
  /** Bound of `validatedScopes`; past it the memo starts over. */
  const MAX_VALIDATED_SCOPES = 256;

  /**
   * One positive-verification cache: entries are keyed by audience, route scope and token, bounded
   * in entry count and TTL, invalidated by a generation bump, and revalidated against the live key
   * set on every hit.
   */
  function createPositiveVerificationCache<P, R>(options: {
    getGeneration: () => number;
    maxEntries: number;
    clonePayload: (payload: P) => P;
    resultFor: (entry: CachedVerification<P>, claims: VerifiedAccessTokenClaims) => R;
  }) {
    const cache = new Map<string, CachedVerification<P>>();
    let generationSeen = options.getGeneration();

    function sync(): void {
      const generation = options.getGeneration();
      if (generationSeen !== generation) {
        cache.clear();
        generationSeen = generation;
      }
    }

    function cacheKey(token: string, route: Route): string {
      return `${audience}\u0000${route.scope}\u0000${token}`;
    }

    function get(
      token: string,
      route: Route,
      issuer: { keySet: StsIssuer['keySet'] },
      scope: CallScope
    ): null | R | VerifyFailure | Promise<R | VerifyFailure | null> {
      sync();
      const key = cacheKey(token, route);
      const entry = cache.get(key);
      if (entry === undefined) return null;
      if (Date.now() >= entry.expiresAt) {
        cache.delete(key);
        return null;
      }
      return revalidate(key, entry, issuer, scope);
    }

    async function revalidate(
      key: string,
      entry: CachedVerification<P>,
      issuer: { keySet: StsIssuer['keySet'] },
      scope: CallScope
    ): Promise<R | VerifyFailure | null> {
      // The key set stays authoritative: rotation, removal, expiry and unavailability invalidate
      // the entry immediately, and a known kid still participates in background refreshes.
      const found = await issuer.keySet.key(entry.kid, scope);
      sync();
      if (cache.get(key) !== entry) return null;
      if (found.status !== 'key' || found.key !== entry.key || Date.now() >= entry.expiresAt) {
        cache.delete(key);
        // A lookup that already answered the request must not fall through to a second lookup:
        // only a rotated key needs the full signature path again.
        if (found.status === 'unknown_kid') return failures.invalidToken('unknown_kid');
        if (found.status === 'unavailable') {
          return failures.unavailable('jwks_unavailable', found.retryAfterSeconds);
        }
        return null;
      }
      // Refresh LRU order on every hit.
      cache.delete(key);
      cache.set(key, entry);
      return options.resultFor(entry, structuredClone(entry.claims));
    }

    function remember(
      token: string,
      route: Route,
      kid: string,
      key: CryptoKey,
      claims: VerifiedAccessTokenClaims,
      payload: P
    ): void {
      sync();
      const now = Date.now();
      const tokenExpiresAt = claims.exp * 1000;
      // Never cache a token that is expired, within the clock-skew window, or has <= 1 s left.
      if (
        tokenExpiresAt - now <=
        Math.max(TOKEN_CLOCK_SKEW_SECONDS * 1000, VERIFICATION_CACHE_EXPIRY_MARGIN_MS)
      ) {
        return;
      }
      const expiresAt = Math.min(
        tokenExpiresAt - VERIFICATION_CACHE_EXPIRY_MARGIN_MS,
        now + VERIFICATION_CACHE_MAX_TTL_MS
      );
      if (expiresAt <= now) return;
      const entryKey = cacheKey(token, route);
      if (cache.has(entryKey)) cache.delete(entryKey);
      cache.set(entryKey, {
        kid,
        key,
        claims: structuredClone(claims),
        payload: options.clonePayload(payload),
        expiresAt,
      });
      while (cache.size > options.maxEntries) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
    }

    function forget(token: string, route: Route): void {
      sync();
      cache.delete(cacheKey(token, route));
    }

    return { get, remember, forget };
  }

  /** Positive STS verification results for this verifier, keyed by audience, route scope, token. */
  const stsVerificationCache = createPositiveVerificationCache<Caller, VerifySuccess>({
    getGeneration: () => stsVerificationCacheGeneration,
    maxEntries: STS_VERIFICATION_CACHE_MAX_ENTRIES,
    clonePayload: caller => ({ ...caller }),
    resultFor: (entry, claims) => ({
      ok: true,
      credential: 'access_token',
      issuerKind: 'sts',
      claims,
      caller: { ...entry.payload },
    }),
  });

  type CachedUtsSuccess = {
    ok: true;
    credential: 'access_token';
    issuerKind: 'uts';
    kid: string;
    claims: VerifiedAccessTokenClaims;
    caller: Caller;
  };

  /** Positive UTS verification results for this verifier, keyed by audience, route scope, token. */
  const utsVerificationCache = createPositiveVerificationCache<undefined, CachedUtsSuccess>({
    getGeneration: () => utsVerificationCacheGeneration,
    maxEntries: UTS_VERIFICATION_CACHE_MAX_ENTRIES,
    clonePayload: () => undefined,
    resultFor: (entry, claims) => ({
      ok: true,
      credential: 'access_token',
      issuerKind: 'uts',
      kid: entry.kid,
      claims,
      caller: {
        kind: 'user',
        subject: claims.sub,
        clientId: claims.client_id,
        org: claims.org ?? null,
        sessionId: claims.sid ?? null,
        actor: claims.act ?? null,
      },
    }),
  });

  function assertRoute(route: Route): void {
    if (!validatedScopes.has(route.scope)) {
      if (!ScopeSchema.safeParse(route.scope).success || scopeAudience(route.scope) !== audience) {
        throw new Error(`route scope ${route.scope} is not a scope of audience ${audience}`);
      }
      if (validatedScopes.size >= MAX_VALIDATED_SCOPES) validatedScopes.clear();
      validatedScopes.add(route.scope);
    }
    if ((route.issuer === 'sts' ? sts : uts) === null) {
      throw new Error(
        `route accepts ${route.issuer} tokens, but the verifier has no ${route.issuer} issuer`
      );
    }
    if (route.issuer === 'sts' && route.requiresSession === true) {
      throw new Error('an STS route cannot require a session: STS tokens carry none');
    }
    if (route.issuer === 'sts' && route.org !== undefined) {
      throw new Error('an STS route cannot be org-scoped: STS tokens carry no org');
    }
  }

  /** Cold UTS state with a bootstrap port: one bootstrap call fills the key set and the feed. */
  async function utsLoaded(issuer: UtsIssuer, scope: CallScope): Promise<VerifyFailure | null> {
    if (issuer.bootstrap === null) return null;
    const loaded = await issuer.bootstrap.load(scope);
    return loaded.status === 'ready'
      ? null
      : failures.unavailable('bootstrap_unavailable', loaded.retryAfterSeconds);
  }

  /**
   * The load the long-lived credential paths share before any lookup: cold state, then the key
   * set the feed head verifies under, then an early feed read that fails fast when the head is
   * older than the limit, so no lookup runs against a feed that cannot decide. The decision
   * after the lookup reads the feed again.
   */
  async function loadUtsIssuer(issuer: UtsIssuer, scope: CallScope): Promise<VerifyFailure | null> {
    const cold = await utsLoaded(issuer, scope);
    if (cold !== null) return cold;
    const keys = await issuer.keySet.ready(scope);
    if (keys.status === 'unavailable') {
      return failures.unavailable('jwks_unavailable', keys.retryAfterSeconds);
    }
    const early = await issuer.feed.read(scope);
    return early.status === 'unavailable'
      ? failures.unavailable('feed_unavailable', early.retryAfterSeconds)
      : null;
  }

  /**
   * Rows 1, 3, 5 and 14, offline: the compact form, the header, the route's one issuer and the
   * key's namespace. It decodes the token once, reads no cache and does no I/O, so a bearer that
   * cannot be a token of this route is refused before any cold start fetches verification data.
   */
  function inspectSignedToken(
    source: SignedTokenSource,
    issuer: StsIssuer | UtsIssuer,
    otherIssuers: ReadonlySet<string> | null
  ): { ok: true; kid: string; jws: DecodedJws } | VerifyFailure {
    const jws = source === null ? null : decodeJws(source);
    if (jws === null) return failures.invalidToken('malformed_token');
    const header = jws.header;
    if (hasJwsExtension(header)) return failures.invalidToken('header_extension');
    // Rows 1 and 5: an allowed algorithm with a kid, typ at+jwt.
    if (!ACCESS_TOKEN_ALGORITHMS.some(alg => alg === header.alg)) {
      return failures.invalidToken('algorithm');
    }
    const kid = header.kid;
    if (typeof kid !== 'string' || kid === '') return failures.invalidToken('kid_missing');
    if (!isAccessTokenType(header.typ)) return failures.invalidToken('type');

    // Rows 3 and 14: the route's one issuer; the key comes only from that issuer's set.
    const payload = jws.payload;
    const iss =
      typeof payload === 'object' && payload !== null && 'iss' in payload ? payload.iss : undefined;
    if (typeof iss !== 'string' || !issuer.acceptedIssuers.has(iss)) {
      return failures.invalidToken(
        typeof iss === 'string' && otherIssuers !== null && otherIssuers.has(iss)
          ? 'issuer_per_route'
          : 'issuer'
      );
    }
    // A feed key never verifies a token, and a UTS token key carries the token prefix.
    if (
      kid.startsWith(UTS_FEED_KID_PREFIX) ||
      (issuer.kind === 'uts' && !kid.startsWith(UTS_TOKEN_KID_PREFIX))
    ) {
      return failures.invalidToken('not_token_key');
    }
    // Reject structurally impossible signatures before I/O (RFC 8032 and FIPS 204).
    const signatureBytes = header.alg === 'EdDSA' ? 64 : 4627;
    if (jws.signature.byteLength !== signatureBytes) return failures.invalidToken('signature');
    return { ok: true, kid, jws };
  }

  /**
   * Rows 2 and 3 for either issuer: the key, only from this issuer's set, and the signature. The
   * payload returned is the one the signature covers, not yet validated.
   */
  async function verifyTokenSignature(
    inspected: { kid: string; jws: DecodedJws },
    issuer: StsIssuer | UtsIssuer,
    scope: CallScope
  ): Promise<{ ok: true; kid: string; key: CryptoKey; payload: unknown } | VerifyFailure> {
    const found = await issuer.keySet.key(inspected.kid, scope);
    if (found.status === 'unknown_kid') return failures.invalidToken('unknown_kid');
    if (found.status === 'unavailable') {
      return failures.unavailable('jwks_unavailable', found.retryAfterSeconds);
    }
    // Row 2: verify the signature with the selected key.
    if (!(await verifySignature(found.key, inspected.jws))) {
      return failures.invalidToken('signature');
    }
    return { ok: true, kid: inspected.kid, key: found.key, payload: inspected.jws.payload };
  }

  /**
   * Row 6: a positive lifetime (`exp` after `iat` and after any `nbf`), then `exp` in the future,
   * `iat` and `nbf` not in the future, with 60 s of skew.
   */
  function timeFailure(claims: VerifiedAccessTokenClaims): VerifyFailure | null {
    if (claims.exp <= claims.iat || (claims.nbf !== undefined && claims.nbf >= claims.exp)) {
      return failures.invalidToken('time');
    }
    const now = Date.now() / 1000;
    if (claims.exp <= now - TOKEN_CLOCK_SKEW_SECONDS) return failures.invalidToken('expired');
    if (claims.iat > now + TOKEN_CLOCK_SKEW_SECONDS)
      return failures.invalidToken('issued_in_future');
    if (claims.nbf !== undefined && claims.nbf > now + TOKEN_CLOCK_SKEW_SECONDS) {
      return failures.invalidToken('not_yet_valid');
    }
    return null;
  }

  /** Row 9: on an org-scoped route the credential names exactly the request org. */
  function orgMatches(route: Route, org: string | null | undefined): boolean {
    return route.org === undefined || org === route.org;
  }

  /**
   * RFC 9449 §7.1 sender-constrained access token check. Runs live on every request (including
   * positive verification cache hits) because `htm`, `htu`, `iat`, and `ath` are per-request
   * (stateless resource servers bound replay to the ±60s `iat` window).
   */
  async function checkDpopBinding(
    claims: VerifiedAccessTokenClaims,
    token: string,
    scheme: AuthScheme,
    dpop: DpopRequestInput | null,
    route: Route
  ): Promise<VerifyFailure | null> {
    const expectedJkt = claims.cnf?.jkt;
    if (expectedJkt !== undefined) {
      if (scheme !== 'dpop') return failures.invalidDpopToken('dpop_required');
      if (dpop === null || dpop.proof === null) return failures.invalidDpopToken('dpop_missing');
      const verified = await verifyResourceDpopProof({
        proof: dpop.proof,
        method: dpop.method,
        url: dpop.url,
        accessToken: token,
        expectedJkt,
        consumeJti: dpopReplay,
      });
      if (verified.ok) return null;
      if (verified.reason === 'dpop_replay_capacity') {
        return failures.unavailable('dpop_replay_capacity', DPOP_REPLAY_LIFETIME_SECONDS);
      }
      return failures.invalidDpopToken(verified.reason);
    }
    if (scheme === 'dpop') return failures.invalidDpopToken('dpop_unbound_token');
    if (route.requireDpop === true) return failures.invalidDpopToken('dpop_required');
    return null;
  }

  async function verifyStsToken(
    source: SignedTokenSource,
    route: Route,
    issuer: StsIssuer,
    scope: CallScope,
    token: string,
    scheme: AuthScheme,
    dpop: DpopRequestInput | null
  ): Promise<VerifyResult> {
    const cached = stsVerificationCache.get(token, route, issuer, scope);
    if (cached !== null) {
      const hit = await cached;
      if (hit !== null) {
        if (!hit.ok) return hit;
        if (hit.credential === 'access_token') {
          const dpopFailure = await checkDpopBinding(hit.claims, token, scheme, dpop, route);
          if (dpopFailure !== null) return dpopFailure;
        }
        return hit;
      }
    }
    const inspected = inspectSignedToken(source, issuer, uts?.acceptedIssuers ?? null);
    if (!inspected.ok) return inspected;
    const signed = await verifyTokenSignature(inspected, issuer, scope);
    if (!signed.ok) return signed;
    // Rows 4 (one string aud) and 7 (identity), plus the STS service-token profile.
    const parsed = ServiceTokenClaimsSchema.safeParse(signed.payload);
    if (!parsed.success) return failures.invalidToken(claimsReason(parsed.error));
    const claims = parsed.data;
    // Row 3 on the verified claims, and the environment this service runs in.
    if (!issuer.acceptedIssuers.has(claims.iss)) return failures.invalidToken('issuer');
    if (claims.env !== environment) return failures.invalidToken('environment');
    const late = timeFailure(claims);
    if (late !== null) return late;

    // Rows 4 and 8: this audience, a scope STS policy lists for it, the route's scope.
    if (claims.aud !== audience) return failures.insufficientScope('audience', route.scope);
    if (!isRegisteredStsScope(audience, claims.scope, issuer.scopeRegistry)) {
      return failures.insufficientScope('scope_unknown', route.scope);
    }
    if (claims.scope !== route.scope)
      return failures.insufficientScope('scope_mismatch', route.scope);

    // Rows 10, 11 and 13 do not apply: STS tokens name service subjects and are expiry-bound
    // (decision Q4); row 9 does not apply, as an STS route cannot be org-scoped.
    const caller: Caller = { kind: 'service', workload: claims.client_id };
    stsVerificationCache.remember(token, route, inspected.kid, signed.key, claims, caller);
    const dpopFailure = await checkDpopBinding(claims, token, scheme, dpop, route);
    if (dpopFailure !== null) return dpopFailure;
    return {
      ok: true,
      credential: 'access_token',
      issuerKind: 'sts',
      claims,
      caller,
    };
  }

  /**
   * The post-signature UTS checks shared by cache hits and fresh verifications: issuer,
   * environment, time, audience, scope, session, revocation feed and org. It still runs on every
   * hit, so a cached signature never bypasses a claim or revocation decision.
   */
  async function decideUtsToken(
    claims: VerifiedAccessTokenClaims,
    kid: string,
    route: Route,
    issuer: UtsIssuer,
    scope: CallScope,
    refreshFeed: boolean
  ): Promise<VerifyResult> {
    // Row 3 on the verified claims, and the environment this service runs in.
    if (!issuer.acceptedIssuers.has(claims.iss)) return failures.invalidToken('issuer');
    if (claims.env !== environment) return failures.invalidToken('environment');
    const late = timeFailure(claims);
    if (late !== null) return late;

    // Rows 4 and 8: this audience, a scope the UTS registry lists for it, the route's scope.
    if (claims.aud !== audience) return failures.insufficientScope('audience', route.scope);
    const entry = issuer.scopeRegistry(audience, claims.scope);
    if (entry === null) return failures.insufficientScope('scope_unknown', route.scope);
    if (claims.scope !== route.scope)
      return failures.insufficientScope('scope_mismatch', route.scope);

    // Row 11: a session-bound route or scope needs a session id.
    if ((route.requiresSession === true || entry.requiresSession) && claims.sid === undefined) {
      return failures.invalidToken('session_required');
    }

    // Rows 10, 11 and 13 against the feed.
    const read = await issuer.feed.read(scope, refreshFeed);
    if (read.status === 'unavailable') {
      return failures.unavailable('feed_unavailable', read.retryAfterSeconds);
    }
    // The feed read may have waited for a refresh: decide on the token as it is now, as the PAT
    // and bot-key paths do after their lookups, so a token past its expiry never verifies late.
    const lateAfterFeed = timeFailure(claims);
    if (lateAfterFeed !== null) return lateAfterFeed;
    const list = read.list;
    const revokedBefore = list.revokedBefore.get(claims.sub);
    if (revokedBefore !== undefined && claims.iat <= revokedBefore) {
      return failures.invalidToken('revoked_subject');
    }
    if (claims.org !== undefined && list.revokedBefore.size > 0) {
      const orgRevokedBefore = list.revokedBefore.get(
        await orgMembershipRevocationKey(claims.sub, claims.org)
      );
      if (orgRevokedBefore !== undefined && claims.iat <= orgRevokedBefore) {
        return failures.invalidToken('revoked_subject');
      }
    }
    if (
      (claims.sid !== undefined && list.revokedSids.has(claims.sid)) ||
      (claims.workflow_root !== undefined && list.revokedSids.has(claims.workflow_root)) ||
      (claims.workflow_source !== undefined && list.revokedSids.has(claims.workflow_source)) ||
      (claims.dlg !== undefined && list.revokedSids.has(claims.dlg))
    ) {
      return failures.invalidToken('revoked_session');
    }
    if (list.revokedKids.has(kid)) return failures.invalidToken('revoked_kid');
    if (list.blockedAccounts.has(claims.sub)) return failures.invalidToken('blocked_account');
    // Row 9 after the feed, as on the PAT path: a revoked token gets 401 whatever its org.
    if (!orgMatches(route, claims.org)) return failures.orgMismatch();

    return {
      ok: true,
      credential: 'access_token',
      issuerKind: 'uts',
      kid,
      claims,
      caller: {
        kind: 'user',
        subject: claims.sub,
        clientId: claims.client_id,
        org: claims.org ?? null,
        sessionId: claims.sid ?? null,
        actor: claims.act ?? null,
      },
    };
  }

  async function verifyUtsToken(
    source: SignedTokenSource,
    route: Route,
    issuer: UtsIssuer,
    scope: CallScope,
    token: string,
    scheme: AuthScheme,
    dpop: DpopRequestInput | null
  ): Promise<VerifyResult> {
    const cached = utsVerificationCache.get(token, route, issuer, scope);
    if (cached !== null) {
      const hit = await cached;
      if (hit !== null) {
        if (!hit.ok) return hit;
        const refreshFeed = route.feed === 'refresh' && !issuer.feed.cold();
        const result = await decideUtsToken(hit.claims, hit.kid, route, issuer, scope, refreshFeed);
        if (!result.ok) {
          // A token refused by the feed (or its own time) must not keep a cache entry.
          utsVerificationCache.forget(token, route);
          return result;
        }
        if (result.credential === 'access_token') {
          const dpopFailure = await checkDpopBinding(result.claims, token, scheme, dpop, route);
          if (dpopFailure !== null) return dpopFailure;
        }
        return result;
      }
    }
    // Offline rows 1, 3, 5 and 14 first: a bearer that cannot be a token of this route never
    // starts a cold bootstrap call, which would mint an STS token and read the feed objects.
    const inspected = inspectSignedToken(source, issuer, sts?.acceptedIssuers ?? null);
    if (!inspected.ok) return inspected;
    const refreshFeed = route.feed === 'refresh' && !issuer.feed.cold();
    const cold = await utsLoaded(issuer, scope);
    if (cold !== null) return cold;
    const signed = await verifyTokenSignature(inspected, issuer, scope);
    if (!signed.ok) return signed;
    const parsed = VerifiedAccessTokenClaimsSchema.safeParse(signed.payload);
    if (!parsed.success) return failures.invalidToken(claimsReason(parsed.error));
    const claims = parsed.data;
    const result = await decideUtsToken(claims, signed.kid, route, issuer, scope, refreshFeed);
    if (result.ok) {
      utsVerificationCache.remember(token, route, signed.kid, signed.key, claims, undefined);
      if (result.credential === 'access_token') {
        const dpopFailure = await checkDpopBinding(claims, token, scheme, dpop, route);
        if (dpopFailure !== null) return dpopFailure;
      }
    }
    return result;
  }

  /**
   * The decision the PAT and bot-key paths share after their lookup resolves: the feed as it is
   * now (so a revocation installed during the lookup counts), the credential's feed entry, a
   * blocked-account check (the PAT subject and a bot key's bound `botUserId`, when present), the
   * credential's own expiry as of now, then the audience, scope, org and session rows for its one
   * audience and scope. A revoked credential's `forget` runs when the feed entry refuses it, before
   * its failure returns.
   */
  async function checkResolvedCredential(
    issuer: UtsIssuer,
    route: Route,
    scope: CallScope,
    refreshFeed: boolean,
    credential:
      | { kind: 'pat'; record: PatRecord; hash: string; forget: () => void }
      | { kind: 'bot_key'; record: BotKeyRecord; forget: () => void }
  ): Promise<VerifyFailure | null> {
    const read = await issuer.feed.read(scope, refreshFeed);
    if (read.status === 'unavailable') {
      return failures.unavailable('feed_unavailable', read.retryAfterSeconds);
    }
    // The feed entry for this credential id overrides every cache layer.
    const revokedId =
      credential.kind === 'pat' ? credential.record.patId : credential.record.botKeyId;
    if (read.list.revokedPatIds.has(revokedId)) {
      credential.forget();
      return failures.invalidToken(credential.kind === 'pat' ? 'pat_revoked' : 'bot_key_revoked');
    }
    const accountId =
      credential.kind === 'pat' ? credential.record.subject : credential.record.botUserId;
    if (accountId != null && read.list.blockedAccounts.has(accountId)) {
      return failures.invalidToken('blocked_account');
    }
    const expired =
      credential.kind === 'pat'
        ? credential.record.expiresAt <= Date.now() / 1000
        : credential.record.validUntil <= Math.floor(Date.now() / 1000);
    if (expired) {
      return failures.invalidToken(credential.kind === 'pat' ? 'pat_expired' : 'bot_key_expired');
    }

    let entry: UtsScopeEntry | null;
    if (credential.kind === 'pat' && credential.record.scopes !== undefined) {
      const prefix = `${audience}:`;
      const audienceScopes = credential.record.scopes.filter((s: string) => s.startsWith(prefix));
      if (audienceScopes.length === 0) {
        return failures.insufficientScope('audience', route.scope);
      }
      if (!audienceScopes.includes(route.scope)) {
        return failures.insufficientScope('scope_mismatch', route.scope);
      }
      entry = issuer.scopeRegistry(audience, route.scope);
      if (entry === null) return failures.insufficientScope('scope_unknown', route.scope);
      if (!entry.patEligible) return failures.insufficientScope('pat_not_eligible', route.scope);
    } else {
      if (credential.record.audience !== audience)
        return failures.insufficientScope('audience', route.scope);
      entry = issuer.scopeRegistry(audience, credential.record.scope);
      if (entry === null) return failures.insufficientScope('scope_unknown', route.scope);
      if (!entry.patEligible) {
        return failures.insufficientScope(
          credential.kind === 'pat' ? 'pat_not_eligible' : 'bot_key_not_eligible',
          route.scope
        );
      }
      if (credential.record.scope !== route.scope)
        return failures.insufficientScope('scope_mismatch', route.scope);
    }
    if (!orgMatches(route, credential.record.org)) return failures.orgMismatch();
    // A PAT or bot key names no session, so a session-bound route or scope refuses it.
    if (route.requiresSession === true || entry.requiresSession) {
      return failures.invalidToken('session_required');
    }
    return null;
  }

  async function verifyPat(
    token: string,
    route: Route,
    issuer: UtsIssuer,
    ctx: VerifyContext<boolean>,
    scope: CallScope
  ): Promise<VerifyResult> {
    const pats = issuer.pats;
    if (pats === null) return failures.invalidToken('pat_not_accepted');
    // Row 12: offline prefix and checksum first; a malformed PAT touches no cache and no feed.
    const parsed = parsePat(token);
    if (!parsed.ok) return failures.invalidToken('pat_malformed');
    // The per-address lookup limit needs an address; there is no shared fallback bucket.
    const clientAddress = ctx.clientAddress;
    if (typeof clientAddress !== 'string' || clientAddress === '') {
      return failures.invalidRequest('pat_client_address_missing');
    }
    const request: PatRequest = {
      clientAddress,
      waitUntil: ctx.waitUntil,
      scope,
      ...(ctx.patLookup === undefined ? {} : { lookup: ctx.patLookup }),
    };
    // The hash and the shared-cache read run alongside the key-set and feed reads.
    const prepared = hashPat(parsed.pat).then(hash => ({
      hash,
      shared: pats.prefetch(hash, request),
    }));

    const refreshFeed = route.feed === 'refresh' && !issuer.feed.cold();
    const loadFailure = await loadUtsIssuer(issuer, scope);
    if (loadFailure !== null) return loadFailure;
    const { hash, shared } = await prepared;
    const resolved = await pats.resolve(hash, request, shared);
    switch (resolved.status) {
      case 'rate_limited':
        return failures.rateLimited(resolved.retryAfterSeconds);
      case 'unavailable':
        return failures.unavailable('pat_lookup_unavailable', resolved.retryAfterSeconds);
      case 'not_found':
        return failures.invalidToken('pat_not_found');
      case 'found':
        break;
    }
    const record = resolved.record;
    // The shared-cache read or the lookup may have waited: decide on the feed as it is now, so a
    // revocation installed meanwhile counts and the head is still at most 60 s old.
    const failed = await checkResolvedCredential(issuer, route, scope, refreshFeed, {
      kind: 'pat',
      record,
      hash,
      forget: () => pats.forget(hash),
    });
    if (failed !== null) return failed;
    return {
      ok: true,
      credential: 'pat',
      issuerKind: 'uts',
      pat: record,
      caller: {
        kind: 'pat',
        subject: record.subject,
        patId: record.patId,
        org: record.org,
        scopes: patRecordScopes(record),
        ssoOrg: record.ssoOrg ?? null,
      },
    };
  }

  async function verifyBotKey(
    token: string,
    route: Route,
    issuer: UtsIssuer,
    ctx: VerifyContext<boolean>,
    scope: CallScope
  ): Promise<VerifyResult> {
    const botKeys = issuer.botKeys;
    if (botKeys === null) return failures.invalidToken('bot_key_not_accepted');
    // Offline prefix and checksum first; a malformed key touches no feed and no lookup.
    const parsed = parseBotKey(token);
    if (!parsed.ok) return failures.invalidToken('bot_key_malformed');
    // An unauthenticated credential shape: the resolver bounds uncached lookups per source address.
    const clientAddress = ctx.clientAddress;
    if (typeof clientAddress !== 'string' || clientAddress === '') {
      return failures.invalidRequest('bot_key_client_address_missing');
    }
    const request: PatRequest<BotKeyRecord> = { clientAddress, waitUntil: ctx.waitUntil, scope };

    const refreshFeed = route.feed === 'refresh' && !issuer.feed.cold();
    const loadFailure = await loadUtsIssuer(issuer, scope);
    if (loadFailure !== null) return loadFailure;

    const hash = await hashSecret(parsed.botKey);
    const resolved = await botKeys.resolve(hash, request, null);
    switch (resolved.status) {
      case 'rate_limited':
        return failures.rateLimited(resolved.retryAfterSeconds, 'bot_key_rate_limited');
      case 'unavailable':
        return failures.unavailable('bot_key_lookup_unavailable', resolved.retryAfterSeconds);
      case 'not_found':
        return failures.invalidToken('bot_key_not_found');
      case 'found':
        break;
    }
    const record = resolved.record;

    // Decide on the feed as it is now, so a revocation installed during the lookup counts and
    // evicts the cached record. Bot key revocations publish under the PAT id set (design 5.3).
    const failed = await checkResolvedCredential(issuer, route, scope, refreshFeed, {
      kind: 'bot_key',
      record,
      forget: () => botKeys.forget(hash),
    });
    if (failed !== null) return failed;
    return {
      ok: true,
      credential: 'bot_key',
      issuerKind: 'uts',
      botKey: record,
      caller: {
        kind: 'bot_key',
        botKeyId: record.botKeyId,
        org: record.org,
        ...(record.botUserId !== undefined ? { botUserId: record.botUserId } : {}),
      },
    };
  }

  function recordIssuer(): UtsIssuer {
    if (uts === null)
      throw new Error('record checks read the UTS feed, but the verifier has no uts');
    return uts;
  }

  /**
   * The held feed list, loaded as on the PAT path (bootstrap when cold, then the key set its head
   * verifies under), with the 60 s head-age limit.
   */
  async function recordFeed(
    issuer: UtsIssuer,
    scope: CallScope,
    requireFresh = false
  ): Promise<FeedRead> {
    const wasCold = requireFresh && issuer.feed.cold();
    if (issuer.bootstrap !== null) {
      const loaded = await issuer.bootstrap.load(scope);
      if (loaded.status !== 'ready') {
        return { status: 'unavailable', retryAfterSeconds: loaded.retryAfterSeconds };
      }
    }
    const keys = await issuer.keySet.ready(scope);
    if (keys.status === 'unavailable') return keys;
    return await issuer.feed.read(scope, requireFresh && !wasCold);
  }

  async function checkRecordAgainstFeed(
    read: FeedRead,
    record: BrowserSessionRecord,
    kid: string | null,
    reportHead = false
  ): Promise<RecordCheckResult> {
    if (read.status === 'unavailable') {
      return {
        ok: false,
        status: 503,
        reason: 'revocation_unavailable',
        retryAfterSeconds: read.retryAfterSeconds,
      };
    }
    const list = read.list;
    if (kid !== null && list.revokedKids.has(kid)) return refused('revoked_key');
    if (list.revokedSids.has(record.sid)) return refused('revoked_session');
    const revokedBefore = list.revokedBefore.get(record.sub);
    if (revokedBefore !== undefined && revokedBefore >= record.issuedAt) {
      return refused('revoked_session');
    }
    if (record.org !== undefined && record.org !== null && list.revokedBefore.size > 0) {
      const orgRevokedBefore = list.revokedBefore.get(
        await orgMembershipRevocationKey(record.sub, record.org)
      );
      if (orgRevokedBefore !== undefined && orgRevokedBefore >= record.issuedAt) {
        return refused('revoked_session');
      }
    }
    if (list.blockedAccounts.has(record.sub)) return refused('account_blocked');
    return reportHead ? { ok: true, feedHeadAt: read.headAt } : { ok: true };
  }

  /** A validated record against the feed: its key when it has one, then the session rule. */
  async function checkRecord(
    issuer: UtsIssuer,
    record: BrowserSessionRecord,
    kid: string | null,
    ctx: BrowserSessionCheckContext
  ): Promise<RecordCheckResult> {
    if (ctx.feed === 'held-only') {
      return await checkRecordAgainstFeed(issuer.feed.held(), record, kid, kid === null);
    }
    const requireFresh = ctx.feed === 'refresh';
    const scope = newCallScope();
    try {
      const read = await recordFeed(issuer, scope, requireFresh);
      if (read.status === 'unavailable' && ctx.allowHeldDenialOnRefreshFailure !== false) {
        const held = await checkRecordAgainstFeed(issuer.feed.held(), record, kid);
        if (!held.ok && held.status === 401) return held;
      }
      return await checkRecordAgainstFeed(read, record, kid, requireFresh);
    } finally {
      handOff(scope, ctx.waitUntil);
    }
  }

  function dispatch(
    token: string,
    scheme: AuthScheme,
    dpop: DpopRequestInput | null,
    route: Route,
    ctx: VerifyContext<boolean>,
    scope: CallScope,
    inspected: InspectedJws | null | undefined
  ): Promise<VerifyResult> {
    const signedToken = inspected === undefined ? token : inspected;
    if (route.issuer === 'sts') {
      if (sts === null) throw new Error('unreachable: assertRoute checked the STS issuer');
      // Row 14: a PAT and an org bot key are UTS credentials.
      if (hasPatPrefix(token) || hasBotKeyPrefix(token))
        return Promise.resolve(failures.invalidToken('issuer_per_route'));
      return verifyStsToken(signedToken, route, sts, scope, token, scheme, dpop);
    }
    if (uts === null) throw new Error('unreachable: assertRoute checked the UTS issuer');
    if (hasBotKeyPrefix(token)) {
      if (scheme === 'dpop')
        return Promise.resolve(failures.invalidDpopToken('dpop_unbound_token'));
      if (route.requireDpop === true)
        return Promise.resolve(failures.invalidDpopToken('dpop_required'));
      return verifyBotKey(token, route, uts, ctx, scope);
    }
    if (hasPatPrefix(token)) {
      if (scheme === 'dpop')
        return Promise.resolve(failures.invalidDpopToken('dpop_unbound_token'));
      if (route.requireDpop === true)
        return Promise.resolve(failures.invalidDpopToken('dpop_required'));
      return verifyPat(token, route, uts, ctx, scope);
    }
    return verifyUtsToken(signedToken, route, uts, scope, token, scheme, dpop);
  }

  return {
    async verify(input, route, ctx, inspection) {
      assertRoute(route);
      const isRequest = typeof input !== 'string' && input !== null;
      const authorization = isRequest ? input.headers.get('authorization') : input;
      if (authorization === null || authorization.trim() === '') {
        return failures.missingCredential();
      }
      if (authorization.length > MAX_AUTHORIZATION_LENGTH) {
        return failures.invalidToken('credential_too_long');
      }
      const inspected = inspection === undefined ? undefined : inspections.get(inspection);
      const held = inspected?.authorization === authorization ? inspected : undefined;
      const parsedAuth = held !== undefined ? held : parseAuthHeader(authorization);
      if (parsedAuth === null) {
        return /^(Bearer|DPoP)\b/i.test(authorization)
          ? failures.invalidToken('malformed_token')
          : failures.missingCredential();
      }
      const dpop: DpopRequestInput | null =
        ctx.dpop ??
        (isRequest
          ? { proof: input.headers.get('dpop'), method: input.method, url: input.url }
          : null);
      const scope = newCallScope();
      try {
        return await dispatch(
          parsedAuth.token,
          parsedAuth.scheme,
          dpop,
          route,
          ctx,
          scope,
          held?.jws
        );
      } finally {
        handOff(scope, ctx.waitUntil);
      }
    },
    warm(ctx) {
      const scope = newCallScope();
      if (ctx.issuers !== 'uts') sts?.keySet.prefetch(scope);
      if (ctx.issuers !== 'sts' && uts !== null) {
        if (uts.bootstrap !== null) uts.bootstrap.prefetch(scope);
        else uts.keySet.prefetch(scope);
      }
      handOff(scope, ctx.waitUntil);
    },
    async checkBrowserSession(record, ctx) {
      const issuer = recordIssuer();
      // Malformed input touches no feed.
      const parsed = BrowserSessionRecordSchema.safeParse(record);
      if (!parsed.success) return refused('invalid_session_record');
      return await checkRecord(issuer, parsed.data, null, ctx);
    },
    async checkUtsPatRecord(record, ctx) {
      const issuer = recordIssuer();
      // Malformed input touches no feed.
      const parsed = UtsPatRecordSchema.safeParse(record);
      if (!parsed.success) return refused('invalid_record');
      const scope = newCallScope();
      try {
        const read = await recordFeed(issuer, scope, ctx.feed === 'refresh');
        if (read.status === 'unavailable') {
          return {
            ok: false,
            status: 503,
            reason: 'revocation_unavailable',
            retryAfterSeconds: read.retryAfterSeconds,
          };
        }
        if (read.list.revokedPatIds.has(parsed.data.patId)) return refused('revoked_pat');
        if (read.list.blockedAccounts.has(parsed.data.sub)) return refused('account_blocked');
        return { ok: true };
      } finally {
        handOff(scope, ctx.waitUntil);
      }
    },
    async checkUtsTokenRecord(record, ctx) {
      const issuer = recordIssuer();
      const parsed = UtsTokenRecordSchema.safeParse(record);
      if (!parsed.success) return refused('invalid_record');
      return await checkRecord(issuer, parsed.data, parsed.data.kid, ctx);
    },
  };
}
