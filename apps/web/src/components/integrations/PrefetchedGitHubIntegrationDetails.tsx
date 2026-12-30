import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { getServerComponentAuth } from '@/lib/auth/server-component-auth';
import { runBoundedServerPrefetch } from '@/lib/trpc/server-prefetch';

export type PrefetchedGitHubIntegrationDetailsProps = {
  organizationId?: string;
  installState?: string;
  fromApp?: boolean;
  success?: boolean;
  userConnectionSuccess?: boolean;
  error?: string;
  pendingApproval?: boolean;
  existingPendingOrg?: string;
  appReturnPath?: string;
  installStartPath?: string;
  onInstallationDetected?: () => void;
};

export async function PrefetchedGitHubIntegrationDetails(
  props: PrefetchedGitHubIntegrationDetailsProps
) {
  const { organizationId, appReturnPath } = props;
  // Never schedule GC timers on this per-request client: they would retain query
  // options and `queryFn` closures that capture the request auth after the response.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  await runBoundedServerPrefetch({
    queryClient,
    prefetch: async ({ isTimedOut, deadlineAt }) => {
      // `getServerComponentAuth` is request-cached, so this reuses the identity
      // already resolved by the page instead of authenticating again.
      const [auth, { createTRPCContext }, { rootRouter }] = await Promise.all([
        getServerComponentAuth(),
        import('@kilocode/web-shared/lib/trpc/init'),
        import('@/routers/root-router'),
      ]);
      if (isTimedOut() || Date.now() >= deadlineAt) return;
      const ctx = await createTRPCContext({ resolvedAuth: auth });
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      if (isTimedOut() || Date.now() >= deadlineAt) return;
      if (organizationId && !appReturnPath) {
        await queryClient.query(
          trpc.githubApps.listOrganizationInstallations.queryOptions(
            { organizationId },
            { trpc: { abortOnUnmount: true } }
          )
        );
        return;
      }
      const input = {
        ...(organizationId ? { organizationId } : {}),
        includeRepositoriesPreview: true,
      };
      await queryClient.query(
        trpc.githubApps.getInstallation.queryOptions(input, {
          trpc: { abortOnUnmount: true },
        })
      );
    },
  });

  const { GitHubIntegrationDetails } =
    await import('@/components/integrations/GitHubIntegrationDetails');
  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <GitHubIntegrationDetails {...props} />
    </HydrationBoundary>
  );
}
