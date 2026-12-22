import { OPERATION_IN_PROGRESS_MESSAGE } from '@kilocode/session-ingest-contracts';

/**
 * Stable error sentences that cross the tRPC wire verbatim from the server
 * routes to the clients: the mobile ledger
 * (`apps/mobile/src/lib/security-agent-ledger.ts`, `markerKeyFor`) maps them by
 * exact string match onto localized catalog copy. Rewording either side breaks
 * that mapping, so this module is the single source both apps import.
 *
 * The shared operation-ledger sentences live in
 * `../operation-ledger-messages` and the raw markers in
 * `@kilocode/session-ingest-contracts`; this module re-exports the security
 * names it owns so existing imports keep resolving.
 */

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

/**
 * The marker a submission receives when its operation identity is already
 * running. The mobile ledger and the web copy match it by exact string, so it
 * never varies; the canonical raw marker lives in the session-ingest contract.
 */
export const SECURITY_OPERATION_IN_PROGRESS_MESSAGE = OPERATION_IN_PROGRESS_MESSAGE;

/**
 * Stable marker for a Worker this process provably never reached. Mobile maps
 * the exact string onto catalog copy and keys retryability and operation-key
 * retention off it, so it must stay a constant rather than a template.
 */
export const SECURITY_SERVICE_UNAVAILABLE_MESSAGE = 'Security service is unavailable';
