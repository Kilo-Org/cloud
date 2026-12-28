import { z } from 'zod';
import type { WebMcpToolCallEvent } from '@/src/shared/agent-conversation';
import {
  WEB_MCP_DISCOVER_MESSAGE,
  WEB_MCP_EXECUTE_MESSAGE,
  webMcpDiscoveryResultSchema,
} from '@/src/shared/tab-debugger';
import type { EvalTabResult, WebMcpDiscoveryResult } from '@/src/shared/tab-debugger';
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

/*
 * Run a WebMCP tool call through the background transport. The background
 * re-checks the definition signature against the page's live registration, so
 * a stale call (the page re-registered the tool after the turn started) fails
 * with a stale-tool error instead of running against the wrong definition.
 */
export const executeWebMcpToolCall = async (event: WebMcpToolCallEvent): Promise<EvalTabResult> => {
  try {
    const parsedResponse = await sendTabDebuggerMessage(
      {
        arguments: JSON.stringify(event.arguments),
        definitionSignature: event.definitionSignature,
        documentId: event.documentId,
        tabId: event.tabId,
        toolName: event.name,
        type: WEB_MCP_EXECUTE_MESSAGE,
      },
      'Failed to run WebMCP tool.'
    );
    if (!parsedResponse.ok) {
      return { error: parsedResponse.error, ok: false };
    }

    if (!parsedResponse.response.result.ok) {
      return parsedResponse.response.result;
    }

    return {
      ok: true,
      value: capRemoteMcpToolResult(parseWebMcpResult(parsedResponse.response.result.value)),
    };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : 'Failed to run WebMCP tool.',
      ok: false,
    };
  }
};
