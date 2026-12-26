import { useEffect } from 'react';

import { type ActiveSession } from '@/lib/hooks/use-agent-sessions';
import {
  batchSessionAttention,
  isAttentionAcked,
  reconcileSessionAttention,
  type SessionAttentionHydration,
  shouldShowNeedsInput,
  useSessionAttentionHydration,
  useSessionAttentionRevision,
} from '@/lib/session-attention';

export type ActiveSessionAttentionRow = {
  id: string;
  status: ActiveSession['status'];
  statusUpdatedAt: string | null | undefined;
  hydration: SessionAttentionHydration;
  isAcked: boolean;
};

/** True when the row shows the needs-input affordance for the settled ack store. */
export function isActiveSessionNeedsInput(row: ActiveSessionAttentionRow): boolean {
  return shouldShowNeedsInput({
    status: row.status,
    hydration: row.hydration,
    isAcked: row.isAcked,
  });
}

/** Reconcile every live session's attention entry and derive the rows both surfaces read. */
export function useActiveSessionAttention({
  activeSessions,
  orgLoaded,
}: {
  activeSessions: readonly ActiveSession[];
  orgLoaded: boolean;
}) {
  const attentionRevision = useSessionAttentionRevision();
  const attentionHydration = useSessionAttentionHydration();
  useEffect(() => {
    if (!orgLoaded) {
      return;
    }
    batchSessionAttention(() => {
      for (const session of activeSessions) {
        reconcileSessionAttention(session.id, session.status, null);
      }
    });
  }, [activeSessions, orgLoaded, attentionRevision]);
  const rows = activeSessions.map(session => ({
    id: session.id,
    status: session.status,
    statusUpdatedAt: session.statusUpdatedAt,
    hydration: attentionHydration,
    isAcked: isAttentionAcked(session.id, {
      raiseId: session.statusUpdatedAt ?? session.status,
      status: session.status,
    }),
  }));
  return { attentionHydration, rows };
}
