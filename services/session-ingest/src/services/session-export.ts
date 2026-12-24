import { getWorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { and, eq } from 'drizzle-orm';
import type { Env } from '../env';
import { getSessionIngestDO } from '../dos/SessionIngestDO';
import { resolveAccessibleKiloSession } from './session-access';
import { readCommittedSessionRetirement } from './session-creation-fence';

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

export type DataExportSessionResult =
  | { status: 'ok'; stream: ReadableStream<Uint8Array> }
  | { status: 'not_found' };

/**
 * Read the full stored transcript for a user-data export. Ownership is checked against
 * `cli_sessions_v2`, optionally pinned to one organization for an organization export.
 * Retired or deleted sessions are absent rather than an error; a database or Durable
 * Object failure propagates so the export records the source as failed.
 */
export async function getSessionExportForDataExport(
  env: Env,
  input: { sessionId: string; kiloUserId: string; organizationId?: string }
): Promise<DataExportSessionResult> {
  const conditions = [
    eq(cli_sessions_v2.session_id, input.sessionId),
    eq(cli_sessions_v2.kilo_user_id, input.kiloUserId),
  ];
  if (input.organizationId !== undefined) {
    conditions.push(eq(cli_sessions_v2.organization_id, input.organizationId));
  }
  const [owned] = await getWorkerDb(env.HYPERDRIVE.connectionString)
    .select({ sessionId: cli_sessions_v2.session_id })
    .from(cli_sessions_v2)
    .where(and(...conditions))
    .limit(1);
  if (!owned) return { status: 'not_found' };

  if (await readCommittedSessionRetirement(env, input.kiloUserId, input.sessionId)) {
    return { status: 'not_found' };
  }

  const stub = getSessionIngestDO(env, {
    kiloUserId: input.kiloUserId,
    sessionId: input.sessionId,
  });
  if (typeof stub.isDeleted === 'function' && (await stub.isDeleted())) {
    return { status: 'not_found' };
  }
  const stream = await stub.getAllStream();
  if (stream === null) return { status: 'not_found' };
  return { status: 'ok', stream };
}
