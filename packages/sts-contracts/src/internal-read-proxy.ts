import { z } from 'zod';
import type { AuditEvent } from './audit';
import { RetryAfterSchema, type StsEnvironment } from './bundle';
import internalReadProxyCliContract from './internal-read-proxy-cli';
import {
  InternalReadProxyR2AllowedBucketsSchema,
  InternalReadProxyR2AllowedGrantsSchema,
  InternalReadProxyR2BucketSchema,
  InternalReadProxyR2PrefixSchema,
  MAX_INTERNAL_READ_PROXY_R2_GRANT_SPECS,
  MAX_INTERNAL_READ_PROXY_R2_GRANT_SPECS_JSON_BYTES,
  containsForbiddenSecretValue,
  internalReadProxyR2GrantSpecsJsonBytes,
  requireInternalReadProxyR2BucketBinding,
  requireInternalReadProxyR2TokenBinding,
  type InternalReadProxyR2Bucket,
  type InternalReadProxyR2Grant,
} from './internal-read-proxy-r2-buckets';
import { INTERNAL_READ_PROXY_MINT_ACTION } from './service-names';

/**
 * Shared contracts for `services/internal-read-proxy`: a standalone Cloudflare Worker that issues
 * short-lived, per-service read-only tokens to eligible Kilo admins and proxies read-only queries
 * (`db` over a caching-disabled Hyperdrive read-replica binding, then `axiom`, `sentry`, `r2`,
 * `analytics-engine`, and `posthog` through read-only upstream credentials).
 */

export {
  INTERNAL_READ_PROXY_AUDIENCE,
  INTERNAL_READ_PROXY_MINT_ACTION,
  INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
  STS_INTERNAL_READ_PROXY_AXIOM_READ,
  STS_INTERNAL_READ_PROXY_BILLING_READ,
  STS_INTERNAL_READ_PROXY_DB_EXPLAIN,
  STS_INTERNAL_READ_PROXY_PERF_PROFILE_READ,
  STS_INTERNAL_READ_PROXY_POSTHOG_READ,
  STS_INTERNAL_READ_PROXY_PYLON_READ,
  STS_INTERNAL_READ_PROXY_SENTRY_READ,
  STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE,
  STS_INTERNAL_READ_PROXY_TOKENS_MANAGE,
  STS_WEB_INTERNAL_READ_PROXY_ELIGIBILITY_READ,
} from './service-names';

/**
 * Every service the contracts, ledgers, audit streams, and token format know. Ledger, audit, and
 * revocation paths cover all of them, so disabling a service never strands its live tokens.
 */
export const INTERNAL_READ_PROXY_KNOWN_SERVICES = internalReadProxyCliContract.services;
export type InternalReadProxyKnownService = (typeof INTERNAL_READ_PROXY_KNOWN_SERVICES)[number];
export const InternalReadProxyKnownServiceSchema = z.enum(INTERNAL_READ_PROXY_KNOWN_SERVICES);

/** Services that can mint tokens and serve data-plane routes; each service PR adds one entry. */
export const INTERNAL_READ_PROXY_SERVICES = [
  'db',
  'axiom',
  'sentry',
  'r2',
  'analytics-engine',
  'billing',
  'posthog',
  'pylon',
] as const satisfies readonly InternalReadProxyKnownService[];
export type InternalReadProxyService = (typeof INTERNAL_READ_PROXY_SERVICES)[number];
export const InternalReadProxyServiceSchema = z.enum(INTERNAL_READ_PROXY_SERVICES);

export function isInternalReadProxyServiceEnabled(
  service: InternalReadProxyKnownService
): service is InternalReadProxyService {
  return InternalReadProxyServiceSchema.safeParse(service).success;
}

/** Known services served only to authenticated STS workload tokens, never staff service tokens. */
export const INTERNAL_READ_PROXY_WORKLOAD_ONLY_SERVICES = [
  'perf-profile',
] as const satisfies readonly InternalReadProxyKnownService[];
export type InternalReadProxyWorkloadOnlyService =
  (typeof INTERNAL_READ_PROXY_WORKLOAD_ONLY_SERVICES)[number];
export const InternalReadProxyWorkloadOnlyServiceSchema = z.enum(
  INTERNAL_READ_PROXY_WORKLOAD_ONLY_SERVICES
);

export function isInternalReadProxyWorkloadOnlyService(
  service: InternalReadProxyKnownService
): service is InternalReadProxyWorkloadOnlyService {
  return InternalReadProxyWorkloadOnlyServiceSchema.safeParse(service).success;
}

export const INTERNAL_READ_PROXY_SERVICE_LABELS: Readonly<
  Record<InternalReadProxyKnownService, string>
> = {
  db: 'Database (Read Replica)',
  axiom: 'Axiom (Logs)',
  sentry: 'Sentry (Issues & Events)',
  r2: 'Cloudflare R2 (Objects)',
  'analytics-engine': 'Analytics Engine (SQL)',
  billing: 'Cloud Billing & Usage',
  posthog: 'PostHog (Feature Flags)',
  pylon: 'Pylon (Support Issues)',
  'perf-profile': 'Performance Profiles (pprof & Traces)',
};

