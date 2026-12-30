import { type Tool } from '@kilocode/harness-sdk';
import {
  type RemoteMcpClientDeps,
  type RemoteMcpOfferedTool,
} from '@kilocode/harness-sdk/plugins/remote-mcp';

import { type StoredRemoteMcpServer } from './remote-mcp-store';

/**
 * The join between the stored servers and what their discovery answered, as
 * pure functions: `remote-mcp.ts` holds the discovery, and these say what each
 * server looks like and which tools a chat may name.
 */

/** Why a discovery answered as it did: only `ready` contributes tools, views or reuse. */
type RemoteMcpOutcome = 'ready' | 'failed' | 'signIn';

/** Why a server's tools are, or are not, on hand. */
type RemoteMcpStatus = 'idle' | 'connecting' | RemoteMcpOutcome;

/** One server's discovery result, keyed by the server's id. */
export type RemoteMcpDiscovery = {
  readonly tools: readonly Tool[];
  /** The MCP Apps view a tool carries, by the name the model calls the tool by. */
  readonly views: ReadonlyMap<string, RemoteMcpToolView>;
  /** The tools as the server names them, which is what a view calls them by. */
  readonly serverTools: readonly string[];
  /**
   * The exact deps this discovery ran with, reused by views and bridges so
   * they share the discovery's pooled session instead of opening another.
   */
  readonly deps?: RemoteMcpClientDeps;
  /**
   * Why the discovery answered as it did. Only `ready` contributes tools,
   * views or reusable answers; `signIn` asks the person for credentials and
   * `failed` is a transient failure the row can retry.
   */
  readonly outcome: RemoteMcpOutcome;
};

/**
 * The view one discovered tool carries.
 *
 * The model calls the tool by `mcp_<server>_<tool>`; the view calls it by the
 * server's own name, and reads it from the uri the server attached. Both are
 * kept beside the discovery because the transcript draws the call by the name
 * the model used.
 */
export type RemoteMcpToolView = {
  readonly serverId: string;
  readonly serverToolName: string;
  readonly resourceUri: string;
};

/** What one server looks like to whoever draws it. */
export type RemoteMcpServerState = {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly enabled: boolean;
  readonly status: RemoteMcpStatus;
  readonly toolCount: number;
  readonly retryable: boolean;
};

/** The state a server is drawn in, with every field named once. */
function stateOf(
  server: Pick<StoredRemoteMcpServer, 'id' | 'name' | 'url' | 'enabled'>,
  fields: {
    readonly status: RemoteMcpStatus;
    readonly toolCount: number;
    readonly retryable: boolean;
  }
): RemoteMcpServerState {
  return {
    id: server.id,
    name: server.name,
    url: server.url,
    enabled: server.enabled,
    status: fields.status,
    toolCount: fields.toolCount,
    retryable: fields.retryable,
  };
}

/**
 * The state of every stored server, joined with what has been discovered.
 *
 * A disabled server is always `idle` with no tools, whatever a stale entry
 * says: it is the list that decides, and the entry is left for `reconcile` to
 * drop. A failed discovery and one that answered with no tools are both
 * retryable, so a screen never leaves a server that was asked without tools and
 * without a way to ask it again.
 */
export function remoteServerStates(
  servers: readonly StoredRemoteMcpServer[],
  discovered: ReadonlyMap<string, RemoteMcpDiscovery>
): RemoteMcpServerState[] {
  return servers.map(server => {
    if (!server.enabled) {
      return stateOf(server, { status: 'idle', toolCount: 0, retryable: false });
    }
    const found = discovered.get(server.id);
    if (found === undefined) {
      return stateOf(server, { status: 'idle', toolCount: 0, retryable: false });
    }
    if (found.outcome === 'signIn') {
      return stateOf(server, { status: 'signIn', toolCount: 0, retryable: false });
    }
    if (found.outcome === 'failed') {
      return stateOf(server, { status: 'failed', toolCount: 0, retryable: true });
    }
    const toolCount = found.tools.length;
    return stateOf(server, { status: 'ready', toolCount, retryable: toolCount === 0 });
  });
}

/** The same server, drawn as one whose discovery is running now. */
export function connectingOf(state: RemoteMcpServerState): RemoteMcpServerState {
  return stateOf(state, { status: 'connecting', toolCount: 0, retryable: false });
}

