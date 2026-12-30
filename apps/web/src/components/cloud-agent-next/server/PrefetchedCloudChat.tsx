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
  type FetchedSessionData,
  type KiloSessionId,
} from '@kilocode/cloud-agent-sdk';
import { cloudSessionMessagesPageSchema } from '@kilocode/cloud-agent-sdk/schemas';
import { isControlPlaneSessionId } from '@kilocode/session-ingest-contracts';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { isSessionMessagesPageTimeout } from '@kilocode/web-shared/lib/trpc/session-messages-page-retryable';
import type { GetAuthResponse } from '@kilocode/web-shared/lib/user/server';
import {
  loadAuthorizedCliSession,
  readCliSessionMessagesPageForSession,
  readCliSessionRuntimeState,
  type PrefetchedCliSession,
} from '@/routers/cli-sessions-v2-router';
import { readCloudAgentSessionMessagesPageForSession } from '@/routers/cloud-agent-next-router';
import { readOrganizationCloudAgentSessionMessagesPage } from '@/routers/organizations/organization-cloud-agent-next-router';
import { normalizeAlias } from '../session-config';
import {
  fetchWebCloudSessionSnapshotPage,
  fetchWebSessionSnapshotPage,
  type CloudSessionPageTrpcClient,
} from '../session-page-adapter';
import {
  CACHED_MESSAGE_LIMIT,
  toCachedTranscriptPage,
  transcriptCacheKey,
  transcriptCacheScope,
} from '../session-transcript-cache';

type CloudAgentSessionPageInput = Parameters<
  typeof readCloudAgentSessionMessagesPageForSession
>[1]['input'];
type OrgCloudAgentSessionPageInput = Parameters<
  typeof readOrganizationCloudAgentSessionMessagesPage
>[1];

/** A slow backend must not hold the page; the client loads what the server did not. */
const CHAT_PREFETCH_TIMEOUT_MS = 1500;

/**
 * Seeds the open chat's cached page, so its first client paint shows the
 * transcript and composer settings instead of a loading state.
 */
