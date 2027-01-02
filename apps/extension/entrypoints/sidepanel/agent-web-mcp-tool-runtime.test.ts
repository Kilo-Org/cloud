/* eslint-disable max-lines -- WebMCP runtime tests cover transport delegation, execution serialization, and discovery validation */
import { describe, expect, it, vi } from 'vitest';
import { createWebMcpToolCall } from '@/src/shared/agent-conversation';
import type { BrowserCaller } from '@/src/shared/browser-caller';
import type { EvalTabResult } from '@/src/shared/tab-debugger';
import {
  CLAIM_TAB_MESSAGE,
  EVAL_TAB_MESSAGE,
  WEB_MCP_DISCOVER_MESSAGE,
  WEB_MCP_EXECUTE_MESSAGE,
} from '@/src/shared/tab-debugger';
import {
  answerTabTakeOver,
  currentTabTakeOver,
  subscribeTabTakeOver,
} from './browser-tab-takeover';
import type { TabTakeOverPrompt } from './browser-tab-takeover';

const mocks = vi.hoisted(() => ({
  sendMessage: vi.fn(),
  sendTabDebuggerMessage: vi.fn(),
}));

// eslint-disable-next-line vitest/prefer-import-in-mock, jest/no-untyped-mock-factory
vi.mock('#imports', () => ({
  browser: {
    runtime: { sendMessage: mocks.sendMessage },
  },
}));

vi.mock(import('./tab-debugger-transport'), async importOriginal => {
  const actual = await importOriginal();
  mocks.sendTabDebuggerMessage.mockImplementation(actual.sendTabDebuggerMessage);
  return { ...actual, sendTabDebuggerMessage: mocks.sendTabDebuggerMessage };
});

// eslint-disable-next-line import/first
import { discoverWebMcpTools, executeWebMcpToolCall } from './agent-web-mcp-tool-runtime';
// eslint-disable-next-line import/first
import { sendTabDebuggerMessage } from './tab-debugger-transport';

const getFailedError = (result: EvalTabResult): string => {
  if (result.ok) {
    throw new Error('expected the call to fail');
  }

  return result.error;
};

const definitionSignature = '["double","Double","D","https://example.com",{}]';
const testCaller: BrowserCaller = {
  conversationId: 'conversation-1',
  kind: 'panel',
  panelId: 'panel-1',
};
const takeOverAsked = {
  ok: true,
  takeOver: {
    holderKind: 'agent',
    sessionTitle: 'Kilo CLI session Price check',
    tabId: 7,
  },
  type: WEB_MCP_EXECUTE_MESSAGE,
};

/** Resolves with the card the next take-over request shows. */
const nextCard = (): Promise<TabTakeOverPrompt> => {
  const { promise, resolve } = Promise.withResolvers<TabTakeOverPrompt>();
  const unsubscribe = subscribeTabTakeOver(() => {
    const shown = currentTabTakeOver();

    if (shown !== undefined) {
      unsubscribe();
      resolve(shown);
    }
  });

  return promise;
};

