import 'server-only';
import { getSecurityFindingById } from '../db/security-findings';
import { updateAnalysisStatus, clearAnalysisStatus } from '../db/security-analysis';
import type { SecurityFindingAnalysis, SecurityReviewOwner } from '../core/types';
import { trackSecurityAgentAnalysisCompleted } from '../posthog-tracking';
import { captureException } from '@sentry/nextjs';
import { extractSandboxAnalysis } from './extraction-service';
import { maybeAutoDismissAnalysis } from './auto-dismiss-service';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { extractLastAssistantText } from '@/lib/cloud-agent-next/session-result';

const log = sentryLogger('security-agent:analysis', 'info');
const logError = sentryLogger('security-agent:analysis', 'error');

export const extractLastAssistantMessage = extractLastAssistantText;

/**
 * Tier 3: Extract structured fields from raw markdown, preserve triage data,
 * and optionally auto-dismiss if sandboxAnalysis.isExploitable === false.
 */
export async function finalizeAnalysis(
  findingId: string,
  rawMarkdown: string,
  model: string,
  owner: SecurityReviewOwner,
  userId: string,
  authToken: string,
  correlationId: string,
  organizationId?: string
): Promise<void> {
  if (!rawMarkdown.trim()) {
    if (
      !(await updateAnalysisStatus(findingId, 'failed', {
        error: 'No response received from analysis agent',
      }))
    ) {
      await clearAnalysisStatus(findingId);
    }
    return;
  }

  const finding = await getSecurityFindingById(findingId);
  if (!finding) {
    if (
      !(await updateAnalysisStatus(findingId, 'failed', {
        error: 'Finding not found during finalization',
      }))
    ) {
      await clearAnalysisStatus(findingId);
    }
    return;
  }

  const existingAnalysis = finding.analysis;

  log('Starting Tier 3 extraction', { correlationId, findingId });

  const sandboxAnalysis = await extractSandboxAnalysis({
    finding,
    rawMarkdown,
    authToken,
    model,
    correlationId,
    userId,
    organizationId,
  });

  log('Extraction complete', {
    correlationId,
    findingId,
    isExploitable: sandboxAnalysis.isExploitable,
    usageLocationsCount: sandboxAnalysis.usageLocations.length,
  });

  const analysis: SecurityFindingAnalysis = {
    triage: existingAnalysis?.triage,
    sandboxAnalysis,
    findingDataSnapshot: existingAnalysis?.findingDataSnapshot,
    rawMarkdown: existingAnalysis?.rawMarkdown,
    analyzedAt: new Date().toISOString(),
    modelUsed: model,
    triageModel: existingAnalysis?.triageModel,
    analysisModel: existingAnalysis?.analysisModel ?? model,
    triggeredByUserId: existingAnalysis?.triggeredByUserId,
    correlationId,
  };

  if (!(await updateAnalysisStatus(findingId, 'completed', { analysis }))) {
    await clearAnalysisStatus(findingId);
    return;
  }

  const triggeredBy = existingAnalysis?.triggeredByUserId ?? userId;
  trackSecurityAgentAnalysisCompleted({
    distinctId: triggeredBy,
    userId: triggeredBy,
    organizationId,
    findingId,
    model,
    triageModel: existingAnalysis?.triageModel,
    analysisModel: existingAnalysis?.analysisModel ?? model,
    triageOnly: false,
    needsSandboxAnalysis: existingAnalysis?.triage?.needsSandboxAnalysis,
    triageSuggestedAction: existingAnalysis?.triage?.suggestedAction,
    triageConfidence: existingAnalysis?.triage?.confidence,
    isExploitable: sandboxAnalysis.isExploitable,
    durationMs: finding.analysis_started_at
      ? Date.now() - new Date(finding.analysis_started_at).getTime()
      : 0,
  });

  if (sandboxAnalysis.isExploitable === false) {
    void maybeAutoDismissAnalysis({ findingId, analysis, owner, userId, correlationId }).catch(
      (error: unknown) => {
        logError('Auto-dismiss after sandbox error', { correlationId, findingId, error });
        captureException(error, {
          tags: { operation: 'maybeAutoDismissAnalysis' },
          extra: { findingId, correlationId },
        });
      }
    );
  }
}
