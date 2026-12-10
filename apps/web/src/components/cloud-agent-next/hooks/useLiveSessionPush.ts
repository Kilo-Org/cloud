'use client';

import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  cloudBackgroundActivityChangedEventSchema,
  cloudSandboxStatusEventSchema,
  cloudWakeupUpdatedEventSchema,
} from '@kilocode/session-ingest-contracts';
import { baseGetSandboxStatusNextOutputSchema } from '@/routers/cloud-agent-next-schemas';
import { useRawTRPCClient, useTRPC } from '@/lib/trpc/utils';
import { useManager, useUserWebConnection } from '../CloudAgentProvider';
import { publishSandboxStatusDisconnected, publishSandboxStatusPush } from '../sandbox-status-push';

/**
 * Applies the open session's live state from the shared user WebSocket.
 *
 * The socket is the only transport: a wakeup frame invalidates the exact
 * `getWakeup` key so the authoritative snapshot is read, a background-activity
 * frame asks the SDK to read the wrapper inventory, and a sandbox-status frame
 * feeds every subscriber. The one read per mount and per socket reconnect is
 * the convergence fallback for frames missed while the socket was down; it is
 * not a timer.
 */
export function useLiveSessionPush({
  cloudAgentSessionId,
  sandboxSessionId,
  sandboxScopeId,
  organizationId,
}: {
  /** The open chat, for wakeup and activity frames. Null on a workspace-only page. */
  cloudAgentSessionId: string | null;
  /**
   * The session whose sandbox status the page shows: the open chat, or the
   * workspace control chat when no chat is open. The read is the badge's only
   * source when no chat stream or terminal socket attends the session.
   */
  sandboxSessionId: string | null;
  /**
   * The worktree id when the page has one, else the workspace control session:
   * chats of a worktree share its sandbox, so pushed status is scoped to it.
   */
  sandboxScopeId: string | null;
  organizationId?: string;
}) {
  const connection = useUserWebConnection();
  const manager = useManager();
  const queryClient = useQueryClient();
  const trpc = useTRPC();
  const trpcClient = useRawTRPCClient();

  useEffect(() => {
    if (!connection || (!cloudAgentSessionId && !sandboxSessionId)) return;
    const chatSessionId = cloudAgentSessionId;
    const sessionId = sandboxSessionId;
    if (sessionId === null) return;
    const sandboxScope = sandboxScopeId ?? sessionId;
    const wakeupKey = chatSessionId
      ? organizationId
        ? trpc.organizations.cloudAgentNext.getWakeup.queryKey({
            sessionId: chatSessionId,
            organizationId,
          })
        : trpc.cloudAgentNext.getWakeup.queryKey({ sessionId: chatSessionId })
      : null;

    // A read that resolves after a disconnect (or after this effect was
    // replaced) describes a retired subscription; its snapshot is ignored.
    let readGeneration = 0;
    const readSandboxStatus = () => {
      const generation = readGeneration;
      const read = organizationId
        ? trpcClient.organizations.cloudAgentNext.getSandboxStatus.query({
            cloudAgentSessionId: sessionId,
            organizationId,
          })
        : trpcClient.cloudAgentNext.getSandboxStatus.query({
            cloudAgentSessionId: sessionId,
          });
      void read
        .then((snapshot: unknown) => {
          if (generation !== readGeneration) return;
          const parsed = baseGetSandboxStatusNextOutputSchema.safeParse(snapshot);
          if (parsed.success)
            publishSandboxStatusPush({
              scopeId: sandboxScope,
              sessionId,
              snapshot: parsed.data,
            });
        })
        .catch(() => undefined);
    };

    // The mount read covers a page opened while the socket is still connecting.
    readSandboxStatus();

    const offConnection = connection.onConnectionChange(connected => {
      if (!connected) {
        readGeneration += 1;
        publishSandboxStatusDisconnected();
        return;
      }
      // A (re)connected socket may have missed frames, and a frame sent before
      // this effect ran cannot be known: converge once per connection. The
      // first connect re-reads what the mount read just fetched; the extra read
      // is bounded to one per page open.
      readSandboxStatus();
      if (chatSessionId) {
        // The user socket can drop at a job boundary while the chat socket stays
        // open, so the pushed activity change may never arrive.
        manager.refreshBackgroundActivity();
        if (wakeupKey) void queryClient.invalidateQueries({ queryKey: wakeupKey, exact: true });
      }
    });

    const offEvents = connection.onSystemEvent(event => {
      if (event.event === 'cloud.wakeup.updated') {
        const parsed = cloudWakeupUpdatedEventSchema.safeParse(event.data);
        if (!parsed.success) return;
        // The frame is a read trigger. Cancel first, then invalidate: a
        // pending read without data is only awaited by invalidateQueries, so
        // the cancel is what removes the older mount/reconnect response before
        // the authoritative snapshot is read.
        const key = organizationId
          ? trpc.organizations.cloudAgentNext.getWakeup.queryKey({
              sessionId: parsed.data.cloudAgentSessionId,
              organizationId,
            })
          : trpc.cloudAgentNext.getWakeup.queryKey({
              sessionId: parsed.data.cloudAgentSessionId,
            });
        void queryClient
          .cancelQueries({ queryKey: key, exact: true })
          .then(() => queryClient.invalidateQueries({ queryKey: key, exact: true }));
        return;
      }
      if (event.event === 'cloud.background.activity.changed') {
        const parsed = cloudBackgroundActivityChangedEventSchema.safeParse(event.data);
        if (
          parsed.success &&
          chatSessionId !== null &&
          parsed.data.cloudAgentSessionId === chatSessionId
        )
          manager.refreshBackgroundActivity();
        return;
      }
      if (event.event === 'cloud.sandbox.status') {
        const parsed = cloudSandboxStatusEventSchema.safeParse(event.data);
        if (!parsed.success) return;
        const snapshot = baseGetSandboxStatusNextOutputSchema.safeParse(parsed.data.sandbox);
        if (!snapshot.success) return;
        // Key by the frame's own worktree so every chat of that worktree follows
        // it, not only the chat the page happens to have open.
        publishSandboxStatusPush({
          scopeId: parsed.data.worktreeId ?? parsed.data.cloudAgentSessionId,
          sessionId: parsed.data.cloudAgentSessionId,
          snapshot: snapshot.data,
        });
      }
    });

    // The badge also converges on window focus; there is no interval and no
    // second socket, and an unattended session opens no proxy server-side.
    const onFocus = () => readSandboxStatus();
    if (typeof window !== 'undefined') window.addEventListener('focus', onFocus);

    return () => {
      readGeneration += 1;
      if (typeof window !== 'undefined') window.removeEventListener('focus', onFocus);
      offEvents();
      offConnection();
    };
  }, [
    cloudAgentSessionId,
    connection,
    manager,
    organizationId,
    queryClient,
    sandboxScopeId,
    sandboxSessionId,
    trpc,
    trpcClient,
  ]);
}