/** The read-only operations each service exposes; audit events must name one of its own. */
export const INTERNAL_READ_PROXY_OPERATIONS = {
  db: ['query', 'explain'],
  axiom: ['apl'],
  sentry: [
    'projects.list',
    'issues.list',
    'issue.get',
    'issue.events',
    'event.get',
    'release.get',
    'stats.get',
  ],
  r2: ['list', 'head', 'get'],
  'analytics-engine': ['sql'],
  billing: ['cloudflare.usage', 'vercel.charges', 'aws.cost', 'axiom.ingest'],
  posthog: [
    'flags.list',
    'flags.get',
    'flags.status',
    'flags.dependents',
    'flags.scheduled_changes',
  ],
  pylon: ['issues.search', 'issues.get', 'issues.messages'],
  'perf-profile': ['cloudflare.pprof', 'traces.waterfall'],
} as const satisfies Record<InternalReadProxyKnownService, readonly string[]>;
export type InternalReadProxyOperation<
  S extends InternalReadProxyKnownService = InternalReadProxyKnownService,
> = (typeof INTERNAL_READ_PROXY_OPERATIONS)[S][number];

export const INTERNAL_READ_PROXY_TTL_DAYS = [1, 7, 30] as const;
export type InternalReadProxyTtlDays = (typeof INTERNAL_READ_PROXY_TTL_DAYS)[number];
export const INTERNAL_READ_PROXY_DEFAULT_TTL_DAYS: InternalReadProxyTtlDays = 7;
export const InternalReadProxyTtlDaysSchema = z.union([z.literal(1), z.literal(7), z.literal(30)]);

export const INTERNAL_READ_PROXY_MAX_ACTIVE_PER_SERVICE = 2;
export const INTERNAL_READ_PROXY_RATE_LIMIT_PER_MINUTE = 60;
export const INTERNAL_READ_PROXY_DB_MIN_TIMEOUT_MS =
  internalReadProxyCliContract.bounds.db.minTimeoutMs;
export const INTERNAL_READ_PROXY_DB_DEFAULT_TIMEOUT_MS =
  internalReadProxyCliContract.bounds.db.defaultTimeoutMs;
export const INTERNAL_READ_PROXY_DB_MAX_TIMEOUT_MS =
  internalReadProxyCliContract.bounds.db.maxTimeoutMs;
export const INTERNAL_READ_PROXY_DB_LOCK_TIMEOUT_MS = 5_000;
export const INTERNAL_READ_PROXY_DB_MAX_ROWS = internalReadProxyCliContract.bounds.db.maxMaxRows;
export const INTERNAL_READ_PROXY_DB_MAX_RESPONSE_BYTES = 2_000_000;
export const INTERNAL_READ_PROXY_MAX_REQUEST_BODY_BYTES =
  internalReadProxyCliContract.bounds.db.maxRequestBodyBytes;
export const INTERNAL_READ_PROXY_SQL_MAX_BYTES = internalReadProxyCliContract.bounds.db.maxSqlBytes;
export const INTERNAL_READ_PROXY_SQL_PREVIEW_MAX_CHARS = 512;
export const INTERNAL_READ_PROXY_REQUEST_PREVIEW_MAX_CHARS = 512;
export const INTERNAL_READ_PROXY_MAX_RESULT_ROWS =
  internalReadProxyCliContract.bounds.maxResultRows;

export {
  INTERNAL_READ_PROXY_CREDENTIAL_PREFIX_PATTERN,
  INTERNAL_READ_PROXY_TOKEN_PREFIX,
  INTERNAL_READ_PROXY_UPSTREAM_CREDENTIAL_PATTERNS,
  INTERNAL_READ_PROXY_UPSTREAM_CREDENTIAL_PREFIXES,
} from './internal-read-proxy-secret-patterns';
/** `kilo_irp_<service>_<43 base64url chars from 32 random bytes>`. */
export const INTERNAL_READ_PROXY_TOKEN_PATTERN = new RegExp(
  internalReadProxyCliContract.tokenPattern
);

export const INTERNAL_READ_PROXY_PATHS = internalReadProxyCliContract.paths as Readonly<
  typeof internalReadProxyCliContract.paths
>;

export const WEB_INTERNAL_READ_PROXY_ELIGIBILITY_PATH = '/api/internal/read-access/eligibility';

export const InternalReadProxyTokenNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  // eslint-disable-next-line no-control-regex -- reject control characters in token names
  .regex(/^[^\u0000-\u001f\u007f]+$/, 'no control characters');

export const InternalReadProxyTokenIdSchema = z.uuid();
export const InternalReadProxyGenerationSchema = z.number().int().nonnegative();

/**
 * Canonical strict field set for a mint request, shared by the Worker contract (which adds
 * `permissionGeneration`) and the Web admin router (which narrows `service` to enabled services
 * and defaults it to `db`).
 */
export const InternalReadProxyMintRequestBaseSchema = z.strictObject({
  service: InternalReadProxyKnownServiceSchema,
  name: InternalReadProxyTokenNameSchema,
  ttlDays: InternalReadProxyTtlDaysSchema.default(INTERNAL_READ_PROXY_DEFAULT_TTL_DAYS),
  allowedBuckets: InternalReadProxyR2AllowedBucketsSchema.optional(),
  allowedGrants: InternalReadProxyR2AllowedGrantsSchema.optional(),
});

