import 'server-only';
import type {
  KILO_API_MCP_CALL_SCOPE,
  KILO_API_MCP_READ_SCOPE,
} from '@kilocode/uts-contracts';
import { KILO_API_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import type { KILO_API_RUNTIME_ORGANIZATION_MODELS_SCOPE } from '@kilocode/uts-contracts';
import type { UtsEnvironmentTransport } from '@kilocode/web-shared/lib/user/uts-environment-transport';
import type { OrgPendingInteractionsScope } from '@kilocode/uts-contracts';

/**
 * The bearer policy of the `kilo-api` routes that opted in to UTS (design 9.1, 9.5). It loads no
 * verifier: the default mode decides from this module alone, and `kilo-api-uts-transport` (key set,
 * feed, STS client) loads only once a mode admits UTS.
 */

/**
 * Which bearer families the opted-in routes accept. The set is closed: a value outside it is a
 * configuration error, never a default. Unset means `legacy-only`, today's behaviour. A route that
 * did not opt in runs the legacy path whatever the mode. On an opted-in route, a mode that refuses
 * a family refuses it on every request, a request that needs more than one scope included:
 * `uts-only` and `disabled` refuse a legacy bearer there too.
 * Both dual modes admit UTS. Only `legacy-and-uts` restricts legacy tokens to one audience;
 * `legacy-and-uts-additive` keeps the `legacy-only` behavior for legacy tokens.
 */
export const KILO_API_BEARER_ACCEPT_MODES = [
  'disabled',
  'legacy-only',
  'legacy-and-uts',
  'legacy-and-uts-additive',
  'uts-only',
] as const;
export type KiloApiBearerAcceptMode = (typeof KILO_API_BEARER_ACCEPT_MODES)[number];

export const KILO_API_BEARER_ACCEPT_ENV = 'KILO_API_BEARER_ACCEPT';

export const PERMISSION_POLICY_UTS_AUTH_ENV = 'PERMISSION_POLICY_UTS_AUTH';

export function permissionPolicyUtsAuthEnabled(): boolean {
  return process.env[PERMISSION_POLICY_UTS_AUTH_ENV] === 'true';
}

export type KiloApiBearerAcceptance = {
  legacy: boolean;
  singleLegacyAudience: boolean;
  uts: boolean;
};

const ACCEPTANCE: Readonly<Record<KiloApiBearerAcceptMode, KiloApiBearerAcceptance>> = {
  disabled: { legacy: false, singleLegacyAudience: false, uts: false },
  'legacy-only': { legacy: true, singleLegacyAudience: false, uts: false },
  'legacy-and-uts': { legacy: true, singleLegacyAudience: true, uts: true },
  'legacy-and-uts-additive': { legacy: true, singleLegacyAudience: false, uts: true },
  'uts-only': { legacy: false, singleLegacyAudience: false, uts: true },
};

function isAcceptMode(value: string): value is KiloApiBearerAcceptMode {
  return Object.hasOwn(ACCEPTANCE, value);
}

/** The families the mode admits, or null when the configured value is outside the closed set. */
export function kiloApiBearerAcceptance(
  value: string | undefined = process.env[KILO_API_BEARER_ACCEPT_ENV]
): KiloApiBearerAcceptance | null {
  if (value === undefined || value === '') return ACCEPTANCE['legacy-only'];
  return isAcceptMode(value) ? ACCEPTANCE[value] : null;
}

/**
 * The UTS scope each opted-in route requires. A route names one of these in code; no request
 * value selects it. Phase 3 registers each scope in `UTS_SCOPE_REGISTRY` before UTS mints it.
 */
export const KILO_API_UTS_SCOPES = {
  /** `GET /api/profile`, `/api/profile/balance`, `/api/profile/usage`. */
  profileRead: `${KILO_API_AUDIENCE}:profile.read`,
  /** `GET /api/users/notifications`. */
  notificationsRead: `${KILO_API_AUDIENCE}:notifications.read`,
  /** This mobile session's push and Live Activity registrations. */
  deliveryManage: `${KILO_API_AUDIENCE}:delivery.manage`,
  /** `GET /api/organizations` and the organization settings reads under `/api/organizations/[id]`. */
  organizationsRead: `${KILO_API_AUDIENCE}:organizations.read`,
  /** `POST /api/organizations/[id]/guardrails/mcp-connections`. */
  organizationsWrite: `${KILO_API_AUDIENCE}:organizations.write`,
  permissionPolicyRead: `${KILO_API_AUDIENCE}:permission-policy.read`,
  /** `GET /api/auto-routing/mode`. */
  autoRoutingRead: `${KILO_API_AUDIENCE}:auto-routing.read`,
  /** `PUT /api/auto-routing/mode`. */
  autoRoutingWrite: `${KILO_API_AUDIENCE}:auto-routing.write`,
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
   * and transcripts, the Cloud Agent session reads and the worktree-change reads, and the stream
   * ticket, plus the mobile app's personal history. The extension and mobile hold it; a request
   * mints its Worker control token from it.
   */
  cloudAgentSessionsRead: `${KILO_API_AUDIENCE}:cloud-agent.sessions.read`,
  /**
   * The Cloud Agent session actions: prepare, initiate, send a message, answer a question or a
   * permission, interrupt, reject. The extension holds it.
   */
  cloudAgentSessionsWrite: `${KILO_API_AUDIENCE}:cloud-agent.sessions.write`,
  /** `modelPreferences.get`. */
  modelPreferencesRead: `${KILO_API_AUDIENCE}:model-preferences.read`,
  /** `modelPreferences.setLastSelected`, `clearLastSelected`, `addFavorite`, `removeFavorite`, `setFavorites`. */
  modelPreferencesWrite: `${KILO_API_AUDIENCE}:model-preferences.write`,
  /** `POST /api/exa/[...path]`, the Web app's Exa proxy. */
  exaSearch: `${KILO_API_AUDIENCE}:exa.search`,
  hostedRepositoriesRead: `${KILO_API_AUDIENCE}:cloud-agent.repositories.read`,
  /** The mobile app's personal Cloud Agent history hydration (effectful first page). */
  cloudAgentSessionHistoryHydrate: `${KILO_API_AUDIENCE}:cloud-agent.session-history.hydrate`,
} as const;
export type KiloApiUtsScope =
  | (typeof KILO_API_UTS_SCOPES)[keyof typeof KILO_API_UTS_SCOPES]
  | typeof KILO_API_MCP_READ_SCOPE
  | typeof KILO_API_MCP_CALL_SCOPE
  | OrgPendingInteractionsScope
  | typeof KILO_API_RUNTIME_ORGANIZATION_MODELS_SCOPE;

/**
 * The environment transport plus this app's RFC 9728 resource: the exact origin UTS maps to
 * `kilo-api` in this environment. Its metadata lives at `KILO_API_RESOURCE_METADATA_PATH` on that
 * origin.
 */
export type KiloApiUtsTransport = UtsEnvironmentTransport & { resource: string };

export const KILO_API_RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource';

/** What one UTS verification of a `kilo-api` route needs. */
export type KiloApiUtsRoute = {
  scope: KiloApiUtsScope;
  /**
   * The organization the route acts in, read by route code from its own path or query. It is the
   * only organization context of a UTS request: without it the route is personal, and neither a
   * signed `org` claim nor the organization header selects one.
   * The two global MCP reads are the exception: their signed org is used only to recheck access.
   */
  organizationId?: string;
  /** The route needs a live UTS session (`sid`); a PAT never has one. */
  requiresSession?: boolean;
  /** Add only the dedicated benchmark grant; leave legacy and session admission unchanged. */
  benchmarkBotOnly?: true;
  /**
   * The one procedure path a target-bound MCP call token must name. Present only for the
   * exchange-only call scope; the resolver refuses a token whose signed `target` differs.
   */
  target?: string;
  /** Whether the verified MCP call token matches the procedure's actual tenant selection. */
  acceptsOrganization?: (signedOrganizationId: string | null) => boolean | Promise<boolean>;
  /**
   * The client ids this receiver admits, enforced here after the UTS verification. The shared
   * verifier must not enforce a registry client list itself: the Gateway applies its own CI
   * policy after verification, so a scope's registry clients do not bound every receiver.
   */
  allowedClients?: readonly string[];
  orgPendingInteractions?: true;
  /**
   * The one workload whose delegated runtime token this route admits, and only that token: a
   * route that names it refuses a user's own token, and every other route refuses any actor.
   */
  runtimeActor?: 'cloud-agent-next';
  /**
   * The request names no procedure the presented token's scope covers: a token that verifies gets
   * 403 and the request never runs, while an invalid, expired or revoked one keeps its 401.
   */
  refuseVerified?: true;
};

/**
 * A request whose parts need different scopes, such as a tRPC batch of procedures under two
 * scopes. A UTS token carries one scope, so it gets 403 while the mode admits UTS. A legacy bearer
 * follows the mode as on any opted-in request: it runs the legacy path while the mode admits
 * legacy and is refused under `uts-only` and `disabled`.
 */
export const KILO_API_UTS_MIXED_SCOPES = { refusal: 'mixed_scopes' } as const;

export type KiloApiUtsPolicy = KiloApiUtsRoute | typeof KILO_API_UTS_MIXED_SCOPES;
