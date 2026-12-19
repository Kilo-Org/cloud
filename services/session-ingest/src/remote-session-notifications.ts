import type {
  RefreshGlanceableSessionsParams,
  SendCloudAgentSessionNotificationParams,
  SendCloudAgentSessionNotificationResult,
} from '@kilocode/notifications';
import type { AttentionSignal } from './dos/session-ingest-attention';
import type { Env } from './env';

/** Call only after the snapshot source reflects the transition. Never gate on attention pushes. */
export async function refreshGlanceableSessions(
  env: Pick<Env, 'NOTIFICATIONS'>,
  params: RefreshGlanceableSessionsParams
): Promise<void> {
  try {
    await env.NOTIFICATIONS.refreshGlanceableSessions(params);
  } catch (error) {
    console.warn('Glanceable aggregate refresh failed (non-fatal)', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export type RemoteSessionInfo = {
  parentSessionId: string | null;
};

/** Only root sessions can be eligible for attention pushes. */
export function isEligibleForRemoteSessionAttention(session: RemoteSessionInfo): boolean {
  return session.parentSessionId === null;
}

const NEEDS_INPUT_BODY = 'Kilo needs your input.';
const DEFAULT_COMPLETED_BODY = 'Task completed';

/** Attention signals that carry the 100-char `messageExcerpt` (completed / needs_input). */
export type ExcerptAttentionSignal = Extract<
  AttentionSignal,
  { kind: 'completed' | 'needs_input' }
>;

export function buildRemoteSessionAttentionPushBody(signal: ExcerptAttentionSignal): string {
  if (signal.kind === 'needs_input') return NEEDS_INPUT_BODY;
  return signal.messageExcerpt.length > 0 ? signal.messageExcerpt : DEFAULT_COMPLETED_BODY;
}

export type DispatchRemoteSessionAttentionDeps = {
  hasActiveCliSession: () => Promise<boolean>;
  sendPush: (
    params: SendCloudAgentSessionNotificationParams
  ) => Promise<SendCloudAgentSessionNotificationResult>;
};

export type DispatchRemoteSessionAttentionOutcome = 'sent' | 'suppressed';

/**
 * Sends a best-effort mobile push for a remote session attention signal. Viewing suppression
 * is handled by the notifications service presence check. An active remote connection must
 * currently report the session in its heartbeat. Callers are expected to have already confirmed
 * `isEligibleForRemoteSessionAttention` for the owning session.
 */
export async function dispatchRemoteSessionAttentionSignal(
  params: {
    kiloUserId: string;
    sessionId: string;
    createdOnPlatform: string | null;
    signal: ExcerptAttentionSignal;
  },
  deps: DispatchRemoteSessionAttentionDeps
): Promise<DispatchRemoteSessionAttentionOutcome> {
  const signal = params.signal;

  if (signal.kind === 'completed' && params.createdOnPlatform === 'cloud-agent-web') {
    logLegacyAttentionOutcome(params, signal, 'suppressed_cloud_agent_completion_owner');
    return 'suppressed';
  }

  // Legacy attention pushes (completed / needs_input) remain gated behind the live-CLI
  // presence check.
  if (!(await deps.hasActiveCliSession())) {
    logLegacyAttentionOutcome(params, signal, 'suppressed_no_active_cli');
    return 'suppressed';
  }

  const result = await deps.sendPush({
    userId: params.kiloUserId,
    cliSessionId: params.sessionId,
    executionId: `remote:${signal.signalId}`,
    // The push status enum has no needs_input value and the notifications service ignores
    // status when building the push — the body carries the real semantics. Extending the
    // enum would fail validation on a notifications worker deployed with the old schema.
    status: 'completed',
    category: params.signal.kind === 'needs_input' ? 'attention' : 'status',
    // Which answer the waiting agent wants; absent when the signal did not name a kind, and
    // the app falls back to its `unknown` action set.
    attentionKind: signal.attentionKind,
    body: buildRemoteSessionAttentionPushBody(signal),
    suppressIfViewingSession: true,
  });

  logLegacyAttentionOutcome(
    params,
    signal,
    result.dispatched ? 'dispatched' : (result.reason ?? 'failed')
  );
  return result.dispatched ? 'sent' : 'suppressed';
}

function logLegacyAttentionOutcome(
  params: {
    sessionId: string;
    createdOnPlatform: string | null;
  },
  signal: ExcerptAttentionSignal,
  outcome: string
): void {
  console.log({
    event: 'remote_session_attention_outcome',
    sessionId: params.sessionId,
    signalId: signal.signalId,
    signalKind: signal.kind,
    createdOnPlatform: params.createdOnPlatform,
    outcome,
  });
}
