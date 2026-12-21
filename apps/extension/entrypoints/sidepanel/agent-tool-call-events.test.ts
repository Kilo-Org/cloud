/* eslint-disable max-lines, no-unsafe-type-assertion -- fixture names outside the gateway union exercise unknown and unrouted calls */
import { describe, expect, it } from 'vitest';
import {
  isKiloBrowserToolCallName,
  isRemoteMcpToolName,
  isWebMcpToolCallEvent,
  isWorkflowToolName,
  toToolCallEvents,
} from './agent-tool-call-events';
import {
  KILO_BROWSER_TOOL_CALL_PREFIX,
  REMOTE_MCP_TOOL_PREFIX,
  SAFE_TOOL_NAMES,
  WORKFLOW_TOOL_NAMES,
  isSafeToolName,
} from '@/src/shared/agent-conversation';
import type { KiloGatewayToolCallRequest } from '@/src/shared/kilo-api-client';
import type { RemoteMcpToolRoute } from '@/src/shared/remote-mcp-tools';
import type { WebMcpToolRoute } from '@/src/shared/web-mcp-tools';

const gatewayCall = (
  callId: string,
  name: string,
  args: Record<string, unknown> = {}
): KiloGatewayToolCallRequest =>
  ({ arguments: args, id: callId, name }) as KiloGatewayToolCallRequest;

const routingContext = ({
  mode = 'dangerous',
  remoteMcpRoutes = new Map<string, RemoteMcpToolRoute>(),
  selectedTabId = 7,
  webMcpRoutes = new Map<string, WebMcpToolRoute>(),
}: {
  mode?: 'dangerous' | 'safe';
  remoteMcpRoutes?: ReadonlyMap<string, RemoteMcpToolRoute>;
  selectedTabId?: number;
  webMcpRoutes?: ReadonlyMap<string, WebMcpToolRoute>;
} = {}) => ({ mode, remoteMcpRoutes, selectedTabId, webMcpRoutes });

describe('workflow tool call events', () => {
  it('recognizes the first three workflow tool names', () => {
    expect(isWorkflowToolName('search_workflows')).toBe(true);
    expect(isWorkflowToolName('get_workflow')).toBe(true);
    expect(isWorkflowToolName('save_workflow')).toBe(true);
  });

  it('recognizes the last three workflow tool names', () => {
    expect(isWorkflowToolName('save_memory')).toBe(true);
    expect(isWorkflowToolName('run_workflow')).toBe(true);
    expect(isWorkflowToolName('delete_workflow')).toBe(true);
  });

  it('does not recognize safe tool names as workflow names', () => {
    expect(isWorkflowToolName('kilo_browser_click')).toBe(false);
    expect(isWorkflowToolName('get_page_snapshot')).toBe(false);
    expect(isWorkflowToolName('search_memories')).toBe(false);
    expect(isWorkflowToolName('mcp_test_tool')).toBe(false);
  });

  it('converts a single workflow tool call from gateway request', () => {
    const request: KiloGatewayToolCallRequest = {
      arguments: { workflowId: 'wf-1' },
      id: 'call-1',
      name: 'run_workflow',
    };
    const [event] = toToolCallEvents([request], routingContext());

    expect(event).toMatchObject({
      arguments: { workflowId: 'wf-1' },
      name: 'run_workflow',
      providerToolCallId: 'call-1',
      tabId: 7,
      type: 'tool-call',
    });
  });

  it('drops non-workflow tool names that match no other family', () => {
    const request = gatewayCall('call-1', 'unknown_tool');

    expect(toToolCallEvents([request], routingContext())).toStrictEqual([]);
  });

  it('converts multiple workflow tool calls', () => {
    const requests: KiloGatewayToolCallRequest[] = [
      { arguments: { query: 'checkout' }, id: 'call-1', name: 'search_workflows' },
      { arguments: { workflowId: 'wf-1' }, id: 'call-2', name: 'get_workflow' },
    ];

    const events = toToolCallEvents(requests, routingContext());

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      arguments: { query: 'checkout' },
      name: 'search_workflows',
    });
    expect(events[1]).toMatchObject({
      arguments: { workflowId: 'wf-1' },
      name: 'get_workflow',
    });
  });

  it('routes all six workflow names through the unified converter', () => {
    const requests: KiloGatewayToolCallRequest[] = [
      { arguments: { query: 'checkout' }, id: 'call-s', name: 'search_workflows' },
      { arguments: { workflowId: 'wf-1' }, id: 'call-g', name: 'get_workflow' },
      {
        arguments: {
          description: 'Complete checkout',
          name: 'Checkout flow',
          scopeOrigin: 'https://shop.example.com',
          script: 'return { done: true, result: 42 };',
        },
        id: 'call-sv',
        name: 'save_workflow',
      },
      {
        arguments: { note: 'price', text: 'Lowest price: $12' },
        id: 'call-sm',
        name: 'save_memory',
      },
      { arguments: { workflowId: 'wf-1' }, id: 'call-r', name: 'run_workflow' },
      { arguments: { workflowId: 'wf-1' }, id: 'call-d', name: 'delete_workflow' },
    ];

    const events = toToolCallEvents(requests, routingContext());

    expect(events).toMatchObject([
      { name: 'search_workflows' },
      { name: 'get_workflow' },
      { name: 'save_workflow' },
      { name: 'save_memory' },
      { name: 'run_workflow' },
      { name: 'delete_workflow' },
    ]);
  });

  it('does not confuse workflow names with remote MCP names', () => {
    expect(isRemoteMcpToolName('search_workflows')).toBe(false);
    expect(isRemoteMcpToolName('run_workflow')).toBe(false);
    expect(isRemoteMcpToolName(`${REMOTE_MCP_TOOL_PREFIX}test_search_workflows`)).toBe(true);
  });

  it('routes every canonical workflow and safe tool name', () => {
    for (const name of WORKFLOW_TOOL_NAMES) {
      expect(isWorkflowToolName(name)).toBe(true);
      expect(
        toToolCallEvents([gatewayCall('call-workflow', name)], routingContext())
      ).toMatchObject([{ name, type: 'tool-call' }]);
    }
    for (const name of SAFE_TOOL_NAMES) {
      expect(isSafeToolName(name)).toBe(true);
      expect(toToolCallEvents([gatewayCall('call-safe', name)], routingContext())).toMatchObject([
        { name, type: 'tool-call' },
      ]);
    }
  });
});

