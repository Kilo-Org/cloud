import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  MAX_CLOUD_AGENT_LIVE_STATE_BYTES,
  publishCloudAgentLiveStateRequestSchema,
  type CloudAgentLiveStateIdentity,
  type CloudAgentLiveStateUpdate,
} from '@kilocode/session-ingest-contracts';
import { STS_SESSION_INGEST_CLOUD_AGENT_LIVE_STATE } from '@kilocode/sts-contracts';
import { readStsToken, type StsBinding } from '@kilocode/worker-utils/sts-sender';
import { logger } from './logger.js';
import { sessionIngestOrigin, type SessionIngestReadEnv } from './session-ingest-read.js';

/**
 * One bounded HTTP publication of the owning browser's live state to Session Ingest. The retired
 * `SESSION_INGEST` service binding carried it; this route is authorized by a dedicated STS
 * workload scope granted only to Cloud Agent Next, so a caller that merely reaches the Worker
 * cannot fan frames out to a user's browser sockets.
 *
 * Delivery stays nonfatal: the caller's publisher logs a failure and the browser's next
 * publication or connect read converges the state.
 */

const LIVE_STATE_REQUEST_TIMEOUT_MS = 4_000;
const LIVE_STATE_PATH = '/internal/cloud-agent/live-state';

export type LiveStatePublishEnv = SessionIngestReadEnv & {
  STS?: Pick<StsBinding, 'mintTokens'>;
};

/**
 * The frame plus the Session DO's registration identity. The receiver proves the exact owner,
 * both session ids, the tenant and the workspace before any fan-out.
 */
export type LiveStatePublication = {
  identity: CloudAgentLiveStateIdentity;
  update: CloudAgentLiveStateUpdate;
};

function liveStateFailure(reason: string, httpStatus?: number): Error {
  logger
    .withFields({
      logTag: 'session_ingest_live_state',
      ...(httpStatus === undefined ? {} : { status: httpStatus }),
      reason,
    })
    .warn('Session Ingest live-state publication failed');
  return new Error(`Session Ingest live-state publication failed: ${reason}`);
}

export async function publishCloudAgentLiveState(
  env: LiveStatePublishEnv,
  ctx: SecretsExecutionContext | undefined,
  publication: LiveStatePublication
): Promise<void> {
  const body = JSON.stringify(
    publishCloudAgentLiveStateRequestSchema.parse({
      version: 1,
      identity: publication.identity,
      update: publication.update,
    })
  );
  const bytes = new TextEncoder().encode(body).byteLength;
  // The receiver caps the body before parsing too; this keeps an oversized frame off the wire and
  // out of its request budget.
  if (bytes > MAX_CLOUD_AGENT_LIVE_STATE_BYTES) {
    throw liveStateFailure('too_large');
  }
  if (env.STS === undefined) throw liveStateFailure('sts_binding_missing');
  const read = await readStsToken(
    env.STS,
    {
      audience: STS_SESSION_INGEST_CLOUD_AGENT_LIVE_STATE.audience,
      scope: STS_SESSION_INGEST_CLOUD_AGENT_LIVE_STATE.scope,
    },
    ctx
  );
  if (read.kind !== 'token') throw liveStateFailure(read.reason);
  let response: Response;
  try {
    response = await fetch(`${sessionIngestOrigin(env)}${LIVE_STATE_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${read.token}`,
      },
      body,
      signal: AbortSignal.timeout(LIVE_STATE_REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw liveStateFailure('fetch_failed');
  }
  await response.body?.cancel().catch(() => undefined);
  if (!response.ok) throw liveStateFailure('refused', response.status);
}
