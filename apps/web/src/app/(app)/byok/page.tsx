import { Suspense } from 'react';
import { headers } from 'next/headers';
import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { TRPCError } from '@trpc/server';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import {
  getUserFromAuth,
  userOrRedirect,
  type GetAuthResponse,
} from '@kilocode/web-shared/lib/user/server';
import { rootRouter } from '@/routers/root-router';
import { PersonalBYOKPageClient } from './PersonalBYOKPageClient';

/** A slow backend must not hold the page; the client loads what the server did not. */
const BYOK_PAGE_PREFETCH_TIMEOUT_MS = 1500;

function reportPrefetchError(error: unknown) {
  // Auth refusals are expected for signed-out requests; the client handles its
  // own sign-in redirect.
  if (error instanceof TRPCError && (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN')) {
    return;
  }
  Sentry.captureException(error);
}

export default async function PersonalBYOKPage() {
  const requestHeaders = await headers();
  const auth = await getUserFromAuth({
    adminOnly: false,
    DANGEROUS_allowBlockedUsers: true,
    requestHeaders,
  });
  await userOrRedirect(auth, '/users/sign_in', { requestHeaders });

  return (
    <Suspense>
      <PersonalBYOKPageContent auth={auth} headersList={requestHeaders} />
    </Suspense>
  );
}

async function PersonalBYOKPageContent({
  auth,
  headersList,
}: {
  auth: GetAuthResponse;
  headersList: Headers;
}) {
  // Seed the keys, connections, and fallback queries so the loaded page paints
  // on first render instead of flashing loading skeletons. A failed or slow
  // prefetch is non-fatal: the client queries still fetch and retry.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const deadlineAt = Date.now() + BYOK_PAGE_PREFETCH_TIMEOUT_MS;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const prefetch = (async () => {
      const ctx = await createTRPCContext({ auth, headersList });
      if (Date.now() >= deadlineAt) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      const personalInput = {};
      const scopedInput = { organizationId: undefined };
      const results = await Promise.allSettled([
        queryClient.query(trpc.byok.list.queryOptions(personalInput)),
        queryClient.query(trpc.byok.listModelDetails.queryOptions({ catalogMode: false })),
        queryClient.query(trpc.byok.listModelDetails.queryOptions({ catalogMode: true })),
        queryClient.query(trpc.byok.privateProvidersEnabled.queryOptions(personalInput)),
        queryClient.query(trpc.openAiChatGpt.status.queryOptions(personalInput)),
        queryClient.query(trpc.claudeBilling.status.queryOptions(scopedInput)),
        queryClient.query(trpc.byok.getKiloCreditsFallback.queryOptions(scopedInput)),
      ]);
      for (const result of results) {
        if (result.status === 'rejected') reportPrefetchError(result.reason);
      }
    })();
    await Promise.race([
      prefetch,
      new Promise(resolve => {
        timeout = setTimeout(resolve, BYOK_PAGE_PREFETCH_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    reportPrefetchError(error);
  } finally {
    clearTimeout(timeout);
  }

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <Suspense>
        <PersonalBYOKPageClient />
      </Suspense>
    </HydrationBoundary>
  );
}
