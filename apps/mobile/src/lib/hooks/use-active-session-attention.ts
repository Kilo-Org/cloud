import { useEffect, useMemo } from 'react';

import { type ActiveSession } from '@/lib/hooks/use-agent-sessions';
import {
  batchSessionAttention,
  isAttentionAcked,
  reconcileSessionAttention,
  type SessionAttentionHydration,
  sessionAttentionRaiseId,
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
        reconcileSessionAttention(session.id, session.status, session.statusUpdatedAt ?? null);
      }
    });
  }, [activeSessions, orgLoaded, attentionRevision]);
  const rows = useMemo(() => {
    // `isAttentionAcked` reads the module-level ack store; the revision is the
    // dependency that tells this derivation when those entries changed.
    void attentionRevision;
    return activeSessions.map(session => ({
      id: session.id,
      status: session.status,
      statusUpdatedAt: session.statusUpdatedAt,
      hydration: attentionHydration,
      isAcked: isAttentionAcked(session.id, {
        raiseId: sessionAttentionRaiseId(session.statusUpdatedAt, session.status),
        status: session.status,
      }),
    }));
  }, [activeSessions, attentionHydration, attentionRevision]);
  return { attentionHydration, rows };
}
