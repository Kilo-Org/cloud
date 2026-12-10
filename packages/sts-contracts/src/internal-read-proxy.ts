import { z } from 'zod';
import type { AuditEvent } from './audit';

/**
 * Shared contracts for `services/internal-read-proxy`: a standalone Cloudflare Worker that issues
 * short-lived, per-service read-only tokens to eligible Kilo admins and proxies read-only queries
 * (starting with `db` over a caching-disabled Hyperdrive read-replica binding, extensible to
 * `axiom`, `posthog`, `datalake`).
 */

export const INTERNAL_READ_PROXY_AUDIENCE = 'internal-read-proxy' as const;

export const STS_INTERNAL_READ_PROXY_TOKENS_MANAGE = {
  audience: INTERNAL_READ_PROXY_AUDIENCE,
  scope: 'internal-read-proxy:tokens.manage',
} as const;

export const STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE = {
  audience: INTERNAL_READ_PROXY_AUDIENCE,
  scope: 'internal-read-proxy:subjects.revoke',
} as const;

export const STS_WEB_INTERNAL_READ_PROXY_ELIGIBILITY_READ = {
  audience: 'web',
  scope: 'web:internal-read-proxy.eligibility.read',
} as const;

export const INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE = 'internal-read-proxy:staff.manage' as const;

export const INTERNAL_READ_PROXY_SERVICES = ['db'] as const;
export type InternalReadProxyService = (typeof INTERNAL_READ_PROXY_SERVICES)[number];
export const InternalReadProxyServiceSchema = z.enum(INTERNAL_READ_PROXY_SERVICES);

export const INTERNAL_READ_PROXY_TTL_DAYS = [1, 7, 30] as const;
export type InternalReadProxyTtlDays = (typeof INTERNAL_READ_PROXY_TTL_DAYS)[number];
export const INTERNAL_READ_PROXY_DEFAULT_TTL_DAYS: InternalReadProxyTtlDays = 7;
export const INTERNAL_READ_PROXY_MAX_TTL_DAYS: InternalReadProxyTtlDays = 30;
export const InternalReadProxyTtlDaysSchema = z.union([z.literal(1), z.literal(7), z.literal(30)]);

export const INTERNAL_READ_PROXY_MAX_ACTIVE_PER_SERVICE = 2;
export const INTERNAL_READ_PROXY_RATE_LIMIT_PER_MINUTE = 60;
export const INTERNAL_READ_PROXY_DB_MIN_TIMEOUT_MS = 1_000;
export const INTERNAL_READ_PROXY_DB_DEFAULT_TIMEOUT_MS = 15_000;
export const INTERNAL_READ_PROXY_DB_MAX_TIMEOUT_MS = 30_000;
export const INTERNAL_READ_PROXY_DB_LOCK_TIMEOUT_MS = 5_000;
export const INTERNAL_READ_PROXY_DB_MAX_ROWS = 1_000;
export const INTERNAL_READ_PROXY_DB_MAX_RESPONSE_BYTES = 2_000_000;
export const INTERNAL_READ_PROXY_MAX_REQUEST_BODY_BYTES = 64 * 1024;
export const INTERNAL_READ_PROXY_SQL_MAX_BYTES = 32 * 1024;
export const INTERNAL_READ_PROXY_SQL_PREVIEW_MAX_CHARS = 512;

export const INTERNAL_READ_PROXY_TOKEN_PREFIX = 'kilo_irp_';
/** `kilo_irp_<service>_<43 base64url chars from 32 random bytes>`. */
export const INTERNAL_READ_PROXY_TOKEN_PATTERN = /^kilo_irp_(db)_[A-Za-z0-9_-]{43}$/;

export const INTERNAL_READ_PROXY_PATHS = {
  tokensMint: '/v1/internal/tokens/mint',
  tokensList: '/v1/internal/tokens/list',
  tokensRevoke: '/v1/internal/tokens/revoke',
  tokensRevokeAll: '/v1/internal/tokens/revoke-all',
  subjectsRevoke: '/v1/internal/revoke-subject',
  dbQuery: '/v1/db/query',
  dbExplain: '/v1/db/explain',
} as const;

export const WEB_INTERNAL_READ_PROXY_ELIGIBILITY_PATH = '/api/internal/read-access/eligibility';

const TokenNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  // eslint-disable-next-line no-control-regex -- reject control characters in token names
  .regex(/^[^\u0000-\u001f\u007f]+$/, 'no control characters');

export const InternalReadProxyTokenIdSchema = z.uuid();
export const InternalReadProxyGenerationSchema = z.number().int().nonnegative();

export const InternalReadProxyMintRequestSchema = z.strictObject({
  service: InternalReadProxyServiceSchema,
  name: TokenNameSchema,
  ttlDays: InternalReadProxyTtlDaysSchema.default(INTERNAL_READ_PROXY_DEFAULT_TTL_DAYS),
  permissionGeneration: InternalReadProxyGenerationSchema,
});
export type InternalReadProxyMintRequest = z.infer<typeof InternalReadProxyMintRequestSchema>;

export const InternalReadProxyListRequestSchema = z.strictObject({
  service: InternalReadProxyServiceSchema.optional(),
});
export type InternalReadProxyListRequest = z.infer<typeof InternalReadProxyListRequestSchema>;

export const InternalReadProxyRevokeRequestSchema = z.strictObject({
  tokenId: InternalReadProxyTokenIdSchema,
});
export type InternalReadProxyRevokeRequest = z.infer<typeof InternalReadProxyRevokeRequestSchema>;

export const InternalReadProxyRevokeAllRequestSchema = z.strictObject({
  service: InternalReadProxyServiceSchema.optional(),
});
export type InternalReadProxyRevokeAllRequest = z.infer<
  typeof InternalReadProxyRevokeAllRequestSchema
>;

export const InternalReadProxyRevokeSubjectRequestSchema = z.strictObject({
  operationId: z.uuid(),
  subject: z.string().min(1).max(256),
  maxGeneration: InternalReadProxyGenerationSchema,
  reason: z.enum(['admin_demoted', 'permission_revoked', 'account_deleted', 'account_blocked']),
});
export type InternalReadProxyRevokeSubjectRequest = z.infer<
  typeof InternalReadProxyRevokeSubjectRequestSchema
>;

export const InternalReadProxyTokenSummarySchema = z.strictObject({
  tokenId: InternalReadProxyTokenIdSchema,
  service: InternalReadProxyServiceSchema,
  name: TokenNameSchema,
  lastFour: z.string().length(4),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
});
export type InternalReadProxyTokenSummary = z.infer<typeof InternalReadProxyTokenSummarySchema>;

const RetryAfterSchema = z.number().int().positive().max(3600);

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
export type InternalReadProxyEligibilityRequest = z.infer<
  typeof InternalReadProxyEligibilityRequestSchema
>;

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
  sql: z.string().trim().min(1).max(INTERNAL_READ_PROXY_SQL_MAX_BYTES),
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
  sql: z.string().trim().min(1).max(INTERNAL_READ_PROXY_SQL_MAX_BYTES),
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
]);
export type InternalReadProxyDbExplainResult = z.infer<
  typeof InternalReadProxyDbExplainResultSchema
>;
export const INTERNAL_READ_PROXY_AUDIT_EVENT_TYPES = [
  'ai.kilo.internal_read_proxy.token.issued',
  'ai.kilo.internal_read_proxy.token.revoked',
  'ai.kilo.internal_read_proxy.token.denied',
  'ai.kilo.internal_read_proxy.subject.revoked',
  'ai.kilo.internal_read_proxy.query.admitted',
  'ai.kilo.internal_read_proxy.query.executed',
  'ai.kilo.internal_read_proxy.query.denied',
  'ai.kilo.internal_read_proxy.query.failed',
] as const;
export type InternalReadProxyAuditEventType =
  (typeof INTERNAL_READ_PROXY_AUDIT_EVENT_TYPES)[number];

const INTERNAL_READ_PROXY_AUDIT_TYPES: Record<string, true> = Object.fromEntries(
  INTERNAL_READ_PROXY_AUDIT_EVENT_TYPES.map(type => [type, true] as const)
);

export const INTERNAL_READ_PROXY_AUDIT_STREAMS = {
  ledger: (environment: 'production' | 'development', service: InternalReadProxyService) =>
    `internal-read-proxy:${environment}:ledger:${service}`,
  query: (environment: 'production' | 'development', shard: 0 | 1 | 2 | 3) =>
    `internal-read-proxy:${environment}:query:${shard}`,
} as const;

const LEDGER_STREAM_RE = /^ledger:(db)$/;
const QUERY_STREAM_RE = /^query:[0-3]$/;

