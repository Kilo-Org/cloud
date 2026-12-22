import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import type { Provider } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import {
  removePaidServerFeatures,
  requestsPaidServerFeatures,
} from './remove-paid-server-features';

const MODEL = 'vendor/model:free';
const FREE_PDF_PARSER = { id: 'file-parser', pdf: { engine: 'cloudflare-ai' } };
const functionTool = {
  type: 'function',
  function: { name: 'lookup', parameters: { type: 'object' } },
} as const;

function makeProvider(type: Provider['type'] = 'openrouter'): Provider {
  return {
    type,
    apiUrl: 'https://example.com/v1',
    apiUrlOverrides: {},
    disableUrlSuffix: false,
    apiKey: 'test-key',
    apiKeyHeader: null,
    supportedChatApis: ['chat_completions', 'responses', 'messages'],
    responseTransforms: null,
    async transformRequest() {},
  };
}

function makeChatRequest(
  fields: Record<string, unknown> = {}
): Extract<GatewayRequest, { kind: 'chat_completions' }> {
  return {
    kind: 'chat_completions',
    body: { model: MODEL, messages: [{ role: 'user', content: 'hello' }], ...fields },
  };
}

function makeGenerateContentRequest(
  fields: Record<string, unknown> = {}
): Extract<GatewayRequest, { kind: 'generate_content' }> {
  return {
    kind: 'generate_content',
    body: { model: MODEL, contents: [], ...fields },
  };
}

