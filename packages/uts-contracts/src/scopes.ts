import {
  ATTRIBUTION_ORGANIZATION_ROLES,
  ORGANIZATION_BILLING_ROLES,
} from '@kilocode/app-shared/organizations';
import { LATENCY_INGEST_AUDIENCE, LATENCY_INGEST_TELEMETRY_WRITE_SCOPE } from './latency-ingest';
import { KILO_GATEWAY_INFERENCE_SCOPE } from './gateway-scopes';
import { PAGES_DEPLOYMENTS } from '@kilocode/sts-contracts/scopes';
import {
  AI_ATTRIBUTION_AUDIENCE,
  INTERNAL_READ_PROXY_AUDIENCE as STS_READ_PROXY_AUDIENCE,
  INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE as STS_READ_PROXY_STAFF_MANAGE_SCOPE,
  KILO_API_AUDIENCE,
  KILO_GATEWAY_AUDIENCE,
  PAGES_AUDIENCE,
  PAGES_DEV_AUDIENCE,
  STS_SECRET_CRUD,
  STS_SECRET_CRUD_APPROVE,
} from '@kilocode/sts-contracts/service-names';
import {
  KILO_WEB_CLIENT_ID as BFF,
  KILO_CLI_CLIENT_ID as CLI,
  KILO_MOBILE_CLIENT_ID as MOBILE,
  KILO_EXTENSION_CLIENT_ID as EXTENSION,
  KILO_PI_CLIENT_ID as PI,
} from './client-ids';
import type { UtsEnvironment } from './environment';
import { UTS_ACCESS_TOKEN_LIFETIME_SECONDS, audienceOfScope } from './token';
import { UTS_RUNTIME_DELEGATION_ACTOR, UTS_TOKEN_EXCHANGE_ACTOR } from './exchange';
import { UTS_KEYS_REVOKE_KID_SCOPE, UTS_KEYS_STAFF_LIST } from './key-revocation';
import { UTS_RECOVERY_CLEAR_SCOPE } from './credential-recovery';
import {
  USER_DATA_EXPORT_AUDIENCE,
  USER_DATA_EXPORT_DISPATCH_SCOPE,
  USER_DATA_EXPORT_DOWNLOAD_SCOPE,
} from './user-data-export';
import {
  SESSION_INGEST_RUNTIME_TOKEN_MAX_LIFETIME_SECONDS,
  SESSION_INGEST_RUNTIME_WRITE_SCOPE,
} from './session-ingest-runtime';
import { UTS_ORG_ROLES, type UtsOrgRole } from './subjects';
import {
  BOT_INFERENCE_SCOPES,
  BOT_SESSION_APPLICATIONS,
  BOT_SESSION_SCOPES,
  UTS_REVIEW_SESSION_RESUME_SCOPE,
  UTS_REVIEW_SESSION_START_SCOPE,
  UTS_SECURITY_ANALYSIS_CONTROL_SCOPE,
  UTS_SECURITY_ANALYSIS_INFERENCE_SCOPE,
  type BotSessionApplication,
} from './work-grants';

/**
 * The UTS scope registry (design 5.3): every scope a UTS token, a PAT or an org bot key can carry.
 * A scope names one permission on one service, `<audience>:<permission>`. Verifiers read this
 * table to check that a UTS token's scope exists and belongs to their audience (design 7), and UTS
 * checks it before it creates a PAT or an org bot key. `test/repo/scope-registry.test.ts` in
 * `services/uts` checks every entry against the rules below.
 */

/** The audience of the UTS account API, on the issuer origin. */
export const UTS_ACCOUNT_AUDIENCE = 'uts';

/** The audience of the Kilo API, the web app's own routes. The STS service audience is `web`. */
export { KILO_API_AUDIENCE };
export const KILO_API_RUNTIME_ORGANIZATION_MODELS_SCOPE =
  'kilo-api:runtime-organization-models.read';
export const KILO_API_DEV_FIXTURES_WRITE_SCOPE = 'kilo-api:dev-fixtures.write';

/** The marker in `allowedClients` for clients that register by a Client ID Metadata Document. */
export const THIRD_PARTY_CLIENTS = 'third_party';

/** The scoped browser permission to delete the caller's own personal session tree. */
export const SESSION_INGEST_DELETE_SCOPE = 'session-ingest:sessions.delete-personal';
/** The caller's own Session Ingest sessions: transcript read/write, share and cumulative diff. */
export const SESSION_INGEST_SESSIONS_READ_SCOPE = 'session-ingest:sessions.read';
export const SESSION_INGEST_SESSIONS_WRITE_SCOPE = 'session-ingest:sessions.write';
export const SESSION_INGEST_SESSIONS_SHARE_SCOPE = 'session-ingest:sessions.share';
/** The native app's cumulative diff of one personal session. */
export const SESSION_INGEST_DIFF_SCOPE = 'session-ingest:sessions.diff';
/** The CLI's live connection registration for one personal or organization session. */
export const SESSION_INGEST_LIVE_REGISTER_SCOPE = 'session-ingest:live.register';

/**
 * The roles of an organization membership (`uts.org_role`); canonical in
 * `@kilocode/app-shared/organizations` and re-exported via `./subjects`.
 */
export { UTS_ORG_ROLES, type UtsOrgRole };

export const INTERNAL_BOT_ORGANIZATION_ROLES = [
  'owner',
  'member',
] as const satisfies readonly UtsOrgRole[];

/**
 * Who can hold a scope: any user; only a member of the organization the token is bound to, in any
 * role or in one of the listed roles at mint; or the people on a named staff list (for the
 * development-read and database-lease scopes, the STS person policy, design 4.3).
 */
export type ScopeSubjects =
  | { kind: 'any_user' }
  | { kind: 'org_member'; roles: 'any' | readonly UtsOrgRole[] }
  | { kind: 'staff'; list: string };

export type UtsScopeEntry = {
  /** The one service that accepts the scope; always the part of the scope before the colon. */
  audience: string;
  /** Caps the lifetime of an access token for this scope, in seconds. */
  maxLifetimeSeconds: number;
  /** First-party client ids, and `third_party` when any third-party client may ask for it. */
  allowedClients: readonly string[];
  subjects: ScopeSubjects;
  /** Whether a third-party client can request it; true exactly when `allowedClients` says so. */
  thirdPartySafe: boolean;
  /** Whether the mint needs a passkey step-up. */
  stepUp: boolean;
  /** Whether a PAT or an org bot key can carry it. */
  patEligible: boolean;
  /**
   * Whether an org bot key cannot carry it even though a PAT can. Absent means it can. The
   * `/v1` sandbox scopes are minted only for a person (`kilo-user.sandbox`): a bot key names an
   * organization and no user, so it can never satisfy the sandbox ownership contract.
   */
  botKeyEligible?: false;
  /** Whether the mint raises a high-severity audit event. */
  privileged: boolean;
  /**
   * Whether a token for it must name a session-bound grant in `sid`. A PAT or an org bot key never
   * satisfies it, so no scope is both session-bound and PAT-eligible. Verifiers map this through
   * their scope registry port; a route can also require a session itself.
   */
  requiresSession: boolean;
  /**
   * Whether a token for it must carry the `org` claim, the organization the subject acts in; true
   * exactly when the eligible subjects are the members of that organization. UTS enforces it at
   * mint, authorization, and UTS account routes; resource routes check and match the verified
   * `org` claim against the request directly. (`@kilocode/verify`'s scope registry port exposes
   * only `requiresSession` and `patEligible`.)
   */
  requiresOrgClaim: boolean;
  /**
   * Whether a mint that names an organization is refused outright. Unlike `accountOnly`, the
   * refusal is about the request, not the subject: a personal read whose grant may still be
   * organization-bound must never be minted as an organization actor.
   */
  forbidsOrgClaim?: true;
  /**
   * Whether the scope acts for the account alone: a mint that names an organization is refused
   * and no token for it carries an `org` claim. Absent means the scope may be organization-bound.
   */
  accountOnly?: boolean;
  /**
   * Whether the sandbox broker may mint it as a destination scope. The sandbox allowlist is
   * derived from the registry entries carrying this flag, and an `org_member` destination admits
   * only the roles the entry itself requires.
   */
  sandboxDestination?: true;
  /**
   * Whether the general RFC 8693 broker exchange (`token_exchange` issuance) may mint it as a
   * delegated token with an `act` actor chain (design 5.10). A renewable runtime delegation rule
   * can still mint its target scope when this is false (for example `kilo-gateway:inference`
   * delegated from `kilo-api:cloud-agent.sessions.write`), and the sandbox broker's mint uses the
   * registry's `sandboxDestination` allowlist instead of this flag.
   */
  delegable: boolean;
  /**
   * How a token for it is minted. `grant`: from an authorization code, a refresh or a device
   * grant. `token_exchange`: only by the RFC 8693 broker exchange at `/token`, as a delegated token
   * whose `act` names the calling workload (design 5.9); `/authorize` and every grant mint refuse
   * such a scope. `bot_mint`: only through the STS-authenticated bot policy, never OAuth.
   * `runtime_lease`: only from a live runtime lease, either `session-ingest:runtime.write` in
   * `session-ingest-runtime.ts` as a delegated token whose `act` names the one runtime workload, or
   * `kilo-api:runtime-organization-models.read` on worktree runtime renewal.
   */
  issuance: 'grant' | 'token_exchange' | 'bot_mint' | 'runtime_lease';
  /**
   * The scopes a token for this may be exchanged for: the delegated `token_exchange` scopes, or a
   * renewable runtime delegation target such as `kilo-gateway:inference`. A consent to this scope
   * covers them: the consent row stores only this scope, and the exchange derives the delegation
   * from this field when it runs, so a withdrawn consent ends both.
   */
  delegatesTo: readonly string[];
  /**
   * The one consent line a third-party client's consent screen shows for this scope (design 5.9),
   * exactly when a third-party client can ask for it at `/authorize`; otherwise null. A new line
   * needs a new consent from each client.
   */
  consentText: string | null;
  /**
   * Whether the web BFF's browser session may mint this scope for its account. Only a grant scope
   * whose allowed clients include `kilo-web` sets it; the client derives its allowlist from here.
   */
  browserSessionMint?: true;
  /**
   * Whether a burst of concurrent same-key browser-session mints may coalesce onto one UTS call.
   * Implies `browserSessionMint`.
   */
  browserSessionCoalescable?: true;
};

/** Scopes that hand out a one-shot capability (an export, a disconnect) live 5 minutes. */
const SHORT_LIFETIME_SECONDS = 300;

/** The scope the account API needs to create, list and revoke the caller's own PATs. */
export const UTS_PATS_MANAGE_SCOPE = 'uts:pats.manage';
/** The scope the account API needs to manage an organization's bot keys. */
export const UTS_BOT_KEYS_MANAGE_SCOPE = 'uts:bot-keys.manage';
/**
 * Read the caller's own profile, balance and usage on the Kilo API (`GET /api/profile`,
 * `/api/profile/balance`, `/api/profile/usage`, and the `user.getMe`, `user.getBalance`,
 * `user.getContextBalance`, `user.getProfileLinks`, `user.hasGatewayUsage`,
 * `user.getNotificationPreferences`, and `user.getNotificationHistory` tRPC reads). It does not
 * cover `/api/user`, which stays on the legacy credential.
 */
export const KILO_API_PROFILE_READ_SCOPE = 'kilo-api:profile.read';

export const KILO_API_INDEXING_SCOPES = {
  enabled: 'kilo-api:indexing.enabled',
  manifest: 'kilo-api:indexing.manifest',
  search: 'kilo-api:indexing.search',
  upsert: 'kilo-api:indexing.upsert',
  delete: 'kilo-api:indexing.delete',
} as const;

/**
 * The mobile home-screen widget's two Kilo API routes: read the widget snapshot
 * (`GET /api/mobile/widgets`) and register or remove the widget's own push token
 * (`POST /api/mobile/widgets/push-token`). The mobile app's grant lists it so that the app can
 * exchange that grant for a widget grant that holds only this scope (`home-widget.ts`); the
 * widget never holds the app's grant. The token's `org` claim, when present, is the organization
 * the widget shows; without one the widget is personal.
 */
export const KILO_API_HOME_WIDGET_SCOPE = 'kilo-api:home-widget.use';
/** The user's security view on the web app: sessions, devices, sign-in methods, audit events. */
export const UTS_SECURITY_READ_SCOPE = 'uts:security.read';
/**
 * The web BFF's bootstrap scope at its code exchange: reads the caller's own browser session
 * (status, sign-in time and methods, expiry), with no account change.
 */
export const UTS_BROWSER_SESSION_READ_SCOPE = 'uts:browser-session.read';
/** Shared between the CLI, mobile app and development web overrides for grant exchange. */
export const SESSION_SYNC_GRANTS_EXCHANGE_SCOPE = 'session-sync:grants.exchange';
/** The mobile app's notification badge read scope. */
export const NOTIFICATIONS_BADGES_READ_SCOPE = 'notifications:badges.read';
/** The mobile app's notification badge write scope. */
export const NOTIFICATIONS_BADGES_WRITE_SCOPE = 'notifications:badges.write';
/**
 * OpenID Connect sign-in (OIDC Core 1.0): an `id_token` and `/userinfo` naming the account. The
 * wire scope `openid` maps here; its claims are the account id (`sub`) alone.
 */
