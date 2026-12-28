import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type * as StructuredOutputModule from './structured-output';
import type {
  ChatCompletionResponse,
  RunStructuredOutputAnalysisOptions,
  StructuredOutputMessage,
  StructuredOutputSuccessContext,
} from './structured-output';

let emitStructuredOutputMetrics: typeof StructuredOutputModule.emitStructuredOutputMetrics;
let extractJsonContent: typeof StructuredOutputModule.extractJsonContent;
let resolveStructuredJson: typeof StructuredOutputModule.resolveStructuredJson;
let runStructuredOutputAnalysis: typeof StructuredOutputModule.runStructuredOutputAnalysis;

type TestResult = { value: string };

const mockSpan = {
  setAttribute: jest.fn<(name: string, value: string | number | boolean) => void>(),
};
const mockStartSpan = jest.fn((_options: unknown, callback: (span: typeof mockSpan) => unknown) =>
  callback(mockSpan)
);
const mockSendProxiedChatCompletion = jest.fn<() => Promise<unknown>>();
const mockEmitApiMetrics = jest.fn();
const mockAddBreadcrumb = jest.fn();
const mockCaptureException = jest.fn();

jest.mock('@sentry/nextjs', () => ({
  addBreadcrumb: mockAddBreadcrumb,
  captureException: mockCaptureException,
  startSpan: mockStartSpan,
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/proxied-chat-completion', () => ({
  sendProxiedChatCompletion: mockSendProxiedChatCompletion,
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/o11y/api-metrics.server', () => ({
  emitApiMetrics: mockEmitApiMetrics,
}));

beforeAll(async () => {
  ({
    emitStructuredOutputMetrics,
    extractJsonContent,
    resolveStructuredJson,
    runStructuredOutputAnalysis,
  } = await import('./structured-output'));
});

function makeToolCalls(
  calls: Array<{ name: string; arguments: string }>
): NonNullable<StructuredOutputMessage['tool_calls']> {
  return calls.map((call, index) => ({
    id: `call-${index + 1}`,
    type: 'function',
    function: { name: call.name, arguments: call.arguments },
  })) as unknown as NonNullable<StructuredOutputMessage['tool_calls']>;
}

function makeCompletion(
  message: StructuredOutputMessage,
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
): ChatCompletionResponse {
  return {
    id: 'completion-1',
    object: 'chat.completion',
    created: 0,
    model: 'test-model',
    choices: [{ index: 0, finish_reason: 'stop', message }],
    ...(usage ? { usage } : {}),
  } as unknown as ChatCompletionResponse;
}

