import { getWorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { CLI_SESSION_VERSION_BY_RUNTIME_HARNESS } from '@kilocode/session-ingest-contracts';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type { UserDataExportSessionTranscriptRequest } from '@kilocode/worker-utils';
import type { HonoExecutionContext } from '@kilocode/worker-utils/sts-sender';
import { and, eq } from 'drizzle-orm';
import type { Env } from '../env';
import { getSessionIngestDO } from '../dos/SessionIngestDO';
import { readSessionSyncExportTranscript } from './hosted-share';
import {
  resolveAccessibleKiloSession,
  verifyVerifiedKiloSessionAccess,
  type AccessibleKiloSession,
} from './session-access';
import { readCommittedSessionRetirement } from './session-creation-fence';
import { checkLegacyOrganizationSso } from './legacy-organization-sso';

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
    executionContext,
    legacyInteractive,
    legacyOrganizationId,
    legacySsoOrganizationId,
    verifiedSession,
  }: {
    upToMessageId?: string;
    personalOnly?: boolean;
    expectedOrganizationId?: string | null;
    executionContext?: HonoExecutionContext;
    legacyInteractive?: boolean;
    legacyOrganizationId?: string;
    legacySsoOrganizationId?: string;
    verifiedSession?: AccessibleKiloSession;
  } = {}
): Promise<SessionExportResult> {
  const accessibleSession =
    verifiedSession && !personalOnly
      ? await verifyVerifiedKiloSessionAccess(env, {
          kiloUserId,
          sessionId,
          verifiedSession,
        })
      : await resolveAccessibleKiloSession(
          env,
          {
            kiloUserId,
            kiloSessionId: sessionId,
            ...(personalOnly && { personalOnly }),
            ...(expectedOrganizationId !== undefined && { expectedOrganizationId }),
          },
          executionContext
        );
  if (!accessibleSession) {
    return { status: 'session_not_found' };
  }
  if (expectedOrganizationId !== undefined) {
    const organizationMatches =
      expectedOrganizationId === null
        ? accessibleSession.organizationId === null
        : accessibleSession.organizationId?.toLowerCase() === expectedOrganizationId.toLowerCase();
    if (!organizationMatches) {
      return { status: 'session_not_found' };
    }
  }
  const sso = await checkLegacyOrganizationSso({
    connectionString: env.HYPERDRIVE.connectionString,
    kiloUserId,
    organizationId: accessibleSession.organizationId,
    legacyInteractive,
    legacyOrganizationId,
    legacySsoOrganizationId,
  });
  if (sso !== 'admitted') {
    return { status: sso === 'sso_required' ? 'sso_required' : 'unavailable' };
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

function encodedJsonStream(body: string): ReadableStream<Uint8Array> {
  const encoded = new TextEncoder().encode(body);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoded);
      controller.close();
    },
  });
}

type LegacyTranscriptRead =
  | { kind: 'ok'; stream: ReadableStream<Uint8Array> }
  | { kind: 'deleted' }
  | { kind: 'missing' };

async function readLegacySessionTranscript(
  env: Env,
  input: { sessionId: string; kiloUserId: string },
  options: { requireStoredItems?: boolean } = {}
): Promise<LegacyTranscriptRead> {
  const stub = getSessionIngestDO(env, {
    kiloUserId: input.kiloUserId,
    sessionId: input.sessionId,
  });
  if (typeof stub.isDeleted === 'function' && (await stub.isDeleted())) {
    return { kind: 'deleted' };
  }
  if (options.requireStoredItems && typeof stub.isEmpty === 'function' && (await stub.isEmpty())) {
    return { kind: 'missing' };
  }
  const stream = await stub.getStoredExportStream();
  if (stream === null) return { kind: 'missing' };
  return { kind: 'ok', stream };
}

/**
 * Read the full stored transcript for a user-data export. Ownership is checked against
 * `cli_sessions_v2`, optionally pinned to one organization for an organization export.
 * Native v2 (including native CLI rows whose runtime harness was never recorded) and hosted
 * sessions keep their transcript in Session Sync rather than the legacy ingest object; a missing
 * Session Sync record falls back to a legacy transcript that was never registered with Session
 * Sync, and an unreadable source fails the export source instead of recording an empty
 * transcript. Retired or deleted sessions are absent rather than an error; a database, Session
 * Sync, or Durable Object failure propagates so the export records the source as failed.
 */
