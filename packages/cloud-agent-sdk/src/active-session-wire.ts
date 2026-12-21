import * as z from 'zod';
import { associatedPrSchema } from '@kilocode/app-shared/cloud-agent';

/**
 * Sentinel `connectionId` for cloud-agent rows merged into `activeSessions.list`.
 * Real CLI connection ids are generated and never equal this literal.
 */
export const CLOUD_AGENT_CONNECTION_ID = 'cloud-agent';

export const activeSessionCapabilitiesSchema = z
  .object({
    attachments: z.boolean().optional(),
  })
  .optional();
export type ActiveSessionCapabilities = z.infer<typeof activeSessionCapabilitiesSchema>;

/**
 * Fields shared by the CLI wire row (`sessions.list` / `sessions.heartbeat`)
 * and the enriched `activeSessions.list` row returned by the web router.
 */
const activeSessionBaseShape = {
  id: z.string(),
  status: z.string(),
  title: z.string(),
  gitUrl: z.string().optional(),
  gitBranch: z.string().optional(),
  parentSessionId: z.string().optional(),
  /**
   * ISO-8601 wake time for a `scheduled` session, as advertised by the owning
   * CLI. Absent when the CLI reports `scheduled` without a wake time, and an
   * explicit null or malformed value reads the same way.
   */
  scheduledAt: z.string().optional().catch(undefined),
  /**
   * Per-session capabilities advertised by the owning CLI. Only an explicit
   * `attachments: false` closes the remote-CLI attachment path; absent (the
   * CLI predates the capability or has not reported it) is treated as
   * supported.
   */
  capabilities: activeSessionCapabilitiesSchema,
};

/**
 * The CLI wire row. `.passthrough()` keeps forward-compatible fields published
 * by newer CLIs.
 */
export const activeSessionSchema = z.object(activeSessionBaseShape).passthrough();
export type ActiveSessionData = z.infer<typeof activeSessionSchema>;

export const activeSessionWithConnectionSchema = activeSessionSchema.extend({
  connectionId: z.string(),
});
export type ActiveSessionWithConnectionData = z.infer<typeof activeSessionWithConnectionSchema>;

export const sessionsListDataSchema = z.object({
  sessions: z.array(activeSessionWithConnectionSchema),
});
export type SessionsListData = z.infer<typeof sessionsListDataSchema>;

/**
 * A live session as the web `activeSessions.list` router returns it: the
 * worker's wire row plus the fields enriched from `cli_sessions_v2`.
 */
export const activeSessionListRowSchema = z.object({
  ...activeSessionBaseShape,
  connectionId: z.string(),
  scopedRosterWorktreeId: z.string().nullable().optional(),
  scopedRosterFence: z.uuid().optional(),
  worktreeId: z.string().optional(),
  createdOnPlatform: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  /**
   * Latest agent activity timestamp from `cli_sessions_v2.last_activity_at`
   * (raw DB text, same treatment as `createdAt`/`updatedAt`). Omitted when
   * the column is NULL or the row was never enriched.
   */
  lastActivityAt: z.string().optional(),
  /**
   * When this session's status last changed, from
   * `cli_sessions_v2.status_updated_at`, normalized to ISO 8601. Omitted when
   * the column is NULL, unparseable, dates a different status than the resolved
   * status, or the row was never enriched.
   */
  statusUpdatedAt: z.string().optional(),
  // Optional: legacy CLIs (predating the `kilo remote` spawner) never
  // report a platform. Only present in the response when the CLI supplied it.
  platform: z.string().optional(),
  /**
   * Optional total session cost from `cli_sessions_v2.total_cost_microdollars`
   * (microdollars, bigint). Only present when the DB row carries a non-null
   * value — null never goes on the wire.
   */
  totalCostMicrodollars: z.number().optional(),
  /**
   * Associated pull request for this session's branch, merged from the
   * per-tenant PR cache during enrichment. Old clients omit this key.
   */
  associatedPr: associatedPrSchema.optional(),
});
export type ActiveSessionListRow = z.infer<typeof activeSessionListRowSchema> & {
  /**
   * Owning organization from `cli_sessions_v2`; `null` = personal, which also
   * covers a live session with no `cli_sessions_v2` row.
   */
  organizationId?: string | null;
};

export const activeSessionsResponseSchema = z.object({
  sessions: z.array(activeSessionListRowSchema),
});
export type ActiveSessionsResponse = z.infer<typeof activeSessionsResponseSchema>;

/** Structured question/permission — the Active Now "NEEDS INPUT" badge. */
export function isAttentionSessionStatus(
  status: string | null | undefined
): status is 'question' | 'permission' {
  return status === 'question' || status === 'permission';
}

/**
 * Overlay stored attention (question/permission) onto a live heartbeat status.
 * Non-attention stored values yield to live so busy/idle remain authoritative
 * while the CLI is connected.
 */
export function resolveActiveSessionStatus(
  liveStatus: string,
  storedStatus: string | null | undefined
): string {
  if (isAttentionSessionStatus(storedStatus)) {
    return storedStatus;
  }
  return liveStatus;
}