export const UTS_OPENID_SCOPE = 'uts:openid';
/** The wire scopes `openid email`: the `openid` claims plus `email` and `email_verified`. */
export const UTS_OPENID_EMAIL_SCOPE = 'uts:openid.email';
export type UtsOidcScope = typeof UTS_OPENID_SCOPE | typeof UTS_OPENID_EMAIL_SCOPE;

/**
 * The OIDC wire scopes UTS publishes. A client asks for these words, never the `uts:` scopes they
 * map to; the account's profile stays with the web app, so there is no `profile` scope.
 */
export const OIDC_WIRE_SCOPES = ['openid', 'email'] as const;
export type OidcWireScope = (typeof OIDC_WIRE_SCOPES)[number];

function isOidcWireScope(word: string): word is OidcWireScope {
  return OIDC_WIRE_SCOPES.some(wire => wire === word);
}

/**
 * The one UTS scope the OIDC words among `words` (a request's space-separated scope) map to: null
 * when it names no OIDC word, `uts:openid` for `openid`, `uts:openid.email` for `openid` and
 * `email` in any order, and `invalid` for `email` without `openid` or a repeated OIDC word.
 * Words that are not OIDC wire scopes are left to the caller.
 */
export function oidcScopeOfWire(words: readonly string[]): UtsOidcScope | null | 'invalid' {
  const oidcWords = words.filter(isOidcWireScope);
  if (oidcWords.length === 0) return null;
  if (new Set(oidcWords).size !== oidcWords.length || !oidcWords.includes('openid')) {
    return 'invalid';
  }
  return oidcWords.includes('email') ? UTS_OPENID_EMAIL_SCOPE : UTS_OPENID_SCOPE;
}

export function isOidcScope(scope: string): scope is UtsOidcScope {
  return scope === UTS_OPENID_SCOPE || scope === UTS_OPENID_EMAIL_SCOPE;
}

/**
 * The standard OIDC scope words (OIDC Core 5.4 and 11) UTS serves nothing for. OIDC Core 3.1.2.1
 * says an OpenID request's scope values that are not understood are ignored, and generic OIDC
 * libraries send these by default.
 */
const UNSERVED_OIDC_WIRE_SCOPES: ReadonlySet<string> = new Set([
  'profile',
  'offline_access',
  'address',
  'phone',
]);

export function isUnservedOidcWireScope(word: string): boolean {
  return UNSERVED_OIDC_WIRE_SCOPES.has(word);
}

/** The `scope` value a token response names a granted scope by: the wire words of an OIDC scope. */
export function wireScopeOf(scope: string): string {
  if (scope === UTS_OPENID_EMAIL_SCOPE) return OIDC_WIRE_SCOPES.join(' ');
  return scope === UTS_OPENID_SCOPE ? 'openid' : scope;
}

/** Whether a grant of `allowed` covers `scope`; `openid email` covers the narrower `openid`. */
export function grantCoversScope(allowed: readonly string[], scope: string): boolean {
  return (
    allowed.includes(scope) ||
    (scope === UTS_OPENID_SCOPE && allowed.includes(UTS_OPENID_EMAIL_SCOPE))
  );
}

/** The optional claims an OIDC scope releases in the `id_token` and at `/userinfo`. */
export function oidcClaimsOf(scope: string): { email: boolean } {
  return { email: scope === UTS_OPENID_EMAIL_SCOPE };
}

export const KILO_API_CLOUD_AGENT_SESSIONS_READ_SCOPE = 'kilo-api:cloud-agent.sessions.read';
export const KILO_API_CLOUD_AGENT_SESSIONS_WRITE_SCOPE = 'kilo-api:cloud-agent.sessions.write';
/** Effectful personal Cloud Agent history hydration. */
export const KILO_API_CLOUD_AGENT_SESSION_HISTORY_HYDRATE_SCOPE =
  'kilo-api:cloud-agent.session-history.hydrate';
/** Effectful organization Cloud Agent history hydration. */
export const KILO_API_CLOUD_AGENT_ORG_SESSION_HISTORY_HYDRATE_SCOPE =
  'kilo-api:cloud-agent.org-session-history.hydrate';
/** The browser-session ticket scopes for one Cloud Agent session's stream and terminal. */
export const CLOUD_AGENT_STREAM_TICKET_SCOPE = 'cloud-agent-next:stream';
export const CLOUD_AGENT_TERMINAL_TICKET_SCOPE = 'cloud-agent-next:terminal';
/** The control-token scope to read a Cloud Agent session. */
export const CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE = 'cloud-agent-next:sessions.read';
/** The control-token scope to preview a Cloud Agent session. */
export const CLOUD_AGENT_NEXT_SESSIONS_PREVIEW_SCOPE = 'cloud-agent-next:sessions.preview';
/** The control-token scope to write a Cloud Agent session. */
export const CLOUD_AGENT_NEXT_SESSIONS_WRITE_SCOPE = 'cloud-agent-next:sessions.write';
/** The control-token scope to delete a Cloud Agent session. */
export const CLOUD_AGENT_NEXT_SESSIONS_DELETE_SCOPE = 'cloud-agent-next:sessions.delete';
/** The caller's own personal environment build status and logs. */
export const CLOUD_AGENT_NEXT_ENVIRONMENT_BUILD_READ_SCOPE =
  'cloud-agent-next:environment-build.read';
/** Pending interactions of a personal Cloud Agent session. */
export const CLOUD_AGENT_NEXT_PENDING_INTERACTIONS_READ_SCOPE =
  'cloud-agent-next:pending-interactions.read';
/** One stored send result of a personal Cloud Agent session. */
export const CLOUD_AGENT_NEXT_MESSAGE_RESULT_READ_SCOPE = 'cloud-agent-next:message-result.read';
/** One stored send result of an organization Cloud Agent session. */
export const CLOUD_AGENT_NEXT_ORG_MESSAGE_RESULT_READ_SCOPE =
  'cloud-agent-next:org-message-result.read';
/** One page of a personal Cloud Agent session's history (effectful first read). */
export const CLOUD_AGENT_NEXT_SESSION_HISTORY_HYDRATE_SCOPE =
  'cloud-agent-next:session-history.hydrate';
/** One page of an organization Cloud Agent session's history (effectful first read). */
export const CLOUD_AGENT_NEXT_ORG_SESSION_HISTORY_HYDRATE_SCOPE =
  'cloud-agent-next:org-session-history.hydrate';
/** The preview host options of one personal Cloud Agent session or worktree. */
export const CLOUD_AGENT_NEXT_PREVIEW_OPTIONS_READ_SCOPE = 'cloud-agent-next:preview-options.read';
/** The sandbox allocation offers one tenant is shown before saving a choice. */
export const CLOUD_AGENT_NEXT_ALLOCATION_OFFERS_READ_SCOPE =
  'cloud-agent-next:allocation-offers.read';
/** Deleting the sole remaining session of a personal worktree. */
export const CLOUD_AGENT_NEXT_WORKTREES_DELETE_SOLE_SESSION_SCOPE =
  'cloud-agent-next:worktrees.delete-sole-session';
/** Deleting one personal hosted workspace session and its owned descendants. */
export const CLOUD_AGENT_NEXT_HOSTED_WORKSPACE_SESSIONS_DELETE_PERSONAL_SCOPE =
  'cloud-agent-next:hosted-workspace-sessions.delete-personal';

function sessionRoutePolicy<const Org extends 'forbidden' | 'required'>(scope: string, org: Org) {
  return { scope, requiresSession: true, org } as const;
}

/**
 * The canonical `{ scope, requiresSession, org }` route policies for the Cloud Agent Next UTS
 * gates, shared by the Worker's auth gates and the socket revocation checker.
 */
export const CLOUD_AGENT_NEXT_UTS_ROUTE_POLICIES = {
  sessionsRead: sessionRoutePolicy(CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE, 'forbidden'),
  sessionsWrite: sessionRoutePolicy(CLOUD_AGENT_NEXT_SESSIONS_WRITE_SCOPE, 'forbidden'),
  sessionsDelete: sessionRoutePolicy(CLOUD_AGENT_NEXT_SESSIONS_DELETE_SCOPE, 'forbidden'),
  sessionsReadOrg: sessionRoutePolicy(CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE, 'required'),
  sessionsWriteOrg: sessionRoutePolicy(CLOUD_AGENT_NEXT_SESSIONS_WRITE_SCOPE, 'required'),
  sessionsDeleteOrg: sessionRoutePolicy(CLOUD_AGENT_NEXT_SESSIONS_DELETE_SCOPE, 'required'),
  pendingInteractionsRead: sessionRoutePolicy(
    CLOUD_AGENT_NEXT_PENDING_INTERACTIONS_READ_SCOPE,
    'forbidden'
  ),
  previewOptionsRead: sessionRoutePolicy(CLOUD_AGENT_NEXT_PREVIEW_OPTIONS_READ_SCOPE, 'forbidden'),
  orgMessageResultRead: sessionRoutePolicy(
    CLOUD_AGENT_NEXT_ORG_MESSAGE_RESULT_READ_SCOPE,
    'required'
  ),
  allocationOffersRead: sessionRoutePolicy(
    CLOUD_AGENT_NEXT_ALLOCATION_OFFERS_READ_SCOPE,
    'required'
  ),
  personalMessageResultRead: sessionRoutePolicy(
    CLOUD_AGENT_NEXT_MESSAGE_RESULT_READ_SCOPE,
    'forbidden'
  ),
  personalSessionHistoryHydrate: sessionRoutePolicy(
    CLOUD_AGENT_NEXT_SESSION_HISTORY_HYDRATE_SCOPE,
    'forbidden'
  ),
  organizationSessionHistoryHydrate: sessionRoutePolicy(
    CLOUD_AGENT_NEXT_ORG_SESSION_HISTORY_HYDRATE_SCOPE,
    'required'
  ),
  soleWorktreeDelete: sessionRoutePolicy(
    CLOUD_AGENT_NEXT_WORKTREES_DELETE_SOLE_SESSION_SCOPE,
    'forbidden'
  ),
  personalEnvironmentBuildRead: sessionRoutePolicy(
    CLOUD_AGENT_NEXT_ENVIRONMENT_BUILD_READ_SCOPE,
    'forbidden'
  ),
  hostedWorkspaceSessionDeletePersonal: sessionRoutePolicy(
    CLOUD_AGENT_NEXT_HOSTED_WORKSPACE_SESSIONS_DELETE_PERSONAL_SCOPE,
    'forbidden'
  ),
} as const;

/**
 * The exact scopes of an extension grant for one selected organization's Cloud Agents. Kept in
 * lexicographic order because `authorize` sorts requested scopes before `issueCode` checks the
 * canonical list positionally.
 */
export const KILO_EXTENSION_ORG_AGENT_SCOPES = [
  KILO_API_CLOUD_AGENT_ORG_SESSION_HISTORY_HYDRATE_SCOPE,
  KILO_API_CLOUD_AGENT_SESSIONS_READ_SCOPE,
  KILO_API_CLOUD_AGENT_SESSIONS_WRITE_SCOPE,
] as const;

/** The organization grant scopes shipped by extension builds before organization history hydration. */
export const KILO_EXTENSION_ORG_AGENT_LEGACY_SCOPES = [
  KILO_API_CLOUD_AGENT_SESSIONS_READ_SCOPE,
  KILO_API_CLOUD_AGENT_SESSIONS_WRITE_SCOPE,
] as const;

/** The audience of Kilo MCP (`services/kilo-mcp`), the resource server of MCP clients. */
export const KILO_MCP_AUDIENCE = 'kilo-mcp';
/**
 * Read the Kilo tool catalog through Kilo MCP. One of the scopes Kilo MCP advertises, alongside
 * catalog invoke and optional org pending interactions; it delegates to `kilo-api:mcp.read`.
 */
export const KILO_MCP_CATALOG_READ_SCOPE = 'kilo-mcp:catalog.read';
/**
 * The Kilo API reads that Kilo MCP makes for its subject (design 5.9): the tool catalog and the
 * global `models.preferred` and `models.providerNames` queries, with no user, organization, usage
 * or billing data. Minted only by the broker exchange, with `act` naming Kilo MCP.
 */
export const KILO_API_MCP_READ_SCOPE = 'kilo-api:mcp.read';
/** Third-party consent to invoke the non-guarded Kilo MCP catalog. */
export const KILO_MCP_CATALOG_INVOKE_SCOPE = 'kilo-mcp:catalog.invoke';
/**
 * The Kilo API call a `kilo-mcp:catalog.invoke` consent delegates to. One token names one exact
 * non-guarded procedure path in its signed `target`; admin and debug actions stay excluded at
 * every layer, and an input organization must match the grant's signed tenant.
 */
export const KILO_API_MCP_CALL_SCOPE = 'kilo-api:mcp.call';
export const KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE =
  'kilo-api:cloud-agent.pending-interactions.read';
export const KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE =
  'kilo-mcp:cloud-agent.pending-interactions.read';
export const KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE =
  'kilo-api:mcp.cloud-agent.pending-interactions.read';

/** The web app's custom-router REST reads (`/api/auto-routing/custom-routers`). */
export const KILO_API_AUTO_ROUTING_READ_SCOPE = 'kilo-api:auto-routing.read';
/** The web app's custom-router REST writes, including client entries. */
export const KILO_API_AUTO_ROUTING_WRITE_SCOPE = 'kilo-api:auto-routing.write';

