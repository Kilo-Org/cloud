import { z } from 'zod';
import type { WebMcpToolCallEvent } from '@/src/shared/agent-conversation';
import type { BrowserCaller } from '@/src/shared/browser-caller';
import {
  WEB_MCP_DISCOVER_MESSAGE,
  WEB_MCP_EXECUTE_MESSAGE,
  webMcpDiscoveryResultSchema,
} from '@/src/shared/tab-debugger';
import type {
  BrowserTabTakeOverRequest,
  EvalTabResult,
  WebMcpDiscoveryResult,
} from '@/src/shared/tab-debugger';
import { requestTabTakeOver } from './browser-tab-takeover';
import { capRemoteMcpToolResult, MAX_REMOTE_MCP_RESULT_CHARS } from '@/src/shared/remote-mcp-tools';
import { sendTabDebuggerMessage } from './tab-debugger-transport';

/*
 * Chrome's eval returns a JSON string. Parse it into a structured value so the
 * result enters conversation state as an object, not a quoted string. A
 * non-JSON string and null pass through verbatim. The page controls the length,
 * so a string past the result cap is never parsed: it is about to be truncated.
 */
const stringSchema = z.string();

const parseWebMcpResult = (value: unknown) => {
  const asString = stringSchema.safeParse(value);
  if (!asString.success) {
    return value;
  }

  if (asString.data.length > MAX_REMOTE_MCP_RESULT_CHARS) {
    return asString.data;
  }

  try {
    const parsed: unknown = JSON.parse(asString.data);
    return parsed;
  } catch {
    return asString.data;
  }
};

/*
 * Discover the WebMCP tools registered by the selected tab's page through the
 * background transport. Never throws: an invalid, non-ok, or wrong-typed
 * response, a non-ok inner result, or a thrown sendMessage rejection all
 * resolve to undefined so a discovery failure silently disables page tools for
 * the turn.
 */
export const discoverWebMcpTools = async (
  tabId: number
): Promise<WebMcpDiscoveryResult | undefined> => {
  const parsedResponse = await sendTabDebuggerMessage(
    { tabId, type: WEB_MCP_DISCOVER_MESSAGE },
    'Failed to discover WebMCP tools.'
  );
  if (!parsedResponse.ok) {
    return undefined;
  }

  if (!parsedResponse.response.result.ok) {
    return undefined;
  }

  const parsed = webMcpDiscoveryResultSchema.safeParse(parsedResponse.response.result.value);

  return parsed.success ? parsed.data : undefined;
};

type WebMcpCallOutcome =
  | { readonly kind: 'result'; readonly result: EvalTabResult }
  | { readonly kind: 'takeOver'; readonly request: BrowserTabTakeOverRequest };

const finalizeWebMcpResult = (result: EvalTabResult): EvalTabResult => {
  if (!result.ok) {
    return result;
  }

  return {
    ok: true,
    value: capRemoteMcpToolResult(parseWebMcpResult(result.value)),
  };
};

const sendWebMcpToolCall = async (
  event: WebMcpToolCallEvent,
  caller: BrowserCaller,
  takeOver: boolean
): Promise<WebMcpCallOutcome> => {
  const parsedResponse = await sendTabDebuggerMessage(
    {
      arguments: JSON.stringify(event.arguments),
      caller,
      definitionSignature: event.definitionSignature,
      documentId: event.documentId,
      tabId: event.tabId,
      takeOver,
      toolName: event.name,
      type: WEB_MCP_EXECUTE_MESSAGE,
    },
    'Failed to run WebMCP tool.'
  );
  if (!parsedResponse.ok) {
    return { kind: 'result', result: { error: parsedResponse.error, ok: false } };
  }

  if ('takeOver' in parsedResponse.response) {
    return { kind: 'takeOver', request: parsedResponse.response.takeOver };
  }

  return { kind: 'result', result: parsedResponse.response.result };
};

/*
 * Run a WebMCP tool call through the background transport. The background
 * re-checks the definition signature against the page's live registration, so
 * a stale call (the page re-registered the tool after the turn started) fails
 * with a stale-tool error instead of running against the wrong definition.
 */
export const executeWebMcpToolCall = async (
  event: WebMcpToolCallEvent,
  caller: BrowserCaller,
  signal?: AbortSignal
): Promise<EvalTabResult> => {
  try {
    const first = await sendWebMcpToolCall(event, caller, false);

    if (first.kind === 'result') {
      return finalizeWebMcpResult(first.result);
    }

    const answer = await requestTabTakeOver({
      sessionTitle: first.request.sessionTitle,
      signal,
      tabId: first.request.tabId,
    });

    if (answer === 'stopped' || signal?.aborted === true) {
      return { error: 'Stopped before the tab was taken over.', ok: false };
    }

    if (answer === 'cancel') {
      return {
        error: `The tab stays with ${first.request.sessionTitle}. Ask the user to stop that session or choose another tab.`,
        ok: false,
      };
    }

    const second = await sendWebMcpToolCall(event, caller, true);

    if (second.kind === 'result') {
      return finalizeWebMcpResult(second.result);
    }

    return {
      error: 'The tab is still held by another browser session (tab_busy). Retry the call.',
      ok: false,
    };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : 'Failed to run WebMCP tool.',
      ok: false,
    };
  }
};
