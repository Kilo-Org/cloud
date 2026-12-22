/**
 * Security Finding Triage Service (Tier 1)
 *
 * Quick triage of security findings using direct LLM call with function calling.
 * Analyzes alert metadata without repo access to filter noise before expensive sandbox analysis.
 *
 * Following the Slack bot pattern from src/lib/slack-bot.ts for structured output via tools.
 */

import 'server-only';
import type { SecurityFinding } from '@kilocode/db/schema';
import type { SecurityFindingTriage } from '../core/types';
import {
  SUBMIT_TRIAGE_TOOL,
  TRIAGE_SERVICE_USER_AGENT,
  TRIAGE_SERVICE_VERSION,
  TRIAGE_SYSTEM_PROMPT,
  TRIAGE_TOOL_NAME,
  buildTriagePrompt,
  createFallbackTriage,
  parseAndFinalizeTriageResult,
} from '@kilocode/worker-utils/security-auto-analysis-policy';
import { addBreadcrumb, captureException } from '@sentry/nextjs';
import { logExceptInTest, sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { DEFAULT_SECURITY_AGENT_TRIAGE_MODEL } from '../core/constants';
import { runStructuredOutputAnalysis } from './structured-output';
import type { ChatMessage } from './structured-output';

const log = sentryLogger('security-agent:triage', 'info');
const logError = sentryLogger('security-agent:triage', 'error');

/**
 * Triage a security finding using direct LLM call with function calling.
 * Returns a triage result that can be stored in the analysis field.
 *
 * @param options.finding - The security finding to triage
 * @param options.authToken - Auth token for the LLM proxy
 * @param options.model - Model to use for triage (defaults to DEFAULT_SECURITY_AGENT_TRIAGE_MODEL)
 * @param options.correlationId - Correlation ID for tracing across the analysis pipeline
 * @param options.userId - User ID for metrics tracking
 * @param options.organizationId - Optional organization ID for usage tracking
 */
export async function triageSecurityFinding(options: {
  finding: SecurityFinding;
  authToken: string;
  model?: string;
  correlationId?: string;
  userId?: string;
  organizationId?: string;
}): Promise<SecurityFindingTriage> {
  const {
    finding,
    authToken,
    model = DEFAULT_SECURITY_AGENT_TRIAGE_MODEL,
    correlationId = '',
    userId = '',
    organizationId,
  } = options;
  log('Starting triage', { correlationId, findingId: finding.id });

  const messages: ChatMessage[] = [
    {
      role: 'system',
      content: TRIAGE_SYSTEM_PROMPT,
    },
    {
      role: 'user',
      content: buildTriagePrompt(finding),
    },
  ];

  return runStructuredOutputAnalysis<SecurityFindingTriage>({
    authToken,
    version: TRIAGE_SERVICE_VERSION,
    userAgent: TRIAGE_SERVICE_USER_AGENT,
    organizationId,
    model,
    correlationId,
    userId,
    findingId: finding.id,
    messages,
    tool: SUBMIT_TRIAGE_TOOL,
    toolName: TRIAGE_TOOL_NAME,
    metricsMode: 'security-agent-triage',
    spanName: 'security-agent.triage',
    operation: 'triageSecurityFinding',
    category: 'security-agent.triage',
    parse: args => {
      const result = parseAndFinalizeTriageResult(finding, args);
      if (!result) {
        logError('Invalid triage result', { findingId: finding.id });
      }
      return result;
    },
    createFallback: createFallbackTriage,
    logError,
    noStructuredReason: 'LLM did not return a structured triage result',
    parseFailureReason: 'Failed to parse triage result',
    catchErrorLogMessage: 'Error during triage',
    catchFallbackBreadcrumb: 'Triage fallback used',
    handleApiError: ({ status, error, model, correlationId, findingId, span, fallback }) => {
      if (status === 402) {
        logExceptInTest('Triage skipped due to insufficient credits', {
          correlationId,
          findingId,
          status,
        });

        span.setAttribute('security_agent.status', 'payment_required');

        addBreadcrumb({
          category: 'security-agent.triage',
          message: 'Triage fallback used (insufficient credits)',
          level: 'info',
          data: {
            correlationId,
            findingId,
            status,
            isFallback: true,
          },
        });

        return fallback('Insufficient credits for triage API');
      }

      logError('Triage API error', {
        correlationId,
        findingId,
        status,
        model,
      });

      // Provider-side errors we expect when users pick models that are
      // delisted (404), rate-limited (408/429), or when the provider is
      // down (5xx). These are not actionable on our side.
      // All other statuses (e.g. 400/401/403) may indicate bugs in our
      // request or auth path and should still reach Sentry.
      const isProviderError = status === 404 || status === 408 || status === 429 || status >= 500;

      if (!isProviderError) {
        captureException(new Error(`Triage API error: ${status}`), {
          tags: { operation: 'triageSecurityFinding' },
          extra: {
            findingId,
            status,
            error,
            model,
            correlationId,
          },
        });
      }

      span.setAttribute('security_agent.status', 'error');

      addBreadcrumb({
        category: 'security-agent.triage',
        message: `Triage fallback used (model=${model}, status=${status})`,
        level: 'warning',
        data: { correlationId, findingId, model, isFallback: true },
      });

      return fallback(`API error: ${status}`);
    },
    onSuccess: (parsed, { correlationId, findingId, span }) => {
      span.setAttribute('security_agent.suggested_action', parsed.suggestedAction);
      span.setAttribute('security_agent.confidence', parsed.confidence);

      log('Triage complete', {
        correlationId,
        findingId,
        suggestedAction: parsed.suggestedAction,
        confidence: parsed.confidence,
        needsSandboxAnalysis: parsed.needsSandboxAnalysis,
      });
    },
  });
}
