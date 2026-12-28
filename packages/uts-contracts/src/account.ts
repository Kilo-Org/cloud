import {
  BotKeyRecordSchema,
  BotKeyLookupResultSchema,
  PatRecordSchema,
  PatLookupResultSchema,
  patRecordScopes,
  type BotKeyLookupResult,
  type PatLookupResult,
} from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';
import { ServiceAccountUserIdSchema, StoredServiceAccountUserIdSchema } from './bot-identities';
import { UTS_GITLAB_ISSUER, UTS_GOOGLE_ISSUER } from './signin-methods';
import { UtsAudienceSchema, UtsScopeSchema } from './token';

/**
 * The UTS account API manages personal access tokens, org bot keys, and org OIDC trust policies.
 * It requires a session-bound UTS access token; a PAT is not accepted. The Gateway uses the
 * separate hash-only lookup.
 */

/** RFC 9728 protected-resource metadata of the account API. */
export const UTS_PROTECTED_RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource';
export const UTS_PATS_PATH = '/account/pats';
/**
 * `/account/orgs/<org id>/bot-keys`, with `/<key id>` and `/<key id>/keep` below it, and
 * `/account/orgs/<org id>/oidc-policies`.
 */
export const UTS_ORGS_PATH = '/account/orgs';

/** Design 5.3: a PAT and an org bot key live 90 days unless the request asks for less or more. */
export const UTS_CREDENTIAL_DEFAULT_LIFETIME_DAYS = 90;
/** Design 5.3: 1 year at most. */
export const UTS_CREDENTIAL_MAX_LIFETIME_DAYS = 365;

/** Live credentials one account (PATs) or one organization (bot keys) may hold at once. */
export const UTS_CREDENTIAL_LIVE_LIMIT = 100;
/** Credentials one account or organization may create within an hour. */
export const UTS_CREDENTIAL_CREATES_PER_HOUR = 20;

/** How long a flagged bot key works before it stops, unless an org admin keeps it (design 5.8). */
export const UTS_BOT_KEY_FLAGGED_GRACE_HOURS = 168;
export const UTS_BOT_KEY_FLAGGED_GRACE_DAYS = UTS_BOT_KEY_FLAGGED_GRACE_HOURS / 24;

/** A credential name: 1 to 100 characters, no control characters. */
const CredentialNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  // eslint-disable-next-line no-control-regex -- the check is for control characters
  .regex(/^[^\u0000-\u001f\u007f]+$/, 'no control characters');

const LifetimeDaysSchema = z.number().int().min(1).max(UTS_CREDENTIAL_MAX_LIFETIME_DAYS);
const TimeSchema = z.iso.datetime({ offset: true });

const CreatePatBaseFields = {
  name: CredentialNameSchema,
  /** Days until expiry; 90 when absent. */
  expires_in_days: LifetimeDaysSchema.optional(),
  /** The organization the PAT is bound to, when it acts inside one. */
  org: z.uuid().optional(),
};

/**
 * Create-PAT request: accepts either legacy single `scope` or multi-scope `scopes` (1–16 unique
 * PAT-eligible scopes). Context (`org`) is immutable once minted.
 *
 * Kept as a refined `strictObject` (not a `z.union`) so `.shape.name` remains directly accessible
 * to form validators such as `AccountCredentialsCard`.
 */
export const CreatePatRequestSchema = z
  .strictObject({
    ...CreatePatBaseFields,
    scope: UtsScopeSchema.optional(),
    scopes: z.array(UtsScopeSchema).min(1).max(16).optional(),
  })
  .refine(
    data => (data.scope !== undefined) !== (data.scopes !== undefined),
    'provide exactly one of scope or scopes'
  );
export type CreatePatRequest = z.infer<typeof CreatePatRequestSchema>;

type PatScopeRequest = { scope?: string | undefined; scopes?: readonly string[] | undefined };

