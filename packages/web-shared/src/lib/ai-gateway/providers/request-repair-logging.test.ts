import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { removeConfiguredRequestFields } from './delete-at-path';
import { moveInvalidToolPropertyKeys } from './move-invalid-tool-property-keys';
import { fixResponsesRequest, scrubOpenCodeSpecificProperties } from './openrouter/request-helpers';
import type { GatewayRequest, GatewayResponsesRequest } from './openrouter/types';
import { sanitizeJsonRefToolResults } from './sanitize-json-ref-tool-results';

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({ warnExceptInTest: jest.fn() }));

describe('request repair logging', () => {
  let debug: jest.SpiedFunction<typeof console.debug>;
  beforeEach(() => {
    jest.mocked(warnExceptInTest).mockClear();
    debug = jest.spyOn(console, 'debug').mockImplementation(() => {});
  });
  afterEach(() => {
    debug.mockRestore();
  });

  it('counts each incomplete Responses message once even when both fields are missing', () => {
    const body: GatewayResponsesRequest = {
      input: [
        { role: 'user', content: 'question' },
        { role: 'assistant', content: 'first' },
        { type: 'message', role: 'assistant', content: 'second' },
      ],
    };
    fixResponsesRequest(body);
    fixResponsesRequest(body);
    expect(debug.mock.calls).toEqual([
      ['[fixResponsesRequest] filled missing assistant message fields', { patchedMessages: 2 }],
    ]);
  });

  it('summarizes string and multipart tool results without counting invalid or unchanged JSON', () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        model: 'google/gemini',
        messages: [
          { role: 'tool', tool_call_id: 'a', content: '{"$ref":"private"}' },
          {
            role: 'tool',
            tool_call_id: 'b',
            content: [
              { type: 'text', text: '{"$ref":1}' },
              { type: 'text', text: 'not JSON: $ref' },
              { type: 'text', text: '{"value":"$ref"}' },
            ],
          },
        ],
      },
    };
    sanitizeJsonRefToolResults(request);
    sanitizeJsonRefToolResults(request);
    expect(debug.mock.calls).toEqual([
      ['[sanitizeJsonRefToolResults] renamed $ref in tool result text', { patchedParts: 2 }],
    ]);
  });

  it('counts only present OpenCode fields, without their values', () => {
    const body = { model: 'test', messages: [], description: 'private', usage: { include: false } };
    scrubOpenCodeSpecificProperties(body);
    scrubOpenCodeSpecificProperties(body);
    expect(debug.mock.calls).toEqual([
      [
        '[scrubOpenCodeSpecificProperties] removed unsupported request fields',
        { removedFields: 2 },
      ],
    ]);
  });

  it('counts actual deletions across repeated and wildcard provider paths', () => {
    const body = { tools: [{ strict: false }, {}, { strict: true }], usage: null };
    const paths = ['tools.*.strict', 'usage', 'usage', 'missing'];
    removeConfiguredRequestFields(body, paths);
    removeConfiguredRequestFields(body, paths);
    expect(debug.mock.calls).toEqual([
      ['[removeConfiguredRequestFields] applied remove_from_body', { removedFields: 3 }],
    ]);
  });

  it('keeps schema warnings constant size regardless of tool count or property names', () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        model: 'anthropic/claude',
        messages: [],
        tools: Array.from({ length: 100 }, (_, i) => ({
          type: 'function',
          function: {
            name: `private_${i}`,
            strict: i % 2 === 0,
            parameters: { properties: { 'private key': {}, 'other key': {} } },
          },
        })),
      },
    };
    moveInvalidToolPropertyKeys(request);
    moveInvalidToolPropertyKeys(request);
    expect(jest.mocked(warnExceptInTest).mock.calls).toEqual([
      [
        '[moveInvalidToolPropertyKeys] moved tool schema properties with names Anthropic rejects',
        {
          model: 'anthropic/claude',
          requestKind: 'chat_completions',
          movedProperties: 200,
          clearedStrict: 50,
        },
      ],
    ]);
  });
});