/**
 * The UTS scope each opted-in Kilo API route requires. A route names one of these in code; no
 * request value selects it. Every scope is registered in `UTS_SCOPE_REGISTRY` before UTS mints it.
 */
export const KILO_API_UTS_SCOPES = {
  /** `GET /api/profile`, `/api/profile/balance`, `/api/profile/usage`. */
  profileRead: KILO_API_PROFILE_READ_SCOPE,
  /** `GET /api/users/notifications`. */
  notificationsRead: `${KILO_API_AUDIENCE}:notifications.read`,
  /** This mobile session's push and Live Activity registrations. */
  deliveryManage: `${KILO_API_AUDIENCE}:delivery.manage`,
  /** `GET /api/organizations` and the organization settings reads under `/api/organizations/[id]`. */
  organizationsRead: `${KILO_API_AUDIENCE}:organizations.read`,
  /**
   * The organization settings, modes, groups and guardrails writes, and
   * `POST /api/organizations/[id]/guardrails/mcp-connections`.
   */
  organizationsWrite: `${KILO_API_AUDIENCE}:organizations.write`,
  permissionPolicyRead: `${KILO_API_AUDIENCE}:permission-policy.read`,
  /** `GET /api/auto-routing/mode`. */
  autoRoutingRead: KILO_API_AUTO_ROUTING_READ_SCOPE,
  /** `PUT /api/auto-routing/mode`. */
  autoRoutingWrite: KILO_API_AUTO_ROUTING_WRITE_SCOPE,
  /** `POST /api/upload-cli-session-blob-v2`. */
  sessionsWrite: `${KILO_API_AUDIENCE}:sessions.write`,
  /** `POST /api/shell-security/analyze`. */
  shellSecurityAnalyze: `${KILO_API_AUDIENCE}:shell-security.analyze`,
  /** `POST /feedback`. */
  feedbackWrite: `${KILO_API_AUDIENCE}:feedback.write`,
  /** `POST /api/profile/redeem-promocode`; the route also requires a UTS session, so no PAT. */
  creditsRedeem: `${KILO_API_AUDIENCE}:credits.redeem`,
  /**
   * The Cloud Agent session reads: the active-session list and instances, the CLI session lists
   * and transcripts, preview and environment state, and stream tickets.
   */
  cloudAgentSessionsRead: KILO_API_CLOUD_AGENT_SESSIONS_READ_SCOPE,
  /** Cloud Agent session, worktree, preview and environment actions. */
  cloudAgentSessionsWrite: KILO_API_CLOUD_AGENT_SESSIONS_WRITE_SCOPE,
  /** `modelPreferences.setLastSelected`, `clearLastSelected`, `addFavorite`, `removeFavorite`, `setFavorites`. */
  modelPreferencesWrite: `${KILO_API_AUDIENCE}:model-preferences.write`,
  /** `POST /api/exa/[...path]`, the Web app's Exa proxy. */
  exaSearch: `${KILO_API_AUDIENCE}:exa.search`,
  ...KILO_API_INDEXING_SCOPES,
  hostedRepositoriesRead: `${KILO_API_AUDIENCE}:cloud-agent.repositories.read`,
  /** The mobile app's personal Cloud Agent history hydration (effectful first page). */
  cloudAgentSessionHistoryHydrate: KILO_API_CLOUD_AGENT_SESSION_HISTORY_HYDRATE_SCOPE,
  /** Organization Cloud Agent history hydration for a forwarded organization-bound grant. */
  cloudAgentOrgSessionHistoryHydrate: KILO_API_CLOUD_AGENT_ORG_SESSION_HISTORY_HYDRATE_SCOPE,
  homeWidgetUse: KILO_API_HOME_WIDGET_SCOPE,
  cloudAgentPendingInteractionsRead: KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  accountSecurityRead: `${KILO_API_AUDIENCE}:account-security.read`,
  accountSecurityWrite: `${KILO_API_AUDIENCE}:account-security.write`,
  agentBriefingRead: `${KILO_API_AUDIENCE}:agent-briefing.read`,
  agentBriefingWrite: `${KILO_API_AUDIENCE}:agent-briefing.write`,
  agentProfilesRead: `${KILO_API_AUDIENCE}:agent-profiles.read`,
  agentProfilesWrite: `${KILO_API_AUDIENCE}:agent-profiles.write`,
  billingRead: `${KILO_API_AUDIENCE}:billing.read`,
  billingWrite: `${KILO_API_AUDIENCE}:billing.write`,
  byokRead: `${KILO_API_AUDIENCE}:byok.read`,
  byokWrite: `${KILO_API_AUDIENCE}:byok.write`,
  codeReviewsRead: `${KILO_API_AUDIENCE}:code-reviews.read`,
  codeReviewsWrite: `${KILO_API_AUDIENCE}:code-reviews.write`,
  codeReviewsDispatch: `${KILO_API_AUDIENCE}:code-reviews.dispatch`,
  usageAnalyticsSelfRead: `${KILO_API_AUDIENCE}:usage-analytics.self.read`,
  kiloChatUse: `${KILO_API_AUDIENCE}:kilo-chat.use`,
  /** The model catalog and the caller's preferences: `modelPreferences.get`, `models.*`. */
  modelsRead: `${KILO_API_AUDIENCE}:models.read`,
  /**
   * The model-preference read an existing `kilo-extension` grant still holds. Kept registered so a
   * stored grant's scope stays valid, and accepted as the alternate policy of
   * `modelPreferences.get` until those grants rotate.
   */
  modelPreferencesRead: `${KILO_API_AUDIENCE}:model-preferences.read`,
  organizationsAuditRead: `${KILO_API_AUDIENCE}:organizations.audit.read`,
  organizationsBillingRead: `${KILO_API_AUDIENCE}:organizations.billing.read`,
  organizationsBillingWrite: `${KILO_API_AUDIENCE}:organizations.billing.write`,
  /** Organization creation: an account-level write with no target organization yet. */
  organizationsCreate: `${KILO_API_AUDIENCE}:organizations.create`,
  organizationsIntegrationsWrite: `${KILO_API_AUDIENCE}:organizations.integrations.write`,
  organizationsMembersWrite: `${KILO_API_AUDIENCE}:organizations.members.write`,
  /** The CLI's MCP connection guardrail report for one organization. */
  organizationsMcpGuardrailsWrite: `${KILO_API_AUDIENCE}:organizations.mcp-guardrails.write`,
  profileWrite: `${KILO_API_AUDIENCE}:profile.write`,
  pullRequestsMerge: `${KILO_API_AUDIENCE}:pull-requests.merge`,
  pullRequestsRead: `${KILO_API_AUDIENCE}:pull-requests.read`,
  pullRequestsWrite: `${KILO_API_AUDIENCE}:pull-requests.write`,
  securityAgentRead: `${KILO_API_AUDIENCE}:security-agent.read`,
  securityAgentWrite: `${KILO_API_AUDIENCE}:security-agent.write`,
  todosRead: `${KILO_API_AUDIENCE}:todos.read`,
  todosWrite: `${KILO_API_AUDIENCE}:todos.write`,
  webhooksRead: `${KILO_API_AUDIENCE}:webhooks.read`,
  webhooksWrite: `${KILO_API_AUDIENCE}:webhooks.write`,
} as const;
export type KiloApiUtsScope =
  | (typeof KILO_API_UTS_SCOPES)[keyof typeof KILO_API_UTS_SCOPES]
  | typeof KILO_API_MCP_READ_SCOPE
  | typeof KILO_API_MCP_CALL_SCOPE
  | typeof KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE
  | typeof KILO_API_RUNTIME_ORGANIZATION_MODELS_SCOPE;

/**
 * The web app's Kilo Chat credential: the browser session mints it for the Kilo Chat service
 * origin, and that service takes it on every chat read and write.
 */
export const KILO_CHAT_USE_SCOPE = 'kilo-chat:chat.use';
/**
 * Subscribe to the caller's own event stream (`services/event-service`). Shared by the scope
 * registry, the event-service UTS gate, and the mobile token issuer.
 */
export const EVENT_SERVICE_SUBSCRIBE_SCOPE = 'event-service:events.subscribe';
/** Use the tools of the `pages` production deployment, the first-party Pages service. */
export const PAGES_TOOLS_USE_SCOPE = PAGES_DEPLOYMENTS[PAGES_AUDIENCE].utsScope;
/** Use the tools of the `pages-dev` deployment, the first-party Pages service. */
export const PAGES_DEV_TOOLS_USE_SCOPE = PAGES_DEPLOYMENTS[PAGES_DEV_AUDIENCE].utsScope;
/**
 * The consent line of `kilo-mcp:catalog.read`. It covers exactly what `kilo-api:mcp.read`, the
 * scope it delegates to, reads; a later permission needs a new line and a new consent.
 */
export const KILO_MCP_CATALOG_CONSENT_TEXT =
  "Read your Kilo tool catalog and Kilo's global preferred models and model provider names through Kilo MCP";
/** Consent for the full non-guarded invoke surface, distinct from the read-only grant. */
export const KILO_MCP_CATALOG_INVOKE_CONSENT_TEXT =
  'Let this app use the full Kilo API through Kilo MCP to read data and take actions. ' +
  'Admin and debug actions are excluded.';

export { AI_ATTRIBUTION_AUDIENCE };
export const AI_ATTRIBUTION_IDENTITY_READ_SCOPE = `${AI_ATTRIBUTION_AUDIENCE}:identity.read`;
export const AI_ATTRIBUTION_ATTRIBUTIONS_WRITE_SCOPE = `${AI_ATTRIBUTION_AUDIENCE}:attributions.write`;

/** The audience of the AI gateway (`apps/ai-gateway`), the one gateway user resource. */
export { KILO_GATEWAY_AUDIENCE };
/**
 * Use the AI gateway as the token's subject: inference and the authenticated model catalog and
 * model validation reads. The browser extension runs Chat inference and reads the model catalog
 * through the web app's `/api/gateway/*` rewrite. It adds no organization: the gateway checks the
 * organization a request names against the subject's membership itself, and no actor (`act`) or
 * legacy org-model expansion is carried.
 */
export { KILO_GATEWAY_INFERENCE_SCOPE };
export const KILO_GATEWAY_PROFILE_READ_SCOPE = 'kilo-gateway:profile.read';

/**
 * The one renewable runtime delegation scope pair: the subject token holds
 * `kilo-api:cloud-agent.sessions.write` and the delegated token is granted
 * `kilo-gateway:inference`. Creation and renewal/rotation both check this pair.
 */
export const UTS_RUNTIME_DELEGATION_SCOPES = {
  subjectScope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  targetScope: KILO_GATEWAY_INFERENCE_SCOPE,
} as const;

export function isRuntimeDelegationScopePair(pair: {
  subjectScope: string;
  targetScope: string;
}): boolean {
  return (
    pair.subjectScope === UTS_RUNTIME_DELEGATION_SCOPES.subjectScope &&
    pair.targetScope === UTS_RUNTIME_DELEGATION_SCOPES.targetScope
  );
}

export const UTS_PREREGISTERED_THIRD_PARTY_SCOPES = [
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_GATEWAY_PROFILE_READ_SCOPE,
] as const;

/** User operations on the auto-routing Worker, separate from its STS and Web API scopes. */
export const AUTO_ROUTING_UTS_AUDIENCE = 'auto-routing';
export const AUTO_ROUTING_UTS_SCOPES = {
  decide: `${AUTO_ROUTING_UTS_AUDIENCE}:custom-router.decide`,
  evalPlan: `${AUTO_ROUTING_UTS_AUDIENCE}:custom-router.eval-plan`,
  evalCase: `${AUTO_ROUTING_UTS_AUDIENCE}:custom-router.eval-case`,
  evalResult: `${AUTO_ROUTING_UTS_AUDIENCE}:custom-router.eval-result`,
} as const;

export const KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE = 'kilo-gateway:benchmark-catalog.read';
export const KILO_API_BENCHMARK_CATALOG_SCOPE = 'kilo-api:benchmark-catalog.read';
export const KILO_API_WATCH_CATALOG_SCOPE = 'kilo-api:bouncer-watch-catalog.read';
/** The four scopes granted to the auto-routing-benchmark bot, as one canonical allow-list. */
export const BENCHMARK_BOT_SCOPES = {
  gatewayInference: KILO_GATEWAY_INFERENCE_SCOPE,
  gatewayCatalog: KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE,
  apiCatalog: KILO_API_BENCHMARK_CATALOG_SCOPE,
  apiAutoRoutingRead: KILO_API_AUTO_ROUTING_READ_SCOPE,
} as const;

/**
 * The account-wide live instance roster of `kilo remote` (the web and native instance picker).
 * Explicitly account-wide: the answer lists every CLI attached to the account, including
 * heartbeats that no session names, so no single session can bound it. Only a first-party
 * client of the caller's live browser session mints it; ending that session (`sid`) or the
 * account revokes it.
 */
export const SESSION_INGEST_INSTANCES_READ_SCOPE = 'session-ingest:instances.read';

