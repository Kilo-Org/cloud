import {
  STS_SESSION_SYNC_HOSTED_LIFECYCLE_WRITE,
  STS_SESSION_SYNC_INTERNAL_CALL,
  STS_SESSION_SYNC_SUMMARIES_READ,
  STS_SESSION_SYNC_TRANSCRIPT_READ,
} from '@kilocode/sts-contracts';
import {
  createInternalServiceReceiver,
  type InternalRouteContract,
} from '@kilocode/worker-utils/internal-service-receiver';

/** `POST /internal/users/:userID/erase`, sent only by the web app's account deletion. */
export const USER_ERASE_ROUTE: InternalRouteContract = {
  label: 'user_erase',
  scope: STS_SESSION_SYNC_INTERNAL_CALL.scope,
  workloads: ['web'],
  legacyHeader: 'X-Internal-Secret',
};

/**
 * The Cloud Agent control plane owns hosted session creation, producer replacement and metadata.
 * The session-ingest Worker sends the deletion of a session it deletes through the durable
 * worktree-deletion journal and the user rename of a chat; it never creates or advances a hosted
 * session. The web app has no hosted lifecycle authority, so the scope admits two workloads.
 */
export const HOSTED_LIFECYCLE_ROUTE: InternalRouteContract = {
  label: 'session_sync_hosted_lifecycle',
  scope: STS_SESSION_SYNC_HOSTED_LIFECYCLE_WRITE.scope,
  workloads: ['cloud-agent-next', 'session-ingest'],
  legacyHeader: 'X-Internal-Secret',
};

/** The web app and the Cloud Agent control plane read the same compact summary index. */
export const SUMMARIES_ROUTE: InternalRouteContract = {
  label: 'session_sync_summaries',
  scope: STS_SESSION_SYNC_SUMMARIES_READ.scope,
  workloads: ['web', 'cloud-agent-next'],
  legacyHeader: 'X-Internal-Secret',
};

/**
 * The single-session lookup the session-ingest Worker uses to capture a frozen share's title and
 * to show a live share's current title. It is the only summaries-scope route it may call: the
 * tenant list stays closed to it, so it names no tenant on the wire.
 */
export const LOOKUP_ROUTE: InternalRouteContract = {
  label: 'session_sync_lookup',
  scope: STS_SESSION_SYNC_SUMMARIES_READ.scope,
  workloads: ['web', 'cloud-agent-next', 'session-ingest'],
  legacyHeader: 'X-Internal-Secret',
};

/**
 * Creator-scoped identity resolution with tombstones and identifier conflicts visible. The web
 * app and the Cloud Agent control plane read it; it answers only from the creator index named in
 * the path, never from a caller-supplied tenant permission.
 */
export const IDENTITY_ROUTE: InternalRouteContract = {
  label: 'session_sync_identity',
  scope: STS_SESSION_SYNC_SUMMARIES_READ.scope,
  workloads: ['web', 'cloud-agent-next'],
  legacyHeader: 'X-Internal-Secret',
};

/**
 * Trusted bot-review creator binding. Only the web app may call it, and it accepts only a trusted
 * code-review bot account as the creator index owner for exactly one review organization.
 */
export const BOT_REVIEW_ROUTE: InternalRouteContract = {
  label: 'session_sync_bot_review',
  scope: STS_SESSION_SYNC_SUMMARIES_READ.scope,
  workloads: ['web'],
  legacyHeader: 'X-Internal-Secret',
};

/**
 * Notification scope resolution. It returns the exact tenant of each requested creator session,
 * never a defaulted personal scope. The notifications Worker joins this route in T-512 with its
 * own STS policy grant.
 */
export const SESSION_SCOPE_ROUTE: InternalRouteContract = {
  label: 'session_sync_scope',
  scope: STS_SESSION_SYNC_SUMMARIES_READ.scope,
  workloads: ['web', 'cloud-agent-next', 'notifications'],
  legacyHeader: 'X-Internal-Secret',
};

/**
 * Post-revocation stream cleanup for one removed organization member. This is identity-only
 * enumeration of bound sessions in the named organization tenant, independent of the removed
 * member's live membership; it exposes no titles, statuses or personal sessions.
 */
export const REVOCATION_CLEANUP_ROUTE: InternalRouteContract = {
  label: 'session_sync_revocation_cleanup',
  scope: STS_SESSION_SYNC_SUMMARIES_READ.scope,
  workloads: ['web', 'cloud-agent-next'],
  legacyHeader: 'X-Internal-Secret',
};

/**
 * Session Ingest's public-share transcript reads (`GET /v1/sessions/:id[/entities|/blobs/:hash]`,
 * admitted in `src/auth.ts` beside its claims check). It rides on this receiver's STS verifier
 * and metadata, not on an `/internal` route: the route table records its scope and its one
 * workload, and `authorizeTranscript` runs the claims bounds after `admitSts` returns.
 */
export const SESSION_TRANSCRIPT_ROUTE: InternalRouteContract = {
  label: 'session_sync_transcript',
  scope: STS_SESSION_SYNC_TRANSCRIPT_READ.scope,
  workloads: ['session-ingest'],
};

/**
 * The internal routes are their own protected resource, `<origin>/internal`: the origin root's
 * metadata names the UTS user resource (src/auth.ts).
 */
export const internalReceiver = createInternalServiceReceiver({
  receiver: 'session-sync',
  audience: STS_SESSION_SYNC_INTERNAL_CALL.audience,
  routes: [
    USER_ERASE_ROUTE,
    HOSTED_LIFECYCLE_ROUTE,
    SUMMARIES_ROUTE,
    LOOKUP_ROUTE,
    IDENTITY_ROUTE,
    BOT_REVIEW_ROUTE,
    SESSION_SCOPE_ROUTE,
    REVOCATION_CLEANUP_ROUTE,
    SESSION_TRANSCRIPT_ROUTE,
  ],
  resourcePath: '/internal',
});