/** The Worker refuses a known service that is not enabled with `forbidden: service_not_enabled`. */
export const InternalReadProxyMintRequestSchema = InternalReadProxyMintRequestBaseSchema.extend({
  permissionGeneration: InternalReadProxyGenerationSchema,
}).superRefine(requireInternalReadProxyR2BucketBinding);
export type InternalReadProxyMintRequest = z.infer<typeof InternalReadProxyMintRequestSchema>;

/** Lowercase-hex SHA-256 digest of the canonical read-proxy mint scope parameters. */
export const InternalReadProxyMintParamsHashSchema = z.string().regex(/^[0-9a-f]{64}$/);

/** Browser-mint target binding one `internal-read-proxy:staff.manage` mint to exact parameters. */
export const InternalReadProxyMintBindingTargetSchema = z.strictObject({
  service: InternalReadProxyKnownServiceSchema,
  ttl_days: InternalReadProxyTtlDaysSchema,
  params_hash: InternalReadProxyMintParamsHashSchema,
});
export type InternalReadProxyMintBindingTarget = z.infer<
  typeof InternalReadProxyMintBindingTargetSchema
>;

/** Signed `decision_binding` claim for an `internal-read-proxy:staff.manage` mint token. */
export const InternalReadProxyMintDecisionBindingSchema = z.strictObject({
  action: z.literal(INTERNAL_READ_PROXY_MINT_ACTION),
  service: InternalReadProxyKnownServiceSchema,
  ttl_days: InternalReadProxyTtlDaysSchema,
  params_hash: InternalReadProxyMintParamsHashSchema,
});
export type InternalReadProxyMintDecisionBinding = z.infer<
  typeof InternalReadProxyMintDecisionBindingSchema
>;

export type InternalReadProxyMintBindingInput = {
  service: InternalReadProxyKnownService;
  ttlDays?: InternalReadProxyTtlDays | undefined;
  allowedBuckets?: readonly InternalReadProxyR2Bucket[] | undefined;
  allowedGrants?: readonly InternalReadProxyR2Grant[] | undefined;
};

const MINT_BINDING_ENCODER = new TextEncoder();

/**
 * Canonical JSON encoding of the privilege-bearing parameters of one internal-read-proxy mint
 * request (`service`, `ttlDays`, `allowedBuckets`, `allowedGrants`). This is the single source of
 * truth for mint parameter identity; both the UTS decision binding digest and the Web admin
 * step-up target id derive from it.
 */
export function canonicalInternalReadProxyMintParamsJson(input: {
  service: string;
  ttlDays?: number | undefined;
  allowedBuckets?: readonly string[] | undefined;
  allowedGrants?: readonly { bucket: string; prefixes: readonly string[] }[] | undefined;
}): string {
  return JSON.stringify({
    v: 1,
    service: input.service,
    ttlDays: input.ttlDays ?? INTERNAL_READ_PROXY_DEFAULT_TTL_DAYS,
    allowedBuckets:
      input.allowedBuckets === undefined ? null : [...new Set(input.allowedBuckets)].sort(),
    allowedGrants:
      input.allowedGrants === undefined
        ? null
        : input.allowedGrants
            .map(grant => ({
              bucket: grant.bucket,
              prefixes: [...new Set(grant.prefixes)].sort(),
            }))
            .sort((a, b) => (a.bucket < b.bucket ? -1 : a.bucket > b.bucket ? 1 : 0)),
  });
}

/**
 * Canonical SHA-256 lowercase-hex digest of the privilege-bearing parameters of one
 * internal-read-proxy mint request (`service`, `ttlDays`, `allowedBuckets`, `allowedGrants`).
 * Both Web (when requesting a bound staff token from UTS) and `internal-read-proxy` (when
 * verifying the token against the parsed mint body) compute this digest so the JWT claim stays
 * O(1) even for max-size R2 grant sets while binding every bucket and prefix exactly.
 */
export async function hashInternalReadProxyMintParams(
  input: InternalReadProxyMintBindingInput
): Promise<string> {
  const canonical = canonicalInternalReadProxyMintParamsJson(input);
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', MINT_BINDING_ENCODER.encode(canonical))
  );
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Builds the exact `read_proxy_mint` binding target sent to UTS when minting a staff token. */
export async function internalReadProxyMintBindingTarget(
  input: InternalReadProxyMintBindingInput
): Promise<InternalReadProxyMintBindingTarget> {
  const ttl_days = input.ttlDays ?? INTERNAL_READ_PROXY_DEFAULT_TTL_DAYS;
  return {
    service: input.service,
    ttl_days,
    params_hash: await hashInternalReadProxyMintParams({ ...input, ttlDays: ttl_days }),
  };
}

/** Omitting `service` lists the caller's tokens across every known service. */
export const INTERNAL_READ_PROXY_MAX_TOKEN_HISTORY = 200;
export const InternalReadProxyListRequestSchema = z.strictObject({
  service: InternalReadProxyKnownServiceSchema.optional(),
  // Bounded history page: token churn must not expand management materialization without limit.
  limit: z.number().int().min(1).max(INTERNAL_READ_PROXY_MAX_TOKEN_HISTORY).optional(),
});
export type InternalReadProxyListRequest = z.infer<typeof InternalReadProxyListRequestSchema>;

