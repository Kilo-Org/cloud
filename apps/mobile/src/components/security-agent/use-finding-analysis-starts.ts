import { useCallback, useMemo } from 'react';

import { type SecurityFinding } from '@/lib/security-agent';
import { useKeyedSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { useStartSecurityAnalysis } from '@/lib/hooks/use-security-findings';

type AnalysisStartFailure = { readonly kind: 'analysis-start-failed' };

/**
 * Owns the list's single analysis-start mutation and its per-finding busy
 * state. Mounting it once per screen keeps mutation and organization observer
 * count independent of the number of rendered findings.
 */
export function useFindingAnalysisStarts(scope: string) {
  const { mutateAsync: startAnalysis } = useStartSecurityAnalysis(scope);
  const { snapshot, begin } = useKeyedSurfaceFeedback<string, AnalysisStartFailure>();

  // Keyed by scope and finding so concurrent starts on different rows stay
  // independent; a changed snapshot is the only source of a new set identity.
  const pendingFindingIds = useMemo(() => {
    const prefix = `${scope}:`;
    const ids = new Set<string>();
    for (const key of snapshot.pendingKeys) {
      if (key.startsWith(prefix)) {
        ids.add(key.slice(prefix.length));
      }
    }
    return ids;
  }, [snapshot, scope]);

  const runStart = useCallback(
    async (finding: SecurityFinding) => {
      const attempt = begin(`${scope}:${finding.id}`);
      if (attempt === null) {
        return;
      }
      try {
        await startAnalysis({
          findingId: finding.id,
          retrySandboxOnly:
            finding.analysis_status === 'failed' && Boolean(finding.analysis?.triage),
        });
      } catch {
        // The mutation hook's onError handler already reports the failure;
        // swallowing here keeps the fire-and-forget call from escaping.
      } finally {
        // Release the row's busy state whether the start succeeded or failed.
        attempt.abandon();
      }
    },
    [begin, scope, startAnalysis]
  );

  const startFindingAnalysis = useCallback(
    (finding: SecurityFinding) => {
      void runStart(finding);
    },
    [runStart]
  );

  return { pendingFindingIds, startFindingAnalysis };
}
