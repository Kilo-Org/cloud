import type {
  GatewayMessagesRequest,
  GatewayRequest,
  GatewayResponsesRequest,
  OpenRouterChatCompletionRequest,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import {
  dropToolStrictProperties,
  repairChatCompletionsTools,
  normalizeToolCallIds,
  repairMessagesTools,
  sanitizeBinaryToolResults,
} from './tool-calling';

let warnSpy: jest.SpyInstance;
let debugSpy: jest.SpyInstance;

beforeEach(() => {
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  debugSpy = jest.spyOn(console, 'debug').mockImplementation(() => {});
});

afterEach(() => {
  warnSpy.mockRestore();
  debugSpy.mockRestore();
});

function createRequest(
  overrides: Partial<OpenRouterChatCompletionRequest> = {}
): OpenRouterChatCompletionRequest {
  return {
    model: 'test-model',
    messages: [],
    ...overrides,
  };
}

describe('dropToolStrictProperties', () => {
  it('logs one count of changed tools and stays silent on a second pass', () => {
    const request = createRequest({
      tools: [
        { type: 'function', function: { name: 'first', strict: true } },
        { type: 'function', function: { name: 'second', strict: false } },
        { type: 'function', function: { name: 'unchanged' } },
      ],
    });

    dropToolStrictProperties(request);
    dropToolStrictProperties(request);

    expect(request.tools).toEqual([
      { type: 'function', function: { name: 'first' } },
      { type: 'function', function: { name: 'second' } },
      { type: 'function', function: { name: 'unchanged' } },
    ]);
    expect(warnSpy.mock.calls).toEqual([
      [
        '[dropToolStrictProperties] removed function tool strict properties',
        { changedToolCount: 2 },
      ],
    ]);
  });
});

describe('repairChatCompletionsTools', () => {
  describe('legacy function calling diagnostics', () => {
    it.each([
      {
        name: 'assistant function call',
        overrides: {
          messages: [
            {
              role: 'assistant',
              content: null,
              function_call: { name: 'lookup', arguments: '{}' },
            },
          ],
        },
        expected: { legacyFunctionCallMessageCount: 1 },
      },
      {
        name: 'function result',
        overrides: { messages: [{ role: 'function', name: 'lookup', content: 'private result' }] },
        expected: { legacyFunctionResultMessageCount: 1 },
      },
      {
        name: 'function definitions',
        overrides: { functions: [{ name: 'lookup', description: 'private description' }] },
        expected: { legacyFunctionDefinitionCount: 1 },
      },
      {
        name: 'function choice',
        overrides: { function_call: { name: 'private_function' } },
        expected: { hasLegacyFunctionChoice: true },
      },
    ] satisfies {
      name: string;
      overrides: Partial<OpenRouterChatCompletionRequest>;
      expected: Record<string, number | boolean>;
    }[])('logs structural metadata for a legacy $name without changing the request', testCase => {
      const request = createRequest(testCase.overrides);
      const original = structuredClone(request);

      repairChatCompletionsTools(request);

      expect(debugSpy).toHaveBeenCalledTimes(1);
      expect(debugSpy).toHaveBeenCalledWith(
        '[repairChatCompletionsTools] legacy function calling detected',
        {
          model: 'test-model',
          messageCount: request.messages.length,
          legacyFunctionCallMessageCount: 0,
          legacyFunctionResultMessageCount: 0,
          legacyFunctionDefinitionCount: 0,
          hasLegacyFunctionChoice: false,
          ...testCase.expected,
        }
      );
      expect(request).toEqual(original);
    });

    it('logs one summary for multiple legacy calls without exposing names, arguments, or content', () => {
      const request = createRequest({
        functions: [{ name: 'private_function', description: 'private description' }],
        function_call: { name: 'private_function' },
        messages: [
          { role: 'user', content: 'private prompt' },
          {
            role: 'assistant',
            content: null,
            function_call: { name: 'private_function', arguments: '{"secret":"private argument"}' },
          },
          { role: 'function', name: 'private_function', content: 'private result' },
          {
            role: 'assistant',
            content: null,
            function_call: { name: 'another_private_function', arguments: '{}' },
          },
          { role: 'function', name: 'another_private_function', content: 'another private result' },
        ],
      });
      const original = structuredClone(request);

      repairChatCompletionsTools(request);

      expect(debugSpy).toHaveBeenCalledTimes(1);
      expect(debugSpy).toHaveBeenCalledWith(
        '[repairChatCompletionsTools] legacy function calling detected',
        {
          model: 'test-model',
          messageCount: 5,
          legacyFunctionCallMessageCount: 2,
          legacyFunctionResultMessageCount: 2,
          legacyFunctionDefinitionCount: 1,
          hasLegacyFunctionChoice: true,
        }
      );
      expect(JSON.stringify(debugSpy.mock.calls)).not.toContain('private');
      expect(request).toEqual(original);
    });

    it('does not log for modern tool calls', () => {
      const request = createRequest({
        tools: [{ type: 'function', function: { name: 'lookup', parameters: {} } }],
        messages: [
          { role: 'user', content: 'Hello' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } },
            ],
          },
          { role: 'tool', tool_call_id: 'call_1', content: 'Result' },
        ],
      });
      const original = structuredClone(request);

      repairChatCompletionsTools(request);

      expect(debugSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
      expect(request).toEqual(original);
    });

    it('does not log for ordinary messages or empty legacy definitions', () => {
      repairChatCompletionsTools(createRequest());
      repairChatCompletionsTools(
        createRequest({
          functions: [],
          messages: [
            { role: 'user', content: 'Hello' },
            { role: 'assistant', content: 'Hi' },
          ],
        })
      );

      expect(debugSpy).not.toHaveBeenCalled();
    });
  });

  describe('spurious tool result removal', () => {
    it('should remove tool results without matching tool calls', () => {
      const request = createRequest({
        messages: [
          { role: 'user', content: 'Hello' },
          { role: 'tool', tool_call_id: 'orphan_id', content: 'Orphan result' },
        ],
      });

      repairChatCompletionsTools(request);

      expect(request.messages).toHaveLength(1);
      expect(request.messages[0]).toEqual({ role: 'user', content: 'Hello' });
    });

    it('should keep tool results that have matching tool calls', () => {
      const request = createRequest({
        messages: [
          { role: 'user', content: 'Hello' },
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'tool_a', arguments: '{}' } },
            ],
          },
          { role: 'tool', tool_call_id: 'call_1', content: 'Result' },
        ],
      });

      repairChatCompletionsTools(request);

      expect(request.messages).toHaveLength(3);
    });

    it('should remove multiple orphan tool results', () => {
      const request = createRequest({
        messages: [
          { role: 'user', content: 'Hello' },
          { role: 'tool', tool_call_id: 'orphan_1', content: 'Result 1' },
          { role: 'tool', tool_call_id: 'orphan_2', content: 'Result 2' },
          { role: 'assistant', content: 'Response' },
        ],
      });

      repairChatCompletionsTools(request);

      expect(request.messages).toHaveLength(2);
      expect(request.messages.map(m => m.role)).toEqual(['user', 'assistant']);
    });
  });

  describe('missing tool result insertion', () => {
    it('should insert missing tool results after assistant message', () => {
      const request = createRequest({
        messages: [
          { role: 'user', content: 'Hello' },
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'tool_a', arguments: '{}' } },
            ],
          },
          { role: 'user', content: 'Continue' },
        ],
      });

      repairChatCompletionsTools(request);

      expect(request.messages).toHaveLength(4);
      expect(request.messages[2]).toEqual({
        role: 'tool',
        tool_call_id: 'call_1',
        content: 'Tool execution was interrupted before completion.',
      });
    });

    it('should insert multiple missing tool results for multiple tool calls', () => {
      const request = createRequest({
        messages: [
          { role: 'user', content: 'Hello' },
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'tool_a', arguments: '{}' } },
              { id: 'call_2', type: 'function', function: { name: 'tool_b', arguments: '{}' } },
            ],
          },
          { role: 'user', content: 'Continue' },
        ],
      });

      repairChatCompletionsTools(request);

      expect(request.messages).toHaveLength(5);
      expect(request.messages[2]).toEqual({
        role: 'tool',
        tool_call_id: 'call_1',
        content: 'Tool execution was interrupted before completion.',
      });
      expect(request.messages[3]).toEqual({
        role: 'tool',
        tool_call_id: 'call_2',
        content: 'Tool execution was interrupted before completion.',
      });
    });

    it('should only insert results for tool calls without existing results', () => {
      const request = createRequest({
        messages: [
          { role: 'user', content: 'Hello' },
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'tool_a', arguments: '{}' } },
              { id: 'call_2', type: 'function', function: { name: 'tool_b', arguments: '{}' } },
            ],
          },
          { role: 'tool', tool_call_id: 'call_1', content: 'Existing result' },
          { role: 'user', content: 'Continue' },
        ],
      });

      repairChatCompletionsTools(request);

      // Missing result for call_2 is inserted right after the assistant message
      // So the order becomes: user, assistant, call_2_result (inserted), call_1_result (existing), user
      expect(request.messages).toHaveLength(5);
      expect(request.messages[2]).toEqual({
        role: 'tool',
        tool_call_id: 'call_2',
        content: 'Tool execution was interrupted before completion.',
      });
      expect(request.messages[3]).toEqual({
        role: 'tool',
        tool_call_id: 'call_1',
        content: 'Existing result',
      });
    });

    it('should handle assistant messages without tool_calls', () => {
      const request = createRequest({
        messages: [
          { role: 'user', content: 'Hello' },
          { role: 'assistant', content: 'Just a response' },
          { role: 'user', content: 'Continue' },
        ],
      });

      repairChatCompletionsTools(request);

      expect(request.messages).toHaveLength(3);
    });

    it('should handle multiple assistant messages with tool calls', () => {
      const request = createRequest({
        messages: [
          { role: 'user', content: 'Hello' },
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'tool_a', arguments: '{}' } },
            ],
          },
          { role: 'user', content: 'Another request' },
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'call_2', type: 'function', function: { name: 'tool_b', arguments: '{}' } },
            ],
          },
        ],
      });

      repairChatCompletionsTools(request);

      expect(warnSpy.mock.calls).toEqual([
        [
          '[repairChatCompletionsTools] repaired tool history',
          {
            removedDuplicateToolUseCount: 0,
            insertedToolResultCount: 2,
            removedToolResultCount: 0,
          },
        ],
      ]);
      expect(request.messages).toHaveLength(6);
      expect(request.messages[2]).toEqual({
        role: 'tool',
        tool_call_id: 'call_1',
        content: 'Tool execution was interrupted before completion.',
      });
      expect(request.messages[5]).toEqual({
        role: 'tool',
        tool_call_id: 'call_2',
        content: 'Tool execution was interrupted before completion.',
      });
    });
  });

  describe('combined scenarios', () => {
    it('should handle orphan removal and missing result insertion together', () => {
      const request = createRequest({
        messages: [
          { role: 'user', content: 'Hello' },
          { role: 'tool', tool_call_id: 'orphan', content: 'Orphan result' },
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'tool_a', arguments: '{}' } },
            ],
          },
          { role: 'user', content: 'Continue' },
        ],
      });

      repairChatCompletionsTools(request);

      // Orphan removed, missing result inserted
      expect(request.messages).toHaveLength(4);
      expect(request.messages.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
      expect(request.messages[2]).toEqual({
        role: 'tool',
        tool_call_id: 'call_1',
        content: 'Tool execution was interrupted before completion.',
      });
    });

    it('should properly repair a complex conversation', () => {
      const request = createRequest({
        tools: [
          { type: 'function', function: { name: 'read_file', parameters: {} } },
          { type: 'function', function: { name: 'write_file', parameters: {} } },
        ],
        messages: [
          { role: 'user', content: 'Read and update the file' },
          {
            role: 'assistant',
            content: "I'll read the file first",
            tool_calls: [
              {
                id: 'read_1',
                type: 'function',
                function: { name: 'read_file', arguments: '{"path": "test.txt"}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'read_1', content: 'File contents here' },
          {
            role: 'assistant',
            content: "Now I'll update it",
            tool_calls: [
              {
                id: 'write_1',
                type: 'function',
                function: { name: 'write_file', arguments: '{"path": "test.txt"}' },
              },
            ],
          },
          // Missing tool result for write_1
          { role: 'tool', tool_call_id: 'stray_result', content: 'Stray result' },
          { role: 'user', content: 'What happened?' },
        ],
      });

      repairChatCompletionsTools(request);

      // Stray result removed, missing result inserted
      expect(request.messages).toHaveLength(6);
      expect(request.messages[4]).toEqual({
        role: 'tool',
        tool_call_id: 'write_1',
        content: 'Tool execution was interrupted before completion.',
      });
    });
  });

  describe('edge cases', () => {
    it('should handle empty messages array', () => {
      const request = createRequest({ messages: [] });

      repairChatCompletionsTools(request);

      expect(request.messages).toEqual([]);
    });

    it('should handle conversation with only user messages', () => {
      const request = createRequest({
        messages: [
          { role: 'user', content: 'Hello' },
          { role: 'user', content: 'Are you there?' },
        ],
      });

      repairChatCompletionsTools(request);

      expect(request.messages).toHaveLength(2);
    });

    it('should handle assistant with empty tool_calls array', () => {
      const request = createRequest({
        messages: [
          { role: 'user', content: 'Hello' },
          { role: 'assistant', content: 'Response', tool_calls: [] },
        ],
      });

      repairChatCompletionsTools(request);

      expect(request.messages).toHaveLength(2);
    });

    it('should handle system messages correctly', () => {
      const request = createRequest({
        messages: [
          { role: 'system', content: 'You are a helpful assistant' },
          { role: 'user', content: 'Hello' },
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'tool_a', arguments: '{}' } },
            ],
          },
          { role: 'tool', tool_call_id: 'call_1', content: 'Result' },
        ],
      });

      repairChatCompletionsTools(request);

      expect(request.messages).toHaveLength(4);
    });

    it('should allow tool call ids to be reused across different turns', () => {
      const request = createRequest({
        messages: [
          { role: 'user', content: 'First request' },
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'tool_a', arguments: '{}' } },
            ],
          },
          { role: 'tool', tool_call_id: 'call_1', content: 'First result' },
          { role: 'user', content: 'Second request' },
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              // Same id as first turn - should be allowed
              { id: 'call_1', type: 'function', function: { name: 'tool_b', arguments: '{}' } },
            ],
          },
          { role: 'tool', tool_call_id: 'call_1', content: 'Second result' },
        ],
      });

      repairChatCompletionsTools(request);

      // All messages should remain - both tool results match their respective tool calls
      expect(request.messages).toHaveLength(6);
      expect(request.messages[2]).toEqual({
        role: 'tool',
        tool_call_id: 'call_1',
        content: 'First result',
      });
      expect(request.messages[5]).toEqual({
        role: 'tool',
        tool_call_id: 'call_1',
        content: 'Second result',
      });
    });
  });

  describe('duplicate tool use handling', () => {
    it('should remove duplicate tool calls with the same id in an assistant message', () => {
      const request = createRequest({
        messages: [
          { role: 'user', content: 'Hello' },
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'tool_a', arguments: '{}' } },
              { id: 'call_1', type: 'function', function: { name: 'tool_a', arguments: '{}' } },
            ],
          },
          { role: 'tool', tool_call_id: 'call_1', content: 'Result' },
        ],
      });

      repairChatCompletionsTools(request);

      expect(request.messages).toHaveLength(3);
      const assistantMsg = request.messages[1];
      expect(assistantMsg.role).toBe('assistant');
      if (assistantMsg.role === 'assistant') {
        expect(assistantMsg.tool_calls).toHaveLength(1);
      }
    });

    it('should remove duplicate tool results with the same tool_call_id', () => {
      const request = createRequest({
        messages: [
          { role: 'user', content: 'Hello' },
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'tool_a', arguments: '{}' } },
            ],
          },
          { role: 'tool', tool_call_id: 'call_1', content: 'First result' },
          { role: 'tool', tool_call_id: 'call_1', content: 'Duplicate result' },
        ],
      });

      repairChatCompletionsTools(request);

      expect(request.messages).toHaveLength(3);
      expect(request.messages[2]).toEqual({
        role: 'tool',
        tool_call_id: 'call_1',
        content: 'First result',
      });
    });

    it('should keep first of each tool call when multiple tool calls have duplicates', () => {
      const request = createRequest({
        messages: [
          { role: 'user', content: 'Hello' },
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'tool_a', arguments: '{"a":1}' },
              },
              { id: 'call_2', type: 'function', function: { name: 'tool_b', arguments: '{}' } },
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'tool_a', arguments: '{"a":2}' },
              },
              {
                id: 'call_2',
                type: 'function',
                function: { name: 'tool_b', arguments: '{"b":1}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'call_1', content: 'Result 1' },
          { role: 'tool', tool_call_id: 'call_2', content: 'Result 2' },
        ],
      });

      repairChatCompletionsTools(request);

      expect(request.messages).toHaveLength(4);
      const assistantMsg = request.messages[1];
      expect(assistantMsg.role).toBe('assistant');
      if (assistantMsg.role === 'assistant') {
        expect(assistantMsg.tool_calls).toHaveLength(2);
        expect(assistantMsg.tool_calls?.[0]).toEqual({
          id: 'call_1',
          type: 'function',
          function: { name: 'tool_a', arguments: '{"a":1}' },
        });
        expect(assistantMsg.tool_calls?.[1]).toEqual({
          id: 'call_2',
          type: 'function',
          function: { name: 'tool_b', arguments: '{}' },
        });
      }
    });

    it('should handle duplicate tool calls when some results are missing', () => {
      const request = createRequest({
        messages: [
          { role: 'user', content: 'Hello' },
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'tool_a', arguments: '{}' } },
              { id: 'call_1', type: 'function', function: { name: 'tool_a', arguments: '{}' } },
            ],
          },
          { role: 'user', content: 'Continue' },
        ],
      });

      repairChatCompletionsTools(request);

      // Should deduplicate to single tool call, then insert missing result
      expect(request.messages).toHaveLength(4);
      const assistantMsg = request.messages[1];
      if (assistantMsg.role === 'assistant') {
        expect(assistantMsg.tool_calls).toHaveLength(1);
      }
      expect(request.messages[2]).toEqual({
        role: 'tool',
        tool_call_id: 'call_1',
        content: 'Tool execution was interrupted before completion.',
      });
    });

    it('should handle combined duplicate tool calls and duplicate tool results', () => {
      const request = createRequest({
        messages: [
          { role: 'user', content: 'Hello' },
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'tool_a', arguments: '{}' } },
              { id: 'call_1', type: 'function', function: { name: 'tool_a', arguments: '{}' } },
              { id: 'call_2', type: 'function', function: { name: 'tool_b', arguments: '{}' } },
            ],
          },
          { role: 'tool', tool_call_id: 'call_1', content: 'Result 1' },
          { role: 'tool', tool_call_id: 'call_1', content: 'Duplicate result 1' },
          { role: 'tool', tool_call_id: 'call_2', content: 'Result 2' },
          { role: 'tool', tool_call_id: 'call_2', content: 'Duplicate result 2' },
        ],
      });

      repairChatCompletionsTools(request);

      expect(warnSpy.mock.calls).toEqual([
        [
          '[repairChatCompletionsTools] repaired tool history',
          {
            removedDuplicateToolUseCount: 1,
            insertedToolResultCount: 0,
            removedToolResultCount: 2,
          },
        ],
      ]);
      // Duplicate tool calls removed (2 unique), duplicate results removed
      expect(request.messages).toHaveLength(4);
      const assistantMsg = request.messages[1];
      if (assistantMsg.role === 'assistant') {
        expect(assistantMsg.tool_calls).toHaveLength(2);
      }
      expect(request.messages[2]).toEqual({
        role: 'tool',
        tool_call_id: 'call_1',
        content: 'Result 1',
      });
      expect(request.messages[3]).toEqual({
        role: 'tool',
        tool_call_id: 'call_2',
        content: 'Result 2',
      });
    });

    it('should handle triple duplicates of both tool calls and results', () => {
      const request = createRequest({
        messages: [
          { role: 'user', content: 'Hello' },
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'tool_a', arguments: '{}' } },
              { id: 'call_1', type: 'function', function: { name: 'tool_a', arguments: '{}' } },
              { id: 'call_1', type: 'function', function: { name: 'tool_a', arguments: '{}' } },
            ],
          },
          { role: 'tool', tool_call_id: 'call_1', content: 'Result 1' },
          { role: 'tool', tool_call_id: 'call_1', content: 'Result 2' },
          { role: 'tool', tool_call_id: 'call_1', content: 'Result 3' },
        ],
      });

      repairChatCompletionsTools(request);

      expect(request.messages).toHaveLength(3);
      const assistantMsg = request.messages[1];
      if (assistantMsg.role === 'assistant') {
        expect(assistantMsg.tool_calls).toHaveLength(1);
      }
      expect(request.messages[2]).toEqual({
        role: 'tool',
        tool_call_id: 'call_1',
        content: 'Result 1',
      });
    });
  });
});

