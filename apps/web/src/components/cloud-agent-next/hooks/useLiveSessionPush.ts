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
 * frame asks the SDK to read the wrapper inventory, and a personal
 * sandbox-status frame feeds every subscriber. An organization sandbox-status
 * frame is a routing-only read trigger: the authorized organization read
 * produces the snapshot, and a refused read never falls back to a personal one.
 * The one read per mount and per socket reconnect is the convergence fallback
 * for frames missed while the socket was down; it is not a timer.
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
    let sandboxRead: AbortController | null = null;
    let sandboxReadPending = false;
    let sandboxReadTimer: ReturnType<typeof setTimeout> | null = null;
    let lastSandboxReadTriggerAt = 0;

    const readSandboxStatus = () => {
      if (sandboxReadTimer !== null) {
        clearTimeout(sandboxReadTimer);
        sandboxReadTimer = null;
      }
      sandboxRead?.abort();
      const controller = new AbortController();
      sandboxRead = controller;
      const generation = ++readGeneration;
      const read = organizationId
        ? trpcClient.organizations.cloudAgentNext.getSandboxStatus.query(
            { cloudAgentSessionId: sessionId, organizationId },
            { signal: controller.signal }
          )
        : trpcClient.cloudAgentNext.getSandboxStatus.query(
            { cloudAgentSessionId: sessionId },
            { signal: controller.signal }
          );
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
        .catch(() => undefined)
        .finally(() => {
          if (generation !== readGeneration) return;
          sandboxRead = null;
          if (sandboxReadPending) {
            sandboxReadPending = false;
            lastSandboxReadTriggerAt = Date.now();
            readSandboxStatus();
          }
        });
    };

    /**
     * An organization frame is a read trigger, not a snapshot. Reads are
     * coalesced to one per short window, and a read still in flight makes the
     * next trigger wait for it so a burst of frames cannot become a burst of
     * requests. A refused read stays refused; there is no personal fallback.
     */
    const SANDBOX_READ_COALESCE_MS = 250;
    const triggerSandboxStatusRead = () => {
      const now = Date.now();
      if (sandboxRead !== null) {
        sandboxReadPending = true;
        return;
      }
      const elapsed = now - lastSandboxReadTriggerAt;
      if (elapsed < SANDBOX_READ_COALESCE_MS) {
        sandboxReadPending = true;
        if (sandboxReadTimer === null) {
          // No read is in flight to consume the pending flag, so flush it from
          // a trailing timer; otherwise the last frame of a burst is lost.
          sandboxReadTimer = setTimeout(() => {
            sandboxReadTimer = null;
            if (!sandboxReadPending) return;
            sandboxReadPending = false;
            lastSandboxReadTriggerAt = Date.now();
            readSandboxStatus();
          }, SANDBOX_READ_COALESCE_MS - elapsed);
        }
        return;
      }
      lastSandboxReadTriggerAt = now;
      readSandboxStatus();
    };

    // The mount read covers a page opened while the socket is still connecting.
    readSandboxStatus();

    const offConnection = connection.onConnectionChange(connected => {
      if (!connected) {
        readGeneration += 1;
        sandboxRead?.abort();
        sandboxRead = null;
        sandboxReadPending = false;
        if (sandboxReadTimer !== null) {
          clearTimeout(sandboxReadTimer);
          sandboxReadTimer = null;
        }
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
        if (wakeupKey)
          void queryClient
            .cancelQueries({ queryKey: wakeupKey, exact: true })
            .then(() => queryClient.invalidateQueries({ queryKey: wakeupKey, exact: true }));
      }
    });

    const offEvents = connection.onSystemEvent(event => {
      if (event.event === 'cloud.wakeup.updated') {
        const parsed = cloudWakeupUpdatedEventSchema.safeParse(event.data);
        if (!parsed.success) return;
        // Only the open chat's wakeup bar reads this key; a frame for another
        // session would invalidate a key no component shows.
        if (chatSessionId === null || parsed.data.cloudAgentSessionId !== chatSessionId) return;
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
        const frame = parsed.data;
        if (frame.organizationId !== null) {
          // Only a page in the same organization that shows this session or
          // worktree reads, and the read is the organization procedure: the
          // authorized answer is the only source of the snapshot here.
          if (organizationId === undefined || frame.organizationId !== organizationId) return;
          const matchesPage =
            frame.cloudAgentSessionId === sessionId ||
            (chatSessionId !== null && frame.cloudAgentSessionId === chatSessionId) ||
            (frame.worktreeId !== null &&
              frame.worktreeId !== undefined &&
              frame.worktreeId === sandboxScope);
          if (!matchesPage) return;
          triggerSandboxStatusRead();
          return;
        }
        // A personal frame carries the snapshot; an organization frame never
        // reaches this branch, so no account-wide frame can feed shared status.
        if (frame.sandbox === undefined) return;
        const snapshot = baseGetSandboxStatusNextOutputSchema.safeParse(frame.sandbox);
        if (!snapshot.success) return;
        // Key by the frame's own worktree so every chat of that worktree follows
        // it, not only the chat the page happens to have open.
        publishSandboxStatusPush({
          scopeId: frame.worktreeId ?? frame.cloudAgentSessionId,
          sessionId: frame.cloudAgentSessionId,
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
      sandboxRead?.abort();
      sandboxRead = null;
      if (sandboxReadTimer !== null) {
        clearTimeout(sandboxReadTimer);
        sandboxReadTimer = null;
      }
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