describe('kilo browser tool call events', () => {
  it('recognizes only kilo_browser_ names', () => {
    expect(isKiloBrowserToolCallName(`${KILO_BROWSER_TOOL_CALL_PREFIX}click`)).toBe(true);
    expect(isKiloBrowserToolCallName('kilo_browser_snapshot')).toBe(true);
    expect(isKiloBrowserToolCallName('browser_click')).toBe(false);
    expect(isKiloBrowserToolCallName('get_page_snapshot')).toBe(false);
    expect(isKiloBrowserToolCallName('mcp_test_tool')).toBe(false);
  });

  it('carries the upstream arguments verbatim in dangerous mode', () => {
    const nestedArguments = {
      element: 'Save',
      nested: { deep: { value: [1, 2, 3] } },
      ref: 'e5',
    };

    const events = toToolCallEvents(
      [{ arguments: nestedArguments, id: 'call-click', name: 'kilo_browser_click' }],
      routingContext()
    );

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      arguments: nestedArguments,
      name: 'kilo_browser_click',
      providerToolCallId: 'call-click',
      tabId: 7,
      type: 'tool-call',
    });
  });

  it('exposes a read-only browser tool in safe mode', () => {
    const events = toToolCallEvents(
      [{ arguments: {}, id: 'call-snapshot', name: 'kilo_browser_snapshot' }],
      routingContext({ mode: 'safe' })
    );

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      arguments: {},
      name: 'kilo_browser_snapshot',
      providerToolCallId: 'call-snapshot',
      tabId: 7,
      type: 'tool-call',
    });
  });

  it('refuses a non-read-only browser tool in safe mode instead of dropping it', () => {
    const events = toToolCallEvents(
      [{ arguments: { element: 'Save', ref: 'e5' }, id: 'call-click', name: 'kilo_browser_click' }],
      routingContext({ mode: 'safe' })
    );

    expect(events).toHaveLength(2);
    const [callEvent, refusal] = events;
    expect(callEvent).toMatchObject({
      arguments: { element: 'Save', ref: 'e5' },
      name: 'kilo_browser_click',
      providerToolCallId: 'call-click',
      tabId: 7,
      type: 'tool-call',
    });
    expect(refusal).toStrictEqual(
      expect.objectContaining({
        error:
          'kilo_browser_click is not read-only: safe mode exposes only the Playwright MCP tools the upstream server marks with readOnlyHint, and this tool does not carry it. Switch to danger mode to run it.',
        ok: false,
        toolCallId: callEvent?.id,
        type: 'tool-result',
      })
    );
  });
});

