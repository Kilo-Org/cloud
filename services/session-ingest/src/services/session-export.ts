import type { Env } from '../env';
import { getSessionIngestDO } from '../dos/SessionIngestDO';
import { resolveAccessibleKiloSession } from './session-access';
import { evaluateLegacyInteractiveSessionSso } from './session-sso';

export type SessionExportResult =
  | { status: 'ok'; stream: ReadableStream<Uint8Array> }
  | { status: 'session_not_found' }
  | { status: 'clone_cut_not_found' }
  | { status: 'sso_required' }
  | { status: 'unavailable' };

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
    legacyInteractiveSso = false,
  }: {
    upToMessageId?: string;
    personalOnly?: boolean;
    expectedOrganizationId?: string | null;
    legacyInteractiveSso?: boolean;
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

  const sso = await evaluateLegacyInteractiveSessionSso(
    env,
    legacyInteractiveSso,
    accessibleSession.organizationId
  );
  if (sso !== 'admitted') return { status: sso };

  const stub = getSessionIngestDO(env, { kiloUserId, sessionId });
  const stream = await stub.getAllStream(upToMessageId);
  if (stream === null) {
    return { status: 'clone_cut_not_found' };
  }

  return { status: 'ok', stream };
}
