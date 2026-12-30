import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, isCancelledError, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { getServerComponentAuth } from '@/lib/auth/server-component-auth';

/** A slow backend must not hold the page; the client fetches what the server did not. */
const GITHUB_STATUS_PREFETCH_TIMEOUT_MS = 1500;

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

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
  const controller = new AbortController();
  const deadlineAt = Date.now() + GITHUB_STATUS_PREFETCH_TIMEOUT_MS;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let reported = false;
  const reportOnce = (prefetchError: unknown) => {
    if (reported || isCancelledError(prefetchError) || isAbortError(prefetchError)) return;
    reported = true;
    // Prefetch failures are non-fatal: the client query still fetches and retries.
    Sentry.captureException(prefetchError);
  };
  try {
    const prefetch = (async () => {
      // `getServerComponentAuth` is request-cached, so this reuses the identity
      // already resolved by the page instead of authenticating again.
      const [auth, { createTRPCContext }, { rootRouter }] = await Promise.all([
        getServerComponentAuth(),
        import('@kilocode/web-shared/lib/trpc/init'),
        import('@/routers/root-router'),
      ]);
      if (controller.signal.aborted || Date.now() >= deadlineAt) return;
      const ctx = await createTRPCContext({ resolvedAuth: auth });
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      if (controller.signal.aborted || Date.now() >= deadlineAt) return;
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
    })();
    // A late failure after the deadline must not become an unhandled rejection.
    void prefetch.catch(prefetchError => {
      if (!timedOut) reportOnce(prefetchError);
    });
    await Promise.race([
      prefetch,
      new Promise<void>(resolve => {
        timeout = setTimeout(() => {
          timedOut = true;
          controller.abort();
          resolve();
        }, GITHUB_STATUS_PREFETCH_TIMEOUT_MS);
      }),
    ]);
    if (timedOut) {
      // Stop in-flight queries so they cannot keep the request context alive
      // after dehydration while the client fallback renders.
      await queryClient.cancelQueries();
    }
  } catch (prefetchError) {
    if (!timedOut) reportOnce(prefetchError);
  } finally {
    clearTimeout(timeout);
  }

  const { GitHubIntegrationDetails } =
    await import('@/components/integrations/GitHubIntegrationDetails');
  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <GitHubIntegrationDetails {...props} />
    </HydrationBoundary>
  );
}
