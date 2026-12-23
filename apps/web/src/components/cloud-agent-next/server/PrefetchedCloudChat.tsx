import 'server-only';
import type { ReactNode } from 'react';
import { after } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { TRPCError } from '@trpc/server';
import {
  sessionConfigFromFetchedSession,
  type CachedSessionSnapshotPage,
  type CloudAgentSessionId,
  type CloudSessionSnapshotPage,
  type KiloSessionId,
} from '@kilocode/cloud-agent-sdk';
import { cloudSessionMessagesPageSchema } from '@kilocode/cloud-agent-sdk/schemas';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import type { GetAuthResponse } from '@kilocode/web-shared/lib/user/server';
import { isSessionMessagesPageTimeout } from '@kilocode/web-shared/lib/trpc/session-messages-page-retryable';
import { rootRouter } from '@/routers/root-router';
import type { ResolvedChatSession } from '@/components/cloud-agent-next/server/redirect-to-session-scope';
import { readCliSessionRuntimeState } from '@/lib/cloud-agent-next/session-runtime-state';
import { toFetchedSessionData } from '../fetched-session-data';
import {
  fetchWebCloudSessionSnapshotPage,
  fetchWebSessionSnapshotPage,
} from '../session-page-adapter';
import {
  toCachedTranscriptPage,
  transcriptCacheKey,
  transcriptCacheScope,
} from '../session-transcript-cache';

/** A slow backend must not hold the page; the client loads what the server did not. */
const CHAT_PREFETCH_TIMEOUT_MS = 1500;

/**
 * Seeds the open chat's cached page, so its first client paint shows the
 * transcript and composer settings instead of a loading state.
 */
export async function PrefetchedCloudChat({
  sessionId,
  organizationId,
  resolvedAuth,
  requestHeaders,
  resolvedSession,
  children,
}: {
  sessionId: string;
  organizationId: string | null;
  /** The request's resolved auth, reused instead of authenticating again. */
  resolvedAuth?: GetAuthResponse;
  /** The request headers captured alongside `resolvedAuth`. */
  requestHeaders?: Headers;
  /**
   * The session row from the page's scope check. `null` means the session is
   * absent or outside the current scope, so there is nothing to prefetch.
   */
  resolvedSession?: ResolvedChatSession | null;
  children: ReactNode;
}) {
  if (
    resolvedSession !== undefined &&
    (resolvedSession === null || (resolvedSession.organization_id ?? null) !== organizationId)
  ) {
    return <HydrationBoundary state={dehydrate(new QueryClient())}>{children}</HydrationBoundary>;
  }

  const queryClient = new QueryClient();
  const seed = seedCachedTranscript(
    queryClient,
    sessionId as KiloSessionId,
    organizationId,
    resolvedAuth,
    requestHeaders,
    resolvedSession
  ).catch((error: unknown) => {
    if (!isExpectedSessionReadError(error)) Sentry.captureException(error);
  });
  const cutoff = Promise.withResolvers<'cutoff'>();
  const timer = setTimeout(() => cutoff.resolve('cutoff'), CHAT_PREFETCH_TIMEOUT_MS);
  const outcome = await Promise.race([seed, cutoff.promise]);
  clearTimeout(timer);
  if (outcome === 'cutoff') after(() => seed);
  return <HydrationBoundary state={dehydrate(queryClient)}>{children}</HydrationBoundary>;
}

