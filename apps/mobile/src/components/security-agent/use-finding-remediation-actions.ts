import { useCallback, useMemo } from 'react';

import { useKeyedSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import {
  useCancelSecurityRemediation,
  useRetrySecurityRemediation,
  useStartSecurityRemediation,
} from '@/lib/hooks/use-security-remediation';
import { type SecurityFinding } from '@/lib/security-agent';

type RemediationAction = 'start' | 'retry' | 'cancel';
type RemediationActionFailure = { readonly kind: 'remediation-action-failed' };
type RemediationActionResult = { readonly success: boolean };

function actionKey(scope: string, action: RemediationAction, findingId: string): string {
  return `${scope}:${action}:${findingId}`;
}

/**
 * Owns the list's start, retry, and cancel remediation mutations and their
 * per-finding busy state. Mounting it once per screen keeps mutation and
 * organization observer count independent of the number of rendered findings.
 */
export function useFindingRemediationActions(scope: string) {
  const { mutateAsync: startRemediation } = useStartSecurityRemediation(scope);
  const { mutateAsync: retryRemediation } = useRetrySecurityRemediation(scope);
  const { mutateAsync: cancelRemediation } = useCancelSecurityRemediation(scope);
  const { snapshot, begin } = useKeyedSurfaceFeedback<string, RemediationActionFailure>();

  // Keys carry the scope, action kind, and finding id so concurrent actions on
  // different rows stay independent; a changed snapshot is the only source of a
  // new set identity.
  const { pendingStartFindingIds, pendingCancelFindingIds } = useMemo(() => {
    const startIds = new Set<string>();
    const cancelIds = new Set<string>();
    const startPrefix = actionKey(scope, 'start', '');
    const retryPrefix = actionKey(scope, 'retry', '');
    const cancelPrefix = actionKey(scope, 'cancel', '');
    for (const key of snapshot.pendingKeys) {
      if (key.startsWith(startPrefix)) {
        startIds.add(key.slice(startPrefix.length));
      } else if (key.startsWith(retryPrefix)) {
        startIds.add(key.slice(retryPrefix.length));
      } else if (key.startsWith(cancelPrefix)) {
        cancelIds.add(key.slice(cancelPrefix.length));
      }
    }
    return { pendingStartFindingIds: startIds, pendingCancelFindingIds: cancelIds };
  }, [snapshot, scope]);

  const runAction = useCallback(
    async (
      action: RemediationAction,
      finding: SecurityFinding,
      run: () => Promise<RemediationActionResult>
    ) => {
      const attempt = begin(actionKey(scope, action, finding.id));
      if (attempt === null) {
        return;
      }
      try {
        await run();
      } catch {
        // The mutation hook's onError handler already reports the failure;
        // swallowing here keeps the fire-and-forget call from escaping.
      } finally {
        // Release the row's busy state whether the action succeeded or failed.
        attempt.abandon();
      }
    },
    [begin, scope]
  );

  const startFindingRemediation = useCallback(
    (finding: SecurityFinding) => {
      void runAction('start', finding, () => startRemediation({ findingId: finding.id }));
    },
    [runAction, startRemediation]
  );

  const retryFindingRemediation = useCallback(
    (finding: SecurityFinding) => {
      void runAction('retry', finding, () => retryRemediation({ findingId: finding.id }));
    },
    [retryRemediation, runAction]
  );

  const cancelFindingRemediation = useCallback(
    (finding: SecurityFinding) => {
      const attemptId =
        finding.remediationCapability.cancelAttemptId ??
        finding.remediationSummary?.latestAttemptId;
      if (!attemptId) {
        return;
      }
      void runAction('cancel', finding, () =>
        cancelRemediation({ attemptId, findingId: finding.id })
      );
    },
    [cancelRemediation, runAction]
  );

  return {
    pendingStartFindingIds,
    pendingCancelFindingIds,
    startFindingRemediation,
    retryFindingRemediation,
    cancelFindingRemediation,
  };
}
