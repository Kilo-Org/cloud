'use client';

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { useRawTRPCClient, useTRPC } from '@/lib/trpc/utils';
import {
  createSessionManager,
  createBrowserLifecycleHooks,
  createUserWebConnection,
  type SessionManager,
  type SessionSnapshot,
  type FetchedSessionData,
  type KiloSessionId,
  type CloudAgentSessionId,
  type TransportSendPayload,
  type UserWebConnection,
} from '@kilocode/cloud-agent-sdk';
import type { SendMessagePayload } from '@/lib/cloud-agent-next/cloud-agent-client';
import { CLOUD_AGENT_NEXT_WS_URL, SESSION_INGEST_WS_URL } from '@kilocode/web-shared/lib/constants';
import { toFetchedSessionData } from './fetched-session-data';
import { usePostHog } from 'posthog-js/react';
import {
  fetchWebCloudSessionSnapshotPage,
  fetchWebSessionSnapshotPage,
} from './session-page-adapter';
import type { CloudAgentApi } from '@kilocode/cloud-agent-sdk/transport';
import { cloudAgentSessionIdSchema, kiloSessionIdSchema } from '@kilocode/cloud-agent-sdk/schemas';
import { cloudAgentWorktreeIdSchema } from '@kilocode/session-ingest-contracts';
import { createWorktreeReviewSend, type WorktreeReviewSendApi } from './worktree-review-send';
import { MarkdownParseCacheProvider } from './markdown-parse-cache';
import { createWebSessionTranscriptCache, transcriptCacheScope } from './session-transcript-cache';
import { createWebSessionResolver } from './session-resolver';
import { serializeBackgroundActivityReads } from '@kilocode/cloud-agent-sdk/background-activity';
import {
  activeSessionsForResolution,
  useActiveSessionsBrowserFamily,
} from './active-sessions-query';
import {
  cachedWorkspaceCloudSessionId,
  type WorkspaceSessionCache,
} from './workspace-session-cache';
import {
  createStreamTicketAuthTracker,
  requestChatStreamTicket,
  streamTicketAuthRequiredAtom,
} from './chat-stream-ticket';
import type { CloudAgentMode } from '@kilocode/app-shared/agent-profile';

const ManagerContext = createContext<SessionManager | null>(null);
const UserWebConnectionContext = createContext<UserWebConnection | null>(null);
const CloudAgentContext = createContext<WorktreeReviewSendApi | null>(null);
/**
 * The confirmed sign-in recovery state. `authFailureAt` advances when the
 * browser could not mint a user-socket ticket because its sign-in expired;
 * `recoveryRequired` is set only after a session check confirms it, and is kept
 * at the provider so a worktree switch (which remounts the indicator) keeps it.
 */
type AuthRecovery = {
  authFailureAt: number;
  recoveryRequired: boolean;
  setRecoveryRequired: (required: boolean) => void;
};
const noopAuthRecovery: AuthRecovery = {
  authFailureAt: 0,
  recoveryRequired: false,
  setRecoveryRequired: () => undefined,
};
const AuthRecoveryContext = createContext<AuthRecovery>(noopAuthRecovery);

function isUnauthorizedTicketError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if (!('data' in error) || typeof error.data !== 'object' || error.data === null) return false;
  const data = error.data as { httpStatus?: unknown; code?: unknown };
  return data.httpStatus === 401 || data.code === 'UNAUTHORIZED';
}

/** Historical and child transcripts must not inherit live interaction handlers. */
export function ReadOnlyCloudAgentBoundary({ children }: { children: ReactNode }) {
  return <ManagerContext.Provider value={null}>{children}</ManagerContext.Provider>;
}

type CloudAgentProviderProps = {
  children: ReactNode;
  /** The signed-in user: the transcript cache is keyed per user. */
  userId: string;
  organizationId?: string;
};

function normalizeTransportPayload(payload: TransportSendPayload): SendMessagePayload {
  // The transport-level SendPromptPayload makes mode/model optional (CLI
  // live transport accepts them as optional). The cloud-agent worker schema
  // requires them for prompts, so coerce here and fail loudly if missing.
  if (payload.type === 'prompt') {
    if (!payload.mode) throw new Error('Cloud Agent mode is required');
    if (!payload.model) throw new Error('Cloud Agent model is required');
    if (payload.model.providerID !== 'kilo') {
      throw new Error('Cloud Agent only supports Kilo models');
    }
    return {
      type: 'prompt',
      prompt: payload.prompt,
      mode: payload.mode,
      model: payload.model.modelID,
      variant: payload.variant,
    };
  }

  return {
    type: 'command',
    command: payload.command,
    arguments: payload.arguments,
  };
}