/**
 * What the enabled servers whose discovery answered offered, in stored order.
 * A disabled server is left out whatever a cached entry says, because it is the
 * list that decides and the entry is left for `reconcile` to drop. A server
 * with no entry has not been asked yet, and a failed or sign-in discovery is a
 * server the app cannot currently use, so none of them has an answer to offer.
 */
function answeredDiscoveries(
  servers: readonly StoredRemoteMcpServer[],
  discovered: ReadonlyMap<string, RemoteMcpDiscovery>
): readonly RemoteMcpDiscovery[] {
  const answered: RemoteMcpDiscovery[] = [];
  for (const server of servers) {
    const found = server.enabled ? discovered.get(server.id) : undefined;
    if (found?.outcome === 'ready') {
      answered.push(found);
    }
  }
  return answered;
}

/**
 * The tools of the enabled servers that were discovered, in list order.
 *
 * A disabled server contributes nothing even if it has a cached entry, and a
 * failed discovery contributes nothing even when it answered with tools
 * earlier: the union is only ever a server the app can currently reach.
 *
 * A tool name has one owner. Two servers can offer the same name, because the
 * server names its tools itself and the harness only prefixes them, so the list
 * keeps the first tool for each name and leaves the later ones out. A call is
 * resolved against the first tool with its name, so this is the list it answers
 * from: what the model is offered and what it gets back are one set.
 */
export function remoteServerToolsFor(
  servers: readonly StoredRemoteMcpServer[],
  discovered: ReadonlyMap<string, RemoteMcpDiscovery>
): readonly Tool[] {
  const tools: Tool[] = [];
  const seen = new Set<string>();
  for (const found of answeredDiscoveries(servers, discovered)) {
    for (const tool of found.tools) {
      const name = tool.definition.name;
      if (!seen.has(name)) {
        seen.add(name);
        tools.push(tool);
      }
    }
  }
  return tools;
}

/**
 * A tool contributes a view only when the server attached a `uiResourceUri`,
 * keyed by the name the model calls the tool by.
 */
export function discoveryOf(
  serverId: string,
  tools: readonly RemoteMcpOfferedTool[],
  deps?: RemoteMcpClientDeps
): RemoteMcpDiscovery {
  const views = new Map<string, RemoteMcpToolView>();
  for (const tool of tools) {
    const uri = tool.uiResourceUri;
    if (uri !== undefined) {
      views.set(tool.definition.name, {
        serverId,
        serverToolName: tool.serverToolName,
        resourceUri: uri,
      });
    }
  }
  return {
    outcome: 'ready',
    tools,
    views,
    serverTools: tools.map(tool => tool.serverToolName),
    ...(deps === undefined ? {} : { deps }),
  };
}

/**
 * The views the enabled servers' discovered tools carry, by the name the model
 * calls each tool by. A disabled, failed or sign-in server contributes none,
 * which is the same rule its tools follow.
 *
 * The name has the one owner the tool list gave it: the first server to offer
 * it. The seen set covers every tool a server offers, not only the ones that
 * carry a view, so a shadowed tool leaves no view behind even when the tool
 * that survives it carries none, and a later server's view never replaces an
 * earlier server's.
 */
export function remoteServerViewsFor(
  servers: readonly StoredRemoteMcpServer[],
  discovered: ReadonlyMap<string, RemoteMcpDiscovery>
): ReadonlyMap<string, RemoteMcpToolView> {
  const views = new Map<string, RemoteMcpToolView>();
  const seen = new Set<string>();
  for (const found of answeredDiscoveries(servers, discovered)) {
    for (const tool of found.tools) {
      const name = tool.definition.name;
      if (!seen.has(name)) {
        seen.add(name);
        const view = found.views.get(name);
        if (view !== undefined) {
          views.set(name, view);
        }
      }
    }
  }
  return views;
}

/** The inputs a publication is derived from, with a revision for in-place discovery and attempt changes. */
export type RemoteMcpPublicationInputs = {
  readonly servers: readonly StoredRemoteMcpServer[];
  readonly discovered: ReadonlyMap<string, RemoteMcpDiscovery>;
  readonly attempts: { readonly has: (id: string) => boolean };
  readonly revision: number;
};