export function isValidInternalReadProxyStreamRest(rest: string): boolean {
  return LEDGER_STREAM_RE.test(rest) || QUERY_STREAM_RE.test(rest);
}

/**
 * Strict per-event allowlist validator run by `services/audit-relay` before archiving a batch from
 * `kilo-audit-internal-read-proxy*`. Rejects unknown event types, any `outcomeDetail`, any
 * undeclared attribute key, missing/invalid `service`, and any string attribute containing raw
 * token prefixes or Postgres connection URLs.
 */
const SAFE_ATTR_VALUE_FORBIDDEN = /kilo_irp_|postgresql:\/\/|postgres:\/\//i;

const TokenIssuedAttrsSchema = z.strictObject({
  service: InternalReadProxyServiceSchema,
  tokenId: InternalReadProxyTokenIdSchema,
  ttlDays: InternalReadProxyTtlDaysSchema,
  permissionGeneration: InternalReadProxyGenerationSchema,
  expiresAt: z.iso.datetime(),
});

const TokenRevokedAttrsSchema = z.strictObject({
  service: InternalReadProxyServiceSchema,
  tokenId: InternalReadProxyTokenIdSchema.optional(),
  revokedCount: z.number().int().nonnegative().optional(),
  reason: z.enum(['caller', 'caller_all']),
});

const TokenDeniedAttrsSchema = z.strictObject({
  service: InternalReadProxyServiceSchema,
  reason: z.string().min(1).max(128),
});

const SubjectRevokedAttrsSchema = z.strictObject({
  service: InternalReadProxyServiceSchema,
  subject: z.string().min(1).max(256),
  operationId: z.uuid(),
  maxGeneration: InternalReadProxyGenerationSchema,
  revokedCount: z.number().int().nonnegative(),
  reason: z.enum(['admin_demoted', 'permission_revoked', 'account_deleted', 'account_blocked']),
});

const QueryAdmittedAttrsSchema = z.strictObject({
  service: InternalReadProxyServiceSchema,
  tokenId: InternalReadProxyTokenIdSchema,
  operation: z.enum(['query', 'explain']),
  sqlSha256: z.string().regex(/^[0-9a-f]{64}$/),
  sqlLength: z.number().int().nonnegative(),
  sqlPreview: z.string().max(INTERNAL_READ_PROXY_SQL_PREVIEW_MAX_CHARS),
});

const QueryExecutedAttrsSchema = z.strictObject({
  service: InternalReadProxyServiceSchema,
  tokenId: InternalReadProxyTokenIdSchema,
  operation: z.enum(['query', 'explain']).optional(),
  sqlSha256: z.string().regex(/^[0-9a-f]{64}$/),
  sqlLength: z.number().int().nonnegative(),
  sqlPreview: z.string().max(INTERNAL_READ_PROXY_SQL_PREVIEW_MAX_CHARS),
  resultStatus: z.string().min(1).max(64).optional(),
  durationMs: z.number().int().nonnegative(),
  rowCount: z.number().int().nonnegative().max(INTERNAL_READ_PROXY_DB_MAX_ROWS).optional(),
  truncated: z.boolean().optional(),
  bytesOut: z.number().int().nonnegative(),
});

const QueryDeniedAttrsSchema = z.strictObject({
  service: InternalReadProxyServiceSchema,
  tokenId: InternalReadProxyTokenIdSchema,
  operation: z.enum(['query', 'explain']),
  reason: z.string().min(1).max(128),
});

const QueryFailedAttrsSchema = z.strictObject({
  service: InternalReadProxyServiceSchema,
  tokenId: InternalReadProxyTokenIdSchema,
  operation: z.enum(['query', 'explain']),
  sqlSha256: z.string().regex(/^[0-9a-f]{64}$/),
  sqlLength: z.number().int().nonnegative(),
  sqlPreview: z.string().max(INTERNAL_READ_PROXY_SQL_PREVIEW_MAX_CHARS),
  resultStatus: z.string().min(1).max(64),
  bytesOut: z.number().int().nonnegative(),
});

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

function containsForbiddenSecretValue(value: unknown): boolean {
  if (typeof value === 'string') return SAFE_ATTR_VALUE_FORBIDDEN.test(value);
  if (Array.isArray(value)) return value.some(containsForbiddenSecretValue);
  return false;
}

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
