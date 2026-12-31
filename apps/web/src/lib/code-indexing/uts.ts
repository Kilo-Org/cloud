import { KILO_API_INDEXING_SCOPES } from '@kilocode/uts-contracts';
import { withLegacyHumanBearerSsoContext } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type { KiloApiUtsRoute } from '@kilocode/web-shared/lib/user/kilo-api-bearer';

/**
 * Attaches an unproven browser-SSO context to a legacy human token so the live organization SSO
 * policy is enforced. Browser sessions, UTS bearers, and verified non-interactive credentials keep
 * their own provenance and stay unchanged.
 */
export function codeIndexingSsoContext<
  T extends {
    user: { is_bot?: boolean };
    credential?: string;
    internalApiUse?: boolean;
    botId?: string;
    delegatedWorkload?: boolean;
    cloudAgentAuthority?: unknown;
    cloudAgentRuntimeProxied?: boolean;
    userBearerFamily?: string;
    browserSso?: { ssoOrganizationId?: string; workosOrganizationId?: string };
  },
>(ctx: T): T {
  return withLegacyHumanBearerSsoContext(ctx);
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
