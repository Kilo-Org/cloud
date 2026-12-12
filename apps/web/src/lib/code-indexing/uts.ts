import { KILO_API_INDEXING_SCOPES } from '@kilocode/uts-contracts';
import type { KiloApiUtsRoute } from '@kilocode/web-shared/lib/user/kilo-api-bearer';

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
