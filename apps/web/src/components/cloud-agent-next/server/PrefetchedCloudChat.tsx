import 'server-only';
import type { ReactNode } from 'react';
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
import { getCloudContextAuth } from './request-auth';
import { isSessionMessagesPageTimeout } from '@kilocode/web-shared/lib/trpc/session-messages-page-retryable';
import { rootRouter } from '@/routers/root-router';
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
  children,
}: {
  sessionId: string;
  organizationId: string | null;
  children: ReactNode;
}) {
  const queryClient = new QueryClient();
  const controller = new AbortController();
  const seed = seedCachedTranscript(
    queryClient,
    sessionId as KiloSessionId,
    organizationId,
    controller.signal
  ).catch((error: unknown) => {
    if (controller.signal.aborted || isAbortError(error)) return;
    if (!isExpectedSessionReadError(error)) Sentry.captureException(error);
  });
  const cutoff = Promise.withResolvers<'cutoff'>();
  const timer = setTimeout(() => {
    controller.abort();
    cutoff.resolve('cutoff');
  }, CHAT_PREFETCH_TIMEOUT_MS);
  const outcome = await Promise.race([seed, cutoff.promise]);
  clearTimeout(timer);
  if (outcome === 'cutoff') controller.abort();
  return <HydrationBoundary state={dehydrate(queryClient)}>{children}</HydrationBoundary>;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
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
  organizationId: string | null,
  signal: AbortSignal
): Promise<CachedSessionSnapshotPage | null> {
  if (signal.aborted) return null;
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
      organizationId ? { organizationId, signal } : { signal }
    );
    if (signal.aborted || wirePage === null || wirePage.kind !== 'success') return null;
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
    { signal }
  ).catch((error: unknown) => {
    if (signal.aborted || isAbortError(error)) return null;
    if (isSessionMessagesPageTimeout(error)) return null;
    throw error;
  });
  if (signal.aborted || outcome?.kind !== 'success') return null;
  const { kind: _kind, ...page } = outcome;
  return page;
}

async function seedCachedTranscript(
  queryClient: QueryClient,
  sessionId: KiloSessionId,
  organizationId: string | null,
  signal: AbortSignal
): Promise<void> {
  if (signal.aborted) return;
  const contextAuth = await getCloudContextAuth();
  if (signal.aborted) return;
  const context = await createTRPCContext(contextAuth);
  if (signal.aborted) return;
  const caller = rootRouter.createCaller(context, { signal });
  const session = await caller.cliSessionsV2.getWithRuntimeState({ session_id: sessionId });
  if (signal.aborted) return;
  if (session.organization_id !== organizationId) return;
  const page = await readFirstPage(
    caller,
    sessionId,
    session.cloud_agent_session_id,
    organizationId,
    signal
  );
  if (signal.aborted || !page) return;

  const data = toFetchedSessionData(sessionId, session);
  // Settings are cached only for Cloud Agent sessions, as the SDK caches them.
  const isCloudAgent = data.cloudAgentSessionId !== null && session.runtimeState !== null;
  queryClient.setQueryData(
    transcriptCacheKey(transcriptCacheScope(context.user.id, organizationId), sessionId),
    toCachedTranscriptPage({
      ...page,
      ...(isCloudAgent ? { sessionConfig: sessionConfigFromFetchedSession(sessionId, data) } : {}),
    })
  );
}