describe('web MCP tool call events', () => {
  const route: WebMcpToolRoute = {
    definitionSignature: '["search","Search","Find","https://example.com",{"type":"object"}]',
    documentId: 'doc-1',
    origin: 'https://example.com',
    tabId: 7,
  };

  it('emits a WebMCP event for a routed name', () => {
    const request = gatewayCall('call-1', 'search', { query: 'kilo' });

    const events = toToolCallEvents(
      [request],
      routingContext({ webMcpRoutes: new Map([['search', route]]) })
    );

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      arguments: { query: 'kilo' },
      definitionSignature: route.definitionSignature,
      documentId: 'doc-1',
      name: 'search',
      providerToolCallId: 'call-1',
      tabId: 7,
      type: 'tool-call',
      webMcpOrigin: 'https://example.com',
    });
  });

  it('skips an unrouted name', () => {
    const request = gatewayCall('call-1', 'unrouted');

    const events = toToolCallEvents(
      [request],
      routingContext({ webMcpRoutes: new Map([['search', route]]) })
    );

    expect(events).toStrictEqual([]);
  });

  it('discriminates a WebMCP event by webMcpOrigin', () => {
    const webMcpCall = { name: 'search', webMcpOrigin: 'https://example.com' };
    const plainCall = { name: 'search' };
    const workflowCall = { name: 'run_workflow' };

    expect(isWebMcpToolCallEvent(webMcpCall)).toBe(true);
    expect(isWebMcpToolCallEvent(plainCall)).toBe(false);
    expect(isWebMcpToolCallEvent(workflowCall)).toBe(false);
  });
});

describe('unified tool call router', () => {
  it('routes a mixed-family batch in precedence order and keeps refusal pairing', () => {
    const webMcpRoute: WebMcpToolRoute = {
      definitionSignature: 'sig',
      documentId: 'doc-1',
      origin: 'https://example.com',
      tabId: 7,
    };
    const toolCalls: KiloGatewayToolCallRequest[] = [
      { arguments: { element: 'Save' }, id: 'browser-click', name: 'kilo_browser_click' },
      { arguments: {}, id: 'browser-snap', name: 'kilo_browser_snapshot' },
      gatewayCall('webmcp-1', 'search', { query: 'kilo' }),
      { arguments: { workflowId: 'wf-1' }, id: 'workflow-1', name: 'run_workflow' },
      { arguments: { query: 'hi' }, id: 'mcp-1', name: 'mcp_gone_tool' },
      {
        arguments: {
          elementId: 'e1',
          memoryId: 'mem-1',
          query: 'memories',
          snapshotId: 'snap-1',
          textStart: '3',
        },
        id: 'safe-1',
        name: 'search_memories',
      },
      gatewayCall('unknown-1', 'unknown_tool'),
    ];

    const events = toToolCallEvents(
      toolCalls,
      routingContext({
        mode: 'safe',
        webMcpRoutes: new Map([['search', webMcpRoute]]),
      })
    );

    expect(events).toHaveLength(7);
    expect(events).toMatchObject([
      { name: 'kilo_browser_click', type: 'tool-call' },
      { type: 'tool-result' },
      { name: 'kilo_browser_snapshot', type: 'tool-call' },
      { name: 'search', type: 'tool-call' },
      { name: 'run_workflow', type: 'tool-call' },
      { name: 'mcp_gone_tool', type: 'tool-call' },
      { name: 'search_memories', type: 'tool-call' },
    ]);

    expect(events[0]?.id).toBeTypeOf('string');
    expect(events[1]).toStrictEqual(
      expect.objectContaining({
        error:
          'kilo_browser_click is not read-only: safe mode exposes only the Playwright MCP tools the upstream server marks with readOnlyHint, and this tool does not carry it. Switch to danger mode to run it.',
        ok: false,
        toolCallId: events[0]?.id,
        type: 'tool-result',
      })
    );
    expect({
      remoteMcp: events[5],
      safe: events[6],
      webMcp: events[3],
    }).toStrictEqual({
      remoteMcp: {
        arguments: { query: 'hi' },
        id: events[5]?.id,
        name: 'mcp_gone_tool',
        providerToolCallId: 'mcp-1',
        remoteToolName: '',
        serverId: '',
        serverName: '',
        type: 'tool-call',
      },
      safe: {
        id: events[6]?.id,
        memoryId: 'mem-1',
        name: 'search_memories',
        providerToolCallId: 'safe-1',
        query: 'memories',
        tabId: 7,
        type: 'tool-call',
      },
      webMcp: {
        arguments: { query: 'kilo' },
        definitionSignature: 'sig',
        documentId: 'doc-1',
        id: events[3]?.id,
        name: 'search',
        providerToolCallId: 'webmcp-1',
        tabId: 7,
        type: 'tool-call',
        webMcpOrigin: 'https://example.com',
      },
    });
  });

  it('prefers a browser call over a WebMCP route with the same name', () => {
    const events = toToolCallEvents(
      [{ arguments: {}, id: 'call-1', name: 'kilo_browser_snapshot' }],
      routingContext({
        webMcpRoutes: new Map([
          [
            'kilo_browser_snapshot',
            {
              definitionSignature: 'sig',
              documentId: 'doc-1',
              origin: 'https://example.com',
              tabId: 99,
            },
          ],
        ]),
      })
    );

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ name: 'kilo_browser_snapshot', tabId: 7 });
    expect(events[0]).not.toHaveProperty('webMcpOrigin');
  });
});
