import { isPersonalSecurityScope } from '@kilocode/app-shared/security-agent';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';

import { refreshRegisteredSecurityScope } from '@/lib/hooks/security-refresh-coalescing';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';

export {
  FULL_INVALIDATION_COALESCE_MS,
  invalidateAllSecurityScopes,
  refreshAllSecurityScopes,
  refreshSecurityScope,
  registerSecurityRefreshDeps,
  resetSecurityRefreshCoalescing,
} from '@/lib/hooks/security-refresh-coalescing';

/**
 * Route-level security foreground refresh.
 *
 * Preserves the route's tRPC render-recovery scope for the error boundary while
 * delegating the actual refresh to the shared scope-aware coalescing pass:
 * list findings are reconciled through page one instead of invalidated by raw
 * prefix.
 */
export function useSecurityRouteForegroundRefresh(scope: string): void {
  const queryClient = useQueryClient();
  const refresh = useCallback(() => {
    refreshRegisteredSecurityScope(queryClient, scope);
  }, [queryClient, scope]);

  useRouteForegroundRefresh(
    isPersonalSecurityScope(scope) ? [[['securityAgent']]] : [[['organizations', 'securityAgent']]],
    { onRefresh: refresh }
  );
}
