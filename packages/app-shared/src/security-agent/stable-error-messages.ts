/**
 * Stable error sentences that cross the tRPC wire verbatim from the server
 * routes to the clients: the mobile ledger
 * (`apps/mobile/src/lib/security-agent-ledger.ts`, `markerKeyFor`) maps them by
 * exact string match onto localized catalog copy. Rewording either side breaks
 * that mapping, so this module is the single source both apps import.
 *
 * Operation-ledger markers now live in one canonical module and are re-exported
 * here (and through the other app-shared entrypoints) so existing imports keep
 * resolving.
 */
export * from '../operation-ledger-errors';

/**
 * The marker a submission receives when its operation identity is already
 * running. The mobile ledger and the web copy match it by exact string, so it
 * never varies.
 */
export { OPERATION_IN_PROGRESS_MESSAGE as SECURITY_OPERATION_IN_PROGRESS_MESSAGE } from '../operation-ledger-errors';

/**
 * Thrown when the deployment is misconfigured: the Worker URL or the internal
 * secret is unset, or the Worker rejected the call on its internal
 * authentication (401/403). No resubmit can succeed, so the client renders the
 * service-not-configured copy.
 */
export const SECURITY_SERVICE_NOT_CONFIGURED_MESSAGE = 'Security service is not configured';

/**
 * Thrown for a definitive Worker rejection that is not an auth/config failure
 * (a policy or request-schema rejection). The Worker's error body is never
 * echoed, and the sentence never varies with the status, which is what lets
 * the mobile ledger map it onto localized copy.
 */
export const SECURITY_REMEDIATION_REJECTED_MESSAGE =
  'Security remediation service request was rejected';

/**
 * Thrown by the analysis client for a definitive Worker rejection that is not
 * an auth/config failure (a policy or request-schema rejection). The Worker's
 * error body is never echoed, and the sentence never varies with the status,
 * which is what lets the mobile ledger map it onto localized copy.
 */
export const SECURITY_ANALYSIS_REJECTED_MESSAGE = 'Security analysis service request was rejected';