describe('sidepanel tab debugger transport', () => {
  const request = {
    caller: { kind: 'workflow', runId: 'run-1' },
    code: 'return 1;',
    expectedOrigin: 'https://example.com',
    tabId: 7,
    type: EVAL_TAB_MESSAGE,
  } as const;

  it('routes runtime requests through the shared transport', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockResolvedValueOnce({
      ok: true,
      result: { ok: true, value: 1 },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });
    mocks.sendTabDebuggerMessage.mockClear();

    await executeWebMcpToolCall(createEvent(), testCaller);

    expect(mocks.sendTabDebuggerMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: WEB_MCP_EXECUTE_MESSAGE }),
      'Failed to run WebMCP tool.'
    );
  });

  it('returns the parsed response for a matching response type', async () => {
    mocks.sendMessage.mockReset();
    const response = {
      ok: true,
      result: { ok: true, value: 1 },
      type: EVAL_TAB_MESSAGE,
    };
    mocks.sendMessage.mockResolvedValueOnce(response);

    await expect(sendTabDebuggerMessage(request, 'fallback')).resolves.toStrictEqual({
      ok: true,
      response,
    });
  });

  it('rejects an invalid response with the parser error', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockResolvedValueOnce({ unexpected: true });

    await expect(sendTabDebuggerMessage(request, 'fallback')).resolves.toStrictEqual({
      error: 'Extension background returned an invalid response.',
      ok: false,
    });
  });

  it('rejects a response of the wrong message type', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockResolvedValueOnce({
      granted: true,
      ok: true,
      type: CLAIM_TAB_MESSAGE,
    });

    await expect(sendTabDebuggerMessage(request, 'fallback')).resolves.toStrictEqual({
      error: 'Extension background returned the wrong response.',
      ok: false,
    });
  });

  it('uses the Error message when the transport rejects', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockRejectedValueOnce(new Error('transport gone'));

    await expect(sendTabDebuggerMessage(request, 'fallback')).resolves.toStrictEqual({
      error: 'transport gone',
      ok: false,
    });
  });

  it('uses the fallback when the transport rejects with a non-Error', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockRejectedValueOnce('transport gone');

    await expect(sendTabDebuggerMessage(request, 'fallback')).resolves.toStrictEqual({
      error: 'fallback',
      ok: false,
    });
  });
});

const createEvent = () =>
  createWebMcpToolCall({
    arguments: { value: 21 },
    definitionSignature,
    documentId: 'doc-1',
    name: 'double',
    tabId: 7,
    webMcpOrigin: 'https://example.com',
  });

