/**
 * Security Finding Triage Service (Tier 1)
 *
 * Quick triage of security findings using direct LLM call with function calling.
 * Analyzes alert metadata without repo access to filter noise before expensive sandbox analysis.
 *
 * Following the Slack bot pattern from src/lib/slack-bot.ts for structured output via tools.
 */

import 'server-only';
import type OpenAI from 'openai';
import { sendProxiedChatCompletion } from '@kilocode/web-shared/lib/ai-gateway/proxied-chat-completion';
import type { SecurityFinding } from '@kilocode/db/schema';
import type { SecurityFindingTriage } from '../core/types';
import { addBreadcrumb, captureException, startSpan } from '@sentry/nextjs';
import { logExceptInTest, sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { emitApiMetrics } from '@kilocode/web-shared/lib/ai-gateway/o11y/api-metrics.server';
import { DEFAULT_SECURITY_AGENT_TRIAGE_MODEL } from '../core/constants';
import {
  SUBMIT_TRIAGE_TOOL,
  TRIAGE_SERVICE_USER_AGENT,
  TRIAGE_SERVICE_VERSION,
  TRIAGE_SYSTEM_PROMPT,
  TRIAGE_TOOL_NAME,
  buildTriagePrompt,
  createFallbackTriage,
  enforceTriageGuardrails,
  extractJsonContent,
  parseTriageResult,
} from '@kilocode/worker-utils/security-auto-analysis-policy';

const log = sentryLogger('security-agent:triage', 'info');
const logError = sentryLogger('security-agent:triage', 'error');

type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;
type ChatCompletionResponse = OpenAI.Chat.Completions.ChatCompletion;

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

  try {
    const triageResult = await startSpan(
      { name: 'security-agent.triage', op: 'ai.inference' },
      async span => {
        span.setAttribute('security_agent.model', model);
        span.setAttribute('security_agent.finding_id', finding.id);
        span.setAttribute('security_agent.correlation_id', correlationId);

        const llmStart = performance.now();

        const result = await sendProxiedChatCompletion<ChatCompletionResponse>({
          authToken,
          version: TRIAGE_SERVICE_VERSION,
          userAgent: TRIAGE_SERVICE_USER_AGENT,
          body: {
            model,
            messages,
            tools: [SUBMIT_TRIAGE_TOOL],
            tool_choice: 'auto',
          },
          organizationId,
          feature: 'security-agent',
        });

        const durationMs = Math.round(performance.now() - llmStart);
        span.setAttribute('security_agent.duration_ms', durationMs);

        if (!result.ok) {
          if (result.status === 402) {
            logExceptInTest('Triage skipped due to insufficient credits', {
              correlationId,
              findingId: finding.id,
              status: result.status,
            });

            span.setAttribute('security_agent.status', 'payment_required');
            span.setAttribute('security_agent.is_fallback', true);

            addBreadcrumb({
              category: 'security-agent.triage',
              message: 'Triage fallback used (insufficient credits)',
              level: 'info',
              data: {
                correlationId,
                findingId: finding.id,
                status: result.status,
                isFallback: true,
              },
            });

            return createFallbackTriage('Insufficient credits for triage API');
          }

          logError('Triage API error', {
            correlationId,
            findingId: finding.id,
            status: result.status,
            model,
          });

          // Provider-side errors we expect when users pick models that are
          // delisted (404), rate-limited (408/429), or when the provider is
          // down (5xx). These are not actionable on our side.
          // All other statuses (e.g. 400/401/403) may indicate bugs in our
          // request or auth path and should still reach Sentry.
          const isProviderError =
            result.status === 404 ||
            result.status === 408 ||
            result.status === 429 ||
            result.status >= 500;

          if (!isProviderError) {
            captureException(new Error(`Triage API error: ${result.status}`), {
              tags: { operation: 'triageSecurityFinding' },
              extra: {
                findingId: finding.id,
                status: result.status,
                error: result.error,
                model,
                correlationId,
              },
            });
          }

          span.setAttribute('security_agent.status', 'error');
          span.setAttribute('security_agent.is_fallback', true);

          addBreadcrumb({
            category: 'security-agent.triage',
            message: `Triage fallback used (model=${model}, status=${result.status})`,
            level: 'warning',
            data: { correlationId, findingId: finding.id, model, isFallback: true },
          });

          return createFallbackTriage(`API error: ${result.status}`);
        }

        const usage = result.data.usage;
        if (usage) {
          span.setAttribute('security_agent.input_tokens', usage.prompt_tokens);
          span.setAttribute('security_agent.output_tokens', usage.completion_tokens);
        }

        if (usage && userId) {
          const responseToolCalls = result.data.choices?.[0]?.message?.tool_calls ?? [];
          const toolsUsed = responseToolCalls
            .filter(tc => tc.type === 'function')
            .map(tc => `function:${tc.function.name}`);

          emitApiMetrics({
            kiloUserId: userId,
            organizationId,
            isAnonymous: false,
            isStreaming: false,
            userByok: false,
            mode: 'security-agent-triage',
            provider: 'anthropic',
            requestedModel: model,
            resolvedModel: model,
            toolsAvailable: [`function:${TRIAGE_TOOL_NAME}`],
            toolsUsed,
            ttfbMs: durationMs,
            completeRequestMs: durationMs,
            statusCode: 200,
            tokens: {
              inputTokens: usage.prompt_tokens,
              outputTokens: usage.completion_tokens,
              totalTokens: usage.total_tokens,
            },
          });
        }

        const choice = result.data.choices?.[0];
        if (!choice) {
          logError('No choice in response', { correlationId, findingId: finding.id });
          span.setAttribute('security_agent.is_fallback', true);
          return createFallbackTriage('No response from LLM');
        }

        const message = choice.message;
        const toolCall = message.tool_calls?.find(
          candidate => candidate.type === 'function' && candidate.function.name === TRIAGE_TOOL_NAME
        );
        const toolArguments =
          toolCall?.type === 'function' ? toolCall.function.arguments : undefined;
        const structuredJson =
          toolArguments ??
          extractJsonContent(typeof message.content === 'string' ? message.content : null);

        if (!structuredJson) {
          logError('No structured result in response', {
            correlationId,
            findingId: finding.id,
          });
          span.setAttribute('security_agent.is_fallback', true);
          return createFallbackTriage('LLM did not return a structured triage result');
        }

        const parsed = parseTriageResult(structuredJson);
        if (!parsed) {
          span.setAttribute('security_agent.is_fallback', true);
          return createFallbackTriage('Failed to parse triage result');
        }

        const triaged = {
          ...enforceTriageGuardrails(finding, parsed),
          triageAt: new Date().toISOString(),
        };

        span.setAttribute('security_agent.status', 'success');
        span.setAttribute('security_agent.suggested_action', triaged.suggestedAction);
        span.setAttribute('security_agent.confidence', triaged.confidence);
        span.setAttribute('security_agent.is_fallback', false);

        log('Triage complete', {
          correlationId,
          findingId: finding.id,
          suggestedAction: triaged.suggestedAction,
          confidence: triaged.confidence,
          needsSandboxAnalysis: triaged.needsSandboxAnalysis,
        });

        return triaged;
      }
    );

    return triageResult;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logError('Error during triage', { correlationId, findingId: finding.id, error: errorMessage });
    captureException(error, {
      tags: { operation: 'triageSecurityFinding' },
      extra: { findingId: finding.id, correlationId },
    });

    addBreadcrumb({
      category: 'security-agent.triage',
      message: 'Triage fallback used',
      level: 'warning',
      data: { correlationId, findingId: finding.id, isFallback: true },
    });

    return createFallbackTriage(errorMessage);
  }
}
