import type {
  RuntimeAuthorizationAdmissionRejectionReason,
  RuntimeAuthorizationBindingRejectionReason,
} from '@kilocode/worker-utils/runtime-authorization';
import { logger } from '../logger.js';

type DiagnosticReason =
  | RuntimeAuthorizationAdmissionRejectionReason
  | RuntimeAuthorizationBindingRejectionReason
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
  | 'workspace_mismatch'
  | 'sidebar_parent_missing';

export function logRuntimeAuthorizationDiagnostic(
  sessionId: string | undefined,
  stage:
    | 'preflight'
    | 'recovery_state'
    | 'renewal'
    | 'binding_check'
    | 'admission'
    | 'mcp_grant'
    | 'workspace_authority',
  reason: DiagnosticReason
): void {
  try {
    const diagnostic = logger.withFields({ ...(sessionId ? { sessionId } : {}), stage, reason });
    diagnostic.warn('Runtime authorization diagnostic');
  } catch {
    // Logging must not change authorization decisions or public errors.
  }
}
