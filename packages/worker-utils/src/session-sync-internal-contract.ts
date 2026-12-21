import { SESSION_TITLE_MAX_CHARS } from '@kilocode/session-ingest-contracts';
import { z } from 'zod';

/**
 * The one wire contract between a Worker and Session Sync's `/internal/*` routes. The service
 * validates requests with these schemas and every sender builds them from the same types, so the
 * hosted lifecycle and the per-user summary index have a single owner.
 *
 * The service re-validates principals and session IDs with its own stricter protocol schemas; these
 * shapes describe the wire, not the authorization decision.
 */

export const SESSION_SYNC_INTERNAL_PREFIX = '/internal';
/**
 * Hosted lifecycle and summary calls are bounded service-to-service requests. The bound covers a
 * valid 200-ID summary request whose IDs are maximum-length multibyte strings.
 */
export const SESSION_SYNC_INTERNAL_BODY_BYTES = 1024 * 1024;
export const SESSION_SYNC_SUMMARY_IDS_MAX = 200;
export const SESSION_SYNC_LIST_DEFAULT_LIMIT = 50;
export const SESSION_SYNC_LIST_MAX_LIMIT = 200;

const idSchema = z.string().min(1).max(256);
const sessionIdSchema = z.string().min(3).max(256).startsWith('ses');
/** Whether a value can name a stored Session Sync session; an id outside this space has none. */
export function isSessionSyncSessionID(value: string): boolean {
  return sessionIdSchema.safeParse(value).success;
}
const statusValueSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9_-]*$/);

export const sessionSyncTenantSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('user'), id: idSchema }),
  z.strictObject({ type: z.literal('organization'), id: z.uuid() }),
]);
export type SessionSyncTenant = z.infer<typeof sessionSyncTenantSchema>;

export const sessionSyncPrincipalSchema = z
  .strictObject({ userID: idSchema, tenant: sessionSyncTenantSchema })
  .refine(value => value.tenant.type === 'organization' || value.tenant.id === value.userID, {
    message: 'A personal tenant must match its user',
  });
export type SessionSyncPrincipal = z.infer<typeof sessionSyncPrincipalSchema>;

export const sessionSyncRetentionPolicySchema = z.enum(['idle_90d', 'hosted_explicit']);
export type SessionSyncRetentionPolicy = z.infer<typeof sessionSyncRetentionPolicySchema>;

/** JSON object a refusal carries: the service's `errorBody` shape. */
export const sessionSyncErrorBodySchema = z.object({
  error: z
    .object({
      code: z.string(),
      message: z.string(),
      details: z.record(z.string(), z.string().or(z.number())).optional(),
    })
    .loose(),
});
export type SessionSyncErrorBody = z.infer<typeof sessionSyncErrorBodySchema>;

/* ------------------------------------------------------------------ hosted lifecycle routes */

export const hostedPrecreateRequestSchema = z.strictObject({
  version: z.literal(1),
  principal: sessionSyncPrincipalSchema,
  /** The first runtime allocation; omitted, the session waits for an `advance-lease`. */
  allocationID: idSchema.optional(),
  cloudAgentSessionId: idSchema.optional(),
  createdOnPlatform: z.string().min(1).max(64).optional(),
  title: z.string().max(SESSION_TITLE_MAX_CHARS).optional(),
  /** A hosted session never uses the local idle policy. */
  retentionPolicy: z.literal('hosted_explicit').optional(),
  /**
   * The explicit opt-in upgrade of an existing matching local Cloud Agent row. Omitted or false, an
   * existing idle session is a conflict.
   */
  adoptExisting: z.boolean().optional(),
  /** The last observed activity of an adopted row; the later of this and the stored value wins. */
  lastActivityAt: z.number().int().nonnegative().optional(),
});
export type HostedPrecreateRequest = z.infer<typeof hostedPrecreateRequestSchema>;

