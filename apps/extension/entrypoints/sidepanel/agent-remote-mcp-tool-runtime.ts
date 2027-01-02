import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { AgentMode, RemoteMcpToolCallEvent } from '@/src/shared/agent-conversation';
import type { RemoteMcpServer } from '@/src/shared/remote-mcp';
import { loadRemoteMcpStore } from '@/src/shared/remote-mcp-storage';
import { normalizeRemoteMcpUrl } from '@/src/shared/remote-mcp-url';
import type { RemoteMcpStorageArea } from '@/src/shared/remote-mcp-storage';
import type { RemoteMcpToolRoute } from '@/src/shared/remote-mcp-tools';
import {
  buildRemoteMcpToolDefinitions,
  capRemoteMcpToolResult,
  MAX_REMOTE_MCP_RESULT_CHARS,
  resolveRemoteMcpToolRoute,
} from '@/src/shared/remote-mcp-tools';
import type { EvalTabResult } from '@/src/shared/tab-debugger';
import { callRemoteMcpTool } from './remote-mcp-client';

type FetchLike = typeof fetch;

const sameServerUrl = (left: string, right: string): boolean => {
  try {
    return normalizeRemoteMcpUrl(left) === normalizeRemoteMcpUrl(right);
  } catch {
    return false;
  }
};

const loadServersWithAbort = async (
  storageArea: RemoteMcpStorageArea,
  signal: AbortSignal | undefined
) => {
  if (signal === undefined) {
    return loadRemoteMcpStore(storageArea);
  }
  const load = loadRemoteMcpStore(storageArea);
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => {
    aborted.reject(new Error('Remote MCP revalidation aborted.'));
  };
  if (signal.aborted) {
    onAbort();
  } else {
    signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    return await Promise.race([load, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
};

const getMcpErrorText = (result: CallToolResult): string => {
  const text = result.content
    .flatMap(part => (part.type === 'text' && part.text.length > 0 ? [part.text] : []))
    .join('\n');

  return text.length > 0 ? text : 'Remote MCP tool call failed.';
};

/*
 * Resolve the route + server snapshot, run the tool via the PLAIN fetch (never
 * the Kilo gateway fetch — that would leak the user's Kilo token to a third
 * party), and cap the result before it enters conversation history. Stale or
 * unavailable calls return a normal tool error rather than throwing.
 */
export const executeRemoteMcpToolCall = async ({
  event,
  expectedServerUrls,
  fetch: fetchFn,
  mode,
  routes,
  servers,
  signal,
  storageArea,
}: {
  readonly event: RemoteMcpToolCallEvent;
  readonly expectedServerUrls?: ReadonlyMap<string, string> | undefined;
  readonly fetch: FetchLike;
  readonly mode?: AgentMode | undefined;
  readonly routes: ReadonlyMap<string, RemoteMcpToolRoute>;
  readonly servers: readonly RemoteMcpServer[];
  readonly signal?: AbortSignal | undefined;
  readonly storageArea?: RemoteMcpStorageArea | undefined;
}): Promise<EvalTabResult> => {
  const unavailable: EvalTabResult = {
    error: `Remote MCP tool ${event.name} is no longer available.`,
    ok: false,
  };
  const isAborted = (): boolean => signal?.aborted === true;

  if (isAborted()) {
    return unavailable;
  }

  let currentServers = servers;
  if (storageArea !== undefined) {
    try {
      const loaded = await loadServersWithAbort(storageArea, signal);
      if (isAborted()) {
        return unavailable;
      }
      currentServers = loaded.servers;
    } catch {
      return unavailable;
    }
  }

  const resolution = resolveRemoteMcpToolRoute(routes, event.name);

  if (!resolution.ok) {
    return unavailable;
  }

  const currentRoutes = buildRemoteMcpToolDefinitions({
    mode: mode ?? 'dangerous',
    servers: currentServers,
  }).routes;
  const currentResolution = resolveRemoteMcpToolRoute(currentRoutes, event.name);

  if (!currentResolution.ok) {
    return unavailable;
  }

  const currentRoute = currentResolution.route;
  if (
    currentRoute.serverId !== resolution.route.serverId ||
    currentRoute.remoteToolName !== resolution.route.remoteToolName
  ) {
    return unavailable;
  }

  const currentServer = currentServers.find(candidate => candidate.id === currentRoute.serverId);

  if (
    currentServer === undefined ||
    !currentServer.enabled ||
    currentServer.status !== 'connected'
  ) {
    return unavailable;
  }

  const snapshotServer = servers.find(candidate => candidate.id === resolution.route.serverId);
  if (snapshotServer === undefined || !sameServerUrl(snapshotServer.url, currentServer.url)) {
    return unavailable;
  }

  if (expectedServerUrls !== undefined) {
    const expectedUrl = expectedServerUrls.get(currentRoute.serverId);
    if (expectedUrl === undefined || !sameServerUrl(expectedUrl, currentServer.url)) {
      return unavailable;
    }
  }

  const raw = await callRemoteMcpTool({
    arguments: event.arguments,
    fetch: fetchFn,
    route: currentRoute,
    server: currentServer,
    ...(signal === undefined ? {} : { signal }),
    ...(storageArea === undefined ? {} : { storageArea }),
  });

  if (raw.isError === true) {
    return { error: getMcpErrorText(raw).slice(0, MAX_REMOTE_MCP_RESULT_CHARS), ok: false };
  }

  return { ok: true, value: capRemoteMcpToolResult(raw) };
};
