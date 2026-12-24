import { getWorkerDb } from '@kilocode/db/client';
import { admitsInteractiveOrganizationCredential } from '@kilocode/worker-utils/organization-sso';
import type { Env } from '../env';
import { getSessionIngestDO } from '../dos/SessionIngestDO';
import { resolveAccessibleKiloSession } from './session-access';

export type SessionExportResult =
  | { status: 'ok'; stream: ReadableStream<Uint8Array> }
  | { status: 'session_not_found' }
  | { status: 'clone_cut_not_found' }
  | { status: 'sso_required' }
  | { status: 'sso_unavailable' };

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
    interactiveLegacy = false,
  }: {
    upToMessageId?: string;
    personalOnly?: boolean;
    expectedOrganizationId?: string | null;
    interactiveLegacy?: boolean;
  } = {}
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
  if (
    interactiveLegacy &&
    expectedOrganizationId === undefined &&
    accessibleSession.organizationId !== null
  ) {
    let admitted: boolean;
    try {
      admitted = await admitsInteractiveOrganizationCredential(
        getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 2_000 }),
        { organizationId: accessibleSession.organizationId, amr: undefined }
      );
    } catch {
      return { status: 'sso_unavailable' };
    }
    if (!admitted) {
      return { status: 'sso_required' };
    }
  }

  const stub = getSessionIngestDO(env, { kiloUserId, sessionId });
  const stream = await stub.getAllStream(upToMessageId);
  if (stream === null) {
    return { status: 'clone_cut_not_found' };
  }

  return { status: 'ok', stream };
}