export const hostedLeaseAdvanceRequestSchema = z.strictObject({
  version: z.literal(1),
  principal: sessionSyncPrincipalSchema,
  expectedEpoch: z.number().int().min(0),
  /** A persisted transition identifier, so a lost reply replays idempotently. */
  transitionId: z.uuid(),
  nextAllocationID: idSchema,
});
export type HostedLeaseAdvanceRequest = z.infer<typeof hostedLeaseAdvanceRequestSchema>;

export const hostedMetadataRequestSchema = z
  .strictObject({
    version: z.literal(1),
    principal: sessionSyncPrincipalSchema,
    /** A user rename; `null` or `''` clears it and the CLI title applies again. */
    title: z.string().max(SESSION_TITLE_MAX_CHARS).nullable().optional(),
    /**
     * A generated title applied atomically only when the session has no real effective title yet
     * (missing, blank, or creation placeholder). Never overwrites a user rename or real title.
     */
    generatedTitle: z.string().min(1).max(SESSION_TITLE_MAX_CHARS).optional(),
    /** Hosted execution status; `null` clears it. */
    status: statusValueSchema.nullable().optional(),
    /** Marks activity at this instant; the object coalesces the summary write. */
    activityAt: z.number().int().nonnegative().optional(),
  })
  .refine(value => !(value.title !== undefined && value.generatedTitle !== undefined), {
    message: 'title and generatedTitle cannot both be set',
  });
export type HostedMetadataRequest = z.infer<typeof hostedMetadataRequestSchema>;

/**
 * Why the broker deletes a hosted session. `live` (the default) requires a live organization
 * membership. `authorized_journal` serves a deletion that was authorized earlier, for example a
 * worktree-deletion journal entry or an organization-member-removal cleanup: the membership may
 * have ended since then, so the session object proves the exact binding instead.
 */
export const hostedDeleteCleanupSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('live') }),
  z.strictObject({
    mode: z.literal('authorized_journal'),
    cloudAgentSessionId: z.string().min(1).max(256),
  }),
]);
export type HostedDeleteCleanup = z.infer<typeof hostedDeleteCleanupSchema>;

export const hostedDeleteRequestSchema = z.strictObject({
  version: z.literal(1),
  principal: sessionSyncPrincipalSchema,
  cleanup: hostedDeleteCleanupSchema.optional(),
});
export type HostedDeleteRequest = z.infer<typeof hostedDeleteRequestSchema>;

export const hostedSessionBindingSchema = z.strictObject({
  sessionID: sessionIdSchema,
  tenant: sessionSyncTenantSchema,
  creatorID: idSchema,
  producerEpoch: z.number().int().min(0),
  hostedAllocationID: z.string().nullable(),
  sourceID: z.string().nullable(),
  retentionPolicy: sessionSyncRetentionPolicySchema,
  cloudAgentSessionId: z.string().nullable(),
  createdOnPlatform: z.string().nullable(),
  title: z.string().nullable(),
  deleted: z.boolean(),
  deletedAt: z.number().int().nullable(),
});
export type HostedSessionBinding = z.infer<typeof hostedSessionBindingSchema>;

export const hostedPrecreateResponseSchema = z.strictObject({
  created: z.boolean(),
  /** True only when an existing matching local row was upgraded in place. */
  adopted: z.boolean(),
  session: hostedSessionBindingSchema,
});
export type HostedPrecreateResponse = z.infer<typeof hostedPrecreateResponseSchema>;

export const hostedLeaseAdvanceResponseSchema = z.strictObject({
  producerEpoch: z.number().int().min(0),
  allocationID: z.string(),
});
export type HostedLeaseAdvanceResponse = z.infer<typeof hostedLeaseAdvanceResponseSchema>;

export const hostedSessionResponseSchema = z.strictObject({
  session: hostedSessionBindingSchema,
});
export type HostedSessionResponse = z.infer<typeof hostedSessionResponseSchema>;

/* --------------------------------------------------------------- per-user summary index routes */

