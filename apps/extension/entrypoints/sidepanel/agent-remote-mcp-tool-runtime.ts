import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { AgentMode, RemoteMcpToolCallEvent } from '@/src/shared/agent-conversation';
import type { RemoteMcpServer } from '@/src/shared/remote-mcp';
import { loadRemoteMcpStore } from '@/src/shared/remote-mcp-storage';
import type { RemoteMcpStorageArea } from '@/src/shared/remote-mcp-storage';
import type { RemoteMcpToolRoute } from '@/src/shared/remote-mcp-tools';
import {
  capRemoteMcpToolResult,
  MAX_REMOTE_MCP_RESULT_CHARS,
  resolveRemoteMcpToolRoute,
} from '@/src/shared/remote-mcp-tools';
import type { EvalTabResult } from '@/src/shared/tab-debugger';
import { callRemoteMcpTool } from './remote-mcp-client';

type FetchLike = typeof fetch;

const getMcpErrorText = (result: CallToolResult): string => {
  const text = result.content
    .flatMap(part => (part.type === 'text' && part.text.length > 0 ? [part.text] : []))
    .join('\n');

  return text.length > 0 ? text : 'Remote MCP tool call failed.';
};

const unavailable = (name: string): EvalTabResult => ({
  error: `Remote MCP tool ${name} is no longer available.`,
  ok: false,
});

const isUsableServer = (
  server: RemoteMcpServer | undefined,
  route: RemoteMcpToolRoute,
  mode: AgentMode | undefined
): server is RemoteMcpServer =>
  server !== undefined &&
  server.enabled &&
  server.status === 'connected' &&
  (mode === 'dangerous' || server.allowInSafeMode) &&
  server.cachedTools.some(tool => tool.name === route.remoteToolName);

/*
 * Resolve the route and validate against the current server configuration, run
 * the tool via the PLAIN fetch (never the Kilo gateway fetch — that would leak
 * the user's Kilo token to a third party), and cap the result before it enters
 * conversation history. Stale or unavailable calls return a normal tool error
 * rather than throwing.
 */
export const executeRemoteMcpToolCall = async ({
  event,
  fetch: fetchFn,
  mode,
  routes,
  servers,
  signal,
  storageArea,
}: {
  readonly event: RemoteMcpToolCallEvent;
  readonly fetch: FetchLike;
  readonly mode?: AgentMode | undefined;
  readonly routes: ReadonlyMap<string, RemoteMcpToolRoute>;
  readonly servers: readonly RemoteMcpServer[];
  readonly signal?: AbortSignal | undefined;
  readonly storageArea?: RemoteMcpStorageArea | undefined;
}): Promise<EvalTabResult> => {
  const resolution = resolveRemoteMcpToolRoute(routes, event.name);

  if (!resolution.ok) {
    return { error: resolution.error, ok: false };
  }

  const server = servers.find(candidate => candidate.id === resolution.route.serverId);

  if (!isUsableServer(server, resolution.route, mode)) {
    return unavailable(event.name);
  }

  let activeServer = server;
  if (storageArea !== undefined) {
    let storedServers: readonly RemoteMcpServer[] = [];
    try {
      const loaded = await loadRemoteMcpStore(storageArea);
      storedServers = loaded.servers;
    } catch {
      return unavailable(event.name);
    }
    const storedServer = storedServers.find(
      candidate => candidate.id === resolution.route.serverId
    );
    if (
      !isUsableServer(storedServer, resolution.route, mode) ||
      storedServer.url !== server.url ||
      storedServer.slug !== server.slug
    ) {
      return unavailable(event.name);
    }
    activeServer = storedServer;
  }

  const raw = await callRemoteMcpTool({
    arguments: event.arguments,
    fetch: fetchFn,
    route: resolution.route,
    server: activeServer,
    ...(signal === undefined ? {} : { signal }),
    ...(storageArea === undefined ? {} : { storageArea }),
  });

  if (raw.isError === true) {
    return { error: getMcpErrorText(raw).slice(0, MAX_REMOTE_MCP_RESULT_CHARS), ok: false };
  }

  return { ok: true, value: capRemoteMcpToolResult(raw) };
};
