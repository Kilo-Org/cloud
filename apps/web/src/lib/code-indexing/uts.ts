import { KILO_API_INDEXING_SCOPES } from '@kilocode/uts-contracts';
import type { KiloApiUtsRoute } from '@kilocode/web-shared/lib/user/kilo-api-bearer';

export function codeIndexingUtsRoute(
  operation: keyof typeof KILO_API_INDEXING_SCOPES,
  organizationId?: string | null
): KiloApiUtsRoute | undefined {
  if (process.env.CODE_INDEXING_UTS_ENABLED !== 'true') return undefined;
  return {
    scope: KILO_API_INDEXING_SCOPES[operation],
    requiresSession: true,
    ...(organizationId && { organizationId }),
  };
}