/**
 * The Bitbucket Code Reviewer's git-token-service operations, one scope each. Only the
 * organization's Code Reviewer workflow grant (purpose `git-forge`) holds them: an owner, admin or
 * billing manager gives it when enabling Code Reviewer, and the Worker accepts a token only for
 * the grant stored on the live integration.
 */
export const BITBUCKET_CODE_REVIEW_SCOPES = {
  pullRequest: 'git-token-service:bitbucket.code-review.pull-request',
  webhookEnsure: 'git-token-service:bitbucket.code-review.webhooks.ensure',
  webhookDelete: 'git-token-service:bitbucket.code-review.webhooks.delete',
} as const;

export const GITHUB_USER_TOKEN_SCOPE = 'git-token-service:github-user-authorizations.read';
export const GITHUB_USER_DISCONNECT_SCOPE =
  'git-token-service:github-user-authorizations.disconnect';
export const GITLAB_CREDENTIALS_READ_SCOPE = 'git-token-service:gitlab.credentials.read';
export const BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE =
  'git-token-service:bitbucket.workspace-access-token';
export const BITBUCKET_REPOSITORIES_READ_SCOPE = 'git-token-service:bitbucket.repositories.read';

/**
 * One exact tenant's live session roster for the Web picker: the caller's
 * personal sessions, or the sessions of the one organization the request names.
 * Never account-wide — unlike the instance roster above, the answer is bounded
 * to the selected tenant and rechecks the caller's live membership. Only the
 * web BFF mints it from the caller's live browser session (`sid`).
 */
export const SESSION_INGEST_ACTIVE_SESSIONS_READ_SCOPE = 'session-ingest:active-sessions.read';
export const SESSION_INGEST_LIVE_COMMAND_SCOPE = 'session-ingest:live.command';

/**
 * One personal session's rename relay: after the Web rename commits the title, the BFF notifies
 * the owning CLI. The receiver checks the committed title and the personal owner before delivery.
 */
export const SESSION_INGEST_RENAME_NOTIFY_SCOPE = 'session-ingest:sessions.rename-notify';

/** Scopes that change credentials. No PAT or bot key may carry one, so a PAT never makes a PAT. */
export const UTS_CREDENTIAL_SCOPES: readonly string[] = [
  UTS_PATS_MANAGE_SCOPE,
  UTS_BOT_KEYS_MANAGE_SCOPE,
  GITHUB_USER_DISCONNECT_SCOPE,
];

/**
 * The account API acts on the caller's session: every action reads the session its `sid` names, a
 * CLI grant or the web BFF's browser session. The BFF manages PATs and bot keys for its signed-in
 * user (design 5.5), always as the subject of that session.
 */
const ACCOUNT_API = {
  audience: UTS_ACCOUNT_AUDIENCE,
  maxLifetimeSeconds: UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
  allowedClients: [CLI, BFF],
  subjects: { kind: 'any_user' },
  thirdPartySafe: false,
  stepUp: false,
  patEligible: false,
  privileged: false,
  requiresSession: true,
  requiresOrgClaim: false,
  delegable: false,
  issuance: 'grant',
  delegatesTo: [],
  consentText: null,
  browserSessionMint: true,
} as const satisfies UtsScopeEntry;

/**
 * A first-party scope of a Kilo service that no PAT carries and no delegated token carries: any
 * user unless `orgRoles` limits it to the members of the bound organization, no step-up, not
 * privileged, 10 minutes unless `lifetimeSeconds` says less. A `staffList` names the people who
 * may hold it instead of a user class. A privileged scope needs a passkey step-up at this mint,
 * unless the Web action that alone mints it binds a target-bound step-up itself
 * (`UTS_RECOVERY_CLEAR_SCOPE`).
 */
function firstPartyScope(
  audience: string,
  allowedClients: readonly string[],
  options: {
    requiresSession: boolean;
    lifetimeSeconds?: number;
    orgRoles?: 'any' | readonly UtsOrgRole[];
    delegatesTo?: readonly string[];
    accountOnly?: boolean;
    sandboxDestination?: true;
    staffList?: string;
    stepUp?: boolean;
    privileged?: boolean;
    browserSessionMint?: true;
    browserSessionCoalescable?: true;
  }
): UtsScopeEntry {
  return {
    audience,
    maxLifetimeSeconds: options.lifetimeSeconds ?? UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
    allowedClients,
    subjects:
      options.staffList !== undefined
        ? { kind: 'staff', list: options.staffList }
        : options.orgRoles === undefined
          ? { kind: 'any_user' }
          : { kind: 'org_member', roles: options.orgRoles },
    thirdPartySafe: false,
    stepUp: options.stepUp ?? false,
    patEligible: false,
    privileged: options.privileged ?? false,
    requiresSession: options.requiresSession,
    requiresOrgClaim: options.orgRoles !== undefined,
    ...(options.accountOnly === true ? { accountOnly: true } : {}),
    ...(options.sandboxDestination === true ? { sandboxDestination: true } : {}),
    ...(options.browserSessionMint === true ? { browserSessionMint: true } : {}),
    ...(options.browserSessionCoalescable === true ? { browserSessionCoalescable: true } : {}),
    delegable: false,
    issuance: 'grant',
    delegatesTo: options.delegatesTo ?? [],
    consentText: null,
  };
}

function orgBotMintScope(audience: string): UtsScopeEntry {
  return {
    ...firstPartyScope(audience, [], {
      requiresSession: false,
      orgRoles: INTERNAL_BOT_ORGANIZATION_ROLES,
    }),
    issuance: 'bot_mint',
  };
}

/** A Bitbucket Code Reviewer operation: minted from its workflow grant, 5 minutes. */
function bitbucketCodeReviewScope(): UtsScopeEntry {
  return firstPartyScope('git-token-service', [BFF], {
    requiresSession: false,
    lifetimeSeconds: SHORT_LIFETIME_SECONDS,
    orgRoles: ORGANIZATION_BILLING_ROLES,
  });
}

function workGrantScope(scope: string, orgRequired = false): UtsScopeEntry {
  return {
    ...firstPartyScope(audienceOfScope(scope), [BFF], {
      requiresSession: true,
      lifetimeSeconds: SHORT_LIFETIME_SECONDS,
      ...(orgRequired ? { orgRoles: 'any' } : {}),
    }),
    delegable: true,
    issuance: 'token_exchange',
  };
}

/** The account-wide live relay ticket mint; its `sid` is the browser/device grant that minted it. */
export const SESSION_INGEST_LIVE_CONNECT_SCOPE = 'session-ingest:live.connect';

export const PERSONAL_RUNTIME_CONTROL_SCOPES = {
  interruptSession: 'cloud-agent-next:sessions.interrupt',
  cancelQueuedMessage: 'cloud-agent-next:queue.cancel',
  answerQuestion: 'cloud-agent-next:questions.answer',
  rejectQuestion: 'cloud-agent-next:questions.reject',
  answerPermission: 'cloud-agent-next:permissions.answer',
} as const;
export type PersonalRuntimeControl = keyof typeof PERSONAL_RUNTIME_CONTROL_SCOPES;
export type PersonalRuntimeControlScope =
  (typeof PERSONAL_RUNTIME_CONTROL_SCOPES)[PersonalRuntimeControl];

export const PERSONAL_RUNTIME_CONTROL_LIFETIME_SECONDS = 60;

export function isPersonalRuntimeControlScope(scope: string): scope is PersonalRuntimeControlScope {
  return Object.values<string>(PERSONAL_RUNTIME_CONTROL_SCOPES).includes(scope);
}

const personalRuntimeControlScope = firstPartyScope('cloud-agent-next', [BFF], {
  requiresSession: true,
  accountOnly: true,
  lifetimeSeconds: PERSONAL_RUNTIME_CONTROL_LIFETIME_SECONDS,
  browserSessionMint: true,
});

/**
 * The three `/v1` Sandbox API capabilities. Each is a single scope a personal access token or an
 * interactive access token can hold, so one credential covers a whole headless workflow without a
 * multi-scope bundle. `read` observes metadata, `use` runs a sandbox end to end, and `config`
 * manages environments and profiles; their exact routes live in the Worker's auditable map.
 */
export const SANDBOX_V1_SCOPES = {
  /** Passive observer: metadata, status, changes, audit, chats, events, turns, interactions. */
  read: 'cloud-agent-next:sandboxes.v1.read',
  /** The headless workflow: create, files, exec, processes, previews, chats, lifecycle. */
  use: 'cloud-agent-next:sandboxes.v1.use',
  /** Environment and profile management, plus the caller's own `/v1/me`. */
  config: 'cloud-agent-next:sandboxes.v1.config',
} as const;
export type SandboxV1Scope = (typeof SANDBOX_V1_SCOPES)[keyof typeof SANDBOX_V1_SCOPES];

/** Every Sandbox v1 capability in canonical order. */
export const SANDBOX_V1_SCOPE_VALUES = Object.values(SANDBOX_V1_SCOPES) as unknown as readonly [
  SandboxV1Scope,
  ...SandboxV1Scope[],
];

export function isSandboxV1Scope(scope: string): scope is SandboxV1Scope {
  return SANDBOX_V1_SCOPE_VALUES.some(value => value === scope);
}

/** Audience and staff scope for `services/internal-read-proxy` token management. */
export const INTERNAL_READ_PROXY_AUDIENCE = STS_READ_PROXY_AUDIENCE;
export const INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE = STS_READ_PROXY_STAFF_MANAGE_SCOPE;

/** The parsed `SANDBOX_V1_ENABLED_IDS` list: every principal, or exact user and organization ids. */
export type SandboxV1Allowlist = {
  /** `*` admits every caller. */
  any: boolean;
  /** Kilo user ids and organization ids. */
  ids: ReadonlySet<string>;
};

/** Splits `SANDBOX_V1_ENABLED_IDS`; an absent or empty value admits nobody. */
export function readSandboxV1Allowlist(value: string | undefined): SandboxV1Allowlist {
  const ids = (value ?? '')
    .split(',')
    .map(id => id.trim())
    .filter(id => id.length > 0);
  return { any: ids.includes('*'), ids: new Set(ids.filter(id => id !== '*')) };
}

/** Whether `userId`, acting personally or for `orgId`, is a named caller. */
export function sandboxV1AllowlistAdmits(
  allowlist: SandboxV1Allowlist,
  userId: string,
  orgId: string | null
): boolean {
  if (allowlist.any) return true;
  if (allowlist.ids.has(userId)) return true;
  return orgId !== null && allowlist.ids.has(orgId);
}

/**
 * A `/v1` capability: a PAT carries it (so no session and no delegation), any user may hold it,
 * and an org bot key never does. The two clients that mint a PAT are the CLI and the web BFF.
 */
function sandboxV1Scope(_scope: string): UtsScopeEntry {
  return {
    ...firstPartyScope('cloud-agent-next', [BFF, CLI], { requiresSession: false }),
    patEligible: true,
    botKeyEligible: false,
  };
}

function kiloApiSessionScope(...clients: string[]): UtsScopeEntry {
  return firstPartyScope(KILO_API_AUDIENCE, clients, { requiresSession: true });
}

