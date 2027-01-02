/* eslint-disable max-lines, no-promise-executor-return, promise/avoid-new, promise/always-return, promise/prefer-await-to-then, jest/no-conditional-in-test, unicorn/consistent-function-scoping -- Stream fixtures need raw promises and conditional fakes. */
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  fetchKiloGatewayChatCompletionStream,
  KiloGatewayHttpError,
  KiloGatewayStreamStalledError,
  parseKiloGatewayChatCompletionStream,
} from './kilo-api-client';
import type { KiloGatewayToolDefinition, KiloGatewayToolName } from './kilo-api-client';
import type { FetchLike } from './kilo-api-url';
import { buildWebMcpToolDefinitions } from './web-mcp-tools';

const jsonRequestBodySchema = z.record(z.string(), z.unknown());

const gatewayTool = (name: KiloGatewayToolName): KiloGatewayToolDefinition => ({
  function: {
    description: 'A gateway tool',
    name,
    parameters: { type: 'object' },
  },
  type: 'function',
});

const searchPageTools = buildWebMcpToolDefinitions({
  documentId: 'doc-1',
  tabId: 1,
  tabOrigin: 'https://example.com',
  tools: [
    {
      description: 'Search the page',
      inputSchema: { type: 'object' },
      name: 'search_page',
      origin: 'https://example.com',
      title: 'Search the page',
    },
  ],
}).tools;

const parseJsonRequestBody = (body: BodyInit | null | undefined): unknown => {
  if (typeof body !== 'string') {
    throw new TypeError('Expected JSON string request body.');
  }

  return jsonRequestBodySchema.parse(JSON.parse(body));
};

const streamResponse = (chunks: string[]): Response => {
  const encoder = new TextEncoder();

  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(chunk));
        }

        controller.close();
      },
    }),
    {
      headers: { 'Content-Type': 'text/event-stream' },
      status: 200,
    }
  );
};