/** Omitting `service` searches every known service's ledger for `tokenId`. */
export const InternalReadProxyRevokeRequestSchema = z.strictObject({
  tokenId: InternalReadProxyTokenIdSchema,
  service: InternalReadProxyKnownServiceSchema.optional(),
});
export type InternalReadProxyRevokeRequest = z.infer<typeof InternalReadProxyRevokeRequestSchema>;

export const InternalReadProxyRevocationReasonSchema = z.enum([
  'admin_demoted',
  'permission_revoked',
  'account_deleted',
  'account_blocked',
]);
export type InternalReadProxyRevocationReason = z.infer<
  typeof InternalReadProxyRevocationReasonSchema
>;

export const InternalReadProxyRevokeSubjectRequestSchema = z.strictObject({
  operationId: z.uuid(),
  subject: z.string().min(1).max(256),
  maxGeneration: InternalReadProxyGenerationSchema,
  reason: InternalReadProxyRevocationReasonSchema,
});
export type InternalReadProxyRevokeSubjectRequest = z.infer<
  typeof InternalReadProxyRevokeSubjectRequestSchema
>;

export const InternalReadProxyTokenSummarySchema = z
  .strictObject({
    tokenId: InternalReadProxyTokenIdSchema,
    service: InternalReadProxyKnownServiceSchema,
    name: InternalReadProxyTokenNameSchema,
    lastFour: z.string().length(4),
    createdAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
    lastUsedAt: z.iso.datetime().nullable(),
    revokedAt: z.iso.datetime().nullable(),
    allowedBuckets: InternalReadProxyR2AllowedBucketsSchema.optional(),
    allowedGrants: InternalReadProxyR2AllowedGrantsSchema.optional(),
  })
  .superRefine(requireInternalReadProxyR2TokenBinding);
export type InternalReadProxyTokenSummary = z.infer<typeof InternalReadProxyTokenSummarySchema>;

export const InternalReadProxyManageResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('minted'),
    token: z.string().regex(INTERNAL_READ_PROXY_TOKEN_PATTERN),
    summary: InternalReadProxyTokenSummarySchema,
  }),
  z.strictObject({
    status: z.literal('listed'),
    tokens: z.array(InternalReadProxyTokenSummarySchema),
  }),
  z.strictObject({
    status: z.literal('revoked'),
    revokedCount: z.number().int().nonnegative(),
  }),
  z.strictObject({ status: z.literal('not_found') }),
  z.strictObject({ status: z.literal('limit_reached'), maxActive: z.number().int().positive() }),
  z.strictObject({ status: z.literal('invalid_request'), message: z.string().max(256).optional() }),
  z.strictObject({ status: z.literal('identity_rejected') }),
  z.strictObject({ status: z.literal('step_up_required') }),
  z.strictObject({ status: z.literal('forbidden'), reason: z.string().max(128) }),
  z.strictObject({ status: z.literal('not_configured') }),
  z.strictObject({ status: z.literal('unavailable'), retryAfterSeconds: RetryAfterSchema }),
]);
export type InternalReadProxyManageResult = z.infer<typeof InternalReadProxyManageResultSchema>;

export const InternalReadProxyEligibilityRequestSchema = z.strictObject({
  subject: z.string().min(1).max(256),
});

export const InternalReadProxyEligibilityResponseSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('eligible'),
    permissionGeneration: InternalReadProxyGenerationSchema,
  }),
  z.strictObject({
    status: z.literal('denied'),
    reason: z.enum(['not_found', 'blocked', 'not_admin', 'permission_missing']),
  }),
]);
export type InternalReadProxyEligibilityResponse = z.infer<
  typeof InternalReadProxyEligibilityResponseSchema
>;

const SqlParamValueSchema = z.union([z.string(), z.number().finite(), z.boolean(), z.null()]);

export const InternalReadProxyDbQueryRequestSchema = z.strictObject({
  sql: z
    .string()
    .trim()
    .min(1)
    .max(INTERNAL_READ_PROXY_SQL_MAX_BYTES)
    .refine(
      value => new TextEncoder().encode(value).byteLength <= INTERNAL_READ_PROXY_SQL_MAX_BYTES
    ),
  params: z.array(SqlParamValueSchema).max(64).optional(),
  timeoutMs: z
    .number()
    .int()
    .min(INTERNAL_READ_PROXY_DB_MIN_TIMEOUT_MS)
    .max(INTERNAL_READ_PROXY_DB_MAX_TIMEOUT_MS)
    .optional(),
  maxRows: z.number().int().min(1).max(INTERNAL_READ_PROXY_DB_MAX_ROWS).optional(),
});
export type InternalReadProxyDbQueryRequest = z.infer<typeof InternalReadProxyDbQueryRequestSchema>;

