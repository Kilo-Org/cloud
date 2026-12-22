import { getWorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { and, eq } from 'drizzle-orm';
import type { Env } from '../env';
import { getSessionIngestDO } from '../dos/SessionIngestDO';
import { resolveAccessibleKiloSession } from './session-access';

export type SessionExportResult =
  | { status: 'ok'; stream: ReadableStream<Uint8Array> }
  | { status: 'session_not_found' }
  | { status: 'clone_cut_not_found' };

/**
 * Fetch the session export as a streaming ReadableStream.
 *
 * Verifies that the session belongs to the user and that organization access
 * is current before reading the DO. A personal bearer can read only a personal
 * session; `expectedOrganizationId` limits the read to that tenant (null:
 * personal). With `upToMessageId`, the export holds only the transcript up to and
 * including that message and an empty `sessionDiff`; a missing cut yields `clone_cut_not_found`.
 */
export async function getSessionExport(
  env: Env,
  sessionId: string,
  kiloUserId: string,
  {
    upToMessageId,
    personalOnly = false,
    expectedOrganizationId,
  }: { upToMessageId?: string; personalOnly?: boolean; expectedOrganizationId?: string | null } = {}
): Promise<SessionExportResult> {
  const accessibleSession = await resolveAccessibleKiloSession(env, {
    kiloUserId,
    kiloSessionId: sessionId,
    ...(personalOnly && { personalOnly }),
    ...(expectedOrganizationId !== undefined && { expectedOrganizationId }),
  });
  if (!accessibleSession) {
    return { status: 'session_not_found' };
  }

  const stub = getSessionIngestDO(env, { kiloUserId, sessionId });
  const stream = await stub.getAllStream(upToMessageId);
  if (stream === null) {
    return { status: 'clone_cut_not_found' };
  }

  return { status: 'ok', stream };
}

/**
 * Read one session's canonical transcript for a user-data export.
 *
 * The subject proof is already established by the caller; this verifies the live session row
 * still names the same owner (and tenant, for an organization export) before reading storage.
 * A personal user export passes no organization filter, since it also covers work done in an
 * organization workspace.
 */
export async function getSessionExportForUserDataExport(
  env: Env,
  input: { sessionId: string; kiloUserId: string; organizationId?: string }
): Promise<SessionExportResult> {
  const db = getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 5_000 });
  const [row] = await db
    .select({ sessionId: cli_sessions_v2.session_id })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.session_id, input.sessionId),
        eq(cli_sessions_v2.kilo_user_id, input.kiloUserId),
        input.organizationId === undefined
          ? undefined
          : eq(cli_sessions_v2.organization_id, input.organizationId)
      )
    )
    .limit(1);
  if (!row) return { status: 'session_not_found' };

  const stub = getSessionIngestDO(env, {
    kiloUserId: input.kiloUserId,
    sessionId: input.sessionId,
  });
  const stream = await stub.getAllStream();
  if (stream === null) return { status: 'session_not_found' };
  return { status: 'ok', stream };
}