describe('webmcp tool executor', () => {
  it('parses a JSON string result into a structured value', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockResolvedValueOnce({
      ok: true,
      result: { ok: true, value: '{"doubled":42}' },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });

    await expect(executeWebMcpToolCall(createEvent(), testCaller)).resolves.toStrictEqual({
      ok: true,
      value: { doubled: 42 },
    });
  });

  it('keeps a non-JSON string result as a string', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockResolvedValueOnce({
      ok: true,
      result: { ok: true, value: 'plain text result' },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });

    await expect(executeWebMcpToolCall(createEvent(), testCaller)).resolves.toStrictEqual({
      ok: true,
      value: 'plain text result',
    });
  });

  it('returns a null result', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockResolvedValueOnce({
      ok: true,
      result: { ok: true, value: null },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });

    await expect(executeWebMcpToolCall(createEvent(), testCaller)).resolves.toStrictEqual({
      ok: true,
      value: null,
    });
  });

  it('returns a non-ok background response as an error', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockResolvedValueOnce({
      error: 'tab closed',
      ok: false,
    });

    await expect(executeWebMcpToolCall(createEvent(), testCaller)).resolves.toStrictEqual({
      error: 'tab closed',
      ok: false,
    });
  });

  it('returns an invalid response as an error', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockResolvedValueOnce({ unexpected: true });

    await expect(executeWebMcpToolCall(createEvent(), testCaller)).resolves.toStrictEqual({
      error: 'Extension background returned an invalid response.',
      ok: false,
    });
  });

  it('returns a wrong-typed response as an error', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockResolvedValueOnce({
      granted: true,
      ok: true,
      type: CLAIM_TAB_MESSAGE,
    });

    await expect(executeWebMcpToolCall(createEvent(), testCaller)).resolves.toStrictEqual({
      error: 'Extension background returned the wrong response.',
      ok: false,
    });
  });

  it('returns a thrown sendMessage rejection as an error', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockRejectedValueOnce(new Error('background disconnected'));

    await expect(executeWebMcpToolCall(createEvent(), testCaller)).resolves.toStrictEqual({
      error: 'background disconnected',
      ok: false,
    });
  });

  it('truncates a result longer than 64 KiB', async () => {
    mocks.sendMessage.mockReset();
    const huge = 'x'.repeat(64 * 1024 + 10);
    mocks.sendMessage.mockResolvedValueOnce({
      ok: true,
      result: { ok: true, value: huge },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });

    await expect(executeWebMcpToolCall(createEvent(), testCaller)).resolves.toStrictEqual({
      ok: true,
      value: {
        truncated: true,
        value: JSON.stringify(huge).slice(0, 64 * 1024),
      },
    });
  });

  it('truncates an oversized JSON string without parsing it', async () => {
    mocks.sendMessage.mockReset();
    const padded = `${' '.repeat(64 * 1024)}{"doubled":42}`;
    mocks.sendMessage.mockResolvedValueOnce({
      ok: true,
      result: { ok: true, value: padded },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });

    await expect(executeWebMcpToolCall(createEvent(), testCaller)).resolves.toStrictEqual({
      ok: true,
      value: {
        truncated: true,
        value: JSON.stringify(padded).slice(0, 64 * 1024),
      },
    });
  });

  it('sends tabId, documentId, toolName, arguments, and definitionSignature', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockResolvedValueOnce({
      ok: true,
      result: { ok: true, value: '{"doubled":42}' },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });

    await executeWebMcpToolCall(createEvent(), testCaller);

    expect(mocks.sendMessage).toHaveBeenCalledWith({
      arguments: '{"value":21}',
      caller: testCaller,
      definitionSignature,
      documentId: 'doc-1',
      tabId: 7,
      takeOver: false,
      toolName: 'double',
      type: WEB_MCP_EXECUTE_MESSAGE,
    });
  });

  it('re-sends with takeOver after the panel confirms and returns the result', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockResolvedValueOnce(takeOverAsked).mockResolvedValueOnce({
      ok: true,
      result: { ok: true, value: '{"doubled":42}' },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });
    const card = nextCard();

    const call = executeWebMcpToolCall(createEvent(), testCaller);
    const shown = await card;

    expect(shown).toMatchObject({ sessionTitle: 'Kilo CLI session Price check', tabId: 7 });
    answerTabTakeOver(shown.requestId, true);

    await expect(call).resolves.toStrictEqual({ ok: true, value: { doubled: 42 } });
    expect(mocks.sendMessage).toHaveBeenLastCalledWith({
      arguments: '{"value":21}',
      caller: testCaller,
      definitionSignature,
      documentId: 'doc-1',
      tabId: 7,
      takeOver: true,
      toolName: 'double',
      type: WEB_MCP_EXECUTE_MESSAGE,
    });
  });

  it('does not take the tab when the panel cancels the confirmation', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockResolvedValueOnce(takeOverAsked);
    const card = nextCard();

    const call = executeWebMcpToolCall(createEvent(), testCaller);
    const shown = await card;

    answerTabTakeOver(shown.requestId, false);

    await expect(call).resolves.toStrictEqual({
      error:
        'The tab stays with Kilo CLI session Price check. Ask the user to stop that session or choose another tab.',
      ok: false,
    });
    expect(mocks.sendMessage.mock.calls.at(1)).toBeUndefined();
  });

  it('ends the wait on the card when the turn stops', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockResolvedValueOnce(takeOverAsked);
    const stop = new AbortController();
    const card = nextCard();

    const call = executeWebMcpToolCall(createEvent(), testCaller, stop.signal);
    const shown = await card;

    stop.abort();

    await expect(call).resolves.toStrictEqual({
      error: 'Stopped before the tab was taken over.',
      ok: false,
    });
    answerTabTakeOver(shown.requestId, true);
    await Promise.resolve();
    expect(mocks.sendMessage.mock.calls.at(1)).toBeUndefined();
  });

  it('returns an error result when the tool arguments cannot be serialized', async () => {
    mocks.sendMessage.mockReset();
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;

    const result = await executeWebMcpToolCall(
      createWebMcpToolCall({
        arguments: circular,
        definitionSignature,
        documentId: 'doc-1',
        name: 'double',
        tabId: 7,
        webMcpOrigin: 'https://example.com',
      }),
      testCaller
    );

    const error = getFailedError(result);
    expect(error).toBeTypeOf('string');
    expect(error.length).toBeGreaterThan(0);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('returns an error result when the returned value cannot be serialized', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockResolvedValueOnce({
      ok: true,
      result: { ok: true, value: { count: 1n } },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });

    const result = await executeWebMcpToolCall(createEvent(), testCaller);

    const error = getFailedError(result);
    expect(error).toBeTypeOf('string');
    expect(error.length).toBeGreaterThan(0);
  });
});