export const InternalReadProxyDbExplainRequestSchema = z.strictObject({
  sql: z
    .string()
    .trim()
    .min(1)
    .max(INTERNAL_READ_PROXY_SQL_MAX_BYTES)
    .refine(
      value => new TextEncoder().encode(value).byteLength <= INTERNAL_READ_PROXY_SQL_MAX_BYTES
    ),
  params: z.array(SqlParamValueSchema).max(64).optional(),
  timeoutMs: z
    .number()
    .int()
    .min(INTERNAL_READ_PROXY_DB_MIN_TIMEOUT_MS)
    .max(INTERNAL_READ_PROXY_DB_MAX_TIMEOUT_MS)
    .optional(),
});
export type InternalReadProxyDbExplainRequest = z.infer<
  typeof InternalReadProxyDbExplainRequestSchema
>;

export const InternalReadProxyDbColumnSchema = z.strictObject({
  name: z.string(),
  dataTypeId: z.number().int(),
});

export const INTERNAL_READ_PROXY_DB_MAX_COLUMNS = 256;

/** Refusals every data-plane route can answer; status codes come from `serviceResultHttpStatus`. */
const QueryErrorResultBranches = [
  z.strictObject({ status: z.literal('invalid_request'), message: z.string().max(256) }),
  z.strictObject({ status: z.literal('unauthorized') }),
  z.strictObject({ status: z.literal('forbidden'), reason: z.string().max(128) }),
  z.strictObject({ status: z.literal('rate_limited'), retryAfterSeconds: RetryAfterSchema }),
  z.strictObject({
    status: z.literal('query_error'),
    code: z.string().max(64),
    message: z.string().max(256),
  }),
  z.strictObject({ status: z.literal('timeout') }),
  z.strictObject({ status: z.literal('response_too_large') }),
  z.strictObject({ status: z.literal('unavailable'), retryAfterSeconds: RetryAfterSchema }),
] as const;

export const InternalReadProxyDbQueryResultSchema = z
  .discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('ok'),
      columns: z.array(InternalReadProxyDbColumnSchema).max(INTERNAL_READ_PROXY_DB_MAX_COLUMNS),
      rows: z
        .array(z.array(z.unknown()).max(INTERNAL_READ_PROXY_DB_MAX_COLUMNS))
        .max(INTERNAL_READ_PROXY_DB_MAX_ROWS),
      rowCount: z.number().int().nonnegative().max(INTERNAL_READ_PROXY_DB_MAX_ROWS),
      truncated: z.boolean(),
      durationMs: z.number().int().nonnegative(),
    }),
    ...QueryErrorResultBranches,
  ])
  .superRefine((result, ctx) => {
    if (result.status === 'ok' && result.rowCount !== result.rows.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['rowCount'],
        message: 'rowCount must equal rows.length',
      });
    }
  });
export type InternalReadProxyDbQueryResult = z.infer<typeof InternalReadProxyDbQueryResultSchema>;

export const InternalReadProxyDbExplainResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    plan: z.unknown(),
    durationMs: z.number().int().nonnegative(),
  }),
  ...QueryErrorResultBranches,
]);
export type InternalReadProxyDbExplainResult = z.infer<
  typeof InternalReadProxyDbExplainResultSchema
>;

/**
 * Refusals of upstream-backed services (`axiom`, `sentry`, `r2`, `analytics-engine`, `posthog`): every DB
 * refusal plus `not_found` (the upstream object does not exist) and `not_configured` (the
 * Worker holds no read credential for the service).
 */
export const InternalReadProxyServiceErrorSchema = z.discriminatedUnion('status', [
  ...QueryErrorResultBranches,
  z.strictObject({ status: z.literal('not_found') }),
  z.strictObject({ status: z.literal('not_configured') }),
]);
export type InternalReadProxyServiceError = z.infer<typeof InternalReadProxyServiceErrorSchema>;

export function serviceResultHttpStatus(
  result: { status: 'ok' } | InternalReadProxyServiceError
): number {
  switch (result.status) {
    case 'ok':
      return 200;
    case 'invalid_request':
    case 'query_error':
      return 400;
    case 'unauthorized':
      return 401;
    case 'forbidden':
      return 403;
    case 'not_found':
      return 404;
    case 'timeout':
      return 408;
    case 'response_too_large':
      return 413;
    case 'rate_limited':
      return 429;
    case 'unavailable':
    case 'not_configured':
      return 503;
  }
}

export const INTERNAL_READ_PROXY_AUDIT_STREAM_PREFIX = 'internal-read-proxy:';
export const INTERNAL_READ_PROXY_AUDIT_SOURCE_PREFIX = 'kilo:internal-read-proxy:';
export const INTERNAL_READ_PROXY_AUDIT_EVENT_TYPE_PREFIX = 'ai.kilo.internal_read_proxy.';

export function internalReadProxyAuditSource(environment: StsEnvironment): string {
  return `${INTERNAL_READ_PROXY_AUDIT_SOURCE_PREFIX}${environment}`;
}

