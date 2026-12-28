import { sessionStatusValueSchema } from '@kilocode/session-ingest-contracts';
import type { SessionSummary } from '@kilocode/worker-utils/session-sync-internal-contract';
import { z } from 'zod';

import type { createdSessions } from '../../db/tenant-sqlite-schema';
import { LIMITS, principalSchema, sessionIDSchema, sessionTitleSchema } from '../../protocol';

/** The summary columns one session object writes; every value comes from the session row. */
export const sessionSummaryFieldsSchema = z.strictObject({
  title: sessionTitleSchema.nullable(),
  status: sessionStatusValueSchema.nullable(),
  statusUpdatedAt: z.number().int().nullable(),
  updatedAt: z.number().int().nonnegative(),
  lastActivityAt: z.number().int().nonnegative(),
  cloudAgentSessionId: z.string().max(LIMITS.idChars).nullable(),
  createdOnPlatform: z.string().max(64).nullable(),
});
export type SessionSummaryFields = z.infer<typeof sessionSummaryFieldsSchema>;
/** The initial summary of a session created at `now`, with optional producer-supplied overrides. */
export function initialSummaryFields(
  now: number,
  overrides: Partial<SessionSummaryFields> = {}
): SessionSummaryFields {
  return {
    title: null,
    status: null,
    statusUpdatedAt: null,
    updatedAt: now,
    lastActivityAt: now,
    cloudAgentSessionId: null,
    createdOnPlatform: null,
    ...overrides,
  };
}

export const trackInputSchema = z.strictObject({
  principal: principalSchema,
  sessionID: sessionIDSchema,
  summary: sessionSummaryFieldsSchema.optional(),
});

export const summaryUpsertInputSchema = z.strictObject({
  principal: principalSchema,
  sessionID: sessionIDSchema,
  summary: sessionSummaryFieldsSchema.extend({ deletedAt: z.number().int().nullable() }),
});
export type SummaryUpsert = z.infer<typeof summaryUpsertInputSchema>;

/** Maps summary fields to their `created_sessions` column values. */
export function toSummaryColumns(summary: SessionSummaryFields) {
  return {
    title: summary.title,
    status: summary.status,
    status_updated_at: summary.statusUpdatedAt,
    updated_at: summary.updatedAt,
    last_activity_at: summary.lastActivityAt,
    cloud_agent_session_id: summary.cloudAgentSessionId,
    created_on_platform: summary.createdOnPlatform,
  };
}

/** The creator index primary key of one session in one tenant. */
export function target(tenant: { type: string; id: string }, sessionID: string): string {
  return JSON.stringify([tenant.type, tenant.id, sessionID]);
}

export function toSessionSummary(row: typeof createdSessions.$inferSelect): SessionSummary {
  return {
    sessionID: row.session_id,
    tenant:
      row.tenant_type === 'user'
        ? { type: 'user', id: row.tenant_id }
        : { type: 'organization', id: row.tenant_id },
    title: row.title,
    status: row.status,
    statusUpdatedAt: row.status_updated_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastActivityAt: row.last_activity_at,
    cloudAgentSessionId: row.cloud_agent_session_id,
    createdOnPlatform: row.created_on_platform,
  };
}
