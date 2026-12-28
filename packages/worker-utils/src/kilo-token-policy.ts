import { SignJWT } from 'jose';
import { z } from 'zod';
import { KILO_API_AUDIENCE } from './internal-service-token-audiences';
import {
  KILO_TOKEN_MAX_LIFETIME_SECONDS,
  KILO_TOKEN_VERSION,
  assertKiloTokenLifetimeWithinCap,
  kiloTokenPayload,
  ssoOrganizationIdSchema,
} from './kilo-token';
import type { KiloTokenPayload } from './kilo-token';
import { validateCloudAgentAuthorityClaims } from './cloud-agent-authority';
import {
  assertKiloTokenIssuedAt,
  checkKiloTokenAuthorityClaims,
  verifyKiloTokenSignature,
} from './kilo-token-verification';

const audienceName = z
  .string()
  .min(1)
  .refine(value => value.trim() === value);
const audienceClaim = z.union([
  audienceName,
  z
    .array(audienceName)
    .min(1)
    .refine(values => new Set(values).size === values.length),
]);
const numericDate = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const KILO_TOKEN_PURPOSES = [
  'human-api',
  'device-access',
  'delegated-workload',
  'internal-service',
] as const;
const purposeClaim = z.enum(KILO_TOKEN_PURPOSES);

const policyClaims = kiloTokenPayload
  .extend({
    aud: audienceClaim.optional(),
    iat: numericDate,
    exp: numericDate,
    tokenPurpose: purposeClaim.optional(),
    credentialExchange: z.boolean().optional(),
  })
  .superRefine((claims, ctx) => {
    if (claims.exp <= claims.iat) {
      ctx.addIssue({ code: 'custom', message: 'Expiration must follow issuance', path: ['exp'] });
    }
    if (claims.tokenPurpose !== undefined || claims.credentialExchange !== undefined) {
      if (
        claims.aud === undefined ||
        claims.tokenPurpose === undefined ||
        claims.credentialExchange === undefined
      ) {
        ctx.addIssue({
          code: 'custom',
          message: 'Modern tokens require audience, purpose and exchange eligibility',
        });
      }
    }
    if (claims.runtimeAdmission !== undefined && claims.runtimeAuthorization !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'Runtime admission and runtime authorization cannot coexist',
      });
    }
    if (claims.runtimeAdmission !== undefined) {
      const permittedPurpose =
        (claims.runtimeAdmission.source === 'user' &&
          (claims.tokenPurpose === 'human-api' || claims.tokenPurpose === 'device-access')) ||
        (claims.runtimeAdmission.source === 'automation' &&
          claims.tokenPurpose === 'internal-service');
      if (
        !permittedPurpose ||
        claims.credentialExchange !== false ||
        claims.apiTokenPepper === undefined ||
        claims.tokenPurpose === 'delegated-workload'
      ) {
        ctx.addIssue({ code: 'custom', message: 'Invalid runtime admission' });
      }
    }
    if (
      claims.runtimeAuthorization !== undefined &&
      (claims.tokenPurpose !== 'delegated-workload' || claims.credentialExchange !== false)
    ) {
      ctx.addIssue({ code: 'custom', message: 'Invalid runtime authorization reference' });
    }
    if (claims.credentialExchange === true && claims.tokenPurpose !== 'human-api') {
      ctx.addIssue({
        code: 'custom',
        message: 'Only human API tokens may permit credential exchange',
        path: ['credentialExchange'],
      });
    }
    if (claims.ssoOrganizationId !== undefined) {
      if (
        claims.tokenPurpose !== 'human-api' ||
        claims.credentialExchange !== false ||
        claims.aud === undefined ||
        (Array.isArray(claims.aud) && claims.aud.length !== 1) ||
        claims.deviceSessionId !== undefined
      ) {
        ctx.addIssue({
          code: 'custom',
          message:
            'SSO organization provenance requires a sole-audience non-exchangeable human-api control token',
          path: ['ssoOrganizationId'],
        });
      }
    }
    if (
      claims.relayGrantSsoAuthenticated !== undefined ||
      claims.relayGrantSsoOrganizationId !== undefined
    ) {
      if (
        claims.tokenPurpose !== 'internal-service' ||
        claims.credentialExchange !== false ||
        claims.relayGrant === undefined ||
        (claims.relayGrantSsoOrganizationId !== undefined &&
          claims.relayGrantSsoAuthenticated !== true)
      ) {
        ctx.addIssue({
          code: 'custom',
          message:
            'Relay grant SSO provenance requires an authenticated internal-service relay grant',
          path: ['relayGrantSsoAuthenticated'],
        });
      }
    }
  });