export const INTERNAL_READ_PROXY_AUDIT_EVENT_TYPES = [
  `${INTERNAL_READ_PROXY_AUDIT_EVENT_TYPE_PREFIX}token.issued`,
  `${INTERNAL_READ_PROXY_AUDIT_EVENT_TYPE_PREFIX}token.revoked`,
  `${INTERNAL_READ_PROXY_AUDIT_EVENT_TYPE_PREFIX}token.denied`,
  `${INTERNAL_READ_PROXY_AUDIT_EVENT_TYPE_PREFIX}subject.revoked`,
  `${INTERNAL_READ_PROXY_AUDIT_EVENT_TYPE_PREFIX}query.admitted`,
  `${INTERNAL_READ_PROXY_AUDIT_EVENT_TYPE_PREFIX}query.executed`,
  `${INTERNAL_READ_PROXY_AUDIT_EVENT_TYPE_PREFIX}query.denied`,
  `${INTERNAL_READ_PROXY_AUDIT_EVENT_TYPE_PREFIX}query.failed`,
] as const;
export type InternalReadProxyAuditEventType =
  (typeof INTERNAL_READ_PROXY_AUDIT_EVENT_TYPES)[number];

const INTERNAL_READ_PROXY_AUDIT_TYPES: Record<string, true> = Object.fromEntries(
  INTERNAL_READ_PROXY_AUDIT_EVENT_TYPES.map(type => [type, true] as const)
);

export const INTERNAL_READ_PROXY_QUERY_AUDIT_SHARDS = [0, 1, 2, 3] as const;
export type InternalReadProxyQueryAuditShard =
  (typeof INTERNAL_READ_PROXY_QUERY_AUDIT_SHARDS)[number];
export const INTERNAL_READ_PROXY_QUERY_AUDIT_SHARD_COUNT =
  INTERNAL_READ_PROXY_QUERY_AUDIT_SHARDS.length;

export const INTERNAL_READ_PROXY_AUDIT_STREAMS = {
  ledger: (environment: StsEnvironment, service: InternalReadProxyKnownService) =>
    `${INTERNAL_READ_PROXY_AUDIT_STREAM_PREFIX}${environment}:ledger:${service}`,
  query: (environment: StsEnvironment, shard: InternalReadProxyQueryAuditShard) =>
    `${INTERNAL_READ_PROXY_AUDIT_STREAM_PREFIX}${environment}:query:${shard}`,
} as const;

const LEDGER_STREAM_RE = new RegExp(`^ledger:(${INTERNAL_READ_PROXY_KNOWN_SERVICES.join('|')})$`);
const QUERY_AUDIT_STREAM_PREFIX = 'query:';
const QUERY_AUDIT_SHARD_NAMES: ReadonlySet<string> = new Set(
  INTERNAL_READ_PROXY_QUERY_AUDIT_SHARDS.map(String)
);

export function isValidInternalReadProxyStreamRest(rest: string): boolean {
  return (
    LEDGER_STREAM_RE.test(rest) ||
    (rest.startsWith(QUERY_AUDIT_STREAM_PREFIX) &&
      QUERY_AUDIT_SHARD_NAMES.has(rest.slice(QUERY_AUDIT_STREAM_PREFIX.length)))
  );
}

const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);

const TokenIssuedAttrsSchema = z
  .strictObject({
    service: InternalReadProxyKnownServiceSchema,
    tokenId: InternalReadProxyTokenIdSchema,
    ttlDays: InternalReadProxyTtlDaysSchema,
    permissionGeneration: InternalReadProxyGenerationSchema,
    expiresAt: z.iso.datetime(),
    allowedBuckets: InternalReadProxyR2AllowedBucketsSchema.optional(),
    /**
     * Flat `<bucket>:<prefix>` specs for v2 prefix-scoped R2 grants (`AuditEvent` string[]
     * attributes cap each entry at 256 chars; the entry count is capped well below
     * `AuditEventSchema`'s 256 so a worst-case event stays under the audit outbox's
     * 50,000-byte synchronous limit).
     */
    allowedGrantSpecs: z
      .array(z.string().min(1).max(256))
      .min(1)
      .max(MAX_INTERNAL_READ_PROXY_R2_GRANT_SPECS)
      // Char caps miss multibyte UTF-8 and JSON escaping; bound the serialized bytes
      // so every valid event also clears the outbox's 50,000-byte synchronous limit.
      .refine(
        specs =>
          internalReadProxyR2GrantSpecsJsonBytes(specs) <=
          MAX_INTERNAL_READ_PROXY_R2_GRANT_SPECS_JSON_BYTES,
        `serialized grant specs must be at most ${MAX_INTERNAL_READ_PROXY_R2_GRANT_SPECS_JSON_BYTES} UTF-8 JSON bytes`
      )
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (value.service !== 'r2') {
      if (value.allowedBuckets !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['allowedBuckets'],
          message: 'allowedBuckets is only valid for R2 tokens',
        });
      }
      if (value.allowedGrantSpecs !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['allowedGrantSpecs'],
          message: 'allowedGrantSpecs is only valid for R2 tokens',
        });
      }
      return;
    }
    if (value.allowedBuckets === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['allowedBuckets'],
        message: 'Select at least one R2 bucket',
      });
      return;
    }
    if (value.allowedGrantSpecs !== undefined) {
      const allowedBuckets = new Set<string>(value.allowedBuckets);
      const specBuckets = new Set<string>();
      value.allowedGrantSpecs.forEach((spec, index) => {
        const separator = spec.indexOf(':');
        const bucket = separator === -1 ? spec : spec.slice(0, separator);
        specBuckets.add(bucket);
        const prefix = separator === -1 ? undefined : spec.slice(separator + 1);
        if (
          prefix === undefined ||
          !InternalReadProxyR2BucketSchema.safeParse(bucket).success ||
          !allowedBuckets.has(bucket) ||
          !InternalReadProxyR2PrefixSchema.safeParse(prefix).success
        ) {
          ctx.addIssue({
            code: 'custom',
            path: ['allowedGrantSpecs', index],
            message: 'allowedGrantSpecs entries must be `<allowedBucket>:<prefix>` specs',
          });
        }
      });
      // Exact bucket-set equality: specs are already checked as a subset above, so
      // every allowed bucket must also be named by at least one spec — an audit
      // event must never omit a bucket the token was allowed to read.
      if (
        specBuckets.size !== allowedBuckets.size ||
        [...allowedBuckets].some(bucket => !specBuckets.has(bucket))
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['allowedGrantSpecs'],
          message: 'allowedGrantSpecs must name exactly the allowedBuckets',
        });
      }
    }
  });