function isExpectedSessionReadError(error: unknown): boolean {
  return (
    error instanceof TRPCError &&
    (error.code === 'NOT_FOUND' || error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN')
  );
}

type RootCaller = ReturnType<typeof rootRouter.createCaller>;

/**
 * Reads the same first page the browser transport reads, so a Cloud Agent chat
 * is seeded with bounded tool previews rather than complete tool bodies.
 */
async function readFirstPage(
  caller: RootCaller,
  sessionId: KiloSessionId,
  cloudAgentSessionId: string | null,
  organizationId: string | null
): Promise<CachedSessionSnapshotPage | null> {
  if (cloudAgentSessionId?.startsWith('workspace_')) {
    const wirePage = await fetchWebCloudSessionSnapshotPage(
      {
        cloudAgentNext: {
          getSessionMessagesPage: { query: caller.cloudAgentNext.getSessionMessagesPage },
        },
        organizations: {
          cloudAgentNext: {
            getSessionMessagesPage: {
              query: caller.organizations.cloudAgentNext.getSessionMessagesPage,
            },
          },
        },
      },
      cloudAgentSessionId as CloudAgentSessionId,
      organizationId ? { organizationId } : {}
    );
    if (wirePage === null || wirePage.kind !== 'success') return null;
    // The adapter validated the wire shape; the transform can still reject a
    // source that belongs to another session. A seed is optional, so both the
    // rejected result and a throwing transform seed nothing.
    let page: CloudSessionSnapshotPage | null;
    try {
      const parsed = cloudSessionMessagesPageSchema.safeParse(wirePage);
      page = parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
    if (!page) return null;
    return {
      info: page.info,
      messages: page.messages,
      nextCursor: page.nextCursor,
      omittedItemCount: page.omittedItemCount,
    };
  }
  const outcome = await fetchWebSessionSnapshotPage(
    {
      cliSessionsV2: {
        getSessionMessagesPage: { query: caller.cliSessionsV2.getSessionMessagesPage },
      },
    },
    sessionId,
    {}
  ).catch((error: unknown) => {
    if (isSessionMessagesPageTimeout(error)) return null;
    throw error;
  });
  if (outcome?.kind !== 'success') return null;
  const { kind: _kind, ...page } = outcome;
  return page;
}

async function seedCachedTranscript(
  queryClient: QueryClient,
  sessionId: KiloSessionId,
  organizationId: string | null,
  resolvedAuth?: GetAuthResponse,
  requestHeaders?: Headers,
  resolvedSession?: ResolvedChatSession
): Promise<void> {
  const useResolved = resolvedAuth !== undefined && resolvedSession !== undefined;
  const context = useResolved
    ? await createTRPCContext({ resolvedAuth, requestHeaders })
    : await createTRPCContext();
  const caller = rootRouter.createCaller(context);

  if (useResolved && resolvedSession !== undefined) {
    if ((resolvedSession.organization_id ?? null) !== organizationId) return;
    const [runtimeState, page] = await Promise.all([
      readCliSessionRuntimeState(context, resolvedSession),
      readFirstPage(caller, sessionId, resolvedSession.cloud_agent_session_id, organizationId),
    ]);
    if (!page) return;
    const data = toFetchedSessionData(sessionId, {
      cloud_agent_session_id: resolvedSession.cloud_agent_session_id,
      title: null,
      organization_id: resolvedSession.organization_id,
      git_url: null,
      git_branch: null,
      cloud_agent_worktree_id: null,
      runtimeState,
      associatedPr: null,
      total_cost_microdollars: 0,
    });
    writeTranscriptCache(
      queryClient,
      context.user.id,
      sessionId,
      organizationId,
      page,
      data,
      runtimeState !== null
    );
    return;
  }

  const session = await caller.cliSessionsV2.getWithRuntimeState({ session_id: sessionId });
  if (session.organization_id !== organizationId) return;
  const page = await readFirstPage(
    caller,
    sessionId,
    session.cloud_agent_session_id,
    organizationId
  );
  if (!page) return;

  const data = toFetchedSessionData(sessionId, session);
  writeTranscriptCache(
    queryClient,
    context.user.id,
    sessionId,
    organizationId,
    page,
    data,
    session.runtimeState !== null
  );
}

function writeTranscriptCache(
  queryClient: QueryClient,
  userId: string,
  sessionId: KiloSessionId,
  organizationId: string | null,
  page: CachedSessionSnapshotPage,
  data: ReturnType<typeof toFetchedSessionData>,
  hasRuntimeState: boolean
): void {
  // Settings are cached only for Cloud Agent sessions, as the SDK caches them.
  const isCloudAgent = data.cloudAgentSessionId !== null && hasRuntimeState;
  queryClient.setQueryData(
    transcriptCacheKey(transcriptCacheScope(userId, organizationId), sessionId),
    toCachedTranscriptPage({
      ...page,
      ...(isCloudAgent ? { sessionConfig: sessionConfigFromFetchedSession(sessionId, data) } : {}),
    })
  );
}