export type KiloTokenPolicyClaims = z.infer<typeof policyClaims>;

export type KiloResourceAudiencePolicy = {
  audience: string;
  mode: 'required' | 'allow-legacy';
};

function isValidAudienceName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

function isParsedKiloTokenAudienceAllowed(
  audience: string | readonly string[] | undefined,
  policy: KiloResourceAudiencePolicy
): boolean {
  if (!isValidAudienceName(policy.audience)) return false;
  if (audience === undefined) return policy.mode === 'allow-legacy';
  return typeof audience === 'string'
    ? audience === policy.audience
    : audience.includes(policy.audience);
}

export function isKiloResourceAudienceAllowed(
  audience: unknown,
  policy: KiloResourceAudiencePolicy
): boolean {
  if (!isValidAudienceName(policy.audience)) return false;
  if (audience === undefined) return policy.mode === 'allow-legacy';
  if (typeof audience === 'string') {
    return isValidAudienceName(audience) && audience === policy.audience;
  }
  if (!Array.isArray(audience) || audience.length === 0) return false;
  const seen = new Set<string>();
  let matched = false;
  for (const value of audience) {
    if (!isValidAudienceName(value) || seen.has(value)) return false;
    seen.add(value);
    if (value === policy.audience) matched = true;
  }
  return matched;
}

function assertKiloTokenAudience(
  audience: unknown,
  audiencePolicy: KiloResourceAudiencePolicy
): void {
  if (!isKiloResourceAudienceAllowed(audience, audiencePolicy)) {
    throw new Error('Unexpected token audience');
  }
}

export async function verifyKiloTokenForResource(
  token: string,
  secret: string,
  audiencePolicy: KiloResourceAudiencePolicy
): Promise<KiloTokenPayload> {
  const { payload } = await verifyKiloTokenSignature(token, secret);
  assertKiloTokenAudience(payload.aud, audiencePolicy);
  if (checkKiloTokenAuthorityClaims(payload)) {
    assertKiloTokenIssuedAt(payload.iat, Math.floor(Date.now() / 1000));
  }
  const verified = kiloTokenPayload.parse(payload);
  return verified;
}

const verifiedAuth = Symbol('verified-kilo-policy-auth');

type DeepReadonly<T> = { readonly [K in keyof T]: DeepReadonly<T[K]> };

function freezeClaimValue(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  for (const child of Object.values(value)) freezeClaimValue(child);
  Object.freeze(value);
}

export type VerifiedKiloBearerContext = {
  readonly [verifiedAuth]: true;
  readonly type: 'bearer';
  readonly userId: string;
  readonly claims: DeepReadonly<KiloTokenPolicyClaims>;
  readonly claimNames: readonly string[];
};

type VerifiedKiloSessionContext = {
  readonly [verifiedAuth]: true;
  readonly type: 'session';
  readonly userId: string;
};

export type VerifiedKiloAuthContext = VerifiedKiloBearerContext | VerifiedKiloSessionContext;

// The private symbol brands the type; WeakSet membership checks verifier-created
// object identity so copied, serialized, or fabricated contexts cannot qualify.
const verifiedContexts = new WeakSet<VerifiedKiloAuthContext>();

/**
 * Whether `value` is a credential context this module's verifier created. A copied,
 * serialized, or fabricated context fails the WeakSet membership check.
 */