const TokenRevokedAttrsSchema = z.strictObject({
  service: InternalReadProxyKnownServiceSchema,
  tokenId: InternalReadProxyTokenIdSchema.optional(),
  revokedCount: z.number().int().nonnegative().optional(),
  reason: z.enum(['caller', 'caller_all']),
});

const TokenDeniedAttrsSchema = z.strictObject({
  service: InternalReadProxyKnownServiceSchema,
  reason: z.string().min(1).max(128),
});

const SubjectRevokedAttrsSchema = z.strictObject({
  service: InternalReadProxyKnownServiceSchema,
  subject: z.string().min(1).max(256),
  operationId: z.uuid(),
  maxGeneration: InternalReadProxyGenerationSchema,
  revokedCount: z.number().int().nonnegative(),
  reason: InternalReadProxyRevocationReasonSchema,
});

const DbOperationSchema = z.enum(INTERNAL_READ_PROXY_OPERATIONS.db);

/** Bounded machine error code recorded on `query.failed` audit events (SQLSTATE or identifier). */
export const INTERNAL_READ_PROXY_AUDIT_ERROR_CODE_PATTERN =
  /^(?:[A-Za-z][A-Za-z0-9_]{0,63}|[0-9A-Z]{5})$/;
export const InternalReadProxyAuditErrorCodeSchema = z
  .string()
  .regex(INTERNAL_READ_PROXY_AUDIT_ERROR_CODE_PATTERN);

/** Upstream object a query targeted (dataset, bucket, issue, ...); never a credential or URL. */
export const InternalReadProxyAuditTargetSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z0-9._-]{1,128}$/);

const DbRequestAttrsShape = {
  tokenId: InternalReadProxyTokenIdSchema,
  attemptId: z.uuid().optional(),
  sqlSha256: Sha256HexSchema,
  sqlLength: z.number().int().nonnegative(),
  sqlPreview: z.string().max(INTERNAL_READ_PROXY_SQL_PREVIEW_MAX_CHARS),
};

const UpstreamRequestAttrsShape = {
  tokenId: InternalReadProxyTokenIdSchema,
  attemptId: z.uuid().optional(),
  requestSha256: Sha256HexSchema,
  requestLength: z.number().int().nonnegative(),
  requestPreview: z.string().max(INTERNAL_READ_PROXY_REQUEST_PREVIEW_MAX_CHARS),
  target: InternalReadProxyAuditTargetSchema.optional(),
};

const UpstreamResultAttrsShape = {
  rowCount: z.number().int().nonnegative().max(INTERNAL_READ_PROXY_MAX_RESULT_ROWS).optional(),
  truncated: z.boolean().optional(),
  bytesOut: z.number().int().nonnegative(),
};

/**
 * One branch per upstream service, each pinning `operation` to that service's own list, so an
 * event can never pair one service with another's operation (for example `axiom` + `query`).
 */
function upstreamServiceBranches<Shape extends z.ZodRawShape>(shape: Shape) {
  return [
    z.strictObject({
      ...shape,
      service: z.literal('axiom'),
      operation: z.enum(INTERNAL_READ_PROXY_OPERATIONS.axiom),
    }),
    z.strictObject({
      ...shape,
      service: z.literal('sentry'),
      operation: z.enum(INTERNAL_READ_PROXY_OPERATIONS.sentry),
    }),
    z.strictObject({
      ...shape,
      service: z.literal('r2'),
      operation: z.enum(INTERNAL_READ_PROXY_OPERATIONS.r2),
    }),
    z.strictObject({
      ...shape,
      service: z.literal('analytics-engine'),
      operation: z.enum(INTERNAL_READ_PROXY_OPERATIONS['analytics-engine']),
    }),
    z.strictObject({
      ...shape,
      service: z.literal('billing'),
      operation: z.enum(INTERNAL_READ_PROXY_OPERATIONS.billing),
    }),
    z.strictObject({
      ...shape,
      service: z.literal('posthog'),
      operation: z.enum(INTERNAL_READ_PROXY_OPERATIONS.posthog),
    }),
    z.strictObject({
      ...shape,
      service: z.literal('pylon'),
      operation: z.enum(INTERNAL_READ_PROXY_OPERATIONS.pylon),
    }),
    z.strictObject({
      ...shape,
      service: z.literal('perf-profile'),
      operation: z.enum(INTERNAL_READ_PROXY_OPERATIONS['perf-profile']),
    }),
  ] as const;
}