const EXPECTED_REPLACEMENT = expect.stringContaining('NUL bytes');

describe('sanitizeBinaryToolResults', () => {
  describe('chat_completions format', () => {
    it('should replace string tool result containing NUL characters', () => {
      const request: GatewayRequest = {
        kind: 'chat_completions',
        body: createRequest({
          messages: [
            { role: 'user', content: 'Read the file' },
            {
              role: 'assistant',
              content: '',
              tool_calls: [
                { id: 'call_1', type: 'function', function: { name: 'read', arguments: '{}' } },
              ],
            },
            { role: 'tool', tool_call_id: 'call_1', content: 'binary\0data\0here' },
          ],
        }),
      };

      sanitizeBinaryToolResults(request);

      const toolMsg = request.body.messages[2];
      expect(toolMsg.role).toBe('tool');
      if (toolMsg.role === 'tool') {
        expect(toolMsg.content).toEqual(EXPECTED_REPLACEMENT);
      }
    });

    it('should summarize multipart and string replacements together', () => {
      const request: GatewayRequest = {
        kind: 'chat_completions',
        body: createRequest({
          messages: [
            { role: 'user', content: 'Read the file' },
            {
              role: 'assistant',
              content: '',
              tool_calls: [
                { id: 'call_1', type: 'function', function: { name: 'read', arguments: '{}' } },
              ],
            },
            {
              role: 'tool',
              tool_call_id: 'call_1',
              content: [
                { type: 'text', text: 'clean text' },
                { type: 'text', text: 'has\0nul' },
                { type: 'text', text: 'also\0binary\0' },
              ],
            },
            { role: 'tool', tool_call_id: 'call_1', content: 'binary\0data' },
          ],
        }),
      };

      sanitizeBinaryToolResults(request);

      expect(warnSpy.mock.calls).toEqual([
        [
          '[sanitizeBinaryToolResults] replaced binary tool result text',
          { requestKind: 'chat_completions', replacedTextCount: 3 },
        ],
      ]);
      const toolMsg = request.body.messages[2];
      if (toolMsg.role === 'tool' && Array.isArray(toolMsg.content)) {
        expect(toolMsg.content).toEqual([
          { type: 'text', text: 'clean text' },
          { type: 'text', text: EXPECTED_REPLACEMENT },
          { type: 'text', text: EXPECTED_REPLACEMENT },
        ]);
      }
    });

    it('should not modify tool results without NUL characters', () => {
      const request: GatewayRequest = {
        kind: 'chat_completions',
        body: createRequest({
          messages: [
            { role: 'user', content: 'Read the file' },
            {
              role: 'assistant',
              content: '',
              tool_calls: [
                { id: 'call_1', type: 'function', function: { name: 'read', arguments: '{}' } },
              ],
            },
            { role: 'tool', tool_call_id: 'call_1', content: 'normal content' },
          ],
        }),
      };

      sanitizeBinaryToolResults(request);

      expect(warnSpy).not.toHaveBeenCalled();
      const toolMsg = request.body.messages[2];
      if (toolMsg.role === 'tool') {
        expect(toolMsg.content).toBe('normal content');
      }
    });

    it('should not modify non-tool messages', () => {
      const request: GatewayRequest = {
        kind: 'chat_completions',
        body: createRequest({
          messages: [{ role: 'user', content: 'has\0nul but is user message' }],
        }),
      };

      sanitizeBinaryToolResults(request);

      expect(request.body.messages[0]).toEqual({
        role: 'user',
        content: 'has\0nul but is user message',
      });
    });

    it('should not sanitize NUL content from non-read tools', () => {
      const request: GatewayRequest = {
        kind: 'chat_completions',
        body: createRequest({
          messages: [
            { role: 'user', content: 'Execute the command' },
            {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'execute_command', arguments: '{}' },
                },
              ],
            },
            { role: 'tool', tool_call_id: 'call_1', content: 'binary\0data\0here' },
          ],
        }),
      };

      sanitizeBinaryToolResults(request);

      const toolMsg = request.body.messages[2];
      if (toolMsg.role === 'tool') {
        expect(toolMsg.content).toBe('binary\0data\0here');
      }
    });
  });

  describe('responses format', () => {
    function createResponsesRequest(
      input: GatewayResponsesRequest['input']
    ): GatewayRequest & { kind: 'responses' } {
      return {
        kind: 'responses',
        body: { model: 'test-model', input } as GatewayResponsesRequest,
      };
    }

    it('should replace function_call_output string containing NUL characters', () => {
      const request = createResponsesRequest([
        { type: 'function_call', call_id: 'call_1', name: 'read', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'binary\0data' },
      ]);

      sanitizeBinaryToolResults(request);

      const items = request.body.input as Array<{ type: string; output?: unknown }>;
      expect(items[1].output).toEqual(EXPECTED_REPLACEMENT);
    });

    it('should replace function_call_output array text parts containing NUL characters', () => {
      const request = createResponsesRequest([
        { type: 'function_call', call_id: 'call_1', name: 'read', arguments: '{}' },
        {
          type: 'function_call_output',
          call_id: 'call_1',
          output: [
            { type: 'input_text', text: 'clean' },
            { type: 'input_text', text: 'has\0nul' },
          ],
        },
      ]);

      sanitizeBinaryToolResults(request);

      expect(warnSpy.mock.calls).toEqual([
        [
          '[sanitizeBinaryToolResults] replaced binary tool result text',
          { requestKind: 'responses', replacedTextCount: 1 },
        ],
      ]);
      const items = request.body.input as Array<{ type: string; output?: unknown }>;
      expect(items[1].output).toEqual([
        { type: 'input_text', text: 'clean' },
        { type: 'input_text', text: EXPECTED_REPLACEMENT },
      ]);
    });

    it('should not modify function_call_output without NUL characters', () => {
      const request = createResponsesRequest([
        { type: 'function_call', call_id: 'call_1', name: 'read', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'clean output' },
      ]);

      sanitizeBinaryToolResults(request);

      const items = request.body.input as Array<{ type: string; output?: unknown }>;
      expect(items[1].output).toBe('clean output');
    });

    it('should not sanitize NUL content from non-read function_call_output', () => {
      const request = createResponsesRequest([
        { type: 'function_call', call_id: 'call_1', name: 'execute_command', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'binary\0data' },
      ]);

      sanitizeBinaryToolResults(request);

      const items = request.body.input as Array<{ type: string; output?: unknown }>;
      expect(items[1].output).toBe('binary\0data');
    });
  });

  describe('generate_content format', () => {
    function createGenerateContentRequest(
      response: Record<string, unknown>,
      name = 'read'
    ): Extract<GatewayRequest, { kind: 'generate_content' }> {
      return {
        kind: 'generate_content',
        body: {
          model: 'test-model',
          contents: [
            { role: 'model', parts: [{ functionCall: { name, args: {} } }] },
            { role: 'user', parts: [{ functionResponse: { name, response } }] },
          ],
        },
      };
    }

    function responseOf(request: ReturnType<typeof createGenerateContentRequest>) {
      return request.body.contents?.[1].parts?.[0].functionResponse?.response;
    }

    it.each(['output', 'content'])(
      'should replace a read functionResponse %s containing NUL characters',
      key => {
        const request = createGenerateContentRequest({ [key]: 'binary\0data', other: 'kept' });

        sanitizeBinaryToolResults(request);

        expect(responseOf(request)).toEqual({ [key]: EXPECTED_REPLACEMENT, other: 'kept' });
      }
    );

    it('should replace NUL strings at any depth', () => {
      const request = createGenerateContentRequest({
        result: { lines: ['ok', 'bin\0ary'], output: 'binary\0data' },
      });

      sanitizeBinaryToolResults(request);

      expect(warnSpy.mock.calls).toEqual([
        [
          '[sanitizeBinaryToolResults] replaced binary tool result text',
          { requestKind: 'generate_content', replacedTextCount: 2 },
        ],
      ]);
      expect(responseOf(request)).toEqual({
        result: { lines: ['ok', EXPECTED_REPLACEMENT], output: EXPECTED_REPLACEMENT },
      });
    });

    it('should keep clean read results and results of other functions', () => {
      const clean = createGenerateContentRequest({ output: 'clean output' });
      const other = createGenerateContentRequest({ output: 'binary\0data' }, 'execute_command');

      sanitizeBinaryToolResults(clean);
      sanitizeBinaryToolResults(other);

      expect(responseOf(clean)).toEqual({ output: 'clean output' });
      expect(responseOf(other)).toEqual({ output: 'binary\0data' });
    });

    it('should tolerate requests without contents, parts or a response', () => {
      const request: GatewayRequest = {
        kind: 'generate_content',
        body: {
          model: 'm',
          contents: [{ role: 'user' }, { parts: [{ functionResponse: { name: 'read' } }] }],
        },
      };

      expect(() => sanitizeBinaryToolResults(request)).not.toThrow();
      expect(() =>
        sanitizeBinaryToolResults({ kind: 'generate_content', body: { model: 'm' } })
      ).not.toThrow();
    });
  });

  describe('messages format (Anthropic)', () => {
    it('should replace tool_result string content containing NUL characters', () => {
      const request: GatewayRequest = {
        kind: 'messages',
        body: {
          model: 'test-model',
          max_tokens: 1024,
          messages: [
            {
              role: 'assistant',
              content: [{ type: 'tool_use', id: 'tu_1', name: 'read', input: {} }],
            },
            {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: 'tu_1',
                  content: 'binary\0data',
                },
              ],
            },
          ],
        } as GatewayMessagesRequest,
      };

      sanitizeBinaryToolResults(request);

      if (request.kind === 'messages') {
        const msg = request.body.messages[1];
        if (msg.role === 'user' && Array.isArray(msg.content)) {
          const block = msg.content[0];
          if (typeof block === 'object' && block.type === 'tool_result') {
            expect(block.content).toEqual(EXPECTED_REPLACEMENT);
          }
        }
      }
    });

    it('should replace tool_result array content text parts containing NUL characters', () => {
      const request: GatewayRequest = {
        kind: 'messages',
        body: {
          model: 'test-model',
          max_tokens: 1024,
          messages: [
            {
              role: 'assistant',
              content: [{ type: 'tool_use', id: 'tu_1', name: 'read', input: {} }],
            },
            {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: 'tu_1',
                  content: [
                    { type: 'text', text: 'clean' },
                    { type: 'text', text: 'has\0nul' },
                  ],
                },
              ],
            },
          ],
        } as GatewayMessagesRequest,
      };

      sanitizeBinaryToolResults(request);

      expect(warnSpy.mock.calls).toEqual([
        [
          '[sanitizeBinaryToolResults] replaced binary tool result text',
          { requestKind: 'messages', replacedTextCount: 1 },
        ],
      ]);
      if (request.kind === 'messages') {
        const msg = request.body.messages[1];
        if (msg.role === 'user' && Array.isArray(msg.content)) {
          const block = msg.content[0];
          if (
            typeof block === 'object' &&
            block.type === 'tool_result' &&
            Array.isArray(block.content)
          ) {
            expect(block.content[0]).toEqual({ type: 'text', text: 'clean' });
            expect(block.content[1]).toEqual({ type: 'text', text: EXPECTED_REPLACEMENT });
          }
        }
      }
    });

    it('should not modify tool_result without NUL characters', () => {
      const request: GatewayRequest = {
        kind: 'messages',
        body: {
          model: 'test-model',
          max_tokens: 1024,
          messages: [
            {
              role: 'assistant',
              content: [{ type: 'tool_use', id: 'tu_1', name: 'read', input: {} }],
            },
            {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: 'tu_1',
                  content: 'normal result',
                },
              ],
            },
          ],
        } as GatewayMessagesRequest,
      };

      sanitizeBinaryToolResults(request);

      if (request.kind === 'messages') {
        const msg = request.body.messages[1];
        if (msg.role === 'user' && Array.isArray(msg.content)) {
          const block = msg.content[0];
          if (typeof block === 'object' && block.type === 'tool_result') {
            expect(block.content).toBe('normal result');
          }
        }
      }
    });

    it('should not sanitize NUL content from non-read tool_result', () => {
      const request: GatewayRequest = {
        kind: 'messages',
        body: {
          model: 'test-model',
          max_tokens: 1024,
          messages: [
            {
              role: 'assistant',
              content: [{ type: 'tool_use', id: 'tu_1', name: 'execute_command', input: {} }],
            },
            {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: 'tu_1',
                  content: 'binary\0data',
                },
              ],
            },
          ],
        } as GatewayMessagesRequest,
      };

      sanitizeBinaryToolResults(request);

      if (request.kind === 'messages') {
        const msg = request.body.messages[1];
        if (msg.role === 'user' && Array.isArray(msg.content)) {
          const block = msg.content[0];
          if (typeof block === 'object' && block.type === 'tool_result') {
            expect(block.content).toBe('binary\0data');
          }
        }
      }
    });
  });

  describe('repairMessagesTools (Anthropic messages format)', () => {
    it('should remove duplicate tool_use blocks within an assistant message', () => {
      const request: GatewayRequest = {
        kind: 'messages',
        body: {
          model: 'test-model',
          max_tokens: 1024,
          messages: [
            {
              role: 'user',
              content: 'Hello',
            },
            {
              role: 'assistant',
              content: [
                { type: 'text', text: 'Let me help' },
                { type: 'tool_use', id: 'tu_1', name: 'read', input: { path: 'a' } },
                { type: 'tool_use', id: 'tu_2', name: 'read', input: { path: 'b' } },
                { type: 'text', text: 'another call' },
                { type: 'tool_use', id: 'tu_1', name: 'read', input: { path: 'a' } },
              ],
            },
            {
              role: 'user',
              content: [
                { type: 'tool_result', tool_use_id: 'tu_1', content: 'result a' },
                { type: 'tool_result', tool_use_id: 'tu_2', content: 'result b' },
              ],
            },
          ],
        } as GatewayMessagesRequest,
      };

      repairMessagesTools(request.body);

      if (request.kind !== 'messages') throw new Error('expected messages');
      const assist = request.body.messages[1];
      if (assist.role !== 'assistant') throw new Error('expected assistant');
      expect(assist.content).toEqual([
        { type: 'text', text: 'Let me help' },
        { type: 'tool_use', id: 'tu_1', name: 'read', input: { path: 'a' } },
        { type: 'tool_use', id: 'tu_2', name: 'read', input: { path: 'b' } },
        { type: 'text', text: 'another call' },
      ]);
    });

    it('should remove tool_results without a matching tool_use block', () => {
      const request: GatewayRequest = {
        kind: 'messages',
        body: {
          model: 'test-model',
          max_tokens: 1024,
          messages: [
            {
              role: 'assistant',
              content: [{ type: 'tool_use', id: 'tu_1', name: 'read', input: {} }],
            },
            {
              role: 'user',
              content: [
                { type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' },
                { type: 'tool_result', tool_use_id: 'orphan', content: 'orphan' },
              ],
            },
          ],
        } as GatewayMessagesRequest,
      };

      repairMessagesTools(request.body);

      if (request.kind !== 'messages') throw new Error('expected messages');
      const user = request.body.messages[1];
      if (user.role !== 'user') throw new Error('expected user');
      expect(user.content).toEqual([{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }]);
    });

    it('should insert missing tool results before existing results and user content', () => {
      const request = {
        model: 'test-model',
        max_tokens: 1024,
        messages: [
          {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'tu_1', name: 'read', input: {} },
              { type: 'tool_use', id: 'tu_2', name: 'write', input: {} },
            ],
          },
          {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'tu_1', content: 'read result' },
              { type: 'text', text: 'Continue' },
            ],
          },
        ],
      } as GatewayMessagesRequest;

      repairMessagesTools(request);

      expect(warnSpy.mock.calls).toEqual([
        [
          '[repairMessagesTools] repaired tool history',
          {
            removedDuplicateToolUseCount: 0,
            insertedToolResultCount: 1,
            removedToolResultCount: 0,
            relocatedToolResultCount: 0,
            removedEmptyUserMessageCount: 0,
          },
        ],
      ]);
      expect(request.messages[1]).toEqual({
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tu_2',
            content: 'Tool execution was interrupted before completion.',
          },
          { type: 'tool_result', tool_use_id: 'tu_1', content: 'read result' },
          { type: 'text', text: 'Continue' },
        ],
      });
    });

    it('should keep only the first matching tool result', () => {
      const request = {
        model: 'test-model',
        max_tokens: 1024,
        messages: [
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tu_1', name: 'read', input: {} }],
          },
          {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'tu_1', content: 'first' },
              { type: 'tool_result', tool_use_id: 'tu_1', content: 'duplicate' },
            ],
          },
        ],
      } as GatewayMessagesRequest;

      repairMessagesTools(request);

      expect(request.messages[1]).toEqual({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'first' }],
      });
    });

    it('should scope results to their assistant turn when tool ids are reused', () => {
      const request = {
        model: 'test-model',
        max_tokens: 1024,
        messages: [
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tu_1', name: 'read', input: {} }],
          },
          { role: 'user', content: 'Continue' },
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tu_1', name: 'write', input: {} }],
          },
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'write result' }],
          },
        ],
      } as GatewayMessagesRequest;

      repairMessagesTools(request);

      expect(request.messages).toEqual([
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu_1', name: 'read', input: {} }],
        },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu_1',
              content: 'Tool execution was interrupted before completion.',
            },
            { type: 'text', text: 'Continue' },
          ],
        },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu_1', name: 'write', input: {} }],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'write result' }],
        },
      ]);
    });

    it('should insert a user message when the final tool use has no result', () => {
      const request = {
        model: 'test-model',
        max_tokens: 1024,
        messages: [
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tu_1', name: 'read', input: {} }],
          },
        ],
      } as GatewayMessagesRequest;

      repairMessagesTools(request);

      expect(request.messages[1]).toEqual({
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tu_1',
            content: 'Tool execution was interrupted before completion.',
          },
        ],
      });
    });

    it('logs only at debug for relocations and empty messages when all calls and results match', () => {
      const request: GatewayMessagesRequest = {
        model: 'test-model',
        max_tokens: 1024,
        messages: [
          {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'tu_1', name: 'read', input: {} },
              { type: 'tool_use', id: 'tu_2', name: 'read', input: {} },
              { type: 'tool_use', id: 'tu_3', name: 'read', input: {} },
            ],
          },
          {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'tu_1', content: 'first' },
              { type: 'text', text: 'Continue' },
              { type: 'tool_result', tool_use_id: 'tu_2', content: 'second' },
            ],
          },
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'tu_3', content: 'third' }],
          },
          { role: 'user', content: [] },
        ],
      };

      repairMessagesTools(request);

      expect(debugSpy.mock.calls).toEqual([
        [
          '[repairMessagesTools] repaired tool history',
          {
            removedDuplicateToolUseCount: 0,
            insertedToolResultCount: 0,
            removedToolResultCount: 0,
            relocatedToolResultCount: 2,
            removedEmptyUserMessageCount: 2,
          },
        ],
      ]);
      expect(request.messages).toHaveLength(2);
      expect(request.messages[1]).toEqual({
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_1', content: 'first' },
          { type: 'tool_result', tool_use_id: 'tu_2', content: 'second' },
          { type: 'tool_result', tool_use_id: 'tu_3', content: 'third' },
          { type: 'text', text: 'Continue' },
        ],
      });
      repairMessagesTools(request);

      expect(debugSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('should preserve valid history without logging a repair', () => {
      const request: GatewayRequest = {
        kind: 'messages',
        body: {
          model: 'test-model',
          max_tokens: 1024,
          messages: [
            {
              role: 'assistant',
              content: [
                { type: 'text', text: 'hi' },
                { type: 'tool_use', id: 'tu_1', name: 'read', input: {} },
              ],
            },
            {
              role: 'user',
              content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }],
            },
          ],
        } as GatewayMessagesRequest,
      };
      const original = structuredClone(request.body);

      repairMessagesTools(request.body);

      expect(debugSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
      expect(request.body).toEqual(original);
    });

    it('should handle string content assistant messages (no content array)', () => {
      const request: GatewayRequest = {
        kind: 'messages',
        body: {
          model: 'test-model',
          max_tokens: 1024,
          messages: [{ role: 'assistant', content: 'just text' }],
        } as GatewayMessagesRequest,
      };

      expect(() => repairMessagesTools(request.body)).not.toThrow();
    });
  });
});