export function CloudAgentProvider({ children, userId, organizationId }: CloudAgentProviderProps) {
  const storeRef = useRef(createStore());
  // The notice belongs to the session and request that produced it, so a late
  // response for another chat cannot replace or clear the current one.
  const streamTicketAuthTracker = useRef(
    createStreamTicketAuthTracker(
      () => storeRef.current.get(streamTicketAuthRequiredAtom),
      cloudAgentSessionId => storeRef.current.set(streamTicketAuthRequiredAtom, cloudAgentSessionId)
    )
  );
  const trpcClient = useRawTRPCClient();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  // Only a ticket request that never reached the server needs this report: the
  // route logs its own refusals.
  const reportChatStreamTicketFailure = useMutation(
    trpc.cloudAgentNext.reportChatStreamTicketFailure.mutationOptions({ retry: false })
  );
  const reportChatStreamTicketFailureRef = useRef(reportChatStreamTicketFailure.mutate);
  reportChatStreamTicketFailureRef.current = reportChatStreamTicketFailure.mutate;
  const browserFamily = useActiveSessionsBrowserFamily();
  const rosterTenant = useRef<string | undefined>(undefined);
  rosterTenant.current = browserFamily === null ? undefined : organizationId;
  const posthog = usePostHog();
  const posthogRef = useRef(posthog);
  posthogRef.current = posthog;
  // The transcript cache reads this on every access, so each operation uses
  // the user and account context of the current render.
  const transcriptScopeRef = useRef(transcriptCacheScope(userId, organizationId ?? null));
  transcriptScopeRef.current = transcriptCacheScope(userId, organizationId ?? null);

  const [authFailureAt, setAuthFailureAt] = useState(0);
  const [recoveryRequired, setRecoveryRequired] = useState(false);
  const sharedConnectionRef = useRef<ReturnType<typeof createUserWebConnection> | null>(null);
  if (!SESSION_INGEST_WS_URL) {
    throw new Error('NEXT_PUBLIC_SESSION_INGEST_WS_URL is required for Cloud Agent sessions');
  }
  if (sharedConnectionRef.current === null) {
    sharedConnectionRef.current = createUserWebConnection({
      websocketUrl: `${SESSION_INGEST_WS_URL}/api/user/web`,
      getAuthToken: async () => {
        try {
          const result = await trpcClient.activeSessions.createWebTicket.mutate();
          // A fresh ticket proves the sign-in works again.
          setRecoveryRequired(false);
          return result.token;
        } catch (error) {
          // Only a confirmed end of the browser session: an access refusal must
          // not offer a sign-in the user cannot use.
          if (isUnauthorizedTicketError(error)) setAuthFailureAt(Date.now());
          throw error;
        }
      },
      lifecycleHooks: createBrowserLifecycleHooks(),
    });
  }
  const sharedConnection = sharedConnectionRef.current;

  // Create manager once per provider instance.
  // trpcClient is stable (from context); organizationId is stable per provider mount.
  const managerRef = useRef<SessionManager | null>(null);
  const reviewSendRef = useRef<WorktreeReviewSendApi | null>(null);
  const send = async (
    input: Parameters<CloudAgentApi['send']>[0] & { expectedWorktreeId?: string }
  ) => {
    const payload = {
      cloudAgentSessionId: input.sessionId,
      payload: input.payload,
      messageId: input.messageId,
      attachments: input.attachments,
      expectedWorktreeId: input.expectedWorktreeId
        ? cloudAgentWorktreeIdSchema.parse(input.expectedWorktreeId)
        : undefined,
    };
    return organizationId
      ? trpcClient.organizations.cloudAgentNext.sendMessage.mutate(
          { ...payload, organizationId },
          { context: { skipBatch: true } }
        )
      : trpcClient.cloudAgentNext.sendMessage.mutate(payload, { context: { skipBatch: true } });
  };
  if (reviewSendRef.current === null) {
    reviewSendRef.current = createWorktreeReviewSend({
      organizationId,
      getSession: session_id => trpcClient.cliSessionsV2.getWithRuntimeState.query({ session_id }),
      send: submission =>
        send({
          sessionId: submission.destinationCloudAgentSessionId,
          payload: submission.payload,
          messageId: submission.messageId,
          expectedWorktreeId: submission.expectedWorktreeId,
        }),
      getMessageResult: submission => {
        const input = {
          cloudAgentSessionId: submission.destinationCloudAgentSessionId,
          messageId: submission.messageId,
          expectedWorktreeId: cloudAgentWorktreeIdSchema.parse(submission.expectedWorktreeId),
        };
        return organizationId
          ? trpcClient.organizations.cloudAgentNext.getMessageResult.query({
              ...input,
              organizationId,
            })
          : trpcClient.cloudAgentNext.getMessageResult.query(input);
      },
    });
  }
  if (managerRef.current === null) {
    // Deterministic per user and account context, so the server can seed it for
    // the first paint of an open chat.
    const transcriptCache = createWebSessionTranscriptCache(
      queryClient,
      () => transcriptScopeRef.current
    );
    managerRef.current = createSessionManager({
      store: storeRef.current,

      resolveSession: createWebSessionResolver({
        readCachedCloudSessionId: kiloSessionId => {
          const cachedConfig = transcriptCache.read(kiloSessionId)?.sessionConfig;
          if (cachedConfig) return cachedConfig.sessionId;
          const fetchedSession = queryClient.getQueryData(
            trpc.cliSessionsV2.getWithRuntimeState.queryKey({ session_id: kiloSessionId })
          );
          if (fetchedSession?.organization_id === (organizationId ?? null)) {
            return fetchedSession.cloud_agent_session_id;
          }
          const workspaceSessionId = cachedWorkspaceCloudSessionId(
            kiloSessionId,
            organizationId ?? null,
            userId,
            [
              ...queryClient.getQueriesData<WorkspaceSessionCache>(
                trpc.cliSessionsV2.listWorkspaces.pathFilter()
              ),
              ...queryClient.getQueriesData<WorkspaceSessionCache>(
                trpc.cliSessionsV2.workspaceSummaries.pathFilter()
              ),
            ]
          );
          return workspaceSessionId;
        },
        getSession: kiloSessionId =>
          trpcClient.cliSessionsV2.get.query(
            { session_id: kiloSessionId },
            { context: { skipBatch: true } }
          ),
        ...activeSessionsForResolution(
          trpc,
          queryClient,
          organizationId,
          () => rosterTenant.current,
          userId
        ),
      }),

      getTicket: async (sessionId: CloudAgentSessionId) => {
        const settleAuth = streamTicketAuthTracker.current.begin(sessionId);
        return requestChatStreamTicket({
          cloudAgentSessionId: sessionId,
          ...(organizationId === undefined ? {} : { organizationId }),
          onAuthenticationRequired: settleAuth,
          onRequestFailed: () => {
            reportChatStreamTicketFailureRef.current({ code: 'request_failed' });
          },
        });
      },

      fetchSnapshot: async (id: KiloSessionId) => {
        const [sessionData, messagesResult] = await Promise.all([
          trpcClient.cliSessionsV2.get.query({ session_id: id }),
          trpcClient.cliSessionsV2.getSessionMessages.query({ session_id: id }),
        ]);
        // Zod .passthrough() adds index signatures that TS can't prove assignable to strict types.
        // The tRPC/Zod layer has already validated the shape, so these casts are safe at this boundary.
        const snapshotInfo = messagesResult.info as Partial<SessionSnapshot['info']>;
        return {
          info: {
            id: snapshotInfo.id ?? sessionData.session_id,
            parentID: snapshotInfo.parentID ?? sessionData.parent_session_id ?? undefined,
            ...(snapshotInfo.model ? { model: snapshotInfo.model } : {}),
          },
          messages: messagesResult.messages as SessionSnapshot['messages'],
        };
      },

      fetchSnapshotPage: (id, options) => fetchWebSessionSnapshotPage(trpcClient, id, options),
      fetchCloudSnapshotPage: (id, options) =>
        fetchWebCloudSessionSnapshotPage(trpcClient, id, { ...options, organizationId }),
      fetchCloudSession: sessionId =>
        organizationId
          ? trpcClient.organizations.cloudAgentNext.getSession.query(
              { cloudAgentSessionId: sessionId, organizationId },
              { context: { skipBatch: true } }
            )
          : trpcClient.cloudAgentNext.getSession.query(
              { cloudAgentSessionId: sessionId },
              { context: { skipBatch: true } }
            ),
      readCachedSnapshotPage: transcriptCache.read,
      subscribeCachedSnapshotPage: transcriptCache.subscribe,
      writeCachedSnapshotPage: transcriptCache.write,
      invalidateCachedSnapshotPage: transcriptCache.invalidate,

      userWebConnection: sharedConnection,

      websocketBaseUrl: CLOUD_AGENT_NEXT_WS_URL,
      // Replay matches the preview history pages, so reconnects do not redownload tool bodies.
      toolDisplay: 'preview',

      lifecycleHooks: createBrowserLifecycleHooks(),

      api: {
        getBackgroundActivity: serializeBackgroundActivityReads(({ sessionId, signal: caller }) =>
          queryClient.fetchQuery({
            queryKey: ['cloud-background-activity', userId, organizationId ?? null, sessionId],
            queryFn: ({ signal }) => {
              const deadline = AbortSignal.any([
                signal,
                ...(caller ? [caller] : []),
                AbortSignal.timeout(30_000),
              ]);
              return organizationId
                ? trpcClient.organizations.cloudAgentNext.getBackgroundActivity.query(
                    { cloudAgentSessionId: sessionId, organizationId },
                    { signal: deadline }
                  )
                : trpcClient.cloudAgentNext.getBackgroundActivity.query(
                    { cloudAgentSessionId: sessionId },
                    { signal: deadline }
                  );
            },
            staleTime: 0,
            gcTime: 0,
            retry: false,
            networkMode: 'always',
          })
        ),
        getAgentBoard: ({ sessionId, signal }) => {
          const deadline = AbortSignal.any([
            ...(signal ? [signal] : []),
            AbortSignal.timeout(30_000),
          ]);
          return organizationId
            ? trpcClient.organizations.cloudAgentNext.getAgentBoard.query(
                { cloudAgentSessionId: sessionId, organizationId },
                { signal: deadline, context: { skipBatch: true } }
              )
            : trpcClient.cloudAgentNext.getAgentBoard.query(
                { cloudAgentSessionId: sessionId },
                { signal: deadline, context: { skipBatch: true } }
              );
        },
        send,

        interrupt: async payload => {
          if (organizationId) {
            return trpcClient.organizations.cloudAgentNext.interruptSession.mutate(
              { organizationId, sessionId: payload.sessionId },
              { context: { skipBatch: true } }
            );
          }
          return trpcClient.cloudAgentNext.interruptSession.mutate(
            { sessionId: payload.sessionId },
            { context: { skipBatch: true } }
          );
        },

        answer: async payload => {
          // Manager uses requestId; tRPC schema uses questionId
          if (organizationId) {
            return trpcClient.organizations.cloudAgentNext.answerQuestion.mutate(
              {
                organizationId,
                sessionId: payload.sessionId,
                questionId: payload.requestId,
                answers: payload.answers,
              },
              { context: { skipBatch: true } }
            );
          }
          return trpcClient.cloudAgentNext.answerQuestion.mutate(
            {
              sessionId: payload.sessionId,
              questionId: payload.requestId,
              answers: payload.answers,
            },
            { context: { skipBatch: true } }
          );
        },

        reject: async payload => {
          // Manager uses requestId; tRPC schema uses questionId
          if (organizationId) {
            return trpcClient.organizations.cloudAgentNext.rejectQuestion.mutate(
              { organizationId, sessionId: payload.sessionId, questionId: payload.requestId },
              { context: { skipBatch: true } }
            );
          }
          return trpcClient.cloudAgentNext.rejectQuestion.mutate(
            { sessionId: payload.sessionId, questionId: payload.requestId },
            { context: { skipBatch: true } }
          );
        },

        respondToPermission: async payload => {
          const input = {
            sessionId: payload.sessionId,
            permissionId: payload.requestId,
            response: payload.response,
          };
          if (organizationId) {
            await trpcClient.organizations.cloudAgentNext.answerPermission.mutate(
              { ...input, organizationId },
              { context: { skipBatch: true } }
            );
            return;
          }
          await trpcClient.cloudAgentNext.answerPermission.mutate(input, {
            context: { skipBatch: true },
          });
        },
      },

      prepare: async input => {
        // PrepareInput.mode is string; tRPC schema expects the accepted mode union
        const castInput = {
          ...input,
          initialPayload: input.initialPayload
            ? normalizeTransportPayload(input.initialPayload)
            : undefined,
          mode: input.mode as CloudAgentMode,
        };
        const result = organizationId
          ? await trpcClient.organizations.cloudAgentNext.prepareSession.mutate({
              ...castInput,
              organizationId,
            })
          : await trpcClient.cloudAgentNext.prepareSession.mutate(castInput);
        return {
          cloudAgentSessionId: cloudAgentSessionIdSchema.parse(result.cloudAgentSessionId),
          kiloSessionId: kiloSessionIdSchema.parse(result.kiloSessionId),
        };
      },

      initiate: async input => {
        if (organizationId) {
          return trpcClient.organizations.cloudAgentNext.initiateFromPreparedSession.mutate(
            {
              cloudAgentSessionId: input.cloudAgentSessionId,
              organizationId,
            },
            { context: { skipBatch: true } }
          );
        }
        return trpcClient.cloudAgentNext.initiateFromPreparedSession.mutate(
          { cloudAgentSessionId: input.cloudAgentSessionId },
          { context: { skipBatch: true } }
        );
      },

      fetchSession: async (kiloSessionId: KiloSessionId): Promise<FetchedSessionData> => {
        const sessionResult = await queryClient.query({
          ...trpc.cliSessionsV2.getWithRuntimeState.queryOptions(
            { session_id: kiloSessionId },
            { trpc: { context: { skipBatch: true } } }
          ),
          staleTime: 0,
          retry: false,
          networkMode: 'always',
        });
        return toFetchedSessionData(kiloSessionId, sessionResult);
      },

      onRemoteSessionOpened: ({ kiloSessionId }) => {
        posthogRef.current?.capture('remote_session_opened', {
          feature: 'remote-session',
          kilo_session_id: kiloSessionId,
        });
      },
      onRemoteSessionMessageSent: ({ kiloSessionId }) => {
        posthogRef.current?.capture('remote_session_message_sent', {
          feature: 'remote-session',
          kilo_session_id: kiloSessionId,
        });
      },
    });
  }

  const lifecycleRef = useRef<{
    connection: UserWebConnection;
    release: () => void;
    generation: number;
  } | null>(null);

  useEffect(() => {
    let lifecycle = lifecycleRef.current;
    if (lifecycle === null || lifecycle.connection !== sharedConnection) {
      lifecycle = {
        connection: sharedConnection,
        release: sharedConnection.retain(),
        generation: 0,
      };
      lifecycleRef.current = lifecycle;
    }
    const generation = ++lifecycle.generation;
    return () => {
      // React StrictMode replays effects synchronously on mount. Deferring
      // disposal lets that replay cancel it, so the manager and shared
      // connection stay live; only a true unmount tears both down once.
      queueMicrotask(() => {
        const latest = lifecycleRef.current;
        if (latest !== lifecycle || latest.generation !== generation) return;
        lifecycleRef.current = null;
        managerRef.current?.destroy();
        lifecycle.release();
      });
    };
  }, [sharedConnection]);

  return (
    <JotaiProvider store={storeRef.current}>
      <UserWebConnectionContext.Provider value={sharedConnection}>
        <ManagerContext.Provider value={managerRef.current}>
          <CloudAgentContext.Provider value={reviewSendRef.current}>
            <AuthRecoveryContext.Provider
              value={{ authFailureAt, recoveryRequired, setRecoveryRequired }}
            >
              <MarkdownParseCacheProvider>{children}</MarkdownParseCacheProvider>
            </AuthRecoveryContext.Provider>
          </CloudAgentContext.Provider>
        </ManagerContext.Provider>
      </UserWebConnectionContext.Provider>
    </JotaiProvider>
  );
}

export function useCloudAgent(): WorktreeReviewSendApi {
  const api = useContext(CloudAgentContext);
  if (!api) throw new Error('useCloudAgent must be used within CloudAgentProvider');
  return api;
}

export function useOptionalManager(): SessionManager | null {
  return useContext(ManagerContext);
}

export function useManager(): SessionManager {
  const manager = useOptionalManager();
  if (!manager) throw new Error('useManager must be used within CloudAgentProvider');
  return manager;
}

export function useUserWebConnection(): UserWebConnection | null {
  return useContext(UserWebConnectionContext);
}

/**
 * The confirmed sign-in recovery state shared with the sandbox indicator: the
 * ticket failure token, whether a confirmed recovery is still required, and the
 * setter that clears it on recovery.
 */
export function useAuthRecovery(): AuthRecovery {
  return useContext(AuthRecoveryContext);
}
