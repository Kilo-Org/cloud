import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner-native';

import { i18n } from '@/i18n';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { type GitHubIdentityPrecondition } from '@/lib/integrations/github-identity';
import { trpcClient, useTRPC } from '@/lib/trpc';

/** The personal GitHub identity status and the writes that change it. */
export function useGitHubIdentity() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const query = useQuery(trpc.githubApps.getUserAuthorization.queryOptions());

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: trpc.githubApps.getUserAuthorization.queryKey() });

  const connect = useMutation(
    trpc.githubApps.connectUserAuthorization.mutationOptions({
      onError: error => {
        toast.error(error.message);
      },
      onSettled: () => invalidate(),
    })
  );

  const disconnect = useMutation(
    trpc.githubApps.disconnectUserAuthorization.mutationOptions({
      onSuccess: () => {
        announcingToast.success(i18n.t('integrations.githubIdentity.disconnected'));
      },
      onError: error => {
        toast.error(error.message);
      },
      onSettled: () => invalidate(),
    })
  );

  async function refresh(): Promise<void> {
    await invalidate();
  }

  // The token stays out of React Query: callers pass it straight to the raw
  // client, so neither the mutation cache nor the dev tools retain the submitted value.
  async function provideToken(token: string, expected: GitHubIdentityPrecondition): Promise<void> {
    await trpcClient.githubApps.provideUserToken.mutate(
      { token, expected },
      { context: { skipBatch: true } }
    );
  }

  return { query, connect, disconnect, provideToken, refresh };
}
