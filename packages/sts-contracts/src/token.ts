import { z } from 'zod';
import {
  RetryAfterSchema,
  StsEnvironmentSchema,
  WorkloadNameSchema,
  type StsEnvironment,
} from './bundle';

/**
 * Access-token contracts shared by the STS minter, the service-token client and the verification
 * library (`@kilocode/verify`). Design sections 5.3 (claims profile, scope model), 5.7 (signing
 * keys), 6.1-6.2 (service tokens) and 7 (verification).
 */

export { MlDsa87PublicJwkSchema } from './service-names';

/** Keep signing EdDSA until all readers accept both algorithms. */
export const ACCESS_TOKEN_ALGORITHM = 'EdDSA';
export const ACCESS_TOKEN_ALGORITHMS = [ACCESS_TOKEN_ALGORITHM, 'ML-DSA-87'] as const;
/** JWS `typ` of every access token (RFC 9068 section 2.1). */
export const ACCESS_TOKEN_TYPE = 'at+jwt';

/** RFC 9068 section 4: `at+jwt` or `application/at+jwt`, compared case-insensitively. */
export function isAccessTokenType(typ: unknown): typ is string {
  return (
    typeof typ === 'string' && typ.toLowerCase().replace(/^application\//, '') === ACCESS_TOKEN_TYPE
  );
}

/**
 * STS stops waiting for the token signer after this long and answers `unavailable`. A mint signs at
 * most 8 tokens and appends one row, with no call out of the object, so 5 s covers a cold start of
 * the object in the EU with room to spare; a caller cannot cancel an RPC (see serveBundle).
 */
export const TOKEN_SIGNER_DEADLINE_MS = 5_000;

/** STS service tokens live 5 minutes, capped by STS at the source attestation's own `exp`. */
export const SERVICE_TOKEN_LIFETIME_SECONDS = 300;
/** A service-token client renews at 80 % of the token lifetime. */
export const SERVICE_TOKEN_RENEW_FRACTION = 0.8;
/** Skew a verifier allows on `exp`, `iat` and `nbf`. */
export const TOKEN_CLOCK_SKEW_SECONDS = 60;
/** One mint call issues at most this many tokens, one per audience. */
export const MAX_AUDIENCES_PER_MINT = 8;
/** Upper bound on an audience or scope string in a mint request. */
export const MAX_AUDIENCE_LENGTH = 256;
export const MAX_SCOPE_LENGTH = 256;

/** Path of the public key set under an issuer URL. */
export const JWKS_PATH = '/.well-known/jwks.json';

/** RFC 8414 Authorization Server Metadata path under the STS issuer URL. */
export const STS_AUTHORIZATION_SERVER_METADATA_PATH = '/.well-known/oauth-authorization-server';

/** RFC 9728 Protected Resource Metadata path under the STS issuer URL. */
export const STS_PROTECTED_RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource';

/** The STS mint route for callers outside the Cloudflare account (`services/sts` README). */
export const STS_TOKEN_HTTP_PATH = '/v1/token';

/** RFC 8693 OAuth 2.0 Token Exchange facade alongside the batch `POST /v1/token` route. */
export const STS_OAUTH_TOKEN_HTTP_PATH = '/oauth/token';

/** Issuer prefix of a Vercel team token: `https://oidc.vercel.com/<team slug>`. */
export const VERCEL_ISSUER_PREFIX = 'https://oidc.vercel.com/';

/** Audience prefix of an exchanged Vercel function token: `https://vercel.com/<team slug>`. */
export const VERCEL_DEFAULT_AUDIENCE_PREFIX = 'https://vercel.com/';

/** A non-empty team slug without `/`, or `null` when the value cannot be one. */
function vercelTeamSlug(value: unknown): string | null {
  if (typeof value !== 'string' || value === '' || value.includes('/')) return null;
  return value;
}

/**
 * True when an exchanged Vercel function token came from a function's own token: `act` names the
 * team's default audience, the base token's, with no nested `act`. With `expectedIssuer` the team
 * slug comes from that issuer and the token's `iss` must equal it; otherwise the slug comes from
 * the token's `owner` and `iss` must name that owner.
 */
export function isVercelExchangedFunctionToken(
  claims: Record<string, unknown>,
  expectedIssuer?: string
): boolean {
  let teamSlug: string | null;
  if (expectedIssuer !== undefined) {
    if (!expectedIssuer.startsWith(VERCEL_ISSUER_PREFIX)) return false;
    teamSlug = vercelTeamSlug(expectedIssuer.slice(VERCEL_ISSUER_PREFIX.length));
    if (teamSlug === null || claims['iss'] !== expectedIssuer) return false;
  } else {
    teamSlug = vercelTeamSlug(claims['owner']);
    if (teamSlug === null || claims['iss'] !== `${VERCEL_ISSUER_PREFIX}${teamSlug}`) return false;
  }
  const act = claims['act'];
  if (typeof act !== 'object' || act === null || Array.isArray(act) || 'act' in act) return false;
  return 'aud' in act && act.aud === `${VERCEL_DEFAULT_AUDIENCE_PREFIX}${teamSlug}`;
}

/**
 * True when a Vercel token belongs to a custom environment: it carries `custom_environment_id` or
 * its `environment` is neither `preview` nor `production`. A custom environment may share a Runtime
 * Cache partition with preview, so the token must stay out of the shared cache.
 */
export function isVercelCustomEnvironment(claims: Record<string, unknown>): boolean {
  if (claims['custom_environment_id'] !== undefined) return true;
  return claims['environment'] !== 'preview' && claims['environment'] !== 'production';
}

/**
 * The issuer `sts-local` serves: the local block of `services/sts/wrangler.jsonc` runs the
 * development environment and signs with its own keys, served at this origin's
 * `/.well-known/jwks.json`. No deployed block names it, so no deployment accepts a loopback issuer.
 */
export const LOCAL_STS_ISSUER = 'http://localhost:8825';

/** The `iss` of STS-issued tokens, per environment; equals `STS_ISSUER` in `services/sts/wrangler.jsonc`. */
export const STS_ISSUERS: Readonly<Record<StsEnvironment, string>> = {
  development: LOCAL_STS_ISSUER,
  production: 'https://sts.kilo-sts.dev',
};

/**
 * The issuer a verifier checks for `environment`, from its own configuration: `STS_ISSUERS` when
 * `configured` is absent or repeats that entry. `null`: the configured value is another issuer, so
 * the check is misconfigured.
 */
export function stsIssuerOf(environment: StsEnvironment, configured?: string): string | null {
  if (configured === undefined || configured === '') return STS_ISSUERS[environment];
  return configured === STS_ISSUERS[environment] ? configured : null;
}

/** A service that accepts tokens: one audience per token, never a list. */
export const AudienceSchema = z
  .string()
  .max(MAX_AUDIENCE_LENGTH)
  .regex(/^[a-z0-9-]+$/);
export type Audience = z.infer<typeof AudienceSchema>;

/** One permission on one service: `<audience>:<permission>`, such as `gateway:models.read`. */
export const ScopeSchema = z
  .string()
  .max(MAX_SCOPE_LENGTH)
  .regex(/^[a-z0-9-]+:[a-z0-9_.-]+$/);
export type Scope = z.infer<typeof ScopeSchema>;

/** The audience a scope belongs to: the part before the first `:`. */
export function scopeAudience(scope: string): string {
  const colon = scope.indexOf(':');
  return colon === -1 ? scope : scope.slice(0, colon);
}

/** Header of a signed access token. Other header parameters are tolerated. */
export const AccessTokenHeaderSchema = z.looseObject({
  alg: z.enum(ACCESS_TOKEN_ALGORITHMS),
  typ: z.string().refine(isAccessTokenType, { message: 'Expected at+jwt or application/at+jwt' }),
  kid: z.string().min(1),
});

/** JWT NumericDate in whole seconds. */
export const NumericDateSchema = z.number().int().nonnegative();

/** Canonical RFC 7638 base64url SHA-256 JWK thumbprint (43 unpadded chars, zero trailing bits). */
export const DpopJktSchema = z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);