/** Deduplicated, canonically sorted (ascending byte order) non-empty scope list from a parsed `CreatePatRequest`. */
export function requestedPatScopes(request: PatScopeRequest): readonly [string, ...string[]] {
  const raw =
    request.scopes !== undefined
      ? request.scopes
      : request.scope !== undefined
        ? [request.scope]
        : [];
  const [first, ...rest] = [...new Set(raw)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (first === undefined) {
    throw new Error('CreatePatRequest requires at least one scope');
  }
  return [first, ...rest];
}

const PatFieldsSchema = z.object({
  id: z.uuid(),
  name: z.string().min(1),
  audience: UtsAudienceSchema,
  scope: UtsScopeSchema,
  /** All scopes held by this PAT when minted as a multi-scope credential; absent on legacy single-scope answers. */
  scopes: z.array(UtsScopeSchema).min(1).optional(),
  org: z.uuid().nullable(),
  /** WorkOS organization ID verified when this PAT was minted under SSO; absent on legacy answers. */
  sso_org: z.string().min(1).nullable().optional(),
  /** The last four characters of the PAT, for display. */
  last_four: z.string().length(4),
  created_at: TimeSchema,
  expires_at: TimeSchema,
});

/** The answer to a create: the only time the PAT itself is shown. */
export const CreatedPatSchema = PatFieldsSchema.extend({ token: z.string().min(1) });
export type CreatedPat = z.infer<typeof CreatedPatSchema>;

export const PatSummarySchema = PatFieldsSchema.extend({ last_used_at: TimeSchema.nullable() });
export type PatSummary = z.infer<typeof PatSummarySchema>;

/** The caller's live PATs (unexpired and not revoked), newest first. */
export const PatListSchema = z.object({ pats: z.array(PatSummarySchema) });
export type PatList = z.infer<typeof PatListSchema>;

export const CreateBotKeyRequestSchema = z.strictObject({
  name: CredentialNameSchema,
  scope: UtsScopeSchema,
  expires_in_days: LifetimeDaysSchema.optional(),
  bot_user_id: ServiceAccountUserIdSchema.optional(),
});

const BotKeyFieldsSchema = z.object({
  id: z.uuid(),
  org: z.uuid(),
  bot_user_id: StoredServiceAccountUserIdSchema.nullable().optional(),
  name: z.string().min(1),
  audience: UtsAudienceSchema,
  scope: UtsScopeSchema,
  last_four: z.string().length(4),
  /** The member who created the key; kept as history after that member leaves. */
  created_by: z.string().min(1),
  created_at: TimeSchema,
  expires_at: TimeSchema,
});

export const UTS_OIDC_MIN_TTL_SECONDS = 60;
export const UTS_OIDC_MAX_TTL_SECONDS = 3600;
export const UTS_OIDC_DEFAULT_TTL_SECONDS = 600;
export const UTS_ID_TOKEN_TYPE_URN = 'urn:ietf:params:oauth:token-type:id_token';
export const UTS_JWT_TOKEN_TYPE_URN = 'urn:ietf:params:oauth:token-type:jwt';

export const CreateOidcTrustPolicyRequestSchema = z.strictObject({
  name: CredentialNameSchema,
  bot_user_id: ServiceAccountUserIdSchema,
  issuer: z.string().url().max(512),
  audience: z.string().min(1).max(512).optional(),
  subject_pattern: z.string().min(1).max(255),
  extra_claims: z.record(z.string().min(1).max(64), z.string().min(1).max(255)).optional(),
  max_ttl_seconds: z
    .number()
    .int()
    .min(UTS_OIDC_MIN_TTL_SECONDS)
    .max(UTS_OIDC_MAX_TTL_SECONDS)
    .optional(),
});
export type CreateOidcTrustPolicyRequest = z.infer<typeof CreateOidcTrustPolicyRequestSchema>;

export const OidcTrustPolicySummarySchema = z.object({
  id: z.uuid(),
  org: z.uuid(),
  bot_user_id: StoredServiceAccountUserIdSchema,
  name: z.string().min(1),
  issuer: z.string().min(1),
  audience: z.string().min(1),
  subject_pattern: z.string().min(1),
  extra_claims: z.record(z.string(), z.string()).nullable(),
  max_ttl_seconds: z.number().int(),
  created_by: z.string().min(1),
  created_at: TimeSchema,
  last_used_at: TimeSchema.nullable(),
});
export type OidcTrustPolicySummary = z.infer<typeof OidcTrustPolicySummarySchema>;

export const OidcTrustPolicyListSchema = z.object({
  policies: z.array(OidcTrustPolicySummarySchema),
});
export type OidcTrustPolicyList = z.infer<typeof OidcTrustPolicyListSchema>;

export const CreatedBotKeySchema = BotKeyFieldsSchema.extend({ token: z.string().min(1) });
export type CreatedBotKey = z.infer<typeof CreatedBotKeySchema>;

/**
 * A live bot key. A `flagged` key's creator left the organization; it stops at `stops_at`, 7 days
 * after it was flagged, unless an org admin keeps it (design 5.8).
 */
export const BotKeySummarySchema = z.discriminatedUnion('status', [
  BotKeyFieldsSchema.extend({
    status: z.literal('active'),
    last_used_at: TimeSchema.nullable(),
  }),
  BotKeyFieldsSchema.extend({
    status: z.literal('flagged'),
    last_used_at: TimeSchema.nullable(),
    flagged_at: TimeSchema,
    stops_at: TimeSchema,
  }),
  BotKeyFieldsSchema.extend({
    status: z.literal('kept'),
    last_used_at: TimeSchema.nullable(),
    flagged_at: TimeSchema,
    kept_by: z.string().min(1),
    kept_at: TimeSchema,
  }),
]);
export type BotKeySummary = z.infer<typeof BotKeySummarySchema>;

export const BotKeyListSchema = z.object({ bot_keys: z.array(BotKeySummarySchema) });
export type BotKeyList = z.infer<typeof BotKeyListSchema>;

/**
 * HTTPS lookup for verifiers (design 7). The verifier sends the lowercase-hex SHA-256 of the whole
 * PAT; the answer is the same union as `PatLookupResult` of `@kilocode/verify`, and `not_found`
 * covers unknown, revoked and expired PATs and PATs of blocked accounts alike.
 */
export const UTS_PAT_LOOKUP_PATH = '/internal/pats/lookup';

/** The lowercase-hex SHA-256 of a PAT or bot key, shared by the request contract and lookup. */
export const PAT_HASH_PATTERN = /^[0-9a-f]{64}$/;

export const PatHashSchema = z.string().regex(PAT_HASH_PATTERN);

/** The hash-only lookup request both credential lookups take. */
const HashLookupRequestSchema = z.strictObject({ hash: PatHashSchema });

export const PatLookupRequestSchema = HashLookupRequestSchema;

/**
 * What UTS holds for a live PAT (`expiresAt` in seconds). `scopes` and `ssoOrg` are optional so
 * deployed readers accept both legacy single-scope answers and expanded multi-scope / SSO-proven
 * answers during expand-and-contract rollouts. Canonical schema lives in sts-contracts.
 */
export const UtsPatRecordSchema = PatRecordSchema;

/** Effective scopes of a PAT record; the canonical implementation from sts-contracts. */
export { patRecordScopes as utsPatRecordScopes };

export const UtsPatLookupResultSchema = PatLookupResultSchema;
export type UtsPatLookupResult = PatLookupResult;

/**
 * A verifier's PAT lookup: the lowercase-hex SHA-256 of the whole PAT in, an answer the caller
 * validates with `UtsPatLookupResultSchema`. `signal` is the verifier's own lookup deadline, which
 * the HTTPS client passes into its fetch, its body read and its credential wait.
 */
export type PatLookupBinding = { lookup(hash: string, signal?: AbortSignal): Promise<unknown> };

/**
 * HTTPS lookup for org bot keys (design 5.3, 7): the same hash-only shape as the PAT lookup, for a
 * credential that belongs to an organization instead of a person. `not_found` covers unknown,
 * revoked, expired and flagged keys past their seven-day cutoff.
 */
export const UTS_BOT_KEY_LOOKUP_PATH = '/internal/bot-keys/lookup';

export const BotKeyLookupRequestSchema = HashLookupRequestSchema;

/** What UTS holds for a live org bot key: one audience and one scope; `validUntil` in seconds. */
export const UtsBotKeyRecordSchema = BotKeyRecordSchema;

export const UtsBotKeyLookupResultSchema = BotKeyLookupResultSchema;
export type UtsBotKeyLookupResult = BotKeyLookupResult;

/** A verifier's bot-key lookup, validated by the caller with `UtsBotKeyLookupResultSchema`. */
export type BotKeyLookupBinding = { lookup(hash: string, signal?: AbortSignal): Promise<unknown> };

/** Multi-tenant OIDC issuers pinned beyond the per-organization subject pattern. */
export const UTS_GITHUB_ACTIONS_ISSUER = 'https://token.actions.githubusercontent.com';
export const UTS_TERRAFORM_CLOUD_ISSUER = 'https://app.terraform.io';

/** The pinning claims a multi-tenant issuer requires on every trust policy. */
export interface UtsMultiTenantOidcPinning {
  readonly issuer: string;
  /** Claims that must be present and contain only digits. */
  readonly requiredNumericClaims?: readonly string[];
  /** Claims that must be present and non-empty. */
  readonly requiredNonEmptyClaims?: readonly string[];
}

/**
 * The canonical multi-tenant OIDC issuer contracts, shared by UTS policy validation and the web
 * trust-policy presets.
 */
export const UTS_MULTI_TENANT_OIDC_PINNING: Readonly<
  Record<'github' | 'gitlab' | 'google' | 'terraform', UtsMultiTenantOidcPinning>
> = {
  github: {
    issuer: UTS_GITHUB_ACTIONS_ISSUER,
    requiredNumericClaims: ['repository_id', 'repository_owner_id'],
  },
  gitlab: {
    issuer: UTS_GITLAB_ISSUER,
    requiredNumericClaims: ['project_id', 'namespace_id'],
  },
  google: {
    issuer: UTS_GOOGLE_ISSUER,
  },
  terraform: {
    issuer: UTS_TERRAFORM_CLOUD_ISSUER,
    requiredNonEmptyClaims: ['terraform_organization_id'],
  },
};
