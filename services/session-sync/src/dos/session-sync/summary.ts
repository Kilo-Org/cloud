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