export const sessionSummarySchema = z.strictObject({
  sessionID: sessionIdSchema,
  tenant: sessionSyncTenantSchema,
  title: z.string().nullable(),
  status: z.string().nullable(),
  statusUpdatedAt: z.number().int().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  lastActivityAt: z.number().int(),
  cloudAgentSessionId: z.string().nullable(),
  createdOnPlatform: z.string().nullable(),
});
export type SessionSummary = z.infer<typeof sessionSummarySchema>;

export const sessionSummariesRequestSchema = z.strictObject({
  version: z.literal(1),
  tenant: sessionSyncTenantSchema,
  sessionIds: z.array(sessionIdSchema).min(1).max(SESSION_SYNC_SUMMARY_IDS_MAX),
});
export type SessionSummariesRequest = z.infer<typeof sessionSummariesRequestSchema>;

export const sessionSummariesResponseSchema = z.strictObject({
  summaries: z.array(sessionSummarySchema),
});
export type SessionSummariesResponse = z.infer<typeof sessionSummariesResponseSchema>;

export const sessionListRequestSchema = z.strictObject({
  version: z.literal(1),
  tenant: sessionSyncTenantSchema,
  /** Rows with activity at or after this instant; an active/recent filter. */
  activeOrRecentSince: z.number().int().nonnegative().optional(),
  /** Case-insensitive substring of the effective title. */
  search: z.string().min(1).max(256).optional(),
  createdOnPlatform: z.string().min(1).max(64).optional(),
  cloudAgentOnly: z.boolean().optional(),
  cursor: z.string().min(1).max(4096).optional(),
  limit: z.number().int().min(1).max(SESSION_SYNC_LIST_MAX_LIMIT).optional(),
});
export type SessionListRequest = z.infer<typeof sessionListRequestSchema>;

export const sessionListResponseSchema = z.strictObject({
  summaries: z.array(sessionSummarySchema),
  nextCursor: z.string().nullable(),
});
export type SessionListResponse = z.infer<typeof sessionListResponseSchema>;

export const sessionLookupRequestSchema = z
  .strictObject({
    version: z.literal(1),
    sessionID: sessionIdSchema.optional(),
    cloudAgentSessionId: idSchema.optional(),
  })
  .refine(value => value.sessionID !== undefined || value.cloudAgentSessionId !== undefined, {
    message: 'One of sessionID or cloudAgentSessionId is required',
  });
export type SessionLookupRequest = z.infer<typeof sessionLookupRequestSchema>;

/** A lookup with no match is JSON `null`, not an error. */
export const sessionLookupResponseSchema = sessionSummarySchema.nullable();
export type SessionLookupResponse = z.infer<typeof sessionLookupResponseSchema>;

/* ------------------------------------------------------------------------------- route paths */

export const sessionSyncInternalRoutes = {
  precreate: (sessionID: string) =>
    `${SESSION_SYNC_INTERNAL_PREFIX}/sessions/${encodeURIComponent(sessionID)}/precreate`,
  advanceLease: (sessionID: string) =>
    `${SESSION_SYNC_INTERNAL_PREFIX}/sessions/${encodeURIComponent(sessionID)}/advance-lease`,
  metadata: (sessionID: string) =>
    `${SESSION_SYNC_INTERNAL_PREFIX}/sessions/${encodeURIComponent(sessionID)}/metadata`,
  delete: (sessionID: string) =>
    `${SESSION_SYNC_INTERNAL_PREFIX}/sessions/${encodeURIComponent(sessionID)}`,
  summaries: (userID: string) =>
    `${SESSION_SYNC_INTERNAL_PREFIX}/users/${encodeURIComponent(userID)}/sessions/summaries`,
  list: (userID: string) =>
    `${SESSION_SYNC_INTERNAL_PREFIX}/users/${encodeURIComponent(userID)}/sessions/list`,
  lookup: (userID: string) =>
    `${SESSION_SYNC_INTERNAL_PREFIX}/users/${encodeURIComponent(userID)}/sessions/lookup`,
} as const;
