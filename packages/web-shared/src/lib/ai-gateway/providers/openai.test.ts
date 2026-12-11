import { reportCompatHack } from '@kilocode/web-shared/lib/ai-gateway/compat-hack-log';
import type {
  GatewayRequest,
  GatewayResponsesRequest,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import {
  applyOpenAiModelSettings,
  replaceMaxTokensWithMaxCompletionTokens,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openai';

jest.mock('@kilocode/web-shared/lib/ai-gateway/compat-hack-log', () => ({
  reportCompatHack: jest.fn(),
}));

const LONG_ID = 'call_'.repeat(13);
const MAX_LENGTH_ID = 'x'.repeat(64);

const reportMock = jest.mocked(reportCompatHack);

beforeEach(() => {
  reportMock.mockClear();
});

describe('applyOpenAiModelSettings tool call ids', () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
  });

  it('normalizes chat completions tool call ids longer than 64 characters consistently', () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        model: 'openai/gpt-6.1-sol',
        messages: [
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: LONG_ID, type: 'function', function: { name: 'read', arguments: '{}' } },
              { id: MAX_LENGTH_ID, type: 'function', function: { name: 'read', arguments: '{}' } },
            ],
          },
          { role: 'tool', tool_call_id: LONG_ID, content: 'one' },
          { role: 'tool', tool_call_id: MAX_LENGTH_ID, content: 'two' },
        ],
      },
    };

    applyOpenAiModelSettings(request);

    const [assistant, firstResult, secondResult] = request.body.messages;
    if (
      assistant.role !== 'assistant' ||
      firstResult.role !== 'tool' ||
      secondResult.role !== 'tool'
    ) {
      throw new Error('unexpected message shape');
    }
    const [firstCall, secondCall] = assistant.tool_calls ?? [];
    expect(firstCall.id).toHaveLength(64);
    expect(firstCall.id).not.toBe(LONG_ID);
    expect(firstResult.tool_call_id).toBe(firstCall.id);
    expect(secondCall.id).toBe(MAX_LENGTH_ID);
    expect(secondResult.tool_call_id).toBe(MAX_LENGTH_ID);
  });

  it('normalizes responses call ids longer than 64 characters consistently', () => {
    const request: GatewayRequest = {
      kind: 'responses',
      body: {
        model: 'openai/gpt-6.1-sol',
        input: [
          { type: 'function_call', call_id: LONG_ID, name: 'read', arguments: '{}' },
          { type: 'function_call_output', call_id: LONG_ID, output: 'one' },
          { type: 'custom_tool_call', call_id: LONG_ID, name: 'patch', input: '' },
          { type: 'custom_tool_call_output', call_id: LONG_ID, output: 'two' },
          { type: 'function_call', call_id: MAX_LENGTH_ID, name: 'read', arguments: '{}' },
          { type: 'function_call_output', call_id: MAX_LENGTH_ID, output: 'three' },
        ],
      } as GatewayResponsesRequest,
    };

    applyOpenAiModelSettings(request);

    const callIds = (request.body.input as Array<{ call_id: string }>).map(item => item.call_id);
    expect(callIds[0]).toHaveLength(64);
    expect(callIds[0]).not.toBe(LONG_ID);
    expect(callIds.slice(1, 4)).toEqual([callIds[0], callIds[0], callIds[0]]);
    expect(callIds.slice(4)).toEqual([MAX_LENGTH_ID, MAX_LENGTH_ID]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('leaves missing or null ids unchanged instead of throwing', () => {
    const request = {
      kind: 'chat_completions',
      body: {
        model: 'openai/gpt-6.1-sol',
        messages: [
          {
            role: 'assistant',
            content: '',
            tool_calls: [{ type: 'function', function: { name: 'read', arguments: '{}' } }],
          },
          { role: 'tool', tool_call_id: null, content: 'one' },
        ],
      },
    } as unknown as GatewayRequest;
    const original = structuredClone(request);

    expect(() => applyOpenAiModelSettings(request)).not.toThrow();
    expect(request).toEqual(original);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('replaceMaxTokensWithMaxCompletionTokens', () => {
  it('renames max_tokens', () => {
    const body = { model: 'gpt-5.4-nano', messages: [], max_tokens: 256 };

    replaceMaxTokensWithMaxCompletionTokens(body);

    expect(body).toEqual({ model: 'gpt-5.4-nano', messages: [], max_completion_tokens: 256 });
  });

  it('keeps max_completion_tokens when both are set', () => {
    const body = {
      model: 'gpt-5.4-nano',
      messages: [],
      max_tokens: 256,
      max_completion_tokens: 64,
    };

    replaceMaxTokensWithMaxCompletionTokens(body);

    expect(body).toEqual({ model: 'gpt-5.4-nano', messages: [], max_completion_tokens: 64 });
  });

  it('leaves a request without max_tokens unchanged', () => {
    const body = { model: 'gpt-5.4-nano', messages: [] };

    replaceMaxTokensWithMaxCompletionTokens(body);

    expect(body).toEqual({ model: 'gpt-5.4-nano', messages: [] });
  });
});

describe('replaceMaxTokensWithMaxCompletionTokens compat hack report', () => {
  it('reports the rename', () => {
    replaceMaxTokensWithMaxCompletionTokens({
      model: 'gpt-5.4-nano',
      messages: [],
      max_tokens: 64,
    });

    expect(reportMock).toHaveBeenCalledWith('max-tokens-replaced-with-max-completion-tokens', {
      model: 'gpt-5.4-nano',
    });
  });

  it('does not report a request without max_tokens', () => {
    replaceMaxTokensWithMaxCompletionTokens({ model: 'gpt-5.4-nano', messages: [] });

    expect(reportMock).not.toHaveBeenCalled();
  });
});
