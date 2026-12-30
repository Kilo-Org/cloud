import { createContext, type ReactNode, useContext, useMemo } from 'react';

import {
  type ActiveSessionAttentionRow,
  isActiveSessionNeedsInput,
  useActiveSessionAttention,
} from '@/lib/hooks/use-active-session-attention';
import { type ActiveSession, useLiveAgentSessions } from '@/lib/hooks/use-agent-sessions';
import { waitedSinceFor } from '@/lib/launcher-surfaces';
import { useOrganization } from '@/lib/organization-context';
import { type SessionAttentionHydration } from '@/lib/session-attention';

export type WaitingSession = { id: string; waitedSince: number };

export type LiveSessionAttentionValue = {
  organizationId: string | null;
  orgLoaded: boolean;
  activeSessions: ActiveSession[];
  isLoading: boolean;
  isError: boolean;
  hasAcceptedSuccess: boolean;
  attentionHydration: SessionAttentionHydration;
  rows: ActiveSessionAttentionRow[];
  waiting: readonly WaitingSession[];
  needsInputCount: number;
};

const LiveSessionAttentionContext = createContext<LiveSessionAttentionValue | null>(null);

/**
 * The signed-in shell's one owner of the live-session query and attention
 * derivation. The persistent launcher mount and the tab navigator both read
 * this provider, so they share a single query observer, hold state,
 * reconciliation pass, and row derivation for the active organization.
 */
export function LiveSessionAttentionProvider({
  children,
}: {
  readonly children: ReactNode;
}): ReactNode {
  const { organizationId, isLoaded: orgLoaded } = useOrganization();
  const { activeSessions, isLoading, isError, hasAcceptedSuccess } = useLiveAgentSessions({
    organizationId,
    enabled: orgLoaded,
  });
  const { attentionHydration, rows } = useActiveSessionAttention({ activeSessions, orgLoaded });
  const waiting = useMemo<readonly WaitingSession[]>(
    () =>
      rows
        .filter(row => isActiveSessionNeedsInput(row))
        .map(row => ({ id: row.id, waitedSince: waitedSinceFor(row.statusUpdatedAt) })),
    [rows]
  );
  const value = useMemo<LiveSessionAttentionValue>(
    () => ({
      organizationId,
      orgLoaded,
      activeSessions,
      isLoading,
      isError,
      hasAcceptedSuccess,
      attentionHydration,
      rows,
      waiting,
      needsInputCount: waiting.length,
    }),
    [
      organizationId,
      orgLoaded,
      activeSessions,
      isLoading,
      isError,
      hasAcceptedSuccess,
      attentionHydration,
      rows,
      waiting,
    ]
  );
  return <LiveSessionAttentionContext value={value}>{children}</LiveSessionAttentionContext>;
}

export function useLiveSessionAttention(): LiveSessionAttentionValue {
  const context = useContext(LiveSessionAttentionContext);
  if (context === null) {
    throw new Error('useLiveSessionAttention must be used within LiveSessionAttentionProvider');
  }
  return context;
}