export async function PrefetchedCloudChat({
  sessionId,
  organizationId,
  prefetchedSession,
  resolvedAuth,
  children,
}: {
  sessionId: string;
  organizationId: string | null;
  /**
   * Scope-checked lightweight session row; null when the page knows the
   * session is missing; undefined when the page did not prefetch it.
   */
  prefetchedSession?: PrefetchedCliSession | null;
  /** Request auth already resolved by the page; ignored when a context requires UTS. */
  resolvedAuth?: GetAuthResponse;
  /**
   * Optional subtree to hydrate. A page can also render this component as a
   * sibling of the chat shell, where the shared query client receives the
   * streamed state without remounting the shell.
   */
  children?: ReactNode;
}) {
  const queryClient = new QueryClient();
  const controller = new AbortController();
  const seed = seedCachedTranscript(
    queryClient,
    sessionId as KiloSessionId,
    organizationId,
    controller.signal,
    prefetchedSession,
    resolvedAuth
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

/**
 * Reads the same first page the browser transport reads, so a Cloud Agent chat
 * is seeded with bounded tool previews rather than complete tool bodies.
 */
async function readFirstPage(
  context: Awaited<ReturnType<typeof createTRPCContext>>,
  session: PrefetchedCliSession,
  organizationId: string | null,
  signal: AbortSignal
): Promise<CachedSessionSnapshotPage | null> {
  if (signal.aborted) return null;
  const sessionId = session.session_id as KiloSessionId;
  const cloudAgentSessionId = session.cloud_agent_session_id;
  if (cloudAgentSessionId && isControlPlaneSessionId(cloudAgentSessionId)) {
    const trpcClient: CloudSessionPageTrpcClient = {
      cloudAgentNext: {
        getSessionMessagesPage: {
          query: (input, options) =>
            readCloudAgentSessionMessagesPageForSession(context, {
              rootKiloSessionId: sessionId,
              input: input as CloudAgentSessionPageInput,
              signal: options?.signal ?? signal,
            }),
        },
      },
      organizations: {
        cloudAgentNext: {
          getSessionMessagesPage: {
            query: (input, options) =>
              readOrganizationCloudAgentSessionMessagesPage(
                context,
                input as OrgCloudAgentSessionPageInput,
                options?.signal ?? signal
              ),
          },
        },
      },
    };
    const readCloudPage = async (
      limit: number,
      cursor?: string
    ): Promise<CloudSessionSnapshotPage | null> => {
      if (signal.aborted) return null;
      const wirePage = await fetchWebCloudSessionSnapshotPage(
        trpcClient,
        cloudAgentSessionId as CloudAgentSessionId,
        {
          ...(organizationId ? { organizationId } : {}),
          limit,
          ...(cursor === undefined ? {} : { cursor }),
          signal,
        }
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
      return page;
    };
    const first = await readCloudPage(CACHED_MESSAGE_LIMIT);
    if (!first) return null;
    // Preview pages stop at a user-turn boundary when more history remains, so
    // the first page can be shorter than the cache tail. Follow older cursors
    // until the tail is filled or history ends, asking only for the missing
    // rows and bounding the reads so an unhelpful cursor cannot spin.
    let messages = first.messages.slice(-CACHED_MESSAGE_LIMIT);
    let cursor = first.nextCursor;
    const seenCursors = new Set<string>();
    let pageReads = 1;
    while (
      messages.length < CACHED_MESSAGE_LIMIT &&
      cursor !== null &&
      !seenCursors.has(cursor) &&
      pageReads < CACHED_MESSAGE_LIMIT
    ) {
      seenCursors.add(cursor);
      pageReads += 1;
      const remaining = CACHED_MESSAGE_LIMIT - messages.length;
      let older: CloudSessionSnapshotPage | null;
      try {
        older = await readCloudPage(remaining, cursor);
      } catch (error) {
        if (signal.aborted || isAbortError(error)) throw error;
        // The tail already read is still useful; the live page owns pagination.
        break;
      }
      if (!older) break;
      cursor = older.nextCursor;
      if (older.messages.length > 0) {
        messages = [...older.messages.slice(-remaining), ...messages];
      }
    }
    return {
      info: first.info,
      messages,
      // The cache holds only a tail; the live first page owns pagination.
      nextCursor: null,
      omittedItemCount: 0,
    };
  }
  const outcome = await fetchWebSessionSnapshotPage(
    {
      cliSessionsV2: {
        getSessionMessagesPage: {
          query: (input, options) =>
            readCliSessionMessagesPageForSession(
              context,
              session,
              input,
              options?.signal ?? signal
            ),
        },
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
  signal: AbortSignal,
  prefetchedSession?: PrefetchedCliSession | null,
  resolvedAuth?: GetAuthResponse
): Promise<void> {
  if (signal.aborted || prefetchedSession === null) return;
  const context = await createTRPCContext(
    resolvedAuth === undefined ? undefined : { resolvedAuth }
  );
  if (signal.aborted) return;
  const loaded = await loadAuthorizedCliSession(
    context,
    sessionId,
    organizationId,
    prefetchedSession
  );
  if (signal.aborted || !loaded) return;

  let runtimeState: Awaited<ReturnType<typeof readCliSessionRuntimeState>> = null;
  let page: CachedSessionSnapshotPage | null = null;
  if (loaded.cloud_agent_session_id && isControlPlaneSessionId(loaded.cloud_agent_session_id)) {
    const runtimeController = new AbortController();
    const transcriptController = new AbortController();
    const abortBoth = () => {
      runtimeController.abort();
      transcriptController.abort();
    };
    if (signal.aborted) abortBoth();
    else signal.addEventListener('abort', abortBoth, { once: true });
    const readWithSiblingAbort = <T,>(
      controller: AbortController,
      read: (legSignal: AbortSignal) => Promise<T>
    ) =>
      read(controller.signal).catch((error: unknown) => {
        abortBoth();
        throw error;
      });
    try {
      [runtimeState, page] = await Promise.all([
        readWithSiblingAbort(runtimeController, legSignal =>
          readCliSessionRuntimeState(context, loaded, legSignal)
        ),
        readWithSiblingAbort(transcriptController, legSignal =>
          readFirstPage(context, loaded, organizationId, legSignal)
        ),
      ]);
    } finally {
      signal.removeEventListener('abort', abortBoth);
    }
  } else {
    page = await readFirstPage(context, loaded, organizationId, signal);
  }
  if (signal.aborted || !page) return;

  const data: FetchedSessionData = {
    kiloSessionId: sessionId,
    cloudAgentSessionId: loaded.cloud_agent_session_id as CloudAgentSessionId | null,
    title: null,
    organizationId: loaded.organization_id,
    gitUrl: null,
    gitBranch: runtimeState?.branchName ?? null,
    worktreeId: loaded.cloud_agent_worktree_id ?? null,
    environmentId: runtimeState?.environmentId ?? null,
    mode: normalizeAlias(runtimeState?.mode),
    model: runtimeState?.model ?? null,
    variant: runtimeState?.variant ?? null,
    repository: runtimeState?.githubRepo ?? null,
    isInitiated: Boolean(runtimeState?.initiatedAt),
    isPreparingAsync: Boolean(runtimeState && !runtimeState.preparedAt),
    routeReady: runtimeState?.routeReady,
    prompt: runtimeState?.prompt ?? null,
    initialMessageId: runtimeState?.initialMessageId ?? null,
    runtimeAgents: runtimeState?.runtimeAgents,
    associatedPr: null,
    totalCostMicrodollars: null,
  };
  // Settings are cached only for Cloud Agent sessions, as the SDK caches them.
  const isCloudAgent = data.cloudAgentSessionId !== null && runtimeState !== null;
  queryClient.setQueryData(
    transcriptCacheKey(transcriptCacheScope(context.user.id, organizationId), sessionId),
    toCachedTranscriptPage({
      ...page,
      ...(isCloudAgent ? { sessionConfig: sessionConfigFromFetchedSession(sessionId, data) } : {}),
    })
  );
}