export function isVerifiedKiloBearerContext(value: unknown): value is VerifiedKiloBearerContext {
  return (
    typeof value === 'object' &&
    value !== null &&
    verifiedContexts.has(value as VerifiedKiloAuthContext) &&
    (value as VerifiedKiloAuthContext).type === 'bearer'
  );
}

export async function verifyKiloTokenForPolicy(
  token: string,
  secret: string,
  audiencePolicy: KiloResourceAudiencePolicy
): Promise<VerifiedKiloBearerContext> {
  const currentDate = new Date();
  const { payload } = await verifyKiloTokenSignature(token, secret, { currentDate });
  const claims = policyClaims.parse(payload);
  checkKiloTokenAuthorityClaims(payload);
  assertKiloTokenIssuedAt(claims.iat, Math.floor(currentDate.getTime() / 1000));
  if (!isParsedKiloTokenAudienceAllowed(claims.aud, audiencePolicy)) {
    throw new Error('Unexpected token audience');
  }
  freezeClaimValue(claims);
  const auth = Object.freeze({
    [verifiedAuth]: true,
    type: 'bearer',
    userId: claims.kiloUserId,
    claims,
    claimNames: Object.freeze(Object.keys(payload)),
  } satisfies VerifiedKiloBearerContext);
  verifiedContexts.add(auth);
  return auth;
}

export async function verifyKiloSessionForPolicy(
  verifySession: () => Promise<{ userId: string } | null>
): Promise<VerifiedKiloSessionContext | null> {
  const session = await verifySession();
  if (session === null) return null;
  const userId = z.string().min(1).parse(session.userId);
  const auth = Object.freeze({
    [verifiedAuth]: true,
    type: 'session',
    userId,
  } satisfies VerifiedKiloSessionContext);
  verifiedContexts.add(auth);
  return auth;
}

/**
 * Lifetimes of an audience-less user API credential: the two five-year values
 * minted before the 30-day cap, which stay accepted, and the 30 days minted now.
 */
export const LEGACY_API_TOKEN_LIFETIMES_SECONDS = [
  157_680_000,
  157_788_000,
  KILO_TOKEN_MAX_LIFETIME_SECONDS,
] as const;

/**
 * Lifetimes a legacy device-bound credential may carry: the one-hour access
 * lifetime, the 30-day long-term lifetime, and the five-year lifetime minted
 * before the 30-day cap.
 */
export const LEGACY_DEVICE_SESSION_LIFETIMES_SECONDS = [
  60 * 60,
  KILO_TOKEN_MAX_LIFETIME_SECONDS,
  157_680_000,
] as const;

export type KiloCredentialExchangeEligibilityPolicy = {
  legacy: 'deny' | 'five-year-api';
};

const BASE_CREDENTIAL_CLAIM_NAMES = [
  'version',
  'kiloUserId',
  'apiTokenPepper',
  'env',
  'iat',
  'exp',
] as const satisfies (keyof KiloTokenPolicyClaims)[];

const MODERN_POLICY_CLAIM_NAMES = [
  'aud',
  'tokenPurpose',
  'credentialExchange',
] as const satisfies (keyof KiloTokenPolicyClaims)[];

export const KILO_EXCHANGE_SAFE_CLAIM_NAMES: ReadonlySet<string> = new Set([
  ...BASE_CREDENTIAL_CLAIM_NAMES,
  ...MODERN_POLICY_CLAIM_NAMES,
  'deviceAuthRequestCode',
] satisfies (keyof KiloTokenPolicyClaims)[]);

export const KILO_LEGACY_CREDENTIAL_CLAIM_NAMES: ReadonlySet<string> = new Set([
  ...BASE_CREDENTIAL_CLAIM_NAMES,
  'deviceAuthRequestCode',
  'deviceSessionId',
] satisfies (keyof KiloTokenPolicyClaims)[]);

export const KILO_DEVICE_ACCESS_CLAIM_NAMES: ReadonlySet<string> = new Set([
  ...BASE_CREDENTIAL_CLAIM_NAMES,
  ...MODERN_POLICY_CLAIM_NAMES,
  'deviceSessionId',
] satisfies (keyof KiloTokenPolicyClaims)[]);

