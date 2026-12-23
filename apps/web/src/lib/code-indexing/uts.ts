import { KILO_API_INDEXING_SCOPES } from '@kilocode/uts-contracts';
import type { KiloApiUtsRoute } from '@kilocode/web-shared/lib/user/kilo-api-bearer';

type CodeIndexingSsoContext = {
  user: { is_bot?: boolean };
  credential?: string;
  internalApiUse?: boolean;
  botId?: string;
  delegatedWorkload?: boolean;
  cloudAgentAuthority?: unknown;
  userBearerFamily?: string;
  browserSso?: { ssoOrganizationId?: string; workosOrganizationId?: string };
};

/**
 * Attaches an unproven browser-SSO context to a legacy human token so the live organization SSO
 * policy is enforced. Browser sessions and UTS browser sessions keep their own provenance, while
 * bots, scoped authorities, and internal service assertions stay exempt.
 */
export function codeIndexingSsoContext<T extends CodeIndexingSsoContext>(ctx: T): T {
  if (
    ctx.userBearerFamily === 'uts' ||
    ctx.browserSso !== undefined ||
    ctx.credential === 'session' ||
    ctx.credential === 'uts_session'
  ) {
    return ctx;
  }
  // A derived `delegated_workload` kind can come from a user-mintable legacy token source, so
  // only explicit bot, scoped-authority, and service-assertion provenance stays exempt.
  // The explicit fields below come from the verified credential or account, not its token
  // metadata.
  if (
    ctx.user.is_bot ||
    ctx.botId !== undefined ||
    ctx.delegatedWorkload === true ||
    ctx.cloudAgentAuthority !== undefined ||
    ctx.credential === 'service_assertion' ||
    ctx.internalApiUse === true
  ) {
    return ctx;
  }
  return { ...ctx, browserSso: {} };
}

/**
 * The UTS route policy of one code-indexing REST operation. The route accepts both bearer
 * families: a legacy bearer keeps its legacy path and a UTS bearer is verified.
 * Each operation names its own scope and, when the request names an organization, binds the signed
 * `org` to it before any index read or write (`resolveKiloApiBearer` compares the claims first).
 */
export function codeIndexingUtsRoute(
  operation: keyof typeof KILO_API_INDEXING_SCOPES,
  organizationId?: string | null
): KiloApiUtsRoute {
  return {
    scope: KILO_API_INDEXING_SCOPES[operation],
    requiresSession: true,
    ...(organizationId && { organizationId }),
  };
}