export async function getSessionExportForDataExport(
  env: Env,
  input: UserDataExportSessionTranscriptRequest,
  ctx?: SecretsExecutionContext,
  signal?: AbortSignal
): Promise<DataExportSessionResult> {
  const conditions = [
    eq(cli_sessions_v2.session_id, input.sessionId),
    eq(cli_sessions_v2.kilo_user_id, input.kiloUserId),
  ];
  if (input.organizationId !== undefined) {
    conditions.push(eq(cli_sessions_v2.organization_id, input.organizationId));
  }
  const [owned] = await getWorkerDb(env.HYPERDRIVE.connectionString)
    .select({
      sessionId: cli_sessions_v2.session_id,
      version: cli_sessions_v2.version,
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      organizationId: cli_sessions_v2.organization_id,
    })
    .from(cli_sessions_v2)
    .where(and(...conditions))
    .limit(1);
  if (!owned) return { status: 'not_found' };

  if (await readCommittedSessionRetirement(env, input.kiloUserId, input.sessionId)) {
    return { status: 'not_found' };
  }

  const nativeV2 = owned.version === CLI_SESSION_VERSION_BY_RUNTIME_HARNESS.kilo2;
  const hosted = owned.cloudAgentSessionId !== null && owned.cloudAgentSessionId !== undefined;
  // Native CLI v2 rows are not Cloud Agent rows and keep the unknown `0` version, so a
  // non-hosted row without a recorded harness may still keep its transcript in Session Sync.
  const unknownNonHosted = owned.version === 0 && !hosted;
  if (nativeV2 || hosted || unknownNonHosted) {
    const sync = await readSessionSyncExportTranscript(
      env,
      {
        sessionId: input.sessionId,
        userId: input.kiloUserId,
        organizationId: owned.organizationId ?? null,
      },
      ctx,
      signal
    );
    if (sync.kind === 'transcript') {
      return { status: 'ok', stream: encodedJsonStream(sync.body) };
    }
    if (sync.kind === 'deleted') return { status: 'not_found' };
    // An incomplete projection omits messages; failing the source is the only complete answer.
    if (sync.kind === 'incomplete') throw new Error('session transcript unavailable');
    if (hosted) {
      // A pre-cutover hosted session may still keep its transcript in the legacy ingest object.
      const legacy = await readLegacySessionTranscript(env, input, { requireStoredItems: true });
      if (legacy.kind === 'ok') return { status: 'ok', stream: legacy.stream };
      if (legacy.kind === 'deleted') return { status: 'not_found' };
      // Neither Session Sync nor the legacy object holds the hosted transcript; the Cloud Agent
      // session owns it and this endpoint cannot read it, so fail the source instead of returning
      // an empty transcript.
      throw new Error('hosted session transcript unavailable');
    }
    if (nativeV2) {
      // Older Kilo v2 sessions that were never registered with Session Sync keep their
      // transcript in the legacy ingest object. A failed read still fails the source rather
      // than falling back to an empty legacy object.
      if (sync.kind === 'missing') {
        const legacy = await readLegacySessionTranscript(env, input);
        if (legacy.kind === 'ok') return { status: 'ok', stream: legacy.stream };
        return { status: 'not_found' };
      }
      throw new Error('session transcript unavailable');
    }
    // A non-hosted row with an unknown version may be a legacy session or a native CLI v2
    // session that never recorded its runtime harness. Prefer Session Sync and fall back to the
    // legacy ingest object so a legacy transcript is never hidden by a missing sync record.
    const legacy = await readLegacySessionTranscript(env, input);
    if (legacy.kind === 'ok') return { status: 'ok', stream: legacy.stream };
    if (legacy.kind === 'deleted') return { status: 'not_found' };
    if (sync.kind === 'unavailable' && env.SESSION_SYNC !== undefined) {
      // With no legacy transcript, a failed native read cannot be reported as absent.
      throw new Error('session transcript unavailable');
    }
    return { status: 'not_found' };
  }

  const legacy = await readLegacySessionTranscript(env, input);
  if (legacy.kind !== 'ok') return { status: 'not_found' };
  return { status: 'ok', stream: legacy.stream };
}
