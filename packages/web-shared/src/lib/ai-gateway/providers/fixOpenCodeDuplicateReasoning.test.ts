import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { fixOpenCodeDuplicateReasoning } from '@kilocode/web-shared/lib/ai-gateway/providers/fixOpenCodeDuplicateReasoning';
import { ReasoningDetailType } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/reasoning-details';
import type { OpenRouterChatCompletionRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

function makeRequest(reasoningDetails: unknown[]): OpenRouterChatCompletionRequest {
  return {
    model: 'anthropic/claude-opus-4.7',
    messages: [
      {
        role: 'assistant',
        content: '',
        reasoning_details: reasoningDetails,
      } as never,
    ],
  } as OpenRouterChatCompletionRequest;
}

function getReasoningDetails(request: OpenRouterChatCompletionRequest) {
  const msg = request.messages[0] as { reasoning_details?: unknown[] };
  return msg.reasoning_details ?? [];
}

describe('fixOpenCodeDuplicateReasoning', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('deduplicates reasoning items with empty text but identical signatures', () => {
    const signature = 'Eu8BClkIDRgCKkBlUUZG1kCXFO+sample+signature==';
    const request = makeRequest([
      {
        text: '',
        type: ReasoningDetailType.Text,
        index: 0,
        format: 'anthropic-claude-v1',
        signature,
      },
      {
        text: '',
        type: ReasoningDetailType.Text,
        index: 0,
        format: 'anthropic-claude-v1',
        signature,
      },
    ]);

    fixOpenCodeDuplicateReasoning('anthropic/claude-opus-4.7', request, 'test-session');

    const details = getReasoningDetails(request);
    expect(details).toHaveLength(1);
    expect((details[0] as { signature: string }).signature).toBe(signature);
  });

  it('keeps reasoning items with distinct signatures', () => {
    const request = makeRequest([
      {
        text: '',
        type: ReasoningDetailType.Text,
        format: 'anthropic-claude-v1',
        signature: 'sig-a',
      },
      {
        text: '',
        type: ReasoningDetailType.Text,
        format: 'anthropic-claude-v1',
        signature: 'sig-b',
      },
    ]);

    fixOpenCodeDuplicateReasoning('anthropic/claude-opus-4.7', request, 'test-session');

    expect(getReasoningDetails(request)).toHaveLength(2);
  });

  it('deduplicates text reasoning items with identical text', () => {
    const request = makeRequest([
      {
        text: 'hello',
        type: ReasoningDetailType.Text,
        format: 'anthropic-claude-v1',
        signature: 'sig-a',
      },
      {
        text: 'hello',
        type: ReasoningDetailType.Text,
        format: 'anthropic-claude-v1',
        signature: 'sig-b',
      },
    ]);

    fixOpenCodeDuplicateReasoning('anthropic/claude-opus-4.7', request, 'test-session');

    expect(getReasoningDetails(request)).toHaveLength(1);
  });

  it('deduplicates encrypted reasoning items with identical data', () => {
    const request = makeRequest([
      { type: ReasoningDetailType.Encrypted, data: 'encrypted-blob' },
      { type: ReasoningDetailType.Encrypted, data: 'encrypted-blob' },
      { type: ReasoningDetailType.Encrypted, data: 'other-blob' },
    ]);

    fixOpenCodeDuplicateReasoning('anthropic/claude-opus-4.7', request, 'test-session');

    expect(getReasoningDetails(request)).toHaveLength(2);
  });

  it('drops anthropic text reasoning without signature', () => {
    const request = makeRequest([
      {
        text: 'hello',
        type: ReasoningDetailType.Text,
        format: 'anthropic-claude-v1',
      },
    ]);

    fixOpenCodeDuplicateReasoning('anthropic/claude-opus-4.7', request, 'test-session');

    expect(getReasoningDetails(request)).toHaveLength(0);
  });

  it('drops MiniMax reasoning that Vercel labels as anthropic and keeps Claude reasoning', () => {
    const claudeSignature = 'CAQS4QYKEAgUGAI4AUIIdGhpbmtpbmc+sample+signature==';
    const request = makeRequest([
      {
        text: 'We need call tool commentary.',
        type: ReasoningDetailType.Text,
        format: 'anthropic-claude-v1',
        signature: '4c7f4eeabeb6deaa4c4eb95ca98fe03473163d5bb63d7381879b83744722b4bc',
        index: 0,
      },
      {
        text: 'Claude thinking',
        type: ReasoningDetailType.Text,
        format: 'anthropic-claude-v1',
        signature: claudeSignature,
        index: 0,
      },
    ]);

    fixOpenCodeDuplicateReasoning('anthropic/claude-haiku-5.5', request, 'test-session');

    expect(getReasoningDetails(request)).toEqual([
      expect.objectContaining({ text: 'Claude thinking', signature: claudeSignature }),
    ]);
  });

  it('keeps the tool calls of a turn whose foreign reasoning is dropped', () => {
    const toolCalls = [
      {
        id: 'call_function_1',
        type: 'function',
        function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
      },
    ];
    const request = makeRequest([
      {
        text: 'We need call tool commentary.',
        type: ReasoningDetailType.Text,
        format: 'anthropic-claude-v1',
        signature: '4c7f4eeabeb6deaa4c4eb95ca98fe03473163d5bb63d7381879b83744722b4bc',
      },
      { type: ReasoningDetailType.Text, text: '', signature: 'Claude+signature==' },
      {
        type: ReasoningDetailType.Encrypted,
        data: 'gAAAAB',
        format: 'openai-responses-v1-obscured',
      },
    ]);
    Object.assign(request.messages[0], { tool_calls: toolCalls });

    fixOpenCodeDuplicateReasoning('anthropic/claude-haiku-5.5', request, 'test-session');

    expect(request.messages[0]).toMatchObject({ tool_calls: toolCalls });
    expect(getReasoningDetails(request)).toEqual([
      { type: ReasoningDetailType.Text, text: '', signature: 'Claude+signature==' },
    ]);
  });

  it('drops reasoning in another model format', () => {
    const request = makeRequest([
      {
        type: ReasoningDetailType.Summary,
        summary: 'summary',
        id: 'rs_1',
        format: 'openai-responses-v1',
        index: 0,
      },
      {
        type: ReasoningDetailType.Encrypted,
        data: 'gAAAAABencrypted',
        id: 'rs_1',
        format: 'openai-responses-v1',
        index: 0,
      },
      { type: ReasoningDetailType.Encrypted, data: 'redacted', format: 'anthropic-claude-v1' },
    ]);

    fixOpenCodeDuplicateReasoning('anthropic/claude-haiku-5.5', request, 'test-session');

    expect(getReasoningDetails(request)).toEqual([
      { type: ReasoningDetailType.Encrypted, data: 'redacted', format: 'anthropic-claude-v1' },
    ]);
  });

  it('logs once after mutating a request', () => {
    const debugSpy = jest.spyOn(console, 'debug').mockImplementation(() => undefined);
    const request = makeRequest([
      { type: ReasoningDetailType.Encrypted, data: 'encrypted-blob' },
      { type: ReasoningDetailType.Encrypted, data: 'encrypted-blob' },
      {
        text: 'hello',
        type: ReasoningDetailType.Text,
        format: 'anthropic-claude-v1',
        signature: 'sig-a',
      },
      {
        text: 'hello',
        type: ReasoningDetailType.Text,
        format: 'anthropic-claude-v1',
        signature: 'sig-b',
      },
    ]);

    fixOpenCodeDuplicateReasoning('anthropic/claude-opus-4.7', request, 'test-session');

    expect(debugSpy).toHaveBeenCalledTimes(1);
    expect(debugSpy).toHaveBeenCalledWith(
      '[fixOpenCodeDuplicateReasoning] removed duplicate or invalid reasoning, model: anthropic/claude-opus-4.7, session: test-session'
    );
  });

  it('does not log when the request is unchanged', () => {
    const debugSpy = jest.spyOn(console, 'debug').mockImplementation(() => undefined);
    const request = makeRequest([
      {
        text: 'hello',
        type: ReasoningDetailType.Text,
        format: 'anthropic-claude-v1',
        signature: 'sig-a',
      },
    ]);

    fixOpenCodeDuplicateReasoning('anthropic/claude-opus-4.7', request, 'test-session');

    expect(debugSpy).not.toHaveBeenCalled();
  });
});