/**
 * RFC 9449 section 6.1 `cnf` claim. Loose so future RFC 7800 confirmation members remain
 * forward-compatible while strictly validating `jkt` whenever present.
 */
export const DpopConfirmationSchema = z.looseObject({ jkt: DpopJktSchema.optional() });
export type DpopConfirmation = z.infer<typeof DpopConfirmationSchema>;

/** RFC 8693 actor: one entry per delegation hop, the outermost entry is the current actor. */
export type Actor = { sub: string; client_id?: string | undefined; act?: Actor | undefined };
const actorFields = {
  sub: z.string().min(1),
  client_id: z.string().min(1).optional(),
};
export const ActorSchema: z.ZodType<Actor> = z.looseObject({
  ...actorFields,
  get act() {
    return ActorSchema.optional();
  },
});
/** Same RFC 8693 actor chain as `ActorSchema`, refusing unknown members on every hop. */
export const StrictActorSchema: z.ZodType<Actor> = z.strictObject({
  ...actorFields,
  get act() {
    return StrictActorSchema.optional();
  },
});

/**
 * RFC 9068 claims plus Kilo's (design 5.3). Unknown claims are kept, never refused; known claims
 * are strict on type. `aud` is one string: an array is refused even when it names the verifier.
 */
export const AccessTokenClaimsSchema = z.looseObject({
  iss: z.string().min(1),
  exp: NumericDateSchema,
  aud: AudienceSchema,
  sub: z.string().min(1),
  client_id: z.string().min(1),
  iat: NumericDateSchema,
  jti: z.string().min(1),
  scope: ScopeSchema,
  nbf: NumericDateSchema.optional(),
  org: z.string().min(1).optional(),
  act: ActorSchema.optional(),
  req: z.string().min(1).optional(),
  sid: z.string().min(1).optional(),
  auth_time: NumericDateSchema.optional(),
  amr: z.array(z.string().min(1)).optional(),
  cnf: DpopConfirmationSchema.optional(),
  env: StsEnvironmentSchema,
});
export type AccessTokenClaims = z.infer<typeof AccessTokenClaimsSchema>;

