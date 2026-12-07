import type {
  RuntimeAuthorizationAdmissionRejectionReason,
  RuntimeAuthorizationBindingRejectionReason,
} from '@kilocode/worker-utils/runtime-authorization';
import { logger } from '../logger.js';

export type RecoveryDenialReason =
  | 'metadata_unavailable'
  | 'owner_mismatch'
  | 'missing_secret'
  | 'invalid_seal'
  | 'fresh_authorization_inactive'
  | 'kilo_session_missing'
  | 'authorization_state_changed';

type DiagnosticReason =
  | RuntimeAuthorizationAdmissionRejectionReason
  | RuntimeAuthorizationBindingRejectionReason
  | RecoveryDenialReason
  | 'stored_authorization_invalid'
  | 'stored_authorization_revoked'
  | 'delegation_expired'
  | 'post_renewal_state_changed'
  | 'destination_required'
  | 'renewal_revoked'
  | 'renewal_failed'
  | 'revocation_persisted'
  | 'recovery_denied'
  | 'workspace_unestablished'
  | 'workspace_deleted'
  | 'workspace_mismatch';

/** A hosted CLI send names no session; every other caller keeps the session ID. */
export type RuntimeAuthorizationDiagnosticPolicy = 'session' | 'identifier-free';

export function logRuntimeAuthorizationDiagnostic(
  sessionId: string | undefined,
  stage:
    | 'preflight'
    | 'recovery_state'
    | 'renewal'
    | 'binding_check'
    | 'recovery'
    | 'admission'
    | 'mcp_grant'
    | 'workspace_authority',
  reason: DiagnosticReason,
  policy: RuntimeAuthorizationDiagnosticPolicy = 'session'
): void {
  try {
    const failed = stage === 'recovery' && reason === 'missing_secret';
    const diagnostic =
      policy === 'identifier-free'
        ? logger.withFields({
            event: failed
              ? 'cloud_agent_next_hosted_cli_send_failed'
              : 'cloud_agent_next_hosted_cli_send_refused',
            stage,
            reason,
          })
        : logger.withFields({ ...(sessionId ? { sessionId } : {}), stage, reason });
    if (failed) {
      diagnostic.error('Runtime authorization recovery denied');
    } else {
      diagnostic.warn('Runtime authorization diagnostic');
    }
  } catch {
    // Logging must not change authorization decisions or public errors.
  }
}

export function runtimeAuthorizationRecoveryDenied(
  sessionId: string | undefined,
  reason: RecoveryDenialReason
): { status: 'denied' } {
  logRuntimeAuthorizationDiagnostic(sessionId, 'recovery', reason);
  return { status: 'denied' };
}