describe('webmcp tool discovery', () => {
  const discoveryResult = {
    documentId: 'doc-1',
    tools: [
      {
        description: 'D',
        inputSchema: {},
        name: 'double',
        origin: 'https://example.com',
        title: 'Double',
      },
    ],
  };

  it('delegates discovery to the shared transport', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockResolvedValueOnce({
      ok: true,
      result: { ok: true, value: discoveryResult },
      type: WEB_MCP_DISCOVER_MESSAGE,
    });
    mocks.sendTabDebuggerMessage.mockClear();

    await discoverWebMcpTools(7);

    expect(mocks.sendTabDebuggerMessage).toHaveBeenCalledWith(
      { tabId: 7, type: WEB_MCP_DISCOVER_MESSAGE },
      'Failed to discover WebMCP tools.'
    );
  });

  it('returns the discovery result on a valid ok response', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockResolvedValueOnce({
      ok: true,
      result: { ok: true, value: discoveryResult },
      type: WEB_MCP_DISCOVER_MESSAGE,
    });

    await expect(discoverWebMcpTools(7)).resolves.toStrictEqual(discoveryResult);
    expect(mocks.sendMessage).toHaveBeenCalledWith({ tabId: 7, type: WEB_MCP_DISCOVER_MESSAGE });
  });

  it('accepts a discovery result with a string tabOrigin', async () => {
    mocks.sendMessage.mockReset();
    const withOrigin = { ...discoveryResult, tabOrigin: 'https://example.com' };
    mocks.sendMessage.mockResolvedValueOnce({
      ok: true,
      result: { ok: true, value: withOrigin },
      type: WEB_MCP_DISCOVER_MESSAGE,
    });

    await expect(discoverWebMcpTools(7)).resolves.toStrictEqual(withOrigin);
  });

  it('returns undefined when a tool descriptor is malformed', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockResolvedValueOnce({
      ok: true,
      result: {
        ok: true,
        value: {
          ...discoveryResult,
          tools: [{ ...discoveryResult.tools[0], name: 42 }],
        },
      },
      type: WEB_MCP_DISCOVER_MESSAGE,
    });

    await expect(discoverWebMcpTools(7)).resolves.toBeUndefined();
  });

  it('returns undefined when tabOrigin is not a string', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockResolvedValueOnce({
      ok: true,
      result: { ok: true, value: { ...discoveryResult, tabOrigin: 42 } },
      type: WEB_MCP_DISCOVER_MESSAGE,
    });

    await expect(discoverWebMcpTools(7)).resolves.toBeUndefined();
  });

  it('returns undefined on a non-ok response', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockResolvedValueOnce({ error: 'tab closed', ok: false });

    await expect(discoverWebMcpTools(7)).resolves.toBeUndefined();
  });

  it('returns undefined on a wrong-typed response', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockResolvedValueOnce({
      ok: true,
      result: { ok: true, value: discoveryResult },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });

    await expect(discoverWebMcpTools(7)).resolves.toBeUndefined();
  });

  it('returns undefined on a non-ok inner result', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockResolvedValueOnce({
      ok: true,
      result: { error: 'no tools', ok: false },
      type: WEB_MCP_DISCOVER_MESSAGE,
    });

    await expect(discoverWebMcpTools(7)).resolves.toBeUndefined();
  });

  it('returns undefined on an invalid response', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockResolvedValueOnce({ unexpected: true });

    await expect(discoverWebMcpTools(7)).resolves.toBeUndefined();
  });

  it('returns undefined when sendMessage throws', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockRejectedValueOnce(new Error('background disconnected'));

    await expect(discoverWebMcpTools(7)).resolves.toBeUndefined();
  });
});
