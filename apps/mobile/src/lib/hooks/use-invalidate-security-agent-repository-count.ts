import { isPersonalSecurityScope } from '@kilocode/app-shared/security-agent';
import { useQueryClient } from '@tanstack/react-query';

import { useTRPC } from '@/lib/trpc';

/**
 * Invalidates the stored repository count queried by the settings overview and
 * scope entry screens alongside a repository list refresh.
 */
export function useInvalidateSecurityAgentRepositoryCount(scope: string) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const queryKey = isPersonalSecurityScope(scope)
    ? trpc.securityAgent.getRepositoryCount.queryKey()
    : trpc.organizations.securityAgent.getRepositoryCount.queryKey({ organizationId: scope });
  return () => queryClient.invalidateQueries({ queryKey });
}