describe('normalizeToolCallIds for generate_content', () => {
  it('rewrites the ids of function calls and responses the filter selects', () => {
    const request: GatewayRequest = {
      kind: 'generate_content',
      body: {
        model: 'm',
        contents: [
          {
            role: 'model',
            parts: [
              { text: 'hi' },
              { functionCall: { id: 'call|1', name: 'f' } },
              { functionCall: { name: 'g' } },
              { functionCall: { id: 'ok_2', name: 'h' } },
            ],
          },
          {
            role: 'user',
            parts: [{ functionResponse: { id: 'call|1', name: 'f', response: {} } }],
          },
          { role: 'user' },
        ],
      },
    };

    normalizeToolCallIds(request, id => id.includes('|'));

    const [model, user] = request.body.contents ?? [];
    const normalized = model.parts?.[1].functionCall?.id;
    expect(normalized).toMatch(/^[0-9a-f]{64}$/);
    expect(model.parts?.[2].functionCall).toEqual({ name: 'g' });
    expect(model.parts?.[3].functionCall?.id).toBe('ok_2');
    expect(user.parts?.[0].functionResponse?.id).toBe(normalized);
  });
});

describe('malformed client payload guards', () => {
  it('skips non-object and primitive Responses input items during normalization', () => {
    const request: GatewayRequest = {
      kind: 'responses',
      body: {
        model: 'm',
        input: [null, 'primitive', 42, { call_id: 'call|1', type: 'function_call_output' }],
      } as unknown as GatewayResponsesRequest,
    };

    normalizeToolCallIds(request, id => id.includes('|'));

    expect((request.body.input as unknown[])[3]).toMatchObject({
      call_id: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  it('ignores non-array tool_calls and non-array tool content', () => {
    const request = createRequest({
      messages: [
        { role: 'assistant', content: null, tool_calls: 'not-an-array' },
        { role: 'tool', tool_call_id: 'call|1', content: { not: 'array' } },
      ],
    } as unknown as Partial<OpenRouterChatCompletionRequest>);

    expect(() =>
      normalizeToolCallIds({ kind: 'chat_completions', body: request }, () => true)
    ).not.toThrow();
    expect(() => repairChatCompletionsTools(request)).not.toThrow();
    expect(() =>
      sanitizeBinaryToolResults({ kind: 'chat_completions', body: request })
    ).not.toThrow();
    expect(request.messages).toHaveLength(1);
  });

  it('skips non-object tool_calls entries during normalization, repair, and sanitization', () => {
    const request = createRequest({
      messages: [
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            null,
            'primitive',
            42,
            { id: 'call|1', type: 'function', function: { name: 'read', arguments: '{}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'call|1', content: 'bad\0data' },
      ],
    } as unknown as Partial<OpenRouterChatCompletionRequest>);

    expect(() =>
      normalizeToolCallIds({ kind: 'chat_completions', body: request }, id => id.includes('|'))
    ).not.toThrow();
    expect(() => repairChatCompletionsTools(request)).not.toThrow();
    expect(() =>
      sanitizeBinaryToolResults({ kind: 'chat_completions', body: request })
    ).not.toThrow();

    const assistant = request.messages[0] as unknown as {
      tool_calls: Array<{ id: string }>;
    };
    expect(assistant.tool_calls[3]?.id).toMatch(/^[0-9a-f]{64}$/);
    expect(request.messages[1]).toMatchObject({
      role: 'tool',
      tool_call_id: expect.stringMatching(/^[0-9a-f]{64}$/),
      content: expect.stringContaining('binary'),
    });
  });

  it('skips malformed tool messages and tool definitions without throwing', () => {
    const request = createRequest({
      tools: [
        null,
        'not-a-tool',
        { type: 'function' },
        { type: 'function', function: null },
        { type: 'function', function: { name: 'valid', strict: true } },
      ],
      messages: [
        { role: 'assistant', content: 'hi', tool_calls: [{ id: 'call_1' }] },
        { role: 'tool', tool_call_id: 'call_1', content: 123 },
      ],
    } as unknown as Partial<OpenRouterChatCompletionRequest>);

    expect(() => dropToolStrictProperties(request)).not.toThrow();
    expect(() => repairChatCompletionsTools(request)).not.toThrow();
    expect(() =>
      sanitizeBinaryToolResults({ kind: 'chat_completions', body: request })
    ).not.toThrow();
    expect((request.tools as unknown[])[4]).toEqual({
      type: 'function',
      function: { name: 'valid' },
    });
  });

  it('skips malformed Responses input items during binary tool result sanitization', () => {
    const request: GatewayRequest = {
      kind: 'responses',
      body: {
        model: 'm',
        input: [
          null,
          'primitive',
          { type: 'function_call', call_id: 'call_1', name: 'read' },
          { type: 'function_call_output', call_id: 'call_1', output: 'bad\0data' },
        ],
      } as unknown as GatewayResponsesRequest,
    };

    expect(() => sanitizeBinaryToolResults(request)).not.toThrow();
  });

  it('skips malformed Messages content blocks during normalization and sanitization', () => {
    const request: GatewayRequest = {
      kind: 'messages',
      body: {
        model: 'm',
        max_tokens: 1,
        messages: [
          {
            role: 'assistant',
            content: [null, 'primitive', { type: 'tool_use', id: 'call|1', name: 'read' }],
          },
          {
            role: 'user',
            content: [null, { type: 'tool_result', tool_use_id: 'call|1', content: 'bad\0data' }],
          },
        ],
      } as unknown as GatewayMessagesRequest,
    };

    expect(() => normalizeToolCallIds(request, id => id.includes('|'))).not.toThrow();
    expect(() => sanitizeBinaryToolResults(request)).not.toThrow();
  });
});