/** `sub` of an STS service token: `service:<workload>`. */
export function serviceSubject(workload: string): string {
  return `service:${workload}`;
}

/**
 * The STS service-token profile (design 6.1): a service subject named after the calling workload,
 * no user, org or session claims, and a lifetime of at most `SERVICE_TOKEN_LIFETIME_SECONDS`.
 * STS also caps `exp` at the source attestation's `exp`; a verifier cannot see that attestation.
 */
export const ServiceTokenClaimsSchema = AccessTokenClaimsSchema.extend({
  client_id: WorkloadNameSchema,
  req: WorkloadNameSchema,
  org: z.never().optional(),
  act: z.never().optional(),
  sid: z.never().optional(),
  auth_time: z.never().optional(),
  amr: z.never().optional(),
}).superRefine((claims, ctx) => {
  if (claims.sub !== serviceSubject(claims.client_id)) {
    ctx.addIssue({ code: 'custom', path: ['sub'], message: 'sub must be service:<client_id>' });
  }
  if (claims.req !== claims.client_id) {
    ctx.addIssue({ code: 'custom', path: ['req'], message: 'req must equal client_id' });
  }
  if (claims.exp <= claims.iat || claims.exp - claims.iat > SERVICE_TOKEN_LIFETIME_SECONDS) {
    ctx.addIssue({
      code: 'custom',
      path: ['exp'],
      message: `lifetime must be 1..${SERVICE_TOKEN_LIFETIME_SECONDS} seconds`,
    });
  }
});

/**
 * A token-signing public key: Ed25519 only. A key set may hold other keys (a verifier skips any
 * entry this schema refuses); a token verifies only against an entry this schema accepts.
 */
export const Ed25519PublicJwkSchema = z.looseObject({
  kty: z.literal('OKP'),
  crv: z.literal('Ed25519'),
  x: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  kid: z.string().min(1),
  alg: z.literal(ACCESS_TOKEN_ALGORITHM).optional(),
  use: z.literal('sig').optional(),
});

const MintEntrySchema = z
  .strictObject({ audience: AudienceSchema, scope: ScopeSchema })
  .refine(entry => scopeAudience(entry.scope) === entry.audience, {
    message: 'scope must belong to its audience',
    path: ['scope'],
  });

