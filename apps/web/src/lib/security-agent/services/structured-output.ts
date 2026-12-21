/**
 * Shared structured-output plumbing for security-agent analysis services.
 *
 * Owns chat completion types, JSON extraction from tool calls/content, guarded
 * API metrics emission, and the common span/Sentry/breadcrumb/fallback scaffold.
 */

import type OpenAI from 'openai';
import { addBreadcrumb, captureException, startSpan } from '@sentry/nextjs';
import { sendProxiedChatCompletion } from '@kilocode/web-shared/lib/ai-gateway/proxied-chat-completion';
import { emitApiMetrics } from '@kilocode/web-shared/lib/ai-gateway/o11y/api-metrics.server';

export type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;
export type ChatCompletionResponse = OpenAI.Chat.Completions.ChatCompletion;

type ChatCompletionChoice = ChatCompletionResponse['choices'][number];
type ChatCompletionMessage = ChatCompletionChoice['message'];

export type StructuredOutputMessage = Pick<ChatCompletionMessage, 'content' | 'tool_calls'>;
export type StructuredOutputToolCalls = ChatCompletionChoice['message']['tool_calls'];

export type StructuredOutputSpan = {
  setAttribute(name: string, value: string | number | boolean): void;
};

export type StructuredOutputApiErrorContext<T> = {
  status: number;
  error: string;
  durationMs: number;
  model: string;
  correlationId: string;
  findingId: string;
  span: StructuredOutputSpan;
  fallback: (reason: string) => T;
};

export type StructuredOutputSuccessContext = {
  correlationId: string;
  findingId: string;
  span: StructuredOutputSpan;
};

export type RunStructuredOutputAnalysisOptions<T> = {
  authToken: string;
  version: string;
  userAgent: string;
  organizationId?: string;
  model: string;
  correlationId: string;
  userId: string;
  findingId: string;
  messages: ChatMessage[];
  tool: OpenAI.Chat.Completions.ChatCompletionTool;
  toolName: string;
  metricsMode: string;
  spanName: string;
  operation: string;
  category: string;
  parse: (args: string) => T | null;
  createFallback: (reason: string) => T;
  logError: (message: string, data: Record<string, unknown>) => void;
  handleApiError: (context: StructuredOutputApiErrorContext<T>) => T;
  onSuccess: (result: T, context: StructuredOutputSuccessContext) => void;
  noStructuredReason: string;
  parseFailureReason: string;
  catchErrorLogMessage: string;
  catchFallbackBreadcrumb: string;
};

export function extractJsonContent(content: string | null): string | null {
  const trimmed = content?.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) return trimmed;

  const fencedJson = trimmed.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i);
  return fencedJson?.[1]?.trim() || null;
}

export function resolveStructuredJson(
  message: StructuredOutputMessage,
  toolName: string
): string | null {
  const toolCall = message.tool_calls?.find(
    candidate => candidate.type === 'function' && candidate.function.name === toolName
  );
  const toolArguments = toolCall?.type === 'function' ? toolCall.function.arguments : undefined;
  return (
    toolArguments ??
    extractJsonContent(typeof message.content === 'string' ? message.content : null)
  );
}

export function emitStructuredOutputMetrics(options: {
  usage: ChatCompletionResponse['usage'];
  userId: string;
  organizationId?: string;
  mode: string;
  model: string;
  toolName: string;
  toolCalls?: StructuredOutputToolCalls;
  durationMs: number;
}): void {
  const { usage, userId } = options;
  if (!usage || !userId) return;

  const toolsUsed = (options.toolCalls ?? [])
    .filter(tc => tc.type === 'function')
    .map(tc => `function:${tc.function.name}`);

  emitApiMetrics({
    kiloUserId: userId,
    organizationId: options.organizationId,
    isAnonymous: false,
    isStreaming: false,
    userByok: false,
    mode: options.mode,
    provider: 'anthropic',
    requestedModel: options.model,
    resolvedModel: options.model,
    toolsAvailable: [`function:${options.toolName}`],
    toolsUsed,
    ttfbMs: options.durationMs,
    completeRequestMs: options.durationMs,
    statusCode: 200,
    tokens: {
      inputTokens: usage.prompt_tokens,
      outputTokens: usage.completion_tokens,
      totalTokens: usage.total_tokens,
    },
  });
}

export async function runStructuredOutputAnalysis<T>(
  options: RunStructuredOutputAnalysisOptions<T>
): Promise<T> {
  const {
    authToken,
    version,
    userAgent,
    organizationId,
    model,
    correlationId,
    userId,
    findingId,
    messages,
    tool,
    toolName,
    metricsMode,
    spanName,
    operation,
    category,
    parse,
    createFallback,
    logError,
    handleApiError,
    onSuccess,
    noStructuredReason,
    parseFailureReason,
    catchErrorLogMessage,
    catchFallbackBreadcrumb,
  } = options;

  try {
    return await startSpan({ name: spanName, op: 'ai.inference' }, async span => {
      span.setAttribute('security_agent.model', model);
      span.setAttribute('security_agent.finding_id', findingId);
      span.setAttribute('security_agent.correlation_id', correlationId);

      const llmStart = performance.now();

      const result = await sendProxiedChatCompletion<ChatCompletionResponse>({
        authToken,
        version,
        userAgent,
        body: {
          model,
          messages,
          tools: [tool],
          tool_choice: 'auto',
        },
        organizationId,
        feature: 'security-agent',
      });

      const durationMs = Math.round(performance.now() - llmStart);
      span.setAttribute('security_agent.duration_ms', durationMs);

      const structuredSpan: StructuredOutputSpan = {
        setAttribute: (name, value) => span.setAttribute(name, value),
      };

      if (!result.ok) {
        span.setAttribute('security_agent.is_fallback', true);
        return handleApiError({
          status: result.status,
          error: result.error,
          durationMs,
          model,
          correlationId,
          findingId,
          span: structuredSpan,
          fallback: createFallback,
        });
      }

      const usage = result.data.usage;
      if (usage) {
        span.setAttribute('security_agent.input_tokens', usage.prompt_tokens);
        span.setAttribute('security_agent.output_tokens', usage.completion_tokens);
      }

      emitStructuredOutputMetrics({
        usage,
        userId,
        organizationId,
        mode: metricsMode,
        model,
        toolName,
        toolCalls: result.data.choices?.[0]?.message?.tool_calls,
        durationMs,
      });

      const choice = result.data.choices?.[0];
      if (!choice) {
        logError('No choice in response', { correlationId, findingId });
        span.setAttribute('security_agent.is_fallback', true);
        return createFallback('No response from LLM');
      }

      const structuredJson = resolveStructuredJson(choice.message, toolName);
      if (!structuredJson) {
        logError('No structured result in response', { correlationId, findingId });
        span.setAttribute('security_agent.is_fallback', true);
        return createFallback(noStructuredReason);
      }

      const parsed = parse(structuredJson);
      if (!parsed) {
        span.setAttribute('security_agent.is_fallback', true);
        return createFallback(parseFailureReason);
      }

      span.setAttribute('security_agent.status', 'success');
      span.setAttribute('security_agent.is_fallback', false);

      onSuccess(parsed, {
        correlationId,
        findingId,
        span: structuredSpan,
      });

      return parsed;
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logError(catchErrorLogMessage, { correlationId, findingId, error: errorMessage });
    captureException(error, {
      tags: { operation },
      extra: { findingId, correlationId },
    });

    addBreadcrumb({
      category,
      message: catchFallbackBreadcrumb,
      level: 'warning',
      data: { correlationId, findingId, isFallback: true },
    });

    return createFallback(errorMessage);
  }
}
