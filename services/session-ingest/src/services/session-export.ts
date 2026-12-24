import { getWorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { CLI_SESSION_VERSION_BY_RUNTIME_HARNESS } from '@kilocode/session-ingest-contracts';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { and, eq } from 'drizzle-orm';
import type { Env } from '../env';
import { getSessionIngestDO } from '../dos/SessionIngestDO';
import { readSessionSyncExportTranscript } from './hosted-share';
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
 * Native v2 and hosted sessions keep their transcript in Session Sync rather than the legacy
 * ingest object; an unreadable source fails the export source instead of recording an empty
 * transcript. Retired or deleted sessions are absent rather than an error; a database, Session
 * Sync, or Durable Object failure propagates so the export records the source as failed.
 */
export async function getSessionExportForDataExport(
  env: Env,
  input: { sessionId: string; kiloUserId: string; organizationId?: string },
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
  if (nativeV2 || hosted) {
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
    if (nativeV2) {
      // A native v2 transcript lives only in Session Sync; a missing personal transcript is
      // absent, while any failed read (or a hosted session whose Cloud Agent history is not
      // visible here) must fail the source rather than fall back to an empty legacy object.
      if (sync.kind === 'missing' && !hosted) return { status: 'not_found' };
      throw new Error(
        sync.kind === 'missing'
          ? 'hosted session transcript unavailable'
          : 'session transcript unavailable'
      );
    }
    // A pre-cutover hosted session may still keep its transcript in the legacy ingest object.
    const legacy = await readLegacySessionTranscript(env, input, { requireStoredItems: true });
    if (legacy.kind === 'ok') return { status: 'ok', stream: legacy.stream };
    if (legacy.kind === 'deleted') return { status: 'not_found' };
    // Neither Session Sync nor the legacy object holds the hosted transcript; the Cloud Agent
    // session owns it and this endpoint cannot read it, so fail the source instead of returning
    // an empty transcript.
    throw new Error('hosted session transcript unavailable');
  }

  const legacy = await readLegacySessionTranscript(env, input);
  if (legacy.kind !== 'ok') return { status: 'not_found' };
  return { status: 'ok', stream: legacy.stream };
}