describe('removePaidServerFeatures', () => {
  let warn: jest.SpiedFunction<typeof console.warn>;

  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
  });

  it('removes paid plugins and server tools, and logs what it removed', () => {
    const paidPlugins = [{ id: 'web' }, { id: 'file-parser', pdf: { engine: 'mistral-ocr' } }];
    const request = makeChatRequest({
      plugins: [...paidPlugins, { id: 'response-healing' }],
      tools: [{ type: 'openrouter:web_search' }, functionTool, { type: 'openrouter:advisor' }],
    });

    removePaidServerFeatures(makeProvider(), MODEL, request, 'user-1', { isFree: true });

    expect(request.body.plugins).toEqual([{ id: 'response-healing' }, FREE_PDF_PARSER]);
    expect(request.body.tools).toEqual([functionTool]);
    expect(warn).toHaveBeenCalledWith('[applyProviderSpecificLogic] Removed paid server features', {
      userId: 'user-1',
      model: MODEL,
      requestKind: 'chat_completions',
      removedPluginCount: 2,
      removedToolCount: 2,
    });
  });

  it('keeps free plugins, including a disabled one, without logging', () => {
    const freePlugins = [{ id: 'response-healing' }, { id: 'context-compression', enabled: false }];
    const request = makeChatRequest({ plugins: freePlugins });

    removePaidServerFeatures(makeProvider(), MODEL, request, 'user-1', { isFree: true });

    expect(request.body.plugins).toEqual([...freePlugins, FREE_PDF_PARSER]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('adds no PDF parser for providers other than OpenRouter', () => {
    const request = makeChatRequest({ plugins: [{ id: 'web' }] });

    removePaidServerFeatures(makeProvider('vercel'), MODEL, request, 'user-1', { isFree: true });

    expect(request.body).not.toHaveProperty('plugins');
  });

  it('removes the tool list and tool choice when only server tools were requested', () => {
    const request = makeChatRequest({
      tools: [{ type: 'openrouter:web_search' }],
      tool_choice: 'required',
    });

    removePaidServerFeatures(makeProvider(), MODEL, request, 'user-1', { isFree: true });

    expect(request.body).not.toHaveProperty('tools');
    expect(request.body).not.toHaveProperty('tool_choice');
  });

  it('removes a tool choice that forces a removed server tool', () => {
    const lookupTool = {
      type: 'function',
      name: 'lookup',
      parameters: null,
      strict: false,
    } as const;
    const request: Extract<GatewayRequest, { kind: 'responses' }> = {
      kind: 'responses',
      body: {
        model: MODEL,
        input: 'hello',
        tools: [{ type: 'web_search_preview' }, lookupTool],
        tool_choice: { type: 'web_search_preview' },
      },
    };

    removePaidServerFeatures(makeProvider(), MODEL, request, 'user-1', { isFree: true });

    expect(request.body.tools).toEqual([lookupTool]);
    expect(request.body).not.toHaveProperty('tool_choice');
  });

  it('keeps client-executed Messages API tools', () => {
    const customTool = { name: 'lookup', input_schema: { type: 'object' as const } };
    const request: Extract<GatewayRequest, { kind: 'messages' }> = {
      kind: 'messages',
      body: {
        model: MODEL,
        max_tokens: 2_048,
        messages: [{ role: 'user', content: 'hello' }],
        tools: [
          customTool,
          { type: 'custom', ...customTool },
          { type: 'web_search_20250305', name: 'web_search' },
        ],
        tool_choice: { type: 'tool', name: 'lookup' },
      },
    };

    removePaidServerFeatures(makeProvider(), MODEL, request, 'user-1', { isFree: true });

    expect(request.body.tools).toEqual([customTool, { type: 'custom', ...customTool }]);
    expect(request.body.tool_choice).toEqual({ type: 'tool', name: 'lookup' });
  });

  it('does not log when there is nothing to remove', () => {
    const request = makeChatRequest({ tools: [functionTool] });

    removePaidServerFeatures(makeProvider(), MODEL, request, 'user-1', { isFree: true });

    expect(request.body.tools).toEqual([functionTool]);
    expect(request.body.plugins).toEqual([FREE_PDF_PARSER]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('removes a paid plugin nested one level deep, which the predicate also reports', () => {
    const request = makeChatRequest({ plugins: [[{ id: 'web' }]] });

    expect(requestsPaidServerFeatures(request)).toBe(true);
    removePaidServerFeatures(makeProvider(), MODEL, request, 'user-1', { isFree: true });

    // The nested array is the element the predicate calls paid, and the mutator drops it whole.
    expect(request.body.plugins).toEqual([FREE_PDF_PARSER]);
    expect(warn).toHaveBeenCalledWith('[applyProviderSpecificLogic] Removed paid server features', {
      userId: 'user-1',
      model: MODEL,
      requestKind: 'chat_completions',
      removedPluginCount: 1,
      removedToolCount: 0,
    });
  });

  it.each(['googleSearch', 'codeExecution', 'urlContext', 'googleMaps', 'googleSearchRetrieval'])(
    'removes key-based Gemini server tool %s and deletes empty tools and toolConfig',
    serverTool => {
      const request = makeGenerateContentRequest({
        tools: [{ [serverTool]: {} }],
        toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
      });

      expect(requestsPaidServerFeatures(request)).toBe(true);
      removePaidServerFeatures(makeProvider(), MODEL, request, 'user-1', { isFree: true });

      expect(request.body).not.toHaveProperty('tools');
      expect(request.body).not.toHaveProperty('toolConfig');
      expect(warn).toHaveBeenCalledWith(
        '[applyProviderSpecificLogic] Removed paid server features',
        {
          userId: 'user-1',
          model: MODEL,
          requestKind: 'generate_content',
          removedPluginCount: 0,
          removedToolCount: 1,
        }
      );
    }
  );

  it('keeps functionDeclarations when mixed with a Gemini server tool', () => {
    const declarations = [{ name: 'lookup', parameters: { type: 'object' } }];
    const request = makeGenerateContentRequest({
      tools: [{ functionDeclarations: declarations, googleSearch: {} }, { urlContext: {} }],
      toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
    });

    expect(requestsPaidServerFeatures(request)).toBe(true);
    removePaidServerFeatures(makeProvider(), MODEL, request, 'user-1', { isFree: true });

    expect(request.body.tools).toEqual([{ functionDeclarations: declarations }]);
    expect(request.body.toolConfig).toEqual({ functionCallingConfig: { mode: 'AUTO' } });
  });

  it('keeps functionDeclarations-only Gemini tools without logging', () => {
    const tools = [{ functionDeclarations: [{ name: 'lookup', parameters: { type: 'object' } }] }];
    const request = makeGenerateContentRequest({ tools });

    expect(requestsPaidServerFeatures(request)).toBe(false);
    removePaidServerFeatures(makeProvider(), MODEL, request, 'user-1', { isFree: true });

    expect(request.body.tools).toEqual(tools);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([{}, { search_context_size: 'high', user_location: { type: 'approximate' } }])(
    'removes web_search_options %j and logs the removal',
    webSearchOptions => {
      const request = makeChatRequest({ web_search_options: webSearchOptions });

      expect(requestsPaidServerFeatures(request)).toBe(true);
      removePaidServerFeatures(makeProvider(), MODEL, request, 'user-1', { isFree: true });

      expect(request.body).not.toHaveProperty('web_search_options');
      expect(warn).toHaveBeenCalledWith(
        '[applyProviderSpecificLogic] Removed paid server features',
        {
          userId: 'user-1',
          model: MODEL,
          requestKind: 'chat_completions',
          removedPluginCount: 0,
          removedToolCount: 0,
          removedWebSearchOptions: true,
        }
      );
    }
  );
});