function makeOptions(
  overrides: Partial<RunStructuredOutputAnalysisOptions<TestResult>> = {}
): RunStructuredOutputAnalysisOptions<TestResult> {
  return {
    authToken: 'test-token',
    version: '5.0.0',
    userAgent: 'test-agent',
    organizationId: 'org-1',
    model: 'test-model',
    correlationId: 'corr-1',
    userId: 'user-1',
    findingId: 'finding-1',
    messages: [{ role: 'user', content: 'Analyze this finding' }],
    tool: {
      type: 'function',
      function: {
        name: 'submit_result',
        description: 'Submit a structured test result',
        parameters: { type: 'object', properties: {} },
      },
    },
    toolName: 'submit_result',
    metricsMode: 'security-agent-test',
    spanName: 'security-agent.test',
    operation: 'testOperation',
    category: 'security-agent.test',
    parse: json => {
      const parsed = JSON.parse(json) as { value?: unknown };
      return typeof parsed.value === 'string' ? { value: parsed.value } : null;
    },
    createFallback: reason => ({ value: `fallback:${reason}` }),
    logError: () => undefined,
    handleApiError: ({ status, span, fallback }) => {
      span.setAttribute('security_agent.status', 'error');
      return fallback(`API error: ${status}`);
    },
    onSuccess: () => undefined,
    noStructuredReason: 'LLM did not return a structured test result',
    parseFailureReason: 'Failed to parse test result',
    catchErrorLogMessage: 'Error during test',
    catchFallbackBreadcrumb: 'Test fallback used',
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('resolveStructuredJson', () => {
  it('prefers arguments from the matching function tool call over message content', () => {
    const message: StructuredOutputMessage = {
      content: '{"value":"from-content"}',
      tool_calls: makeToolCalls([
        { name: 'other_tool', arguments: '{"value":"other"}' },
        { name: 'submit_result', arguments: '{"value":"from-tool"}' },
      ]),
    };

    expect(resolveStructuredJson(message, 'submit_result')).toBe('{"value":"from-tool"}');
  });

  it('falls back to content JSON when no tool call matches', () => {
    const message: StructuredOutputMessage = {
      content: '```json\n{"value":"from-content"}\n```',
      tool_calls: makeToolCalls([{ name: 'other_tool', arguments: '{"value":"other"}' }]),
    };

    expect(resolveStructuredJson(message, 'submit_result')).toBe('{"value":"from-content"}');
  });
});

describe('extractJsonContent', () => {
  it('extracts plain and fenced JSON, returning null for unusable content', () => {
    expect(extractJsonContent('  {"value":"ok"}  ')).toBe('{"value":"ok"}');
    expect(extractJsonContent('```json\n{"value":"fenced"}\n```')).toBe('{"value":"fenced"}');
    expect(extractJsonContent('```\n{"value":"plain"}\n```')).toBe('{"value":"plain"}');
    expect(extractJsonContent('plain prose')).toBeNull();
    expect(extractJsonContent('   ')).toBeNull();
    expect(extractJsonContent(null)).toBeNull();
  });
});

describe('emitStructuredOutputMetrics', () => {
  const usage = {
    prompt_tokens: 10,
    completion_tokens: 5,
    total_tokens: 15,
  } as unknown as NonNullable<ChatCompletionResponse['usage']>;

  it('emits metrics with the shared tool and token contract when usage and userId are present', () => {
    emitStructuredOutputMetrics({
      usage,
      userId: 'user-1',
      organizationId: 'org-1',
      mode: 'security-agent-test',
      model: 'test-model',
      toolName: 'submit_result',
      toolCalls: makeToolCalls([
        { name: 'submit_result', arguments: '{}' },
        { name: 'other_tool', arguments: '{}' },
      ]),
      durationMs: 123,
    });

    expect(mockEmitApiMetrics).toHaveBeenCalledWith({
      kiloUserId: 'user-1',
      organizationId: 'org-1',
      isAnonymous: false,
      isStreaming: false,
      userByok: false,
      mode: 'security-agent-test',
      provider: 'anthropic',
      requestedModel: 'test-model',
      resolvedModel: 'test-model',
      toolsAvailable: ['function:submit_result'],
      toolsUsed: ['function:submit_result', 'function:other_tool'],
      ttfbMs: 123,
      completeRequestMs: 123,
      statusCode: 200,
      tokens: {
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
      },
    });
  });

  it('skips emission when usage or userId is missing', () => {
    const base = {
      organizationId: 'org-1',
      mode: 'security-agent-test',
      model: 'test-model',
      toolName: 'submit_result',
      durationMs: 123,
    };

    emitStructuredOutputMetrics({ ...base, userId: 'user-1', usage: undefined });
    emitStructuredOutputMetrics({ ...base, userId: '', usage });

    expect(mockEmitApiMetrics).not.toHaveBeenCalled();
  });
});

describe('runStructuredOutputAnalysis', () => {
  it('uses matching tool-call JSON over content and emits metrics on success', async () => {
    mockSendProxiedChatCompletion.mockResolvedValue({
      ok: true,
      data: makeCompletion(
        {
          content: '{"value":"from-content"}',
          tool_calls: makeToolCalls([
            { name: 'other_tool', arguments: '{"value":"other"}' },
            { name: 'submit_result', arguments: '{"value":"from-tool"}' },
          ]),
        },
        { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 }
      ),
    });
    const parse = jest.fn((json: string) => {
      const parsed = JSON.parse(json) as { value?: unknown };
      return typeof parsed.value === 'string' ? { value: parsed.value } : null;
    });
    const onSuccess =
      jest.fn<(result: TestResult, context: StructuredOutputSuccessContext) => void>();

    const result = await runStructuredOutputAnalysis(makeOptions({ parse, onSuccess }));

    expect(result).toEqual({ value: 'from-tool' });
    expect(parse).toHaveBeenCalledWith('{"value":"from-tool"}');
    expect(onSuccess).toHaveBeenCalledWith(
      { value: 'from-tool' },
      expect.objectContaining({ correlationId: 'corr-1', findingId: 'finding-1' })
    );
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('security_agent.status', 'success');
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('security_agent.is_fallback', false);
    expect(mockEmitApiMetrics).toHaveBeenCalledWith({
      kiloUserId: 'user-1',
      organizationId: 'org-1',
      isAnonymous: false,
      isStreaming: false,
      userByok: false,
      mode: 'security-agent-test',
      provider: 'anthropic',
      requestedModel: 'test-model',
      resolvedModel: 'test-model',
      toolsAvailable: ['function:submit_result'],
      toolsUsed: ['function:other_tool', 'function:submit_result'],
      ttfbMs: expect.any(Number),
      completeRequestMs: expect.any(Number),
      statusCode: 200,
      tokens: {
        inputTokens: 12,
        outputTokens: 3,
        totalTokens: 15,
      },
    });
  });

  it('delegates API errors to the supplied policy and accounts them as fallbacks', async () => {
    mockSendProxiedChatCompletion.mockResolvedValue({
      ok: false,
      status: 503,
      error: 'service unavailable',
    });
    const createFallback = jest.fn((reason: string) => ({ value: `fallback:${reason}` }));

    const result = await runStructuredOutputAnalysis(makeOptions({ createFallback }));

    expect(result).toEqual({ value: 'fallback:API error: 503' });
    expect(createFallback).toHaveBeenCalledWith('API error: 503');
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('security_agent.is_fallback', true);
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('security_agent.status', 'error');
    expect(mockEmitApiMetrics).not.toHaveBeenCalled();
  });

  it('falls back and accounts for a response with no choice', async () => {
    mockSendProxiedChatCompletion.mockResolvedValue({
      ok: true,
      data: { choices: [] } as unknown as ChatCompletionResponse,
    });
    const logError = jest.fn<(message: string, data: Record<string, unknown>) => void>();
    const createFallback = jest.fn((reason: string) => ({ value: `fallback:${reason}` }));

    const result = await runStructuredOutputAnalysis(makeOptions({ logError, createFallback }));

    expect(result).toEqual({ value: 'fallback:No response from LLM' });
    expect(logError).toHaveBeenCalledWith('No choice in response', {
      correlationId: 'corr-1',
      findingId: 'finding-1',
    });
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('security_agent.is_fallback', true);
  });

  it('falls back when neither a matching tool call nor JSON content is present', async () => {
    mockSendProxiedChatCompletion.mockResolvedValue({
      ok: true,
      data: makeCompletion({ content: 'plain prose' }),
    });
    const logError = jest.fn<(message: string, data: Record<string, unknown>) => void>();
    const createFallback = jest.fn((reason: string) => ({ value: `fallback:${reason}` }));

    const result = await runStructuredOutputAnalysis(makeOptions({ logError, createFallback }));

    expect(result).toEqual({ value: 'fallback:LLM did not return a structured test result' });
    expect(logError).toHaveBeenCalledWith('No structured result in response', {
      correlationId: 'corr-1',
      findingId: 'finding-1',
    });
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('security_agent.is_fallback', true);
  });

  it('falls back when the parser rejects structured JSON', async () => {
    mockSendProxiedChatCompletion.mockResolvedValue({
      ok: true,
      data: makeCompletion({ content: '{"value":"unparseable"}' }),
    });
    const createFallback = jest.fn((reason: string) => ({ value: `fallback:${reason}` }));

    const result = await runStructuredOutputAnalysis(
      makeOptions({ parse: () => null, createFallback })
    );

    expect(result).toEqual({ value: 'fallback:Failed to parse test result' });
    expect(createFallback).toHaveBeenCalledWith('Failed to parse test result');
    expect(mockSpan.setAttribute).toHaveBeenCalledWith('security_agent.is_fallback', true);
  });

  it('captures thrown errors and records fallback breadcrumbs', async () => {
    const error = new Error('proxy exploded');
    mockSendProxiedChatCompletion.mockRejectedValue(error);
    const logError = jest.fn<(message: string, data: Record<string, unknown>) => void>();
    const createFallback = jest.fn((reason: string) => ({ value: `fallback:${reason}` }));

    const result = await runStructuredOutputAnalysis(makeOptions({ logError, createFallback }));

    expect(result).toEqual({ value: 'fallback:proxy exploded' });
    expect(logError).toHaveBeenCalledWith('Error during test', {
      correlationId: 'corr-1',
      findingId: 'finding-1',
      error: 'proxy exploded',
    });
    expect(mockCaptureException).toHaveBeenCalledWith(error, {
      tags: { operation: 'testOperation' },
      extra: { findingId: 'finding-1', correlationId: 'corr-1' },
    });
    expect(mockAddBreadcrumb).toHaveBeenCalledWith({
      category: 'security-agent.test',
      message: 'Test fallback used',
      level: 'warning',
      data: { correlationId: 'corr-1', findingId: 'finding-1', isFallback: true },
    });
  });
});
