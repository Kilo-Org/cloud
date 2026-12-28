import { useMemo, useState } from 'react';

import { useUserWebConnection } from '@/components/agents/user-web-connection-provider';
import {
  liveSessionContent,
  type LiveSessionContent,
  type LiveSessionContext,
  type LiveSessions,
} from '@/components/home/live-session-state';
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';
import { useUserWebConnectionHealth } from '@/lib/hooks/use-user-web-connection-state';
import { type BannerState } from '@/lib/offline-banner-state';
import { createSubmitLock } from '@/lib/submit-lock';

/**
 * The one owner of the live-session section's connection classification and
 * query retry state. Home computes it once per section and shares it between
 * the header notice and the feedback body, so both surfaces agree on what is
 * shown and one submit lock guards every retry.
 */
export type LiveSessionFeedbackState = Readonly<{
  internet: BannerState;
  isConnected: boolean;
  reconnectExhausted: boolean;
  content: LiveSessionContent;
  loadFailed: boolean;
  connectionLost: boolean;
  retrying: boolean;
  handleRetry: () => void;
  retryConnection: () => void;
}>;

export function useLiveSessionFeedbackState(
  context: LiveSessionContext,
  sessions: LiveSessions
): LiveSessionFeedbackState {
  const internet = useCommittedConnectivityStatus();
  const { isConnected, reconnectExhausted } = useUserWebConnectionHealth();
  const connection = useUserWebConnection();
  const retryLock = useMemo(createSubmitLock, []);
  const [retrying, setRetrying] = useState(false);
  const content = liveSessionContent(context, sessions, internet);
  const loadFailed = content === 'rows' && context.isReady && Boolean(sessions.terminalError);
  const connectionLost =
    content !== 'error' && context.isReady && !isConnected && reconnectExhausted;

  const handleRetry = () => {
    if (!retryLock.acquire()) {
      return;
    }
    setRetrying(true);
    void (async () => {
      try {
        // A context failure is the boundary's own read. The offline card stands
        // for everything the surface is still waiting on, so its Retry asks the
        // boundary: that read runs on `networkMode: 'always'`, so it settles by
        // failing and the attempt ends. The live-sessions read runs on the
        // default mode and pauses while offline, so awaiting it would hold the
        // lock (and `isRetrying`) for the whole outage; it resumes by itself on
        // reconnect, which is what clears the card.
        await (context.isError || content === 'offline' ? context.refetch() : sessions.refetch());
      } finally {
        retryLock.release();
        setRetrying(false);
      }
    })();
  };

  return {
    internet,
    isConnected,
    reconnectExhausted,
    content,
    loadFailed,
    connectionLost,
    retrying,
    handleRetry,
    retryConnection: () => {
      connection.retryConnection();
    },
  };
}