export const UTS_SCOPE_REGISTRY: Readonly<Record<string, UtsScopeEntry>> = {
  [KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE]: orgBotMintScope(KILO_GATEWAY_AUDIENCE),
  [KILO_API_BENCHMARK_CATALOG_SCOPE]: orgBotMintScope(KILO_API_AUDIENCE),
  [KILO_API_WATCH_CATALOG_SCOPE]: orgBotMintScope(KILO_API_AUDIENCE),
  [UTS_PATS_MANAGE_SCOPE]: ACCOUNT_API,
  // Only the web BFF mints an organization bot key, and only for the organization its session
  // acts in. UTS does not read an organization membership mirror: it verifies live organization
  // membership and SSO policy at browser-session mint, and enforces live membership, owner/admin
  // role, and SSO policy on every bot-key management route.
  [UTS_BOT_KEYS_MANAGE_SCOPE]: {
    ...ACCOUNT_API,
    allowedClients: [BFF],
    // The route acts for the organization the token names, and the BFF minted it for a member.
    requiresOrgClaim: true,
    subjects: { kind: 'org_member', roles: 'any' },
  },
  [UTS_SECURITY_READ_SCOPE]: firstPartyScope(UTS_ACCOUNT_AUDIENCE, [BFF], {
    requiresSession: true,
  }),
  // OpenID Connect sign-in for third-party clients. A grant with an organization may name one,
  // but neither the `id_token` nor `/userinfo` carries an organization claim.
  [UTS_OPENID_SCOPE]: {
    audience: UTS_ACCOUNT_AUDIENCE,
    maxLifetimeSeconds: UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
    allowedClients: [THIRD_PARTY_CLIENTS],
    subjects: { kind: 'any_user' },
    thirdPartySafe: true,
    stepUp: false,
    patEligible: false,
    privileged: false,
    requiresSession: false,
    requiresOrgClaim: false,
    delegable: false,
    issuance: 'grant',
    delegatesTo: [],
    consentText: 'Your Kilo account ID',
  },
  [UTS_OPENID_EMAIL_SCOPE]: {
    audience: UTS_ACCOUNT_AUDIENCE,
    maxLifetimeSeconds: UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
    allowedClients: [THIRD_PARTY_CLIENTS],
    subjects: { kind: 'any_user' },
    thirdPartySafe: true,
    stepUp: false,
    patEligible: false,
    privileged: false,
    requiresSession: false,
    requiresOrgClaim: false,
    delegable: false,
    issuance: 'grant',
    delegatesTo: [],
    consentText: 'Your Kilo account ID and email address',
  },
  // Self-serve secret CRUD (Step 14): the web BFF mints this from a staff browser session behind
  // an issuer-enforced passkey step-up and forwards it to STS, which verifies the staff member
  // (and, for approvals, super-admin allowlist membership and fresh `auth_time`) itself. Account
  // only, session-bound, five minutes; privileged so every mint is a high-severity audit event.
  [STS_SECRET_CRUD.scope]: {
    ...firstPartyScope('sts', [BFF], {
      requiresSession: true,
      lifetimeSeconds: 300,
      accountOnly: true,
      browserSessionMint: true,
    }),
    stepUp: true,
    privileged: true,
  },
  // The approval half of the same surface: UTS refuses this mint without a fresh passkey
  // step-up on the staff session, so an approval decision always rides a token the issuer
  // itself gated on the ceremony. Privileged so every mint is a high-severity audit event.
  [STS_SECRET_CRUD_APPROVE.scope]: {
    ...firstPartyScope('sts', [BFF], {
      requiresSession: true,
      lifetimeSeconds: 300,
      accountOnly: true,
      browserSessionMint: true,
    }),
    stepUp: true,
    privileged: true,
  },
  // Self-serve internal read-proxy token management: minted by the web BFF from a live admin
  // browser session behind an issuer-enforced WebAuthn passkey step-up (within 10 minutes),
  // account-only, 5 minutes, and never carried by a PAT, bot key, or third-party client. Admin
  // eligibility (`is_admin && can_use_internal_read_proxy`) is gated by the Platform Admins toggle
  // in `apps/web` and re-checked live on every data-plane query, keeping `UTS_STAFF_ACCOUNT_IDS`
  // strictly for break-glass operators (`uts:keys.revoke-kid` and `uts:recovery.clear`).
  [INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE]: {
    ...firstPartyScope(INTERNAL_READ_PROXY_AUDIENCE, [BFF], {
      requiresSession: true,
      lifetimeSeconds: SHORT_LIFETIME_SECONDS,
      accountOnly: true,
      browserSessionMint: true,
    }),
    stepUp: true,
    privileged: true,
  },

  [UTS_BROWSER_SESSION_READ_SCOPE]: firstPartyScope(UTS_ACCOUNT_AUDIENCE, [BFF], {
    requiresSession: true,
  }),
  // The emergency signing-key removal (design 5.7): a staff action behind a passkey step-up,
  // minted only from a live web browser session, and never held by a grant, a PAT or a third
  // party. `POST /internal/keys/revoke-kid` admits it for the `web` workload alone.
  [UTS_KEYS_REVOKE_KID_SCOPE]: firstPartyScope(UTS_ACCOUNT_AUDIENCE, [BFF], {
    requiresSession: true,
    lifetimeSeconds: 300,
    staffList: UTS_KEYS_STAFF_LIST,
    stepUp: true,
    privileged: true,
    browserSessionMint: true,
  }),
  // The credential-recovery clear (0051): the staff action that lifts one account's quarantine
  // after an authority sync refused to prove its credentials. A staff list, a per-browser-session
  // mint, and `POST /internal/recovery/clear` admits it for the `web` workload alone. No UTS
  // step-up: the Web repair binds its own target-bound passkey step-up to the exact account before
  // it mints this token, and the route still re-reads the live session, the staff list and the
  // account's revocation state.
  [UTS_RECOVERY_CLEAR_SCOPE]: firstPartyScope(UTS_ACCOUNT_AUDIENCE, [BFF], {
    requiresSession: true,
    lifetimeSeconds: 300,
    staffList: UTS_KEYS_STAFF_LIST,
    privileged: true,
    browserSessionMint: true,
  }),
  [KILO_API_PROFILE_READ_SCOPE]: {
    audience: KILO_API_AUDIENCE,
    sandboxDestination: true,
    maxLifetimeSeconds: UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
    allowedClients: [CLI, MOBILE, EXTENSION, PI],
    subjects: { kind: 'any_user' },
    thirdPartySafe: false,
    stepUp: false,
    patEligible: false,
    privileged: false,
    requiresSession: false,
    requiresOrgClaim: false,
    delegable: false,
    issuance: 'grant',
    delegatesTo: [],
    consentText: null,
  },
  // The Kilo API routes (phase 4 caller map). Each route keeps its own authorization and
  // resource checks; there is no generic write scope.
  //
  // The web BFF (`kilo-web`) also mints a scope from its signed-in browser session for a managed
  // client that has no UTS client yet: one scope, 10 minutes, session-bound and revocable. It
  // never widens the registry minimum; the receiver still re-reads the resource and its owner.
  [KILO_API_UTS_SCOPES.accountSecurityRead]: kiloApiSessionScope(MOBILE),
  [KILO_API_UTS_SCOPES.accountSecurityWrite]: kiloApiSessionScope(MOBILE),
  [KILO_API_UTS_SCOPES.agentBriefingRead]: kiloApiSessionScope(MOBILE),
  [KILO_API_UTS_SCOPES.agentBriefingWrite]: kiloApiSessionScope(MOBILE),
  [KILO_API_UTS_SCOPES.agentProfilesRead]: kiloApiSessionScope(MOBILE),
  [KILO_API_UTS_SCOPES.agentProfilesWrite]: kiloApiSessionScope(MOBILE),
  [KILO_API_UTS_SCOPES.billingRead]: kiloApiSessionScope(MOBILE, CLI),
  [KILO_API_UTS_SCOPES.billingWrite]: kiloApiSessionScope(MOBILE),
  [KILO_API_UTS_SCOPES.byokRead]: kiloApiSessionScope(MOBILE, CLI),
  [KILO_API_UTS_SCOPES.byokWrite]: kiloApiSessionScope(MOBILE),
  [KILO_API_UTS_SCOPES.codeReviewsRead]: kiloApiSessionScope(MOBILE),
  [KILO_API_UTS_SCOPES.codeReviewsWrite]: kiloApiSessionScope(MOBILE),
  [KILO_API_UTS_SCOPES.codeReviewsDispatch]: orgBotMintScope(KILO_API_AUDIENCE),
  [KILO_API_UTS_SCOPES.usageAnalyticsSelfRead]: orgBotMintScope(KILO_API_AUDIENCE),
  [KILO_API_UTS_SCOPES.kiloChatUse]: kiloApiSessionScope(MOBILE),
  [KILO_API_UTS_SCOPES.modelsRead]: kiloApiSessionScope(EXTENSION, MOBILE),
  [KILO_API_UTS_SCOPES.modelPreferencesRead]: kiloApiSessionScope(EXTENSION),
  [KILO_API_UTS_SCOPES.organizationsAuditRead]: kiloApiSessionScope(MOBILE),
  [KILO_API_UTS_SCOPES.organizationsBillingRead]: kiloApiSessionScope(MOBILE),
  [KILO_API_UTS_SCOPES.organizationsBillingWrite]: kiloApiSessionScope(MOBILE),
  [KILO_API_UTS_SCOPES.organizationsIntegrationsWrite]: kiloApiSessionScope(MOBILE),
  [KILO_API_UTS_SCOPES.organizationsMembersWrite]: kiloApiSessionScope(MOBILE),
  [KILO_API_UTS_SCOPES.organizationsMcpGuardrailsWrite]: firstPartyScope(
    KILO_API_AUDIENCE,
    [CLI, BFF],
    { requiresSession: true, browserSessionMint: true }
  ),
  [KILO_API_UTS_SCOPES.profileWrite]: kiloApiSessionScope(MOBILE),
  [KILO_API_UTS_SCOPES.pullRequestsMerge]: kiloApiSessionScope(MOBILE),
  [KILO_API_UTS_SCOPES.pullRequestsRead]: kiloApiSessionScope(MOBILE),
  [KILO_API_UTS_SCOPES.pullRequestsWrite]: kiloApiSessionScope(MOBILE),
  [KILO_API_UTS_SCOPES.securityAgentRead]: kiloApiSessionScope(MOBILE),
  [KILO_API_UTS_SCOPES.securityAgentWrite]: kiloApiSessionScope(MOBILE),
  [KILO_API_UTS_SCOPES.todosRead]: kiloApiSessionScope(MOBILE),
  [KILO_API_UTS_SCOPES.todosWrite]: kiloApiSessionScope(MOBILE),
  [KILO_API_UTS_SCOPES.webhooksRead]: kiloApiSessionScope(MOBILE),
  [KILO_API_UTS_SCOPES.webhooksWrite]: kiloApiSessionScope(MOBILE),
  'kilo-api:notifications.read': firstPartyScope(KILO_API_AUDIENCE, [CLI, BFF], {
    requiresSession: false,
    browserSessionMint: true,
    browserSessionCoalescable: true,
  }),
  'kilo-api:delivery.manage': firstPartyScope(KILO_API_AUDIENCE, [MOBILE], {
    requiresSession: true,
    accountOnly: true,
  }),
  'kilo-api:organizations.read': firstPartyScope(KILO_API_AUDIENCE, [CLI, MOBILE, EXTENSION, BFF], {
    requiresSession: false,
    browserSessionMint: true,
    browserSessionCoalescable: true,
  }),
  ...Object.fromEntries(
    Object.values(KILO_API_INDEXING_SCOPES).map(scope => [
      scope,
      firstPartyScope(
        KILO_API_AUDIENCE,
        [BFF],
        scope === KILO_API_INDEXING_SCOPES.upsert || scope === KILO_API_INDEXING_SCOPES.delete
          ? { requiresSession: true, browserSessionMint: true }
          : {
              requiresSession: true,
              browserSessionMint: true,
              browserSessionCoalescable: true,
            }
      ),
    ])
  ),
  'kilo-api:permission-policy.read': firstPartyScope(KILO_API_AUDIENCE, [CLI], {
    requiresSession: true,
    orgRoles: 'any',
  }),
  'kilo-api:model-preferences.write': firstPartyScope(KILO_API_AUDIENCE, [EXTENSION, MOBILE], {
    requiresSession: true,
  }),
  // The browser extension's and the mobile app's web-search tool, `POST /api/exa/search`.
  'kilo-api:exa.search': kiloApiSessionScope(EXTENSION, MOBILE),
  [KILO_API_CLOUD_AGENT_SESSIONS_READ_SCOPE]: firstPartyScope(
    KILO_API_AUDIENCE,
    [EXTENSION, MOBILE, CLI],
    {
      requiresSession: true,
    }
  ),
  // Effectful history hydration stays separate from passive session reads.
  [KILO_API_CLOUD_AGENT_SESSION_HISTORY_HYDRATE_SCOPE]: firstPartyScope(
    KILO_API_AUDIENCE,
    [MOBILE, EXTENSION],
    {
      requiresSession: true,
      accountOnly: true,
    }
  ),
  // Organization history hydration is effectful like personal hydration but bound to the
  // forwarded grant's organization. The Worker requires the token's `org` claim and a matching
  // request organization; a personal grant may hold the scope but is refused on that route.
  [KILO_API_CLOUD_AGENT_ORG_SESSION_HISTORY_HYDRATE_SCOPE]: firstPartyScope(
    KILO_API_AUDIENCE,
    [MOBILE, EXTENSION],
    {
      requiresSession: true,
    }
  ),
  [KILO_API_CLOUD_AGENT_SESSIONS_WRITE_SCOPE]: firstPartyScope(
    KILO_API_AUDIENCE,
    [EXTENSION, MOBILE],
    {
      requiresSession: true,
      delegatesTo: [KILO_GATEWAY_INFERENCE_SCOPE],
    }
  ),
  [KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE]: firstPartyScope(KILO_API_AUDIENCE, [MOBILE], {
    requiresSession: true,
  }),
  'kilo-api:cloud-agent.repositories.read': firstPartyScope(
    KILO_API_AUDIENCE,
    [CLI, MOBILE, EXTENSION],
    {
      requiresSession: true,
      accountOnly: true,
    }
  ),
  // A Cloud Agent runtime's read of its one organization's model catalog: minted only by the
  // worktree runtime exchange for a stored org-bound runtime parent, never by a grant or a PAT, so
  // it lists no OAuth client. The receiver binds the route's organization and live membership.
  [KILO_API_RUNTIME_ORGANIZATION_MODELS_SCOPE]: {
    audience: KILO_API_AUDIENCE,
    maxLifetimeSeconds: 120,
    allowedClients: [],
    subjects: { kind: 'any_user' },
    thirdPartySafe: false,
    stepUp: false,
    patEligible: false,
    privileged: false,
    requiresSession: true,
    requiresOrgClaim: false,
    delegable: true,
    issuance: 'runtime_lease',
    delegatesTo: [],
    consentText: null,
  },
  [KILO_API_AUTO_ROUTING_READ_SCOPE]: firstPartyScope(KILO_API_AUDIENCE, [CLI, BFF, MOBILE], {
    requiresSession: false,
    browserSessionMint: true,
    browserSessionCoalescable: true,
  }),
  // Organization creation acts on the caller's account before any organization exists, so the
  // mobile grant carries it without an organization claim.
  'kilo-api:organizations.create': firstPartyScope(KILO_API_AUDIENCE, [MOBILE], {
    requiresSession: true,
    accountOnly: true,
  }),
  // Organization writes: the mobile app and the BFF, plus the CLI's stored grants. The grant is
  // personal, so a sign-in needs no organization claim; the receiving route re-reads the target
  // organization and the caller's live membership and role before it writes. The CLI is kept out
  // of the Web tRPC admission (kilo-api-uts-procedures) and reports MCP guardrails through its
  // dedicated REST scope.
  'kilo-api:organizations.write': firstPartyScope(KILO_API_AUDIENCE, [CLI, BFF, MOBILE], {
    requiresSession: true,
    browserSessionMint: true,
  }),
  [KILO_API_AUTO_ROUTING_WRITE_SCOPE]: firstPartyScope(KILO_API_AUDIENCE, [CLI, BFF, MOBILE], {
    requiresSession: true,
    browserSessionMint: true,
  }),
  'kilo-api:sessions.write': firstPartyScope(KILO_API_AUDIENCE, [CLI, BFF], {
    requiresSession: true,
    browserSessionMint: true,
  }),
  'kilo-api:shell-security.analyze': firstPartyScope(KILO_API_AUDIENCE, [CLI, BFF], {
    requiresSession: true,
    browserSessionMint: true,
  }),
  'kilo-api:feedback.write': firstPartyScope(KILO_API_AUDIENCE, [CLI, BFF], {
    requiresSession: true,
    browserSessionMint: true,
  }),
  'kilo-api:credits.redeem': firstPartyScope(KILO_API_AUDIENCE, [CLI, BFF], {
    requiresSession: true,
    browserSessionMint: true,
  }),
  // Only the CLI calls the Worker directly; Web CRUD and internal routing have separate paths.
  [AUTO_ROUTING_UTS_SCOPES.decide]: firstPartyScope(AUTO_ROUTING_UTS_AUDIENCE, [CLI], {
    requiresSession: true,
  }),
  [AUTO_ROUTING_UTS_SCOPES.evalPlan]: firstPartyScope(AUTO_ROUTING_UTS_AUDIENCE, [CLI], {
    requiresSession: true,
  }),
  [AUTO_ROUTING_UTS_SCOPES.evalCase]: firstPartyScope(AUTO_ROUTING_UTS_AUDIENCE, [CLI], {
    requiresSession: true,
  }),
  [AUTO_ROUTING_UTS_SCOPES.evalResult]: firstPartyScope(AUTO_ROUTING_UTS_AUDIENCE, [CLI], {
    requiresSession: true,
  }),
  // Phase 4 Batch B (2026-11-26): the caller's own sessions in session ingest. Each token comes
  // from a CLI or web grant, so it names its session in `sid`.
  [SESSION_INGEST_SESSIONS_READ_SCOPE]: firstPartyScope('session-ingest', [CLI, BFF], {
    requiresSession: true,
    browserSessionMint: true,
    browserSessionCoalescable: true,
  }),
  [SESSION_INGEST_SESSIONS_WRITE_SCOPE]: firstPartyScope('session-ingest', [CLI, BFF], {
    requiresSession: true,
  }),
  [SESSION_INGEST_LIVE_CONNECT_SCOPE]: firstPartyScope('session-ingest', [CLI, BFF], {
    requiresSession: true,
    accountOnly: true,
    browserSessionMint: true,
  }),
  [SESSION_INGEST_LIVE_REGISTER_SCOPE]: firstPartyScope('session-ingest', [CLI], {
    requiresSession: true,
  }),
  [SESSION_INGEST_LIVE_COMMAND_SCOPE]: firstPartyScope('session-ingest', [BFF], {
    requiresSession: true,
    browserSessionMint: true,
  }),
  // The other half of the live picker: the account-wide roster, not one session. Only the web
  // BFF mints it; the token names its browser session in `sid`, which is what makes the
  // account-wide read revocable.
  [SESSION_INGEST_INSTANCES_READ_SCOPE]: firstPartyScope('session-ingest', [BFF], {
    requiresSession: true,
    accountOnly: true,
    browserSessionMint: true,
    browserSessionCoalescable: true,
  }),
  // The tenant-scoped live roster: personal (no `org` claim) or exactly one
  // organization (the token's `org` claim, which the route matches to the
  // request). Only the web BFF mints it from the caller's browser session.
  [SESSION_INGEST_ACTIVE_SESSIONS_READ_SCOPE]: firstPartyScope('session-ingest', [BFF], {
    requiresSession: true,
    browserSessionMint: true,
    browserSessionCoalescable: true,
  }),
  // Sharing the caller's own personal session: the web app and the CLI. Session Ingest treats a UTS
  // bearer on the share routes as personal-only.
  [SESSION_INGEST_SESSIONS_SHARE_SCOPE]: firstPartyScope('session-ingest', [BFF, CLI], {
    requiresSession: true,
    browserSessionMint: true,
  }),
  // The cumulative diff of one personal session, minted only for the mobile app's managed
  // Agents view. The scope is personal no matter how the grant was bound.
  [SESSION_INGEST_DIFF_SCOPE]: {
    ...firstPartyScope('session-ingest', [MOBILE], { requiresSession: true }),
    forbidsOrgClaim: true,
  },
  [SESSION_INGEST_RENAME_NOTIFY_SCOPE]: firstPartyScope('session-ingest', [BFF], {
    requiresSession: true,
    browserSessionMint: true,
  }),
  // A runtime writer's one root session (`session-ingest-runtime.ts`): minted only from a live
  // runtime lease, never by a grant or a PAT, so it lists no OAuth client.
  [SESSION_INGEST_RUNTIME_WRITE_SCOPE]: {
    audience: 'session-ingest',
    maxLifetimeSeconds: SESSION_INGEST_RUNTIME_TOKEN_MAX_LIFETIME_SECONDS,
    allowedClients: [],
    subjects: { kind: 'any_user' },
    thirdPartySafe: false,
    stepUp: false,
    patEligible: false,
    privileged: false,
    requiresSession: true,
    requiresOrgClaim: false,
    delegable: true,
    issuance: 'runtime_lease',
    delegatesTo: [],
    consentText: null,
  },

  // Deleting the caller's own personal session tree: the web app and the CLI.
  [SESSION_INGEST_DELETE_SCOPE]: firstPartyScope('session-ingest', [BFF, CLI], {
    requiresSession: true,
    browserSessionMint: true,
  }),
  [CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE]: firstPartyScope('cloud-agent-next', [BFF, CLI], {
    requiresSession: true,
    browserSessionMint: true,
    browserSessionCoalescable: true,
  }),
  // One control scope per Cloud Agent operation. A request that names no organization mints a
  // personal token; one that names its organization mints an organization-bound token, which the
  // mint validates as a membership and the Worker route checks against the request.
  [CLOUD_AGENT_NEXT_SESSIONS_WRITE_SCOPE]: firstPartyScope('cloud-agent-next', [BFF, CLI], {
    requiresSession: true,
    browserSessionMint: true,
  }),
  'cloud-agent-next:sessions.terminal': firstPartyScope('cloud-agent-next', [BFF], {
    requiresSession: true,
    browserSessionMint: true,
  }),
  [CLOUD_AGENT_NEXT_SESSIONS_PREVIEW_SCOPE]: firstPartyScope('cloud-agent-next', [BFF], {
    requiresSession: true,
    browserSessionMint: true,
  }),
  [CLOUD_AGENT_NEXT_SESSIONS_DELETE_SCOPE]: firstPartyScope('cloud-agent-next', [BFF, CLI], {
    requiresSession: true,
    browserSessionMint: true,
  }),
  // The caller's own personal environment's build status and logs.
  [CLOUD_AGENT_NEXT_ENVIRONMENT_BUILD_READ_SCOPE]: firstPartyScope('cloud-agent-next', [BFF], {
    requiresSession: true,
    browserSessionMint: true,
    browserSessionCoalescable: true,
  }),
  [CLOUD_AGENT_NEXT_PENDING_INTERACTIONS_READ_SCOPE]: firstPartyScope('cloud-agent-next', [BFF], {
    requiresSession: true,
    browserSessionMint: true,
    browserSessionCoalescable: true,
  }),
  // One stored send result (delivery, failure or queued state) of a personal session. It reads
  // DO-local history only and never starts or reconciles a sandbox.
  [CLOUD_AGENT_NEXT_MESSAGE_RESULT_READ_SCOPE]: firstPartyScope('cloud-agent-next', [BFF], {
    requiresSession: true,
    browserSessionMint: true,
    browserSessionCoalescable: true,
  }),
  // One page of a personal session's history. Effectful: a first read imports the session's
  // stored history from Session Ingest into the session's own store, bound to the session's
  // canonical owner. It never starts or reconciles a sandbox.
  [CLOUD_AGENT_NEXT_SESSION_HISTORY_HYDRATE_SCOPE]: firstPartyScope('cloud-agent-next', [BFF], {
    requiresSession: true,
    browserSessionMint: true,
    browserSessionCoalescable: true,
  }),
  // The Worker's preview host template for one personal session or worktree. It grants no preview
  // entry: opening one still needs the ticket. The organization-bound read keeps the legacy token.
  [CLOUD_AGENT_NEXT_PREVIEW_OPTIONS_READ_SCOPE]: firstPartyScope('cloud-agent-next', [BFF], {
    requiresSession: true,
    browserSessionMint: true,
    browserSessionCoalescable: true,
  }),
  // The sandbox allocation offers one tenant is shown before saving a choice. The grant names
  // that tenant: it is a preview read only, so it never reaches a build or a cost operation.
  [CLOUD_AGENT_NEXT_ALLOCATION_OFFERS_READ_SCOPE]: firstPartyScope('cloud-agent-next', [BFF], {
    requiresSession: true,
    orgRoles: 'any',
    browserSessionMint: true,
  }),
  [CLOUD_AGENT_NEXT_ORG_MESSAGE_RESULT_READ_SCOPE]: firstPartyScope('cloud-agent-next', [BFF], {
    requiresSession: true,
    orgRoles: 'any',
    browserSessionMint: true,
  }),
  // Effectful organization history hydration: a first page may import stored history before it
  // is read. The grant names the organization; the Worker binds it to the request and session.
  [CLOUD_AGENT_NEXT_ORG_SESSION_HISTORY_HYDRATE_SCOPE]: firstPartyScope('cloud-agent-next', [BFF], {
    requiresSession: true,
    orgRoles: 'any',
    browserSessionMint: true,
  }),
  [CLOUD_AGENT_NEXT_WORKTREES_DELETE_SOLE_SESSION_SCOPE]: firstPartyScope(
    'cloud-agent-next',
    [BFF],
    { requiresSession: true, browserSessionMint: true }
  ),
  [PERSONAL_RUNTIME_CONTROL_SCOPES.interruptSession]: personalRuntimeControlScope,
  [PERSONAL_RUNTIME_CONTROL_SCOPES.cancelQueuedMessage]: personalRuntimeControlScope,
  [PERSONAL_RUNTIME_CONTROL_SCOPES.answerQuestion]: personalRuntimeControlScope,
  [PERSONAL_RUNTIME_CONTROL_SCOPES.rejectQuestion]: personalRuntimeControlScope,
  [PERSONAL_RUNTIME_CONTROL_SCOPES.answerPermission]: personalRuntimeControlScope,
  // Deletes one personal hosted workspace session and its owned descendants. The mint names no
  // organization, and the Worker refuses an organization session before any teardown.
  [CLOUD_AGENT_NEXT_HOSTED_WORKSPACE_SESSIONS_DELETE_PERSONAL_SCOPE]: firstPartyScope(
    'cloud-agent-next',
    [BFF],
    { requiresSession: true, browserSessionMint: true }
  ),
  // Personal and organization workspaces both mint these. An `org` binding is optional, and the
  // browser-session mint checks membership whenever one is requested.
  'cloud-agent-next:worktrees.chat.create': firstPartyScope('cloud-agent-next', [BFF], {
    requiresSession: true,
    lifetimeSeconds: SHORT_LIFETIME_SECONDS,
    browserSessionMint: true,
  }),
  'cloud-agent-next:workspaces.parent.register': firstPartyScope('cloud-agent-next', [BFF], {
    requiresSession: true,
    lifetimeSeconds: SHORT_LIFETIME_SECONDS,
    browserSessionMint: true,
  }),
  // The `/v1` Sandbox API: one single-scope capability per audience of work, so one PAT or one
  // interactive token covers a whole headless workflow. No session is named (`requiresSession:
  // false`), which is what lets a PAT carry them; an org bot key never does (the credential has no
  // user to own a sandbox). The routes are fixed in the Worker's `SANDBOX_V1_ROUTE_SCOPES`.
  [SANDBOX_V1_SCOPES.read]: sandboxV1Scope(SANDBOX_V1_SCOPES.read),
  [SANDBOX_V1_SCOPES.use]: sandboxV1Scope(SANDBOX_V1_SCOPES.use),
  [SANDBOX_V1_SCOPES.config]: sandboxV1Scope(SANDBOX_V1_SCOPES.config),
  [USER_DATA_EXPORT_DISPATCH_SCOPE]: firstPartyScope(USER_DATA_EXPORT_AUDIENCE, [BFF], {
    requiresSession: true,
    lifetimeSeconds: SHORT_LIFETIME_SECONDS,
    browserSessionMint: true,
  }),
  [USER_DATA_EXPORT_DOWNLOAD_SCOPE]: firstPartyScope(USER_DATA_EXPORT_AUDIENCE, [BFF], {
    requiresSession: true,
    lifetimeSeconds: SHORT_LIFETIME_SECONDS,
    browserSessionMint: true,
  }),
  [GITHUB_USER_DISCONNECT_SCOPE]: firstPartyScope('git-token-service', [BFF], {
    requiresSession: true,
    lifetimeSeconds: SHORT_LIFETIME_SECONDS,
    browserSessionMint: true,
  }),
  // The web app's release of the user's own GitHub user credential (fetch, rotate, report a
  // rejected version) from the `git-forge` workflow grant the user gave when connecting GitHub.
  // Account-only: the connection belongs to the user alone.
  [GITHUB_USER_TOKEN_SCOPE]: firstPartyScope('git-token-service', [BFF], {
    requiresSession: true,
    lifetimeSeconds: SHORT_LIFETIME_SECONDS,
    accountOnly: true,
  }),
  [BITBUCKET_REPOSITORIES_READ_SCOPE]: firstPartyScope('git-token-service', [BFF], {
    requiresSession: true,
    orgRoles: 'any',
    browserSessionMint: true,
    browserSessionCoalescable: true,
  }),
  // The Bitbucket workspace access-token release, held only by the durable `git-forge` workflow
  // grant the connecting member gives when connecting the organization's workspace. The
  // git-token-service admits it only with the grant stored on that live integration row.
  [BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE]: firstPartyScope('git-token-service', [BFF], {
    requiresSession: false,
    lifetimeSeconds: SHORT_LIFETIME_SECONDS,
    orgRoles: 'any',
  }),
  // One GitLab project-exact credential read for an integration's unattended review work, minted
  // only from the `git-forge` workflow grant its user gave while enabling GitLab projects. The
  // token service rechecks the integration's stored grant, tenant, GitLab account and project.
  [GITLAB_CREDENTIALS_READ_SCOPE]: firstPartyScope('git-token-service', [BFF], {
    requiresSession: true,
    lifetimeSeconds: SHORT_LIFETIME_SECONDS,
  }),
  [BITBUCKET_CODE_REVIEW_SCOPES.pullRequest]: bitbucketCodeReviewScope(),
  [BITBUCKET_CODE_REVIEW_SCOPES.webhookEnsure]: bitbucketCodeReviewScope(),
  [BITBUCKET_CODE_REVIEW_SCOPES.webhookDelete]: bitbucketCodeReviewScope(),
  // Phase 4 Batch A (2026-11-26). The attribution Worker rechecks the exact role itself. The BFF
  // mints both for a signed-in organization member, as above.
  [AI_ATTRIBUTION_IDENTITY_READ_SCOPE]: firstPartyScope(AI_ATTRIBUTION_AUDIENCE, [CLI, BFF], {
    requiresSession: true,
    orgRoles: ATTRIBUTION_ORGANIZATION_ROLES,
    sandboxDestination: true,
    browserSessionMint: true,
    browserSessionCoalescable: true,
  }),
  [AI_ATTRIBUTION_ATTRIBUTIONS_WRITE_SCOPE]: firstPartyScope(AI_ATTRIBUTION_AUDIENCE, [CLI, BFF], {
    requiresSession: true,
    orgRoles: ATTRIBUTION_ORGANIZATION_ROLES,
    browserSessionMint: true,
  }),
  [SESSION_SYNC_GRANTS_EXCHANGE_SCOPE]: firstPartyScope('session-sync', [CLI, MOBILE], {
    requiresSession: true,
  }),
  'session-sync-live:connect': firstPartyScope('session-sync-live', [CLI, MOBILE], {
    requiresSession: true,
  }),
  [NOTIFICATIONS_BADGES_READ_SCOPE]: firstPartyScope('notifications', [MOBILE], {
    requiresSession: true,
  }),
  [NOTIFICATIONS_BADGES_WRITE_SCOPE]: firstPartyScope('notifications', [MOBILE], {
    requiresSession: true,
  }),
  // The home-screen widget (`home-widget.ts`): any user, personal or for one organization; the
  // token names its widget grant in `sid`, so revoking that grant or the app's grant ends it.
  [KILO_API_HOME_WIDGET_SCOPE]: firstPartyScope(KILO_API_AUDIENCE, [MOBILE], {
    requiresSession: true,
  }),
  [EVENT_SERVICE_SUBSCRIBE_SCOPE]: firstPartyScope('event-service', [BFF, MOBILE, CLI], {
    requiresSession: true,
    browserSessionMint: true,
    browserSessionCoalescable: true,
  }),
  // Client latency telemetry (`apps/mobile/src/lib/telemetry/latency-ingest.ts`): each sample
  // batch is sent with the caller's own scoped token; the ingest Worker verifies it before it
  // writes a line, and the session claim keeps the identity a real sign-in.
  [LATENCY_INGEST_TELEMETRY_WRITE_SCOPE]: firstPartyScope(
    LATENCY_INGEST_AUDIENCE,
    [MOBILE, CLI, EXTENSION, BFF],
    { requiresSession: true }
  ),
  // One chat credential serves the client's reads and writes.
  [KILO_CHAT_USE_SCOPE]: firstPartyScope('kilo-chat', [BFF], {
    requiresSession: true,
    browserSessionMint: true,
    browserSessionCoalescable: true,
  }),
  // Pages (design 5.9): the `pages` and `pages-dev` deployments' tools, for the web app's Pages exchange only.
  [PAGES_TOOLS_USE_SCOPE]: firstPartyScope(PAGES_AUDIENCE, [BFF], {
    requiresSession: true,
    lifetimeSeconds: SHORT_LIFETIME_SECONDS,
  }),
  [PAGES_DEV_TOOLS_USE_SCOPE]: firstPartyScope(PAGES_DEV_AUDIENCE, [BFF], {
    requiresSession: true,
    lifetimeSeconds: SHORT_LIFETIME_SECONDS,
  }),
  // The AI gateway. The CLI (which the IDE extensions run) calls it for inference; the mobile app
  // and browser extension read its model catalog, and the extension also runs Chat inference.
  // The BFF mints this scope from the browser session for managed clients. The gateway still
  // checks any organization the request names. PATs and org bot keys may carry it as well.
  [KILO_GATEWAY_INFERENCE_SCOPE]: {
    audience: KILO_GATEWAY_AUDIENCE,
    sandboxDestination: true,
    maxLifetimeSeconds: UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
    allowedClients: [CLI, MOBILE, EXTENSION, BFF, PI, THIRD_PARTY_CLIENTS],
    subjects: { kind: 'any_user' },
    thirdPartySafe: true,
    stepUp: false,
    patEligible: true,
    privileged: false,
    requiresSession: false,
    requiresOrgClaim: false,
    delegable: false,
    issuance: 'grant',
    delegatesTo: [],
    consentText:
      'Run AI requests as you, using models, routers, and provider keys available to you or your organization. This may spend Kilo credits or incur provider charges.',
    browserSessionMint: true,
    browserSessionCoalescable: true,
  },
  [KILO_GATEWAY_PROFILE_READ_SCOPE]: {
    audience: KILO_GATEWAY_AUDIENCE,
    maxLifetimeSeconds: UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
    allowedClients: [CLI, MOBILE, EXTENSION, BFF, PI, THIRD_PARTY_CLIENTS],
    subjects: { kind: 'any_user' },
    thirdPartySafe: true,
    stepUp: false,
    patEligible: false,
    privileged: false,
    requiresSession: false,
    requiresOrgClaim: false,
    delegable: false,
    issuance: 'grant',
    delegatesTo: [],
    consentText:
      'Read your Kilo account name, email, selected organization name, and credit balance.',
  },
  // Kilo MCP (design 5.9). A third-party grant names its consent family in `sid`, not a session.
  [KILO_MCP_CATALOG_READ_SCOPE]: {
    audience: KILO_MCP_AUDIENCE,
    maxLifetimeSeconds: UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
    allowedClients: [THIRD_PARTY_CLIENTS, CLI],
    subjects: { kind: 'any_user' },
    thirdPartySafe: true,
    stepUp: false,
    patEligible: false,
    privileged: false,
    requiresSession: false,
    requiresOrgClaim: false,
    delegable: false,
    issuance: 'grant',
    delegatesTo: [KILO_API_MCP_READ_SCOPE],
    consentText: KILO_MCP_CATALOG_CONSENT_TEXT,
  },
  // Only the broker exchange mints it, from a `kilo-mcp:catalog.read` token of the same client.
  [KILO_API_MCP_READ_SCOPE]: {
    audience: KILO_API_AUDIENCE,
    maxLifetimeSeconds: SHORT_LIFETIME_SECONDS,
    allowedClients: [THIRD_PARTY_CLIENTS, CLI],
    subjects: { kind: 'any_user' },
    thirdPartySafe: true,
    stepUp: false,
    patEligible: false,
    privileged: false,
    requiresSession: false,
    requiresOrgClaim: false,
    delegable: true,
    issuance: 'token_exchange',
    delegatesTo: [],
    consentText: null,
  },
  // The ordinary catalog calls. A separate consent from the two model reads above, so its
  // already-issued consent is never read as covering changes. The mobile app's own Kilo tools
  // server reads and calls the same catalog under its first-party grant.
  [KILO_MCP_CATALOG_INVOKE_SCOPE]: {
    audience: KILO_MCP_AUDIENCE,
    maxLifetimeSeconds: UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
    allowedClients: [THIRD_PARTY_CLIENTS, MOBILE],
    subjects: { kind: 'any_user' },
    thirdPartySafe: true,
    stepUp: false,
    patEligible: false,
    privileged: false,
    requiresSession: false,
    requiresOrgClaim: false,
    delegable: false,
    issuance: 'grant',
    delegatesTo: [KILO_API_MCP_CALL_SCOPE],
    consentText: KILO_MCP_CATALOG_INVOKE_CONSENT_TEXT,
  },
  // Only the broker exchange mints it, from a `kilo-mcp:catalog.invoke` token of the same client,
  // and only with one exact procedure target.
  [KILO_API_MCP_CALL_SCOPE]: {
    audience: KILO_API_AUDIENCE,
    maxLifetimeSeconds: SHORT_LIFETIME_SECONDS,
    allowedClients: [THIRD_PARTY_CLIENTS],
    subjects: { kind: 'any_user' },
    thirdPartySafe: true,
    stepUp: false,
    patEligible: false,
    privileged: false,
    requiresSession: false,
    requiresOrgClaim: false,
    delegable: true,
    issuance: 'token_exchange',
    delegatesTo: [],
    consentText: null,
  },
  [KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE]: {
    ...firstPartyScope(KILO_MCP_AUDIENCE, [THIRD_PARTY_CLIENTS], {
      requiresSession: false,
      orgRoles: 'any',
    }),
    thirdPartySafe: true,
    delegatesTo: [KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE],
    consentText: 'Read pending Cloud Agent interactions in the selected organization',
  },
  [KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE]: {
    ...firstPartyScope(KILO_API_AUDIENCE, [THIRD_PARTY_CLIENTS], {
      requiresSession: false,
      lifetimeSeconds: SHORT_LIFETIME_SECONDS,
      orgRoles: 'any',
    }),
    thirdPartySafe: true,
    delegable: true,
    issuance: 'token_exchange',
  },
  [UTS_REVIEW_SESSION_START_SCOPE]: workGrantScope(UTS_REVIEW_SESSION_START_SCOPE),
  [UTS_REVIEW_SESSION_RESUME_SCOPE]: workGrantScope(UTS_REVIEW_SESSION_RESUME_SCOPE),
  [UTS_SECURITY_ANALYSIS_CONTROL_SCOPE]: workGrantScope(UTS_SECURITY_ANALYSIS_CONTROL_SCOPE),
  [UTS_SECURITY_ANALYSIS_INFERENCE_SCOPE]: workGrantScope(UTS_SECURITY_ANALYSIS_INFERENCE_SCOPE),
  'cloud-agent-next:webhook.creator.execute': workGrantScope(
    'cloud-agent-next:webhook.creator.execute',
    true
  ),
  'cloud-agent-next:webhook.personal.execute': workGrantScope(
    'cloud-agent-next:webhook.personal.execute'
  ),
  'cloud-agent-next:webhook.org-bot.execute': workGrantScope(
    'cloud-agent-next:webhook.org-bot.execute',
    true
  ),
  ...Object.fromEntries(
    Object.values(BOT_INFERENCE_SCOPES).flatMap(scope =>
      scope === null ? [] : [[scope, workGrantScope(scope)] as const]
    )
  ),
  ...Object.fromEntries(BOT_SESSION_SCOPES.map(({ scope }) => [scope, workGrantScope(scope)])),
  'kilo-gateway:kiloclaw.runtime.inference': workGrantScope(
    'kilo-gateway:kiloclaw.runtime.inference'
  ),
};