const QueryAdmittedAttrsSchema = z.discriminatedUnion('service', [
  z.strictObject({
    service: z.literal('db'),
    ...DbRequestAttrsShape,
    operation: DbOperationSchema,
  }),
  ...upstreamServiceBranches(UpstreamRequestAttrsShape),
]);

const QueryExecutedAttrsSchema = z.discriminatedUnion('service', [
  z.strictObject({
    service: z.literal('db'),
    ...DbRequestAttrsShape,
    operation: DbOperationSchema.optional(),
    resultStatus: z.string().min(1).max(64).optional(),
    durationMs: z.number().int().nonnegative(),
    rowCount: z.number().int().nonnegative().max(INTERNAL_READ_PROXY_DB_MAX_ROWS).optional(),
    truncated: z.boolean().optional(),
    bytesOut: z.number().int().nonnegative(),
  }),
  ...upstreamServiceBranches({
    ...UpstreamRequestAttrsShape,
    ...UpstreamResultAttrsShape,
    resultStatus: z.string().min(1).max(64),
    durationMs: z.number().int().nonnegative(),
  }),
]);

const QueryDeniedAttrsSchema = z.discriminatedUnion('service', [
  z.strictObject({
    service: z.literal('db'),
    tokenId: InternalReadProxyTokenIdSchema,
    attemptId: z.uuid().optional(),
    operation: DbOperationSchema,
    reason: z.string().min(1).max(128),
  }),
  ...upstreamServiceBranches({
    tokenId: InternalReadProxyTokenIdSchema,
    attemptId: z.uuid().optional(),
    target: InternalReadProxyAuditTargetSchema.optional(),
    reason: z.string().min(1).max(128),
  }),
]);

const QueryFailedAttrsSchema = z.discriminatedUnion('service', [
  z.strictObject({
    service: z.literal('db'),
    ...DbRequestAttrsShape,
    operation: DbOperationSchema,
    resultStatus: z.string().min(1).max(64),
    bytesOut: z.number().int().nonnegative(),
    errorCode: InternalReadProxyAuditErrorCodeSchema.optional(),
  }),
  ...upstreamServiceBranches({
    ...UpstreamRequestAttrsShape,
    ...UpstreamResultAttrsShape,
    resultStatus: z.string().min(1).max(64),
    errorCode: InternalReadProxyAuditErrorCodeSchema.optional(),
  }),
]);

const AUDIT_ATTRS_BY_TYPE: Readonly<Record<InternalReadProxyAuditEventType, z.ZodType>> = {
  'ai.kilo.internal_read_proxy.token.issued': TokenIssuedAttrsSchema,
  'ai.kilo.internal_read_proxy.token.revoked': TokenRevokedAttrsSchema,
  'ai.kilo.internal_read_proxy.token.denied': TokenDeniedAttrsSchema,
  'ai.kilo.internal_read_proxy.subject.revoked': SubjectRevokedAttrsSchema,
  'ai.kilo.internal_read_proxy.query.admitted': QueryAdmittedAttrsSchema,
  'ai.kilo.internal_read_proxy.query.executed': QueryExecutedAttrsSchema,
  'ai.kilo.internal_read_proxy.query.denied': QueryDeniedAttrsSchema,
  'ai.kilo.internal_read_proxy.query.failed': QueryFailedAttrsSchema,
};

/**
 * Strict per-event allowlist validator run by `services/audit-relay` before archiving a batch from
 * `kilo-audit-internal-read-proxy*`. Rejects unknown event types, any `outcomeDetail`, any
 * undeclared attribute key, missing/invalid `service`, and any string attribute containing raw
 * token prefixes, upstream credentials (Axiom, Sentry, OpenAI-style, GitHub, JWTs, HTTP
 * `Bearer`/`Basic` credentials, Sentry DSNs), or Postgres connection URLs. The patterns live in
 * `internal-read-proxy-r2-buckets.ts` (see `containsForbiddenSecretValue` there) so the mint
 * schemas can refuse the same values at the boundary without a circular import.
 */
export function isInternalReadProxyAuditEvent(event: AuditEvent): boolean {
  if (!Object.hasOwn(INTERNAL_READ_PROXY_AUDIT_TYPES, event.type)) return false;
  if (event.data.outcomeDetail !== undefined) return false;
  if (containsForbiddenSecretValue(event.data.actor.id)) return false;
  if (containsForbiddenSecretValue(event.data.actor.kind)) return false;
  const schema = AUDIT_ATTRS_BY_TYPE[event.type as InternalReadProxyAuditEventType];
  if (!schema.safeParse(event.data.attributes).success) return false;
  for (const value of Object.values(event.data.attributes)) {
    if (containsForbiddenSecretValue(value)) return false;
  }
  return true;
}