function refuseDuplicateAudiences(
  entries: readonly { audience: string }[],
  ctx: z.RefinementCtx,
  pathPrefix: readonly (string | number)[] = ['tokens']
): void {
  const seen = new Set<string>();
  entries.forEach((entry, index) => {
    if (seen.has(entry.audience)) {
      ctx.addIssue({
        code: 'custom',
        path: [...pathPrefix, index, 'audience'],
        message: 'one token per audience',
      });
    }
    seen.add(entry.audience);
  });
}

/**
 * Bounds the token list before inspecting any entry, so an oversized RPC payload cannot make the
 * parser read element properties.
 */
const MintTokensSchema = z
  .unknown()
  .refine(
    (value): value is unknown[] =>
      Array.isArray(value) && value.length >= 1 && value.length <= MAX_AUDIENCES_PER_MINT,
    { message: `tokens must contain 1..${MAX_AUDIENCES_PER_MINT} entries` }
  )
  .pipe(
    z.array(MintEntrySchema).superRefine((tokens, ctx) => refuseDuplicateAudiences(tokens, ctx, []))
  );

/** A mint call: 1..8 tokens, one per audience, each with exactly one scope of that audience. */
export const MintRequestSchema = z.strictObject({
  tokens: MintTokensSchema,
  /** Optional RFC 9449 DPoP JWK thumbprint (`cnf.jkt`) for sender-constrained service tokens. */
  dpopJkt: DpopJktSchema.optional(),
});
export type MintRequest = z.infer<typeof MintRequestSchema>;

/** Why STS refused one requested token; the other entries of the call are unaffected. */
export const MINT_DENIED_REASONS = [
  'unknown_workload',
  'audience_not_allowed',
  'scope_not_allowed',
  'unknown_scope',
  'attestation_expiring',
] as const;
export type MintDeniedReason = (typeof MINT_DENIED_REASONS)[number];

const IssuedTokenSchema = z.strictObject({
  status: z.literal('issued'),
  audience: AudienceSchema,
  scope: ScopeSchema,
  token: z.string().min(1),
  jti: z.string().min(1),
  /** The token's `exp`, in seconds. */
  expiresAt: NumericDateSchema,
});

const DeniedTokenSchema = z.strictObject({
  status: z.literal('denied'),
  audience: AudienceSchema,
  scope: ScopeSchema,
  reason: z.enum(MINT_DENIED_REASONS),
});

export const MintEntryResultSchema = z.discriminatedUnion('status', [
  IssuedTokenSchema,
  DeniedTokenSchema,
]);
export type MintEntryResult = z.infer<typeof MintEntryResultSchema>;
export type IssuedToken = z.infer<typeof IssuedTokenSchema>;

/** One result per requested token, in request order. */
const OkMintSchema = z
  .strictObject({
    status: z.literal('ok'),
    tokens: z.array(MintEntryResultSchema).min(1).max(MAX_AUDIENCES_PER_MINT),
  })
  .superRefine((result, ctx) => refuseDuplicateAudiences(result.tokens, ctx));

/** Retryable: STS could not answer; retry after `retryAfterSeconds`. */
const UnavailableMintSchema = z.strictObject({
  status: z.literal('unavailable'),
  retryAfterSeconds: RetryAfterSchema,
});

/** The caller's workload identity did not verify. */
const IdentityRejectedMintSchema = z.strictObject({ status: z.literal('identity_rejected') });

/** The request body did not pass `MintRequestSchema`. */
const InvalidRequestMintSchema = z.strictObject({ status: z.literal('invalid_request') });

export const MintResultSchema = z.discriminatedUnion('status', [
  OkMintSchema,
  UnavailableMintSchema,
  IdentityRejectedMintSchema,
  InvalidRequestMintSchema,
]);
export type MintResult = z.infer<typeof MintResultSchema>;

/** HTTP status of a mint answer for callers outside the Cloudflare account. */
export function mintResultHttpStatus(result: MintResult): 200 | 400 | 401 | 503 {
  switch (result.status) {
    case 'ok':
      return 200;
    case 'invalid_request':
      return 400;
    case 'identity_rejected':
      return 401;
    case 'unavailable':
      return 503;
  }
}