type AccessTokenExchangeRule = {
  source: 'access_token';
  subjectAudience: string;
  targetScope: string;
  environments: readonly UtsEnvironment[];
  renewable: boolean;
};

export type WorkGrantExchangeRule = {
  source: 'run' | 'installation' | 'sandbox';
  purpose: string;
  subjectAudience: string;
  targetScope: string;
  environments: readonly UtsEnvironment[];
  organization: 'optional' | 'required' | 'personal';
  principal: 'session' | 'security_actor' | 'webhook_bot';
};

type ExchangeRule = AccessTokenExchangeRule | WorkGrantExchangeRule;

function workGrantRules(
  input: Omit<WorkGrantExchangeRule, 'targetScope' | 'environments'>,
  ...scopes: string[]
): WorkGrantExchangeRule[] {
  return scopes.map(targetScope => ({
    ...input,
    targetScope,
    environments: ['production', 'development'],
  }));
}

/** An authenticated actor may exchange only one of these exact sources for its named scope. */
export const UTS_EXCHANGE_POLICY: Readonly<Partial<Record<string, readonly ExchangeRule[]>>> = {
  [UTS_TOKEN_EXCHANGE_ACTOR]: [
    {
      source: 'access_token',
      subjectAudience: KILO_MCP_AUDIENCE,
      targetScope: KILO_API_MCP_READ_SCOPE,
      renewable: false,
      environments: ['production', 'development'],
    },
    {
      source: 'access_token',
      subjectAudience: KILO_MCP_AUDIENCE,
      targetScope: KILO_API_MCP_CALL_SCOPE,
      renewable: false,
      environments: ['production', 'development'],
    },
    {
      source: 'access_token',
      subjectAudience: KILO_MCP_AUDIENCE,
      targetScope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
      renewable: false,
      environments: ['production', 'development'],
    },
  ],
  [UTS_RUNTIME_DELEGATION_ACTOR]: [
    {
      source: 'access_token',
      subjectAudience: KILO_API_AUDIENCE,
      targetScope: KILO_GATEWAY_INFERENCE_SCOPE,
      renewable: true,
      environments: ['production', 'development'],
    },
  ],
  'kilo-code-review-worker': workGrantRules(
    {
      source: 'installation',
      purpose: 'code-review',
      subjectAudience: 'code-review',
      principal: 'session',
      organization: 'optional',
    },
    UTS_REVIEW_SESSION_START_SCOPE,
    UTS_REVIEW_SESSION_RESUME_SCOPE
  ),
  'security-auto-analysis': workGrantRules(
    {
      source: 'run',
      purpose: 'security-auto-analysis',
      subjectAudience: 'security-auto-analysis',
      principal: 'security_actor',
      organization: 'optional',
    },
    UTS_SECURITY_ANALYSIS_CONTROL_SCOPE,
    UTS_SECURITY_ANALYSIS_INFERENCE_SCOPE
  ),
  'cloudflare-webhook-agent-ingest': [
    ...workGrantRules(
      {
        source: 'installation',
        purpose: 'webhook-trigger',
        subjectAudience: 'webhook-agent-ingest',
        principal: 'session',
        organization: 'required',
      },
      'cloud-agent-next:webhook.creator.execute'
    ),
    ...workGrantRules(
      {
        source: 'installation',
        purpose: 'webhook-trigger',
        subjectAudience: 'webhook-agent-ingest',
        principal: 'session',
        organization: 'personal',
      },
      'cloud-agent-next:webhook.personal.execute'
    ),
    ...workGrantRules(
      {
        source: 'installation',
        purpose: 'webhook-trigger',
        subjectAudience: 'webhook-agent-ingest',
        principal: 'webhook_bot',
        organization: 'required',
      },
      'cloud-agent-next:webhook.org-bot.execute'
    ),
  ],
  web: (Object.keys(BOT_SESSION_APPLICATIONS) as BotSessionApplication[]).flatMap(application => {
    const inferenceScope = BOT_INFERENCE_SCOPES[application];
    return workGrantRules(
      {
        source: 'installation',
        purpose: BOT_SESSION_APPLICATIONS[application].purpose,
        subjectAudience: KILO_API_AUDIENCE,
        principal: 'session',
        organization: 'optional',
      },
      ...(inferenceScope === null ? [] : [inferenceScope]),
      ...BOT_SESSION_SCOPES.filter(entry => entry.application === application).map(
        entry => entry.scope
      )
    );
  }),
  kiloclaw: workGrantRules(
    {
      source: 'sandbox',
      purpose: 'kiloclaw-instance',
      subjectAudience: 'kiloclaw',
      principal: 'session',
      organization: 'optional',
    },
    'kilo-gateway:kiloclaw.runtime.inference'
  ),
};