describe('kilo gateway chat stream client', () => {
  it('streams chat completion content and browser tool call deltas', async () => {
    const seen: { body: unknown; headers: Headers }[] = [];
    const contentDeltas: string[] = [];
    const fetch: FetchLike = (_input, init) => {
      seen.push({
        body: parseJsonRequestBody(init?.body),
        headers: new Headers(init?.headers),
      });

      return streamResponse([
        'data: {"choices":[{"delta":{"content":"I will "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"inspect."}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_eval_1","type":"function","function":{"name":"kilo_browser_evaluate","arguments":"{\\"function\\":\\"() => document."}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"title\\"}"}}]}}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    };

    await expect(
      fetchKiloGatewayChatCompletionStream({
        apiBaseUrl: 'https://app.kilo.ai',
        fetch,
        messages: [{ content: 'Inspect this page', role: 'user' }],
        model: 'anthropic/claude-sonnet-4',
        onContentDelta: delta => {
          contentDeltas.push(delta);
        },
        organizationId: 'org-1',
        token: 'token-1',
        tools: [
          {
            function: {
              description: 'Run JavaScript',
              name: 'kilo_browser_evaluate',
              parameters: { additionalProperties: false, type: 'object' },
            },
            type: 'function',
          },
        ],
      })
    ).resolves.toStrictEqual({
      content: 'I will inspect.',
      toolCalls: [
        {
          arguments: { function: '() => document.title' },
          id: 'call_eval_1',
          name: 'kilo_browser_evaluate',
        },
      ],
    });
    expect(contentDeltas).toStrictEqual(['I will ', 'inspect.']);
    expect(seen[0]?.headers.get('accept')).toBe('text/event-stream');
    expect(seen[0]?.headers.get('x-kilocode-organizationid')).toBe('org-1');
    expect(seen[0]?.body).toMatchObject({ stream: true });
  });

  it('streams browser tool call deltas', async () => {
    const fetch: FetchLike = () =>
      streamResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_snapshot_1","type":"function","function":{"name":"kilo_browser_snapshot","arguments":"{}"}}]}}]}\n\n',
        'data: [DONE]\n\n',
      ]);

    await expect(
      fetchKiloGatewayChatCompletionStream({
        apiBaseUrl: 'https://app.kilo.ai',
        fetch,
        messages: [{ content: 'Read this page', role: 'user' }],
        model: 'anthropic/claude-sonnet-4',
        onContentDelta: () => {},
        token: 'token-1',
        tools: [gatewayTool('kilo_browser_snapshot')],
      })
    ).resolves.toStrictEqual({
      toolCalls: [
        {
          arguments: {},
          id: 'call_snapshot_1',
          name: 'kilo_browser_snapshot',
        },
      ],
    });
  });

  it('streams remote MCP tool call deltas', async () => {
    const fetch: FetchLike = () =>
      streamResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_mcp_1","type":"function","function":{"name":"mcp_fixture-mcp_get_weather","arguments":"{\\"city\\":\\"Skopje\\"}"}}]}}]}\n\n',
        'data: [DONE]\n\n',
      ]);

    await expect(
      fetchKiloGatewayChatCompletionStream({
        apiBaseUrl: 'https://app.kilo.ai',
        fetch,
        messages: [{ content: 'What is the weather?', role: 'user' }],
        model: 'anthropic/claude-sonnet-4',
        onContentDelta: () => {},
        token: 'token-1',
        tools: [gatewayTool('mcp_fixture-mcp_get_weather')],
      })
    ).resolves.toStrictEqual({
      toolCalls: [
        {
          arguments: { city: 'Skopje' },
          id: 'call_mcp_1',
          name: 'mcp_fixture-mcp_get_weather',
        },
      ],
    });
  });

  it('accepts an offered page tool name from the stream', async () => {
    const fetch: FetchLike = () =>
      streamResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_page_1","type":"function","function":{"name":"search_page","arguments":"{\\"query\\":\\"weather\\"}"}}]}}]}\n\n',
        'data: [DONE]\n\n',
      ]);

    await expect(
      fetchKiloGatewayChatCompletionStream({
        apiBaseUrl: 'https://app.kilo.ai',
        fetch,
        messages: [{ content: 'Search this page', role: 'user' }],
        model: 'anthropic/claude-sonnet-4',
        onContentDelta: () => {},
        token: 'token-1',
        tools: searchPageTools,
      })
    ).resolves.toStrictEqual({
      toolCalls: [
        {
          arguments: { query: 'weather' },
          id: 'call_page_1',
          name: 'search_page',
        },
      ],
    });
  });

  it('rejects an unoffered tool name from the stream', async () => {
    const fetch: FetchLike = () =>
      streamResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_bad_1","type":"function","function":{"name":"delete_everything","arguments":"{}"}}]}}]}\n\n',
        'data: [DONE]\n\n',
      ]);

    await expect(
      fetchKiloGatewayChatCompletionStream({
        apiBaseUrl: 'https://app.kilo.ai',
        fetch,
        messages: [{ content: 'Do something', role: 'user' }],
        model: 'anthropic/claude-sonnet-4',
        onContentDelta: () => {},
        token: 'token-1',
        tools: searchPageTools,
      })
    ).rejects.toThrow('Gateway stream tool call did not include a supported tool name.');
  });

  it('accepts an unoffered kilo_browser_ call so the runner can answer it with a refusal', async () => {
    const fetch: FetchLike = () =>
      streamResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_click_1","type":"function","function":{"name":"kilo_browser_click","arguments":"{\\"target\\":\\"#go\\"}"}}]}}]}\n\n',
        'data: [DONE]\n\n',
      ]);

    await expect(
      fetchKiloGatewayChatCompletionStream({
        apiBaseUrl: 'https://app.kilo.ai',
        fetch,
        messages: [{ content: 'Click it', role: 'user' }],
        model: 'anthropic/claude-sonnet-4',
        onContentDelta: () => {},
        token: 'token-1',
        tools: [gatewayTool('kilo_browser_snapshot')],
      })
    ).resolves.toStrictEqual({
      toolCalls: [
        {
          arguments: { target: '#go' },
          id: 'call_click_1',
          name: 'kilo_browser_click',
        },
      ],
    });
  });

  it('concatenates a fragmented offered page name across tool call deltas', async () => {
    const fetch: FetchLike = () =>
      streamResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_page_1","type":"function","function":{"name":"search","arguments":"{\\"query\\":\\"weather\\"}"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"_page"}}]}}]}\n\n',
        'data: [DONE]\n\n',
      ]);

    await expect(
      fetchKiloGatewayChatCompletionStream({
        apiBaseUrl: 'https://app.kilo.ai',
        fetch,
        messages: [{ content: 'Search this page', role: 'user' }],
        model: 'anthropic/claude-sonnet-4',
        onContentDelta: () => {},
        token: 'token-1',
        tools: searchPageTools,
      })
    ).resolves.toStrictEqual({
      toolCalls: [
        {
          arguments: { query: 'weather' },
          id: 'call_page_1',
          name: 'search_page',
        },
      ],
    });
  });

  it('streams browser screenshot tool call deltas', async () => {
    const fetch: FetchLike = () =>
      streamResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_screenshot_1","type":"function","function":{"name":"kilo_browser_take_screenshot","arguments":"{}"}}]}}]}\n\n',
        'data: [DONE]\n\n',
      ]);

    await expect(
      fetchKiloGatewayChatCompletionStream({
        apiBaseUrl: 'https://app.kilo.ai',
        fetch,
        messages: [{ content: 'Look at this page', role: 'user' }],
        model: 'kilo-auto/frontier',
        onContentDelta: () => {},
        token: 'token-1',
        tools: [gatewayTool('kilo_browser_take_screenshot')],
      })
    ).resolves.toStrictEqual({
      toolCalls: [
        {
          arguments: {},
          id: 'call_screenshot_1',
          name: 'kilo_browser_take_screenshot',
        },
      ],
    });
  });

  it('streams tool call deltas when the gateway sends null content', async () => {
    const contentDeltas: string[] = [];
    const reasoningDeltas: string[] = [];
    const fetch: FetchLike = () =>
      streamResponse([
        'data: {"choices":[{"delta":{"content":"","reasoning":"Thinking"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"Calling the tool."}}]}\n\n',
        'data: {"choices":[{"delta":{"content":null,"reasoning":null,"tool_calls":[{"index":0,"id":"call_snapshot_1","type":"function","function":{"name":"kilo_browser_snapshot","arguments":""}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"content":null,"tool_calls":[{"index":0,"function":{"arguments":"{}"}}]}}]}\n\n',
        'data: [DONE]\n\n',
      ]);

    await expect(
      fetchKiloGatewayChatCompletionStream({
        apiBaseUrl: 'https://app.kilo.ai',
        fetch,
        messages: [{ content: 'Read this page', role: 'user' }],
        model: 'kilo-auto/frontier',
        onContentDelta: delta => {
          contentDeltas.push(delta);
        },
        onReasoningDelta: delta => {
          reasoningDeltas.push(delta);
        },
        token: 'token-1',
        tools: [gatewayTool('kilo_browser_snapshot')],
      })
    ).resolves.toStrictEqual({
      content: 'Calling the tool.',
      reasoning: 'Thinking',
      toolCalls: [
        {
          arguments: {},
          id: 'call_snapshot_1',
          name: 'kilo_browser_snapshot',
        },
      ],
    });
    expect(contentDeltas).toStrictEqual(['Calling the tool.']);
    expect(reasoningDeltas).toStrictEqual(['Thinking']);
  });

  it('treats a single empty-arguments tool call delta as an empty object', async () => {
    const fetch: FetchLike = () =>
      streamResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_snapshot_1","type":"function","function":{"name":"kilo_browser_snapshot","arguments":""}}]}}]}\n\n',
        'data: [DONE]\n\n',
      ]);

    await expect(
      fetchKiloGatewayChatCompletionStream({
        apiBaseUrl: 'https://app.kilo.ai',
        fetch,
        messages: [{ content: 'Read this page', role: 'user' }],
        model: 'kilo-auto/frontier',
        onContentDelta: () => {},
        token: 'token-1',
        tools: [gatewayTool('kilo_browser_snapshot')],
      })
    ).resolves.toStrictEqual({
      toolCalls: [
        {
          arguments: {},
          id: 'call_snapshot_1',
          name: 'kilo_browser_snapshot',
        },
      ],
    });
  });

  it('treats tool call deltas that omit arguments as an empty object', async () => {
    const fetch: FetchLike = () =>
      streamResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_snapshot_1","type":"function","function":{"name":"kilo_browser_snapshot"}}]}}]}\n\n',
        'data: [DONE]\n\n',
      ]);

    await expect(
      fetchKiloGatewayChatCompletionStream({
        apiBaseUrl: 'https://app.kilo.ai',
        fetch,
        messages: [{ content: 'Read this page', role: 'user' }],
        model: 'kilo-auto/frontier',
        onContentDelta: () => {},
        token: 'token-1',
        tools: [gatewayTool('kilo_browser_snapshot')],
      })
    ).resolves.toStrictEqual({
      toolCalls: [
        {
          arguments: {},
          id: 'call_snapshot_1',
          name: 'kilo_browser_snapshot',
        },
      ],
    });
  });

  it('rejects non-empty invalid tool call arguments from the gateway stream', async () => {
    const fetch: FetchLike = () =>
      streamResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_snapshot_1","type":"function","function":{"name":"kilo_browser_snapshot","arguments":"not-json"}}]}}]}\n\n',
        'data: [DONE]\n\n',
      ]);

    await expect(
      fetchKiloGatewayChatCompletionStream({
        apiBaseUrl: 'https://app.kilo.ai',
        fetch,
        messages: [{ content: 'Read this page', role: 'user' }],
        model: 'anthropic/claude-sonnet-4',
        onContentDelta: () => {},
        token: 'token-1',
        tools: [gatewayTool('kilo_browser_snapshot')],
      })
    ).rejects.toThrow('Gateway tool call arguments were not valid JSON.');
  });

  it('rejects non-object tool call arguments from the gateway stream', async () => {
    const fetch: FetchLike = () =>
      streamResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_snapshot_1","type":"function","function":{"name":"kilo_browser_snapshot","arguments":"[]"}}]}}]}\n\n',
        'data: [DONE]\n\n',
      ]);

    await expect(
      fetchKiloGatewayChatCompletionStream({
        apiBaseUrl: 'https://app.kilo.ai',
        fetch,
        messages: [{ content: 'Read this page', role: 'user' }],
        model: 'anthropic/claude-sonnet-4',
        onContentDelta: () => {},
        token: 'token-1',
        tools: [gatewayTool('kilo_browser_snapshot')],
      })
    ).rejects.toThrow('Gateway tool call arguments were not an object.');
  });

  it('ignores streamed chunks that fail payload validation', () => {
    const contentDeltas: string[] = [];
    const reasoningDeltas: string[] = [];
    const malformedPayloads = [
      '{"choices":{"delta":{"content":"leaked-content"}}}',
      '{"choices":[{"delta":{"content":"leaked-content"}},"bad"]}',
      '{"choices":[{"delta":{"content":"leaked-content"}},{"delta":"bad","finish_reason":"stop"}]}',
      '{"choices":[{"delta":{"content":42,"reasoning":"leaked-reasoning"}}]}',
      '{"choices":[{"delta":{"content":"leaked-content","reasoning":42}}]}',
      '{"choices":[{"delta":{"content":"leaked-content","reasoning_details":"bad"}}]}',
      '{"choices":[{"delta":{"content":"leaked-content","tool_calls":"bad"}}]}',
      '{"choices":[{"finish_reason":1,"delta":{"content":"leaked-content"}}]}',
      '{"usage":"bad","choices":[{"delta":{"content":"leaked-content"}}]}',
      '{"usage":{"prompt_tokens":"10"},"choices":[{"delta":{"content":"leaked-content"}}]}',
      '{"usage":{"cost":"free","prompt_tokens":10},"choices":[{"delta":{"content":"leaked-content"}}]}',
    ];
    const sse = [
      ...malformedPayloads.map(payload => `data: ${payload}\n\n`),
      'data: {"choices":[{"delta":{"content":"ok","reasoning_details":null}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"","reasoning":"ok-thought","reasoning_details":null}}]}\n\n',
      'data: [DONE]\n\n',
    ].join('');

    const completion = parseKiloGatewayChatCompletionStream(
      sse,
      new Set<KiloGatewayToolName>(),
      delta => {
        contentDeltas.push(delta);
      },
      delta => {
        reasoningDeltas.push(delta);
      }
    );

    expect(completion).toStrictEqual({
      content: 'ok',
      reasoning: 'ok-thought',
      toolCalls: [],
    });
    expect(contentDeltas).toStrictEqual(['ok']);
    expect(reasoningDeltas).toStrictEqual(['ok-thought']);
  });

  it.each([
    [
      'a missing index',
      '{"id":"call_1","function":{"name":"kilo_browser_snapshot","arguments":"{}"}}',
    ],
    [
      'a non-numeric index',
      '{"index":"0","id":"call_1","function":{"name":"kilo_browser_snapshot","arguments":"{}"}}',
    ],
    ['a non-string id', '{"index":0,"id":7,"function":{"name":"kilo_browser_snapshot"}}'],
    ['a non-object function', '{"index":0,"function":"bad"}'],
    ['a non-string function name', '{"index":0,"function":{"name":7}}'],
    ['non-string function arguments', '{"index":0,"function":{"arguments":7}}'],
  ])('rejects a tool call delta with %s', (_label, toolCall) => {
    const sse = `data: {"choices":[{"delta":{"tool_calls":[${toolCall}]}}]}\n\ndata: [DONE]\n\n`;

    expect(() =>
      parseKiloGatewayChatCompletionStream(sse, new Set<KiloGatewayToolName>(), () => {})
    ).toThrow(TypeError);
  });

  it('ignores empty content deltas before visible content', async () => {
    const contentDeltas: string[] = [];
    const fetch: FetchLike = () =>
      streamResponse([
        'data: {"choices":[{"delta":{"content":""}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"Visible answer."}}]}\n\n',
        'data: [DONE]\n\n',
      ]);

    await expect(
      fetchKiloGatewayChatCompletionStream({
        apiBaseUrl: 'https://app.kilo.ai',
        fetch,
        messages: [{ content: 'Inspect this page', role: 'user' }],
        model: 'anthropic/claude-sonnet-4',
        onContentDelta: delta => {
          contentDeltas.push(delta);
        },
        token: 'token-1',
        tools: [],
      })
    ).resolves.toStrictEqual({
      content: 'Visible answer.',
      toolCalls: [],
    });

    expect(contentDeltas).toStrictEqual(['Visible answer.']);
  });

  it('streams reasoning deltas separately from visible content', async () => {
    const contentDeltas: string[] = [];
    const reasoningDeltas: string[] = [];
    const fetch: FetchLike = () =>
      streamResponse([
        'data: {"choices":[{"delta":{"content":"","reasoning":"Think","reasoning_details":[{"type":"reasoning.text","text":"Think","format":"unknown","index":0}]}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"","reasoning":"ing"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"Visible answer."}}]}\n\n',
        'data: [DONE]\n\n',
      ]);

    await expect(
      fetchKiloGatewayChatCompletionStream({
        apiBaseUrl: 'https://app.kilo.ai',
        fetch,
        messages: [{ content: 'Think', role: 'user' }],
        model: 'anthropic/claude-sonnet-4',
        onContentDelta: delta => {
          contentDeltas.push(delta);
        },
        onReasoningDelta: delta => {
          reasoningDeltas.push(delta);
        },
        token: 'token-1',
        tools: [],
      })
    ).resolves.toStrictEqual({
      content: 'Visible answer.',
      reasoning: 'Thinking',
      reasoningDetails: [{ format: 'unknown', index: 0, text: 'Think', type: 'reasoning.text' }],
      toolCalls: [],
    });

    expect(contentDeltas).toStrictEqual(['Visible answer.']);
    expect(reasoningDeltas).toStrictEqual(['Think', 'ing']);
  });

  it('accumulates reasoning detail text across deltas and keeps the final signature', async () => {
    const fetch: FetchLike = () =>
      streamResponse([
        'data: {"choices":[{"delta":{"reasoning":"Th","reasoning_details":[{"type":"reasoning.text","text":"Th","index":0}]}}]}\n\n',
        'data: {"choices":[{"delta":{"reasoning":"ink","reasoning_details":[{"type":"reasoning.text","text":"ink","signature":"sig-1","index":0}]}}]}\n\n',
        'data: [DONE]\n\n',
      ]);

    const completion = await fetchKiloGatewayChatCompletionStream({
      apiBaseUrl: 'https://app.kilo.ai',
      fetch,
      messages: [{ content: 'Think', role: 'user' }],
      model: 'anthropic/claude-sonnet-4',
      onContentDelta: () => {},
      token: 'token-1',
      tools: [],
    });

    expect(completion.reasoningDetails).toStrictEqual([
      { index: 0, signature: 'sig-1', text: 'Think', type: 'reasoning.text' },
    ]);
  });

  it('parses CRLF-separated SSE records split across chunk boundaries', async () => {
    const contentDeltas: string[] = [];
    const fetch: FetchLike = () =>
      streamResponse([
        'data: {"choices":[{"delta":{"content":"Hel"}}]}\r\n\r',
        '\ndata: {"choices":[{"delta":{"content":"lo"}}]}\r\n\r\n',
        'data: [DONE]\r\n\r\n',
      ]);

    const completion = await fetchKiloGatewayChatCompletionStream({
      apiBaseUrl: 'https://app.kilo.ai',
      fetch,
      messages: [{ content: 'Hi', role: 'user' }],
      model: 'anthropic/claude-sonnet-4',
      onContentDelta: delta => contentDeltas.push(delta),
      token: 'token-1',
      tools: [],
    });

    expect(contentDeltas.join('')).toBe('Hello');
    expect(completion).toMatchObject({ content: 'Hello' });
  });

  it('parses multi-line data blocks and CR record separators split across chunks', async () => {
    const contentDeltas: string[] = [];
    const fetch: FetchLike = () =>
      streamResponse([
        'data: {"choices":',
        '\ndata: [{"delta":{"content":"multi"}}]}\r',
        '\rdata: [DONE]\r',
        '\r',
      ]);

    const completion = await fetchKiloGatewayChatCompletionStream({
      apiBaseUrl: 'https://app.kilo.ai',
      fetch,
      messages: [{ content: 'Hi', role: 'user' }],
      model: 'anthropic/claude-sonnet-4',
      onContentDelta: delta => contentDeltas.push(delta),
      token: 'token-1',
      tools: [],
    });

    expect(contentDeltas).toStrictEqual(['multi']);
    expect(completion).toMatchObject({ content: 'multi' });
  });

  it('keeps LF record separators intact when split across chunks', async () => {
    const contentDeltas: string[] = [];
    const fetch: FetchLike = () =>
      streamResponse([
        'data: {"choices":[{"delta":{"content":"one"}}]}\n',
        '\ndata: {"choices":[{"delta":{"content":"two"}}]}\n\n',
        'data: [DONE]\n\n',
      ]);

    const completion = await fetchKiloGatewayChatCompletionStream({
      apiBaseUrl: 'https://app.kilo.ai',
      fetch,
      messages: [],
      model: 'anthropic/claude-sonnet-4',
      onContentDelta: delta => contentDeltas.push(delta),
      token: 'token-1',
      tools: [],
    });

    expect(contentDeltas).toStrictEqual(['one', 'two']);
    expect(completion).toMatchObject({ content: 'onetwo' });
  });

  it('does not split the growing pending buffer once per chunk of a multi-chunk record', async () => {
    const content = 'x'.repeat(40_000);
    const record = `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
    const payload = `${record}data: [DONE]\n\n`;
    const chunks: string[] = [];
    for (let offset = 0; offset < payload.length; offset += 256) {
      chunks.push(payload.slice(offset, offset + 256));
    }
    const splitSpy = vi.spyOn(String.prototype, 'split');

    try {
      const completion = await fetchKiloGatewayChatCompletionStream({
        apiBaseUrl: 'https://app.kilo.ai',
        fetch: () => streamResponse(chunks),
        messages: [],
        model: 'anthropic/claude-sonnet-4',
        onContentDelta: () => {},
        token: 'token-1',
        tools: [],
      });

      const largeRegexSplits = splitSpy.mock.calls.filter((call, index) => {
        const receiver: unknown = splitSpy.mock.contexts[index];
        return typeof receiver === 'string' && receiver.length > 2000 && call[0] instanceof RegExp;
      }).length;

      expect(completion).toMatchObject({ content });
      expect(largeRegexSplits).toBe(0);
    } finally {
      splitSpy.mockRestore();
    }
  });

  it('sends selected thinking effort as gateway reasoning', async () => {
    let seenBody: unknown = null;
    const fetch: FetchLike = (_input, init) => {
      seenBody = parseJsonRequestBody(init?.body);

      return streamResponse(['data: [DONE]\n\n']);
    };

    await fetchKiloGatewayChatCompletionStream({
      apiBaseUrl: 'https://app.kilo.ai',
      fetch,
      messages: [{ content: 'Think hard', role: 'user' }],
      model: 'anthropic/claude-sonnet-4',
      onContentDelta: () => {},
      thinkingEffort: 'high',
      token: 'token-1',
      tools: [],
    });

    expect(seenBody).toMatchObject({
      reasoning: { effort: 'high', enabled: true },
    });
  });

  it('disables gateway reasoning for none thinking effort', async () => {
    let seenBody: unknown = null;
    const fetch: FetchLike = (_input, init) => {
      seenBody = parseJsonRequestBody(init?.body);

      return streamResponse(['data: [DONE]\n\n']);
    };

    await fetchKiloGatewayChatCompletionStream({
      apiBaseUrl: 'https://app.kilo.ai',
      fetch,
      messages: [{ content: 'Be fast', role: 'user' }],
      model: 'anthropic/claude-sonnet-4',
      onContentDelta: () => {},
      thinkingEffort: 'none',
      token: 'token-1',
      tools: [],
    });

    expect(seenBody).toMatchObject({
      reasoning: { effort: 'none', enabled: false },
    });
  });

  it('maps instant thinking effort to disabled gateway reasoning', async () => {
    let seenBody: unknown = null;
    const fetch: FetchLike = (_input, init) => {
      seenBody = parseJsonRequestBody(init?.body);

      return streamResponse(['data: [DONE]\n\n']);
    };

    await fetchKiloGatewayChatCompletionStream({
      apiBaseUrl: 'https://app.kilo.ai',
      fetch,
      messages: [{ content: 'Be instant', role: 'user' }],
      model: 'anthropic/claude-sonnet-4',
      onContentDelta: () => {},
      thinkingEffort: 'instant',
      token: 'token-1',
      tools: [],
    });

    expect(seenBody).toMatchObject({
      reasoning: { effort: 'none', enabled: false },
    });
  });

  it('sends xhigh thinking effort as gateway reasoning', async () => {
    let seenBody: unknown = null;
    const fetch: FetchLike = (_input, init) => {
      seenBody = parseJsonRequestBody(init?.body);

      return streamResponse(['data: [DONE]\n\n']);
    };

    await fetchKiloGatewayChatCompletionStream({
      apiBaseUrl: 'https://app.kilo.ai',
      fetch,
      messages: [{ content: 'Think harder', role: 'user' }],
      model: 'anthropic/claude-opus-4',
      onContentDelta: () => {},
      thinkingEffort: 'xhigh',
      token: 'token-1',
      tools: [],
    });

    expect(seenBody).toMatchObject({ reasoning: { effort: 'xhigh', enabled: true } });
    expect(seenBody).not.toHaveProperty('verbosity');
  });

  it('maps max thinking effort to xhigh reasoning with max verbosity', async () => {
    let seenBody: unknown = null;
    const fetch: FetchLike = (_input, init) => {
      seenBody = parseJsonRequestBody(init?.body);

      return streamResponse(['data: [DONE]\n\n']);
    };

    await fetchKiloGatewayChatCompletionStream({
      apiBaseUrl: 'https://app.kilo.ai',
      fetch,
      messages: [{ content: 'Think hardest', role: 'user' }],
      model: 'anthropic/claude-opus-4',
      onContentDelta: () => {},
      thinkingEffort: 'max',
      token: 'token-1',
      tools: [],
    });

    expect(seenBody).toMatchObject({
      reasoning: { effort: 'xhigh', enabled: true },
      verbosity: 'max',
    });
  });

  it('omits reasoning for unrecognized thinking effort variants', async () => {
    let seenBody: unknown = null;
    const fetch: FetchLike = (_input, init) => {
      seenBody = parseJsonRequestBody(init?.body);

      return streamResponse(['data: [DONE]\n\n']);
    };

    await fetchKiloGatewayChatCompletionStream({
      apiBaseUrl: 'https://app.kilo.ai',
      fetch,
      messages: [{ content: 'Think weird', role: 'user' }],
      model: 'anthropic/claude-sonnet-4',
      onContentDelta: () => {},
      thinkingEffort: 'bogus',
      token: 'token-1',
      tools: [],
    });

    expect(seenBody).not.toHaveProperty('reasoning');
  });

  it('extracts usage from the trailing usage chunk', () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":1200,"completion_tokens":34,"total_tokens":1234}}\n\n',
      'data: [DONE]\n\n',
    ].join('');

    const completion = parseKiloGatewayChatCompletionStream(
      sse,
      new Set<KiloGatewayToolName>(),
      () => {}
    );

    expect(completion.usage).toStrictEqual({
      promptTokens: 1200,
    });
  });

  it('carries costUsd when the usage chunk includes cost', () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":1200,"completion_tokens":34,"total_tokens":1234,"cost":0.0123}}\n\n',
      'data: [DONE]\n\n',
    ].join('');

    const completion = parseKiloGatewayChatCompletionStream(
      sse,
      new Set<KiloGatewayToolName>(),
      () => {}
    );

    expect(completion.usage).toStrictEqual({
      costUsd: 0.0123,
      promptTokens: 1200,
    });
  });

  it('omits costUsd when the usage chunk has no cost field', () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":800,"completion_tokens":10,"total_tokens":810}}\n\n',
      'data: [DONE]\n\n',
    ].join('');

    const completion = parseKiloGatewayChatCompletionStream(
      sse,
      new Set<KiloGatewayToolName>(),
      () => {}
    );

    expect(completion.usage).toStrictEqual({
      promptTokens: 800,
    });
    expect(completion.usage).not.toHaveProperty('costUsd');
  });

  it('parses prompt_tokens when cost is null and omits costUsd', () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":500,"completion_tokens":2,"total_tokens":502,"cost":null}}\n\n',
      'data: [DONE]\n\n',
    ].join('');

    const completion = parseKiloGatewayChatCompletionStream(
      sse,
      new Set<KiloGatewayToolName>(),
      () => {}
    );

    expect(completion.usage).toStrictEqual({
      promptTokens: 500,
    });
    expect(completion.usage).not.toHaveProperty('costUsd');
  });
});

describe('stall watchdog', () => {
  it('throws KiloGatewayStreamStalledError when no bytes arrive for the stall timeout', async () => {
    const fetch: FetchLike = () =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start() {
              // Never enqueue, never close: a stalled stream.
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' }, status: 200 }
        )
      );

    await expect(
      fetchKiloGatewayChatCompletionStream({
        apiBaseUrl: 'https://gateway.test',
        fetch,
        messages: [],
        model: 'test-model',
        onContentDelta: () => {},
        stallTimeoutMs: 50,
        token: 'token',
        tools: [],
      })
    ).rejects.toBeInstanceOf(KiloGatewayStreamStalledError);
  });

  it('completes when chunks keep arriving within the stall timeout', async () => {
    const encoder = new TextEncoder();
    const fetch: FetchLike = () =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(
                encoder.encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\n')
              );
              await new Promise(resolve => setTimeout(resolve, 40));
              controller.enqueue(
                encoder.encode('data: {"choices":[{"delta":{"content":"b"}}]}\n\n')
              );
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              controller.close();
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' }, status: 200 }
        )
      );

    const completion = await fetchKiloGatewayChatCompletionStream({
      apiBaseUrl: 'https://gateway.test',
      fetch,
      messages: [],
      model: 'test-model',
      onContentDelta: () => {},
      stallTimeoutMs: 100,
      token: 'token',
      tools: [],
    });

    expect(completion.content).toBe('ab');
  });

  it('throws a typed KiloGatewayHttpError carrying the status', async () => {
    const fetch: FetchLike = () => Promise.resolve(new Response('', { status: 503 }));

    const failure = await fetchKiloGatewayChatCompletionStream({
      apiBaseUrl: 'https://gateway.test',
      fetch,
      messages: [],
      model: 'test-model',
      onContentDelta: () => {},
      token: 'token',
      tools: [],
    }).then(
      () => {},
      (error: unknown) => error
    );

    expect(failure).toBeInstanceOf(KiloGatewayHttpError);
    expect(failure instanceof KiloGatewayHttpError ? failure.status : null).toBe(503);
  });

  it('keeps the server reason from an error body larger than 2 kB', async () => {
    const padding = 'x'.repeat(3000);
    const body = JSON.stringify({ error: { message: 'Insufficient credits.' }, padding });
    const fetch: FetchLike = () => Promise.resolve(new Response(body, { status: 402 }));

    const failure = await fetchKiloGatewayChatCompletionStream({
      apiBaseUrl: 'https://gateway.test',
      fetch,
      messages: [],
      model: 'test-model',
      onContentDelta: () => {},
      token: 'token',
      tools: [],
    }).then(
      () => {},
      (error: unknown) => error
    );

    expect(failure).toBeInstanceOf(KiloGatewayHttpError);
    expect(failure instanceof KiloGatewayHttpError ? failure.body : null).toStrictEqual({
      error: { message: 'Insufficient credits.' },
      padding,
    });
  });

  it('stops reading an oversized error body and cancels the stream', async () => {
    const chunk = new Uint8Array(32 * 1024).fill(120);
    let cancels = 0;
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        cancels += 1;
      },
      pull(controller) {
        pulls += 1;

        if (pulls > 10) {
          controller.close();
          return;
        }

        controller.enqueue(chunk);
      },
    });
    const fetch: FetchLike = () => Promise.resolve(new Response(stream, { status: 402 }));

    const failure = await fetchKiloGatewayChatCompletionStream({
      apiBaseUrl: 'https://gateway.test',
      fetch,
      messages: [],
      model: 'test-model',
      onContentDelta: () => {},
      token: 'token',
      tools: [],
    }).then(
      () => {},
      (error: unknown) => error
    );

    expect(failure).toBeInstanceOf(KiloGatewayHttpError);
    expect(failure instanceof KiloGatewayHttpError ? failure.body : null).toBeUndefined();
    expect(pulls).toBeLessThan(10);
    expect(cancels).toBe(1);
  });

  it('reports a caller abort as an abort, not a stall', async () => {
    const controller = new AbortController();
    const fetch: FetchLike = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const abortError = new Error('aborted');
          abortError.name = 'AbortError';
          reject(abortError);
        });
      });

    const pending = fetchKiloGatewayChatCompletionStream({
      apiBaseUrl: 'https://gateway.test',
      fetch,
      messages: [],
      model: 'test-model',
      onContentDelta: () => {},
      signal: controller.signal,
      stallTimeoutMs: 10_000,
      token: 'token',
      tools: [],
    });
    controller.abort();

    const failure = await pending.then(
      () => {},
      (error: unknown) => error
    );

    expect(failure).toBeInstanceOf(Error);
    expect(failure instanceof KiloGatewayStreamStalledError).toBe(false);
  });
});

describe('completion total cap', () => {
  it('cuts off a stream that keeps trickling past the completion timeout', async () => {
    const encoder = new TextEncoder();
    const fetch: FetchLike = () =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              // Trickle forever: never [DONE], never quiet long enough to stall.
              for (let index = 0; index < 1000; index += 1) {
                controller.enqueue(
                  encoder.encode('data: {"choices":[{"delta":{"content":"x"}}]}\n\n')
                );
                // eslint-disable-next-line no-await-in-loop -- The fixture must pace its trickle.
                await new Promise(resolve => setTimeout(resolve, 20));
              }
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' }, status: 200 }
        )
      );

    await expect(
      fetchKiloGatewayChatCompletionStream({
        apiBaseUrl: 'https://gateway.test',
        completionTimeoutMs: 150,
        fetch,
        messages: [],
        model: 'test-model',
        onContentDelta: () => {},
        stallTimeoutMs: 5000,
        token: 'token',
        tools: [],
      })
    ).rejects.toThrow('exceeded 150 ms');
  });
});

describe('stream consumption invariants', () => {
  it('streams thousands of chunks iteratively', async () => {
    const encoder = new TextEncoder();
    const chunkCount = 3000;
    const fetch: FetchLike = () =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (let index = 0; index < chunkCount; index += 1) {
                controller.enqueue(
                  encoder.encode('data: {"choices":[{"delta":{"content":"x"}}]}\n\n')
                );
              }
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              controller.close();
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' }, status: 200 }
        )
      );

    const completion = await fetchKiloGatewayChatCompletionStream({
      apiBaseUrl: 'https://gateway.test',
      fetch,
      messages: [],
      model: 'test-model',
      onContentDelta: () => {},
      token: 'token',
      tools: [],
    });

    expect(completion.content).toBe('x'.repeat(chunkCount));
  });

  it('cancels the reader when the stream ends at [DONE] before EOF', async () => {
    const encoder = new TextEncoder();
    let cancels = 0;
    const fetch: FetchLike = () =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              cancels += 1;
            },
            start(controller) {
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' }, status: 200 }
        )
      );

    await expect(
      fetchKiloGatewayChatCompletionStream({
        apiBaseUrl: 'https://gateway.test',
        fetch,
        messages: [],
        model: 'test-model',
        onContentDelta: () => {},
        token: 'token',
        tools: [],
      })
    ).resolves.toStrictEqual({ toolCalls: [] });
    expect(cancels).toBe(1);
  });

  it('does not block completion when stream cancellation never settles', async () => {
    const encoder = new TextEncoder();
    let cancels = 0;
    const fetch: FetchLike = () =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              cancels += 1;

              return Promise.withResolvers<void>().promise;
            },
            start(controller) {
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' }, status: 200 }
        )
      );

    await expect(
      fetchKiloGatewayChatCompletionStream({
        apiBaseUrl: 'https://gateway.test',
        fetch,
        messages: [],
        model: 'test-model',
        onContentDelta: () => {},
        token: 'token',
        tools: [],
      })
    ).resolves.toStrictEqual({ toolCalls: [] });
    expect(cancels).toBe(1);
  });

  it('cancels the reader on a parse error and preserves that error when cancellation fails', async () => {
    const encoder = new TextEncoder();
    let cancels = 0;
    const fetch: FetchLike = () =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              cancels += 1;

              return Promise.reject(new Error('cancel failed'));
            },
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  'data: {"choices":[{"delta":{"tool_calls":[{"type":"function","function":{"name":"kilo_browser_snapshot","arguments":"{}"}}]}}]}\n\n'
                )
              );
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' }, status: 200 }
        )
      );

    await expect(
      fetchKiloGatewayChatCompletionStream({
        apiBaseUrl: 'https://gateway.test',
        fetch,
        messages: [],
        model: 'test-model',
        onContentDelta: () => {},
        token: 'token',
        tools: [gatewayTool('kilo_browser_snapshot')],
      })
    ).rejects.toThrow('did not include an index');
    expect(cancels).toBe(1);
  });

  it('flushes a trailing SSE record at EOF when [DONE] is absent', async () => {
    const encoder = new TextEncoder();
    const fetch: FetchLike = () =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode('data: {"choices":[{"delta":{"content":"tail"}}]}')
              );
              controller.close();
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' }, status: 200 }
        )
      );

    const completion = await fetchKiloGatewayChatCompletionStream({
      apiBaseUrl: 'https://gateway.test',
      fetch,
      messages: [],
      model: 'test-model',
      onContentDelta: () => {},
      token: 'token',
      tools: [],
    });

    expect(completion.content).toBe('tail');
  });

  it('ignores complete and unterminated SSE records that trail [DONE]', async () => {
    const encoder = new TextEncoder();
    const contentDeltas: string[] = [];
    const streamText =
      'data: [DONE]\n\ndata: {"choices":[{"delta":{"content":"late-complete"}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":"late-partial"}}]}';
    const fetch: FetchLike = () =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(streamText));
              controller.close();
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' }, status: 200 }
        )
      );

    const completion = await fetchKiloGatewayChatCompletionStream({
      apiBaseUrl: 'https://gateway.test',
      fetch,
      messages: [],
      model: 'test-model',
      onContentDelta: delta => {
        contentDeltas.push(delta);
      },
      token: 'token',
      tools: [],
    });

    expect(contentDeltas).toStrictEqual([]);
    expect(completion.content).toBeUndefined();
  });

  it('throws a stall error mid-stream when the stream ignores abort', async () => {
    const encoder = new TextEncoder();
    const fetch: FetchLike = () =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode('data: {"choices":[{"delta":{"content":"first"}}]}\n\n')
              );
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' }, status: 200 }
        )
      );

    await expect(
      fetchKiloGatewayChatCompletionStream({
        apiBaseUrl: 'https://gateway.test',
        fetch,
        messages: [],
        model: 'test-model',
        onContentDelta: () => {},
        stallTimeoutMs: 50,
        token: 'token',
        tools: [],
      })
    ).rejects.toBeInstanceOf(KiloGatewayStreamStalledError);
  });

  it('reports a mid-stream caller abort when the stream ignores abort', async () => {
    const encoder = new TextEncoder();
    const controller = new AbortController();
    let resolveFirstDelta: (() => void) | null = null;
    const firstDelta = new Promise<void>(resolve => {
      resolveFirstDelta = resolve;
    });
    const fetch: FetchLike = () =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(streamController) {
              streamController.enqueue(
                encoder.encode('data: {"choices":[{"delta":{"content":"first"}}]}\n\n')
              );
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' }, status: 200 }
        )
      );

    const pending = fetchKiloGatewayChatCompletionStream({
      apiBaseUrl: 'https://gateway.test',
      fetch,
      messages: [],
      model: 'test-model',
      onContentDelta: () => {
        resolveFirstDelta?.();
      },
      signal: controller.signal,
      stallTimeoutMs: 10_000,
      token: 'token',
      tools: [],
    });
    await firstDelta;
    controller.abort();

    const failure = await pending.then(
      () => {},
      (error: unknown) => error
    );

    expect(failure).toBeInstanceOf(Error);
    expect(failure instanceof Error ? failure.name : '').toBe('AbortError');
    expect(failure instanceof KiloGatewayStreamStalledError).toBe(false);
  });

  it('reports a caller abort raised while handling a content delta', async () => {
    const encoder = new TextEncoder();
    const controller = new AbortController();
    const fetch: FetchLike = () =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(streamController) {
              streamController.enqueue(
                encoder.encode('data: {"choices":[{"delta":{"content":"first"}}]}\n\n')
              );
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' }, status: 200 }
        )
      );

    const pending = fetchKiloGatewayChatCompletionStream({
      apiBaseUrl: 'https://gateway.test',
      fetch,
      messages: [],
      model: 'test-model',
      onContentDelta: () => {
        controller.abort();
      },
      signal: controller.signal,
      stallTimeoutMs: 10_000,
      token: 'token',
      tools: [],
    });

    const failure = await pending.then(
      () => {},
      (error: unknown) => error
    );

    expect(failure).toBeInstanceOf(Error);
    expect(failure instanceof Error ? failure.name : '').toBe('AbortError');
    expect(failure instanceof KiloGatewayStreamStalledError).toBe(false);
  });

  it('reports a completion timeout that fires while handling a content delta', async () => {
    vi.useFakeTimers();

    try {
      const encoder = new TextEncoder();
      const fetch: FetchLike = () =>
        Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(streamController) {
                streamController.enqueue(
                  encoder.encode('data: {"choices":[{"delta":{"content":"first"}}]}\n\n')
                );
              },
            }),
            { headers: { 'Content-Type': 'text/event-stream' }, status: 200 }
          )
        );

      const pending = fetchKiloGatewayChatCompletionStream({
        apiBaseUrl: 'https://gateway.test',
        completionTimeoutMs: 100,
        fetch,
        messages: [],
        model: 'test-model',
        onContentDelta: () => {
          vi.advanceTimersByTime(100);
        },
        stallTimeoutMs: 10_000,
        token: 'token',
        tools: [],
      });

      const failure = await pending.then(
        () => {},
        (error: unknown) => error
      );

      expect(failure).toBeInstanceOf(KiloGatewayStreamStalledError);
      expect(failure instanceof Error ? failure.message : '').toContain('exceeded 100 ms');
    } finally {
      vi.useRealTimers();
    }
  });
});