// deviceSessionId is recognized here so human-api delegation reports it as not exchangeable
// rather than as an unexpected restricted claim.
const HUMAN_API_DELEGATION_CLAIM_NAMES: ReadonlySet<string> = new Set([
  ...KILO_EXCHANGE_SAFE_CLAIM_NAMES,
  'deviceSessionId',
]);

function hasOnlyExchangeSafeClaims(claimNames: readonly string[]): boolean {
  return claimNames.every(name => KILO_EXCHANGE_SAFE_CLAIM_NAMES.has(name));
}

function hasSoleAudience(audience: unknown, expectedAudience: string): boolean {
  if (typeof audience === 'string') return audience === expectedAudience;
  return Array.isArray(audience) && audience.length === 1 && audience[0] === expectedAudience;
}

const verifiedControlTokenSsoSchema = z
  .object({
    aud: audienceClaim,
    tokenPurpose: z.literal('human-api'),
    credentialExchange: z.literal(false),
    deviceSessionId: z.unknown().optional(),
    ssoOrganizationId: ssoOrganizationIdSchema,
  })
  .refine(claims => claims.deviceSessionId === undefined);

/**
 * Extracts verified WorkOS SSO organization provenance from an already signature-verified
 * non-exchangeable `human-api` control token bound solely to `expectedAudience`. Returns
 * `undefined` for legacy tokens, device tokens, exchangeable API keys, or other audiences.
 */
export function readVerifiedControlTokenSsoOrganizationId(
  claims: unknown,
  expectedAudience: string
): string | undefined {
  const parsed = verifiedControlTokenSsoSchema.safeParse(claims);
  if (!parsed.success) return undefined;
  return hasSoleAudience(parsed.data.aud, expectedAudience)
    ? parsed.data.ssoOrganizationId
    : undefined;
}

function hasExchangeSafeCredentialClaims(
  claims: { apiTokenPepper?: unknown },
  claimNames: readonly string[]
): boolean {
  return claims.apiTokenPepper !== undefined && hasOnlyExchangeSafeClaims(claimNames);
}

export function isKiloCredentialExchangeEligible(
  auth: VerifiedKiloAuthContext,
  policy: KiloCredentialExchangeEligibilityPolicy
): boolean {
  if (!verifiedContexts.has(auth)) return false;
  if (auth.type === 'session') return true;
  const { claims } = auth;
  const now = Math.floor(Date.now() / 1000);
  if (claims.iat > now || claims.exp <= now || claims.exp <= claims.iat) return false;
  if (claims.apiTokenPepper === undefined) return false;
  if (claims.tokenPurpose !== undefined || claims.credentialExchange !== undefined) {
    if (!hasExchangeSafeCredentialClaims(claims, auth.claimNames)) return false;
    return (
      claims.tokenPurpose === 'human-api' &&
      claims.credentialExchange === true &&
      hasSoleAudience(claims.aud, KILO_API_AUDIENCE)
    );
  }
  if (!auth.claimNames.every(name => KILO_LEGACY_CREDENTIAL_CLAIM_NAMES.has(name))) return false;
  return (
    policy.legacy === 'five-year-api' &&
    claims.aud === undefined &&
    LEGACY_API_TOKEN_LIFETIMES_SECONDS.some(lifetime => claims.exp - claims.iat === lifetime)
  );
}

export type KiloDelegationCredentialKind = 'human-api' | 'device-access';

export type KiloDelegationCredentialFailureReason =
  | 'unverified'
  | 'expired'
  | 'missing_pepper'
  | 'unsupported_purpose'
  | 'invalid_audience'
  | 'restricted_claims'
  | 'not_exchangeable'
  | 'missing_device_session'
  | 'unsupported_legacy';

export type KiloDelegationCredentialClassification =
  | {
      eligible: true;
      credentialKind: KiloDelegationCredentialKind;
      legacy: boolean;
      deviceSessionId?: string;
    }
  | { eligible: false; reason: KiloDelegationCredentialFailureReason };