export function utsExchangeRules(actor: string): readonly ExchangeRule[] {
  return (Object.hasOwn(UTS_EXCHANGE_POLICY, actor) && UTS_EXCHANGE_POLICY[actor]) || [];
}

/**
 * The grant scopes of `audience`, in registry order: only scopes that the ordinary OAuth grant
 * flow can mint, never token-exchange-only scopes.
 */
export function utsGrantScopesForAudience(audience: string): string[] {
  return Object.entries(UTS_SCOPE_REGISTRY)
    .filter(([, entry]) => entry.audience === audience && entry.issuance === 'grant')
    .map(([scope]) => scope);
}

/**
 * The scopes a work-grant exchange for `purpose` may target, derived from every non-`access_token`
 * rule in `UTS_EXCHANGE_POLICY` with that purpose, in first-seen order and de-duplicated.
 */
export function utsWorkGrantScopesForPurpose(purpose: string): string[] {
  const scopes: string[] = [];
  for (const rules of Object.values(UTS_EXCHANGE_POLICY)) {
    for (const rule of rules ?? []) {
      if (rule.source === 'access_token' || rule.purpose !== purpose) continue;
      if (!scopes.includes(rule.targetScope)) scopes.push(rule.targetScope);
    }
  }
  return scopes;
}

/**
 * The actor whose work-grant exchange policy names `scope`: null when no actor lists it or when
 * more than one actor does, so an ambiguous policy refuses instead of picking an actor.
 */
