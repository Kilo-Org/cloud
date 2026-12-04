import { KILO_API_INDEXING_SCOPES } from '@kilocode/uts-contracts';
import type { KiloApiUtsRoute } from '@kilocode/web-shared/lib/user/kilo-api-bearer';

/**
 * The UTS route policy of one code-indexing REST operation. The route always opts in: the shared
 * `KILO_API_BEARER_ACCEPT` mode decides the admitted families, so the default `legacy-only` keeps
 * the legacy bearer, an additive or strict mode admits UTS, and `uts-only` closes the legacy path.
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