/**
 * Classifies a verified bearer for resource delegation and credential exchange. Both layers share
 * these claim allowlists and eligibility rules so their decisions cannot drift.
 */
export function classifyKiloDelegationCredential(
  auth: VerifiedKiloBearerContext
): KiloDelegationCredentialClassification {
  const verified: VerifiedKiloAuthContext = auth;
  if (!verifiedContexts.has(verified) || verified.type !== 'bearer') {
    return { eligible: false, reason: 'unverified' };
  }
  const { claims, claimNames } = verified;
  const now = Math.floor(Date.now() / 1000);
  if (claims.iat > now || claims.exp <= now || claims.exp <= claims.iat) {
    return { eligible: false, reason: 'expired' };
  }
  if (claims.apiTokenPepper === undefined) {
    return { eligible: false, reason: 'missing_pepper' };
  }

  if (claims.tokenPurpose !== undefined) {
    if (claims.tokenPurpose !== 'human-api' && claims.tokenPurpose !== 'device-access') {
      return { eligible: false, reason: 'unsupported_purpose' };
    }
    if (!hasSoleAudience(claims.aud, KILO_API_AUDIENCE)) {
      return { eligible: false, reason: 'invalid_audience' };
    }
    if (claims.tokenPurpose === 'human-api') {
      if (!claimNames.every(name => HUMAN_API_DELEGATION_CLAIM_NAMES.has(name))) {
        return { eligible: false, reason: 'restricted_claims' };
      }
      if (!isKiloCredentialExchangeEligible(verified, { legacy: 'deny' })) {
        return { eligible: false, reason: 'not_exchangeable' };
      }
      return { eligible: true, credentialKind: 'human-api', legacy: false };
    }
    if (!claimNames.every(name => KILO_DEVICE_ACCESS_CLAIM_NAMES.has(name))) {
      return { eligible: false, reason: 'restricted_claims' };
    }
    if (typeof claims.deviceSessionId !== 'string' || claims.deviceSessionId.length === 0) {
      return { eligible: false, reason: 'missing_device_session' };
    }
    return {
      eligible: true,
      credentialKind: 'device-access',
      legacy: false,
      deviceSessionId: claims.deviceSessionId,
    };
  }

  if (!claimNames.every(name => KILO_LEGACY_CREDENTIAL_CLAIM_NAMES.has(name))) {
    return { eligible: false, reason: 'unsupported_legacy' };
  }
  if (claims.deviceSessionId !== undefined) {
    if (
      !LEGACY_DEVICE_SESSION_LIFETIMES_SECONDS.some(
        lifetime => lifetime === claims.exp - claims.iat
      )
    ) {
      return { eligible: false, reason: 'unsupported_legacy' };
    }
    return {
      eligible: true,
      credentialKind: 'device-access',
      legacy: true,
      deviceSessionId: claims.deviceSessionId,
    };
  }
  if (!isKiloCredentialExchangeEligible(verified, { legacy: 'five-year-api' })) {
    return { eligible: false, reason: 'unsupported_legacy' };
  }
  return { eligible: true, credentialKind: 'human-api', legacy: true };
}

const modernTokenExtra = kiloTokenPayload
  .omit({
    version: true,
    kiloUserId: true,
    apiTokenPepper: true,
    env: true,
    iat: true,
    exp: true,
  })
  .strict();

const modernPurpose = z.discriminatedUnion('tokenPurpose', [
  z.object({ tokenPurpose: z.literal('human-api'), credentialExchange: z.boolean() }),
  z.object({
    tokenPurpose: purposeClaim.exclude(['human-api']),
    credentialExchange: z.literal(false),
  }),
]);

export type ModernKiloTokenPurpose = z.infer<typeof modernPurpose>;

