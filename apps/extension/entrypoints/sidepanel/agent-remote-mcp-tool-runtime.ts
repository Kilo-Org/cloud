import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { AgentMode, RemoteMcpToolCallEvent } from '@/src/shared/agent-conversation';
import type { RemoteMcpServer } from '@/src/shared/remote-mcp';
import type { RemoteMcpStorageArea } from '@/src/shared/remote-mcp-storage';
import { loadRemoteMcpServer, remoteMcpAuthChanged } from '@/src/shared/remote-mcp-storage';
import type { RemoteMcpToolRoute } from '@/src/shared/remote-mcp-tools';
import {
  capRemoteMcpToolResult,
  MAX_REMOTE_MCP_RESULT_CHARS,
  resolveRemoteMcpToolRoute,
} from '@/src/shared/remote-mcp-tools';
import type { EvalTabResult } from '@/src/shared/tab-debugger';
import { callRemoteMcpTool } from './remote-mcp-client';

type FetchLike = typeof fetch;

const isAvailableServer = (server: RemoteMcpServer | undefined): server is RemoteMcpServer =>
  server !== undefined && server.enabled && server.status === 'connected';

const findAvailableServer = (
  servers: readonly RemoteMcpServer[],
  serverId: string
): RemoteMcpServer | undefined => {
  const server = servers.find(candidate => candidate.id === serverId);
  return isAvailableServer(server) ? server : undefined;
};

const isSameServerConnection = (
  snapshot: RemoteMcpServer,
  persisted: RemoteMcpServer | undefined,
  mode: AgentMode
): persisted is RemoteMcpServer =>
  persisted !== undefined &&
  persisted.enabled &&
  persisted.url === snapshot.url &&
  !remoteMcpAuthChanged(snapshot.auth, persisted.auth) &&
  (mode !== 'safe' || persisted.allowInSafeMode);

export const selectVerifiedRemoteMcpServers = ({
  initialServers,
  liveServers,
  mode,
}: {
  readonly initialServers: readonly RemoteMcpServer[];
  readonly liveServers: readonly RemoteMcpServer[];
  readonly mode: AgentMode;
}): RemoteMcpServer[] =>
  initialServers.flatMap(initial => {
    const live = liveServers.find(current => current.id === initial.id);
    return live !== undefined &&
      live.url === initial.url &&
      !remoteMcpAuthChanged(initial.auth, live.auth) &&
      (mode !== 'safe' || live.allowInSafeMode)
      ? [live]
      : [];
  });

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
  fetch: fetchFn,
  mode,
  routes,
  servers,
  signal,
  storageArea,
}: {
  readonly event: RemoteMcpToolCallEvent;
  readonly fetch: FetchLike;
  readonly mode: AgentMode;
  readonly routes: ReadonlyMap<string, RemoteMcpToolRoute>;
  readonly servers: readonly RemoteMcpServer[];
  readonly signal?: AbortSignal | undefined;
  readonly storageArea?: RemoteMcpStorageArea | undefined;
}): Promise<EvalTabResult> => {
  const resolution = resolveRemoteMcpToolRoute(routes, event.name);

  if (!resolution.ok) {
    return { error: resolution.error, ok: false };
  }

  const unavailable = { error: `Remote MCP tool ${event.name} is no longer available.`, ok: false };
  const snapshotServer = findAvailableServer(servers, resolution.route.serverId);

  if (snapshotServer === undefined || (mode === 'safe' && !snapshotServer.allowInSafeMode)) {
    return unavailable;
  }

  let server = snapshotServer;
  if (storageArea !== undefined) {
    let persisted: RemoteMcpServer | undefined = undefined;
    try {
      persisted = await loadRemoteMcpServer(storageArea, snapshotServer.id);
    } catch {
      return unavailable;
    }
    /*
     * Connection status comes from the verified live snapshot. Mount refresh
     * publishes a reconnected server before its batch storage write lands, so
     * the persisted status can still be stale while the server is callable.
     * Removal, disabling, URL changes and credential changes still block calls.
     */
    if (!isSameServerConnection(snapshotServer, persisted, mode)) {
      return unavailable;
    }
    server = persisted;
  }

  const raw = await callRemoteMcpTool({
    arguments: event.arguments,
    fetch: fetchFn,
    route: resolution.route,
    server,
    ...(signal === undefined ? {} : { signal }),
    ...(storageArea === undefined ? {} : { storageArea }),
  });

  if (raw.isError === true) {
    return { error: getMcpErrorText(raw).slice(0, MAX_REMOTE_MCP_RESULT_CHARS), ok: false };
  }

  return { ok: true, value: capRemoteMcpToolResult(raw) };
};