export function utsWorkGrantActorForScope(scope: string): string | null {
  const actors = new Set<string>();
  for (const [actor, rules] of Object.entries(UTS_EXCHANGE_POLICY)) {
    if (rules?.some(rule => rule.source !== 'access_token' && rule.targetScope === scope)) {
      actors.add(actor);
    }
  }
  if (actors.size !== 1) return null;
  const [actor] = actors;
  return actor ?? null;
}

/**
 * Every scope the web BFF's browser session may mint for its account, derived from the registry's
 * `browserSessionMint` metadata. Any other registered scope is refused.
 */
export const BROWSER_SESSION_MINT_SCOPES: ReadonlySet<string> = new Set(
  Object.entries(UTS_SCOPE_REGISTRY)
    .filter(([, entry]) => entry.browserSessionMint === true)
    .map(([scope]) => scope)
);

/**
 * Every destination scope the sandbox broker may mint, derived from the registry's
 * `sandboxDestination` metadata. Role-limited destinations check the registry entry's own
 * organization roles through `sandboxDestinationScopeAllowed`.
 */
export const SANDBOX_DESTINATION_SCOPES: ReadonlySet<string> = new Set(
  Object.entries(UTS_SCOPE_REGISTRY)
    .filter(([, entry]) => entry.sandboxDestination === true)
    .map(([scope]) => scope)
);

/**
 * Every scope whose in-flight browser-session mints may coalesce, derived from the registry's
 * `browserSessionCoalescable` metadata.
 */
export const BROWSER_SESSION_COALESCABLE_SCOPES: ReadonlySet<string> = new Set(
  Object.entries(UTS_SCOPE_REGISTRY)
    .filter(([, entry]) => entry.browserSessionCoalescable === true)
    .map(([scope]) => scope)
);

/**
 * The exact organization scopes the web BFF mints from its signed-in browser session for managed
 * clients that have no UTS client yet (G4-07a): one scope per call, 10 minutes, session-bound and
 * revocable, and only for an organization the session's account may act in.
 */
export const BFF_ORG_RESOURCE_SCOPES = [
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_API_UTS_SCOPES.organizationsRead,
  KILO_API_UTS_SCOPES.organizationsWrite,
  KILO_API_UTS_SCOPES.organizationsMcpGuardrailsWrite,
  // Managed code indexing: the receiver verifies each exact operation scope and binds the
  // signed org before any index read or write.
  ...Object.values(KILO_API_INDEXING_SCOPES),
] as const;

/**
 * The attribution scopes the organization route offers only when the environment registers the
 * receiving Attribution Worker's origin.
 */
export const BFF_ATTRIBUTION_RESOURCE_SCOPES = [
  AI_ATTRIBUTION_IDENTITY_READ_SCOPE,
  AI_ATTRIBUTION_ATTRIBUTIONS_WRITE_SCOPE,
] as const;

/** The exact personal scopes the same BFF mint offers (G4-07b); never an organization claim. */
export const BFF_PERSONAL_RESOURCE_SCOPES = [
  KILO_API_UTS_SCOPES.notificationsRead,
  KILO_API_UTS_SCOPES.organizationsRead,
  KILO_API_AUTO_ROUTING_READ_SCOPE,
  KILO_API_AUTO_ROUTING_WRITE_SCOPE,
  KILO_API_UTS_SCOPES.sessionsWrite,
  KILO_API_UTS_SCOPES.shellSecurityAnalyze,
  KILO_API_UTS_SCOPES.feedbackWrite,
  KILO_API_UTS_SCOPES.creditsRedeem,
  ...Object.values(KILO_API_INDEXING_SCOPES),
  KILO_GATEWAY_INFERENCE_SCOPE,
] as const;

/**
 * Every scope the web BFF mints from a live browser session for its resource tokens. The live
 * session is the authority: none of these is a durable workflow-grant scope, even though the
 * registry names `kilo-web` for them.
 */
export const BFF_RESOURCE_SCOPES: ReadonlySet<string> = new Set([
  ...BFF_ORG_RESOURCE_SCOPES,
  ...BFF_ATTRIBUTION_RESOURCE_SCOPES,
  ...BFF_PERSONAL_RESOURCE_SCOPES,
]);

/**
 * The attribution scopes the organization route offers: only when the environment registers the
 * receiving Attribution Worker's origin.
 */
export function bffAttributionResourceScopes(
  environmentHasOrigin: boolean
): readonly (typeof BFF_ATTRIBUTION_RESOURCE_SCOPES)[number][] {
  return environmentHasOrigin ? BFF_ATTRIBUTION_RESOURCE_SCOPES : [];
}

/** The registry entry of `scope`, or null when the registry does not list it. */
export function utsScopeEntry(scope: string): UtsScopeEntry | null {
  const entry = Object.hasOwn(UTS_SCOPE_REGISTRY, scope) ? UTS_SCOPE_REGISTRY[scope] : undefined;
  return entry !== undefined && entry.audience === audienceOfScope(scope) ? entry : null;
}

/**
 * Whether an `org_member` scope entry admits `role`. Non-`org_member` entries and a null role are
 * never admitted here; callers decide how to treat non-organization scopes.
 */
export function orgMemberRoleAllowsScope(entry: UtsScopeEntry, role: string | null): boolean {
  if (entry.subjects.kind !== 'org_member' || role === null) return false;
  return entry.subjects.roles === 'any' || entry.subjects.roles.some(allowed => allowed === role);
}

/**
 * The `@kilocode/verify` `UtsScopeRegistry` shape over `lookup` (the UTS registry by default): a
 * scope answers only for its own audience, with the session and PAT facts the verifier gates on.
 * A verifier passes this where `config.scopeRegistry` names one, instead of restating the map.
 */
export function utsVerifierScopeRegistry(
  lookup: (scope: string) => UtsScopeEntry | null = utsScopeEntry
): (audience: string, scope: string) => { requiresSession: boolean; patEligible: boolean } | null {
  return (audience, scope) => {
    const entry = lookup(scope);
    return entry !== null && entry.audience === audience
      ? { requiresSession: entry.requiresSession, patEligible: entry.patEligible }
      : null;
  };
}

/**
 * Extra first-party clients a development stack admits for one registered scope, for the local
 * seed fixtures. A deployed entry never reads this table: the development overlay is passed only
 * by `wrangler.dev.jsonc`'s entry and by a Worker running with `WORKER_ENV=development`.
 */
export const DEVELOPMENT_SCOPE_CLIENT_ADDITIONS: Readonly<Record<string, readonly string[]>> = {
  [SESSION_SYNC_GRANTS_EXCHANGE_SCOPE]: [BFF],
};

export const SESSION_INGEST_DEV_CONNECTIONS_MANAGE_SCOPE = 'session-ingest:dev-connections.manage';

const devFixturesScope = firstPartyScope(KILO_API_AUDIENCE, [BFF], { requiresSession: true });
const devConnectionsScope = firstPartyScope('session-ingest', [CLI], { requiresSession: true });

/** `utsScopeEntry` plus the development-only client additions; development entries only. */
export function developmentScopeEntry(scope: string): UtsScopeEntry | null {
  if (scope === KILO_API_DEV_FIXTURES_WRITE_SCOPE) return devFixturesScope;
  if (scope === SESSION_INGEST_DEV_CONNECTIONS_MANAGE_SCOPE) return devConnectionsScope;
  const entry = utsScopeEntry(scope);
  if (entry === null) return null;
  const additions = DEVELOPMENT_SCOPE_CLIENT_ADDITIONS[scope];
  if (additions === undefined) return entry;
  return {
    ...entry,
    allowedClients: [
      ...entry.allowedClients,
      ...additions.filter(client => !entry.allowedClients.includes(client)),
    ],
  };
}
