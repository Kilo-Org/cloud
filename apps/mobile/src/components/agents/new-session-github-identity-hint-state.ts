import { useQuery } from '@tanstack/react-query';

import { useGitHubIdentityHintDismissed } from '@/lib/hooks/use-github-identity-hint-dismissed';
import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { useTRPC } from '@/lib/trpc';

import { type RepositoryPlatform } from './new-session-repository-state';

export type GitHubUserAuthorization = {
  connected: boolean;
  revoked: boolean;
};

export type NewSessionGitHubIdentityHintState = {
  isDismissed: boolean;
  hasDismissedLoaded: boolean;
  authorization: GitHubUserAuthorization | undefined;
  isLoading: boolean;
  isError: boolean;
  refetch: () => Promise<{ isError: boolean }>;
  /**
   * Whether the hint's authorization read has settled for the current
   * selection. Derived synchronously from the current props and query state so
   * the repository region's settle signal sees the pending read in the same
   * render that enables it, without an effect round-trip.
   */
  ready: boolean;
};

/**
 * Owns the GitHub identity hint's authorization read and dismissal state. The
 * screen body calls this to derive the repository region's settle signal in the
 * same render as the hint, and passes the result to the hint component.
 */
export function useNewSessionGitHubIdentityHint({
  selectedRepo,
  selectedPlatform,
  isCloneEntry,
}: Readonly<{
  selectedRepo: string;
  selectedPlatform: RepositoryPlatform | null;
  isCloneEntry: boolean;
}>): NewSessionGitHubIdentityHintState {
  const trpc = useTRPC();
  const { isDismissed, hasLoaded } = useGitHubIdentityHintDismissed();
  const isGitHubSelection = !isCloneEntry && selectedRepo !== '' && selectedPlatform === 'github';
  const queryEnabled = isGitHubSelection && hasLoaded && !isDismissed;
  const authorization = useQuery({
    ...trpc.githubApps.getUserAuthorization.queryOptions(),
    ...SETTLE_WHILE_OFFLINE,
    enabled: queryEnabled,
  });
  const ready = isGitHubSelection ? hasLoaded && (isDismissed || !authorization.isLoading) : true;
  return {
    isDismissed,
    hasDismissedLoaded: hasLoaded,
    authorization: authorization.data,
    isLoading: authorization.isLoading,
    isError: authorization.isError,
    refetch: authorization.refetch,
    ready,
  };
}