/** Everything a screen and a session read from the current publication. */
export type RemoteMcpPublication = {
  readonly states: readonly RemoteMcpServerState[];
  readonly tools: readonly Tool[];
  readonly toolNames: readonly string[];
  readonly views: ReadonlyMap<string, RemoteMcpToolView>;
};

/** The publication together with the exact inputs it was derived from. */
export type RemoteMcpPublicationSnapshot = RemoteMcpPublication & {
  readonly inputs: RemoteMcpPublicationInputs;
};

/** The next publication and whether any observable part of it changed. */
export type RemoteMcpPublicationUpdate = {
  readonly snapshot: RemoteMcpPublicationSnapshot;
  readonly changed: boolean;
};

function sameState(left: RemoteMcpServerState, right: RemoteMcpServerState): boolean {
  return (
    left.id === right.id &&
    left.name === right.name &&
    left.url === right.url &&
    left.enabled === right.enabled &&
    left.status === right.status &&
    left.toolCount === right.toolCount &&
    left.retryable === right.retryable
  );
}

function sameStates(
  left: readonly RemoteMcpServerState[],
  right: readonly RemoteMcpServerState[]
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  return left.every((state, index) => {
    const other = right[index];
    return other !== undefined && sameState(state, other);
  });
}

function sameTools(left: readonly Tool[], right: readonly Tool[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  return left.every((tool, index) => tool === right[index]);
}

function sameNames(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  return left.every((name, index) => name === right[index]);
}

function sameViews(
  left: ReadonlyMap<string, RemoteMcpToolView>,
  right: ReadonlyMap<string, RemoteMcpToolView>
): boolean {
  if (left.size !== right.size) {
    return false;
  }
  for (const [name, view] of left) {
    if (right.get(name) !== view) {
      return false;
    }
  }
  return true;
}

/**
 * Derives the publication for the current inputs, reusing every unchanged
 * snapshot, tool, name and view identity from the previous one.
 *
 * When the exact inputs (including the discovery/attempt revision) are the same
 * as the previous snapshot, nothing is derived at all. A changed server list
 * that leaves the visible publication untouched — such as a token-only edit —
 * still reuses the previous references and reports no change, so subscribers
 * are not notified and React sees stable snapshots. A real change keeps every
 * unchanged part by reference and replaces only what actually changed.
 */
export function updateRemoteMcpPublication(
  previous: RemoteMcpPublicationSnapshot | undefined,
  inputs: RemoteMcpPublicationInputs
): RemoteMcpPublicationUpdate {
  if (
    previous !== undefined &&
    previous.inputs.revision === inputs.revision &&
    previous.inputs.servers === inputs.servers &&
    previous.inputs.discovered === inputs.discovered &&
    previous.inputs.attempts === inputs.attempts
  ) {
    return { snapshot: previous, changed: false };
  }

  const candidateStates = remoteServerStates(inputs.servers, inputs.discovered).map(state =>
    inputs.attempts.has(state.id) && state.status === 'idle' ? connectingOf(state) : state
  );
  const candidateTools = remoteServerToolsFor(inputs.servers, inputs.discovered);
  const candidateNames = candidateTools.map(tool => tool.definition.name);
  const candidateViews = remoteServerViewsFor(inputs.servers, inputs.discovered);

  const states =
    previous !== undefined && sameStates(previous.states, candidateStates)
      ? previous.states
      : candidateStates;
  const tools =
    previous !== undefined && sameTools(previous.tools, candidateTools)
      ? previous.tools
      : candidateTools;
  const toolNames =
    previous !== undefined && sameNames(previous.toolNames, candidateNames)
      ? previous.toolNames
      : candidateNames;
  const views =
    previous !== undefined && sameViews(previous.views, candidateViews)
      ? previous.views
      : candidateViews;

  const changed =
    previous === undefined ||
    states !== previous.states ||
    tools !== previous.tools ||
    toolNames !== previous.toolNames ||
    views !== previous.views;

  return {
    snapshot: {
      states,
      tools,
      toolNames,
      views,
      inputs: {
        servers: inputs.servers,
        discovered: inputs.discovered,
        attempts: inputs.attempts,
        revision: inputs.revision,
      },
    },
    changed,
  };
}