const modernClaims = policyClaims
  .safeExtend({
    aud: audienceClaim,
    tokenPurpose: purposeClaim,
    credentialExchange: z.boolean(),
  })
  .and(modernPurpose)
  .superRefine((claims, ctx) => {
    if (claims.cloudAgentAuthority !== undefined) {
      const serialized = Object.fromEntries(
        Object.entries(claims).filter(([, value]) => value !== undefined)
      );
      try {
        validateCloudAgentAuthorityClaims(serialized);
      } catch {
        ctx.addIssue({ code: 'custom', message: 'Invalid Cloud Agent authority claims' });
      }
    }
    if (!claims.credentialExchange) return;
    const serializedClaimNames = Object.entries(claims)
      .filter(([, value]) => value !== undefined)
      .map(([name]) => name);
    if (
      !hasSoleAudience(claims.aud, KILO_API_AUDIENCE) ||
      !hasExchangeSafeCredentialClaims(claims, serializedClaimNames)
    ) {
      ctx.addIssue({
        code: 'custom',
        message:
          'Exchangeable tokens require the Kilo API audience, a pepper claim and only exchange-safe claims',
      });
    }
  });

export type ModernKiloTokenClaims = z.infer<typeof modernClaims>;

const positiveSafeInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

type ModernKiloTokenSigningPurpose =
  | { tokenPurpose: 'human-api'; credentialExchange: boolean }
  | {
      tokenPurpose: Exclude<ModernKiloTokenPurpose['tokenPurpose'], 'human-api'>;
      credentialExchange: false;
    };

export type SignModernKiloTokenParams = {
  userId: string;
  secret: string;
  expiresInSeconds: number;
  pepper?: string | null;
  env?: string;
  audience: string | string[];
  extra?: z.infer<typeof modernTokenExtra>;
  now?: Date;
} & ModernKiloTokenSigningPurpose;

export function buildModernKiloTokenPayload(
  params: {
    userId: string;
    pepper?: string | null;
    env?: string;
    audience: string | string[];
    issuedAt: number;
    expiresAt: number;
    extra?: z.infer<typeof modernTokenExtra>;
  } & ModernKiloTokenPurpose
): ModernKiloTokenClaims {
  const extra = modernTokenExtra.parse(params.extra ?? {});
  const audience = audienceClaim.parse(params.audience);
  const claims = {
    ...extra,
    version: KILO_TOKEN_VERSION,
    kiloUserId: params.userId,
    apiTokenPepper: params.pepper,
    env: params.env,
    aud: audience,
    iat: params.issuedAt,
    exp: params.expiresAt,
    tokenPurpose: params.tokenPurpose,
    credentialExchange: params.credentialExchange,
  };
  return modernClaims.parse(claims);
}

export async function signModernKiloToken(
  params: SignModernKiloTokenParams
): Promise<{ token: string; expiresAt: string }> {
  const expiresInSeconds = positiveSafeInteger.parse(params.expiresInSeconds);
  assertKiloTokenLifetimeWithinCap(expiresInSeconds);
  const now = params.now ?? new Date();
  if (!Number.isFinite(now.getTime())) throw new Error('Invalid token issuance time');
  const issuedAt = Math.floor(now.getTime() / 1000);
  const expiresAt = issuedAt + expiresInSeconds;
  if (!Number.isSafeInteger(expiresAt)) {
    throw new Error('Token expiration exceeds the safe integer range');
  }

  const payloadParams = {
    userId: params.userId,
    pepper: params.pepper,
    env: params.env,
    audience: params.audience,
    issuedAt,
    expiresAt,
    extra: params.extra,
  };
  const payload =
    params.tokenPurpose === 'human-api'
      ? buildModernKiloTokenPayload({
          ...payloadParams,
          tokenPurpose: 'human-api',
          credentialExchange: params.credentialExchange,
        })
      : buildModernKiloTokenPayload({
          ...payloadParams,
          tokenPurpose: params.tokenPurpose,
          credentialExchange: params.credentialExchange,
        });
  const expiresAtIso = new Date(expiresAt * 1000).toISOString();
  const token = await new SignJWT(payload)
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .sign(new TextEncoder().encode(params.secret));

  return { token, expiresAt: expiresAtIso };
}
