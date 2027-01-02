import 'server-only';
import {
  KILO_API_UTS_SCOPES,
  type KiloApiUtsScope,
  type PatLookupBinding,
} from '@kilocode/uts-contracts';
import type { UtsEnvironmentTransport } from '@kilocode/web-shared/lib/user/uts-environment-transport';

/** The scope table is shared with the mobile client (`packages/uts-contracts/src/scopes.ts`). */
export { KILO_API_UTS_SCOPES };
export type { KiloApiUtsScope };

/**
 * The bearer policy of the `kilo-api` routes (design 9.1, 9.5). Every route accepts both bearer
 * families: a legacy Kilo token runs the route's legacy path unchanged, and a UTS bearer is
 * verified by `kilo-api-uts-transport` (key set, feed, STS client).
 */

/**
 * The environment transport plus this app's RFC 9728 resource: the exact origin UTS maps to
 * `kilo-api` in this environment. Its metadata lives at `KILO_API_RESOURCE_METADATA_PATH` on that
 * origin.
 */
export type KiloApiUtsTransport = UtsEnvironmentTransport & {
  resource: string;
  /**
   * The PAT lookup binding for this deployment, when one is bound. Production builds the
   * HTTPS+STS lookup in `kilo-api-uts-transport`; tests inject a fixture binding. Absent in
   * development, where PATs are refused as `pat_not_accepted`.
   */
  patLookup?: PatLookupBinding;
};

export const KILO_API_RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource';

/** What one UTS verification of a `kilo-api` route needs. */
export type KiloApiUtsRoute = {
  scope: KiloApiUtsScope;
  /**
   * The organization the route acts in, read by route code from its own path or query. It is the
   * only organization context of a UTS request: without it the route is personal, and neither a
   * signed `org` claim nor the organization header selects one.
   * A Kilo MCP call instead acts in its signed org, checked by `acceptsOrganization`.
   */
  organizationId?: string;
  /** The route needs a live UTS session (`sid`); a PAT never has one. */
  requiresSession?: boolean;
  /**
   * Admit a personal access token beside a session access token. The verifier still refuses a
   * PAT whose scopes do not include this route's scope, or whose scope is not PAT-eligible in
   * the registry; the client allow-list does not apply (a PAT names no OAuth client). Routes
   * opt in explicitly because a PAT is a long-lived, scriptable credential.
   */
  allowPat?: true;
  /** Add only the dedicated benchmark grant; leave legacy and session admission unchanged. */
  benchmarkBotOnly?: true;
  /** Admit a signed benchmark grant beside a human token on this route. */
  allowBenchmarkGrant?: true;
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
 * scopes. A UTS token carries one scope, so it gets 403. A legacy bearer runs the legacy path.
 */
export const KILO_API_UTS_MIXED_SCOPES = { refusal: 'mixed_scopes' } as const;

export type KiloApiUtsPolicy = KiloApiUtsRoute | typeof KILO_API_UTS_MIXED_SCOPES;
