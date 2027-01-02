/* eslint-disable max-lines -- the scoped per-server pass shares the cache, generation fence and snapshot state of the unscoped pass. */
import { Effect } from 'effect';
import { type Tool } from '@kilocode/harness-sdk';
import {
  type RemoteMcpApp,
  type RemoteMcpAppContext,
  type RemoteMcpClientDeps,
  RemoteMcpError,
  type RemoteMcpOfferedTool,
  remoteMcpTools,
} from '@kilocode/harness-sdk/plugins/remote-mcp';

import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { connectionRefusesWrites } from '@/lib/hooks/use-offline-banner-state';
import { isExpectedMcpAnswer, withRemoteMcpFetchMarking } from '@/lib/telemetry/mcp-sse-probe';
import { createNetworkErrorFetch } from '@/lib/telemetry/network-errors';

import {
  forgetCallResults,
  forgetCallResultsFor,
  rememberCallResult,
} from './remote-mcp-call-results';
import {
  armCooldown,
  bumpRevision,
  clearCooldown,
  configOf,
  forgetCache,
  isCoolingDown,
  observedConfigs,
  reconcile,
  revisionOf,
} from './remote-mcp-cache';
import { credentialDeps, serverValue } from './remote-mcp-credentials';
import { remoteMcpFetch } from './remote-mcp-fetch';
import {
  discoveryOf,
  type RemoteMcpDiscovery,
  type RemoteMcpPublicationSnapshot,
  type RemoteMcpServerState,
  type RemoteMcpToolView,
  updateRemoteMcpPublication,
} from './remote-mcp-state';
import {
  forgetViewDocuments,
  forgetViewDocumentsFor,
  openViewBridge,
  readViewDocument,
  type RemoteMcpViewDocument,
  type RemoteMcpViewSource,
} from './remote-mcp-views';
import {
  getRemoteMcpServersHasLoaded,
  listRemoteMcpServers,
  type StoredRemoteMcpServer,
  subscribeRemoteMcpServerMutations,
  subscribeRemoteMcpServers,
  whenRemoteMcpServersLoaded,
} from './remote-mcp-store';
import {
  forgetRemoteMcpCallViews,
  forgetRemoteMcpCallViewsFor,
  publishRemoteMcpViews,
  rememberRemoteMcpCallView,
} from './remote-mcp-surface';
import { type ChatPlace } from './scope';

/**
 * The remote MCP servers a person added, discovered for the tools they offer.
 *
 * The app owns the list (see `remote-mcp-store.ts`); the harness knows one
 * server at a time and discovers what it offers. This module is the join: it
 * reads the stored list, connects to each enabled server with the SDK's
 * `remoteMcpTools`, and keeps the answer per server so a screen can draw it and
 * a session can be opened with the names.
 *
 * The token is never held here (see `remote-mcp-credentials.ts`). It is read from the stored server by id each
 * time the accessor is asked, so a rotated one is used rather than the one
 * captured at discovery, and a discovery is cached against its own server's
 * config — never against a token, never against the account alone. A disabled
 * server contributes no tool and no name, and its cached tools are dropped the
 * moment it is disabled. A change to one server invalidates that server only:
 * the other servers keep their tools, their views and their in-flight
 * discoveries.
 *
 * The token is never logged.
 */

/** The discovery running for one server, and the config and generation it is for. */
type DiscoveryAttempt = { readonly generation: number; readonly config: string };

/**
 * Whether a discovery is the one an open makes or the one a person asked for.
 * A Retry gets the longer deadline because the person is waiting on it, and the
 * failure is the thing being given another chance.
 */
export type RemoteMcpRequest = {
  readonly retry?: boolean;
  /**
   * The one server a person's action is about. When present, only that enabled
   * server is discovered and waited on, so an action on one row never fans out
   * to unrelated rows.
   */
  readonly serverId?: string;
};

const AUTOMATIC_TIMEOUT_MS = 4000;
const RETRY_TIMEOUT_MS = 15_000;

/**
 * The Expo fetch client does not pass through the global fetch wrapper
 * installed by error reporting, so compose the same network-error observation
 * here before marking remote MCP requests.
 */
const observedRemoteMcpFetch = createNetworkErrorFetch(remoteMcpFetch, {
  source: 'fetch',
  isExpectedAnswer: isExpectedMcpAnswer,
});

/**
 * A view's document is read while the row that draws it is on screen, so it is
 * bounded like a discovery rather than like a tool call: a server that does not
 * answer leaves the row with its Retry, not a minute of waiting.
 */
const VIEW_READ_TIMEOUT_MS = 15_000;

/** The deadline one discovery gets: the Retry's is the caller's own ask. */
const deadlineFor = (request: RemoteMcpRequest): number =>
  request.retry === true ? RETRY_TIMEOUT_MS : AUTOMATIC_TIMEOUT_MS;

/** The snapshot React draws. Replaced whole, so a watcher can compare it by reference. */
let snapshot: readonly RemoteMcpServerState[] = [];
const listeners = new Set<() => void>();

/** The current publication and the revision of its in-place discovery/attempt inputs. */
let publication: RemoteMcpPublicationSnapshot | undefined = undefined;
let publicationRevision = 0;

/** What has been discovered, keyed by server id and valid for that server's observed config. */
let discovered = new Map<string, RemoteMcpDiscovery>();

/** The account and place the current `discovered` map and every recorded config belong to. */
let scopeKey: string | undefined = undefined;

/**
 * The discovery running for each server: the canonical in-flight registry for
 * duplicate suppression, `connecting` state and pass joining. Each entry keeps
 * the attempt identity, the pass key of an unscoped ask (undefined for a scoped
 * ask) and the promise a caller joins.
 */
type RunningDiscovery = {
  readonly attempt: DiscoveryAttempt;
  readonly key: string | undefined;
  readonly promise: Promise<void>;
};

const running = new Map<string, RunningDiscovery>();

/** The open MCP App bridges, keyed by server id, so revocation can close them. */
const openApps = new Map<string, Set<RemoteMcpApp>>();

/**
 * Bumped by `forgetRemoteMcp` and by an account or place change, so a discovery
 * that outlived either cannot publish over the state that now holds. A change
 * to one server's config does not bump it: that server's attempt is what
 * `discover` refuses instead.
 */
let generation = 0;

/** The account and place a caller belongs to, which is what a whole reset answers. */
function scopeOf(place: ChatPlace): string {
  return `${place.chatScope}\u0000${String(currentAuthEpoch())}`;
}

/** Which pass a caller joins: the account/place and every server's config. A token is never part of it. */
function keyFor(place: ChatPlace): string {
  const configs = listRemoteMcpServers().map(server => `${server.id}\u001F${configOf(server)}`);
  return `${scopeOf(place)}\u0000${configs.join('\u001E')}`;
}

/** The deps one discovery runs with. */
function depsFor(
  server: StoredRemoteMcpServer,
  timeoutMs: number,
  attempt: DiscoveryAttempt
): RemoteMcpClientDeps {
  const epoch = currentAuthEpoch();
  const revision = revisionOf(server.id);
  const active = (): boolean => {
    if (
      isSignOutActive() ||
      currentAuthEpoch() !== epoch ||
      attempt.generation !== generation ||
      revisionOf(server.id) !== revision
    ) {
      return false;
    }
    const current = listRemoteMcpServers().find(entry => entry.id === server.id);
    return current !== undefined && current.enabled && configOf(current) === attempt.config;
  };
  const unavailable = (): RemoteMcpError =>
    new RemoteMcpError({
      serverId: server.id,
      kind: 'unauthorized',
      cause: 'the server is no longer active',
    });
  const marked: RemoteMcpClientDeps['fetch'] = withRemoteMcpFetchMarking(
    observedRemoteMcpFetch,
    server.url
  );
  const credentials = credentialDeps(server);
  const read = credentials.token;
  const token =
    read === undefined ? undefined : () => (active() ? read() : Effect.fail(unavailable()));
  return {
    ...credentials,
    ...(token === undefined ? {} : { token }),
    fetch: (url, init) => (active() ? marked(url, init) : Promise.reject(unavailable())),
    discoverTimeoutMs: timeoutMs,
    onCallFailure: error => {
      if (active()) {
        lostConnection(server, attempt)(error);
      }
    },
    onCallResult: answered => {
      if (!active()) {
        return;
      }
      rememberCallResult(answered, { serverId: server.id, config: attempt.config });
      const found = discovered.get(server.id);
      if (found?.outcome !== 'ready') {
        return;
      }
      for (const [toolName, view] of found.views) {
        if (view.serverToolName === answered.tool) {
          rememberRemoteMcpCallView(answered.callId, {
            toolName,
            serverId: view.serverId,
            serverToolName: view.serverToolName,
            resourceUri: view.resourceUri,
            config: attempt.config,
          });
          break;
        }
      }
    },
  };
}

/** What a failed discovery or call leaves: an OAuth server that refused needs a person. */
function failureOf(server: StoredRemoteMcpServer, error: RemoteMcpError): RemoteMcpDiscovery {
  const nothing = { tools: [], views: new Map<string, RemoteMcpToolView>(), serverTools: [] };
  return server.auth.type === 'oauth' && error.kind === 'unauthorized'
    ? { ...nothing, outcome: 'signIn' }
    : { ...nothing, outcome: 'failed' };
}

/**
 * A call that did not reach the server, published as that server's failure.
 *
 * The answer that just stopped being true is dropped rather than covered up:
 * a discovery is served from `discovered` and the whole point of the Retry is
 * to reach the server again. A sign-out, or an edit to the server while the
 * call was out, wins: its failure is not published under the config that now
 * holds, which is a different endpoint.
 */
function lostConnection(
  server: StoredRemoteMcpServer,
  attempt: DiscoveryAttempt
): (error: RemoteMcpError) => void {
  return error => {
    if (attempt.generation !== generation || observedConfigs.get(server.id) !== attempt.config) {
      return;
    }
    armCooldown(server.id);
    discovered.set(server.id, failureOf(server, error));
    publicationRevision += 1;
    publish();
  };
}

/** One server's discovery, recorded where a screen and a session can read it. */
async function discover(
  server: StoredRemoteMcpServer,
  timeoutMs: number,
  attempt: DiscoveryAttempt
): Promise<void> {
  const deps = depsFor(server, timeoutMs, attempt);
  const outcome = await Effect.runPromise(
    remoteMcpTools(serverValue(server), deps).pipe(
      Effect.match({
        onFailure: (error: RemoteMcpError) => ({ ok: false as const, error }),
        onSuccess: (tools: readonly RemoteMcpOfferedTool[]) => ({ ok: true as const, tools }),
      }),
      Effect.catchCause(cause =>
        Effect.succeed({
          ok: false as const,
          error: new RemoteMcpError({ serverId: server.id, kind: 'unreachable', cause }),
        })
      )
    )
  );
  /* A sign-out, or an edit to the server, between the request and the answer
     superseded this discovery: the row belongs to another attempt, so what this
     one answered must not be published, and it must not be cleared either. */
  if (running.get(server.id)?.attempt !== attempt) {
    return;
  }
  running.delete(server.id);
  if (outcome.ok && outcome.tools.length > 0) {
    clearCooldown(server.id);
  } else {
    armCooldown(server.id);
  }
  discovered.set(
    server.id,
    outcome.ok ? discoveryOf(server.id, outcome.tools, deps) : failureOf(server, outcome.error)
  );
  publicationRevision += 1;
  publish();
}

function publish(): void {
  const previous = publication;
  const update = updateRemoteMcpPublication(previous, {
    servers: listRemoteMcpServers(),
    discovered,
    attempts: running,
    revision: publicationRevision,
  });
  publication = update.snapshot;
  snapshot = update.snapshot.states;
  if (
    previous === undefined ||
    previous.views !== update.snapshot.views ||
    previous.inputs.servers !== update.snapshot.inputs.servers
  ) {
    const configs = new Map(
      update.snapshot.inputs.servers.map(server => [server.id, configOf(server)])
    );
    publishRemoteMcpViews(update.snapshot.views, configs);
  }
  if (!update.changed) {
    return;
  }
  for (const listener of listeners) {
    listener();
  }
}

/**
 * Drops what a store change made stale: the cache names each server whose config
 * moved on, and only those answers are dropped here, so a change to one server
 * costs the others nothing.
 */
function dropStaleAnswers(): void {
  const stale = reconcile(listRemoteMcpServers());
  for (const id of stale) {
    discovered.delete(id);
    closeAppsFor(id);
    running.delete(id);
    forgetViewDocumentsFor(id);
    forgetCallResultsFor(id);
    forgetRemoteMcpCallViewsFor(id);
  }
  if (stale.length > 0) {
    publicationRevision += 1;
  }
}

async function closeApp(app: RemoteMcpApp): Promise<void> {
  try {
    await app.close();
  } catch {
    // Closing is best-effort: the bridge is already gone from the tracked set.
  }
}

/** Closes one server's open bridges, removing them from the tracked set. */
function closeAppsFor(id: string): void {
  const apps = openApps.get(id);
  if (apps === undefined) {
    return;
  }
  openApps.delete(id);
  for (const app of apps) {
    void closeApp(app);
  }
}

/** Closes every open bridge, as forgetRemoteMcp and a scope change do. */
function closeAllApps(): void {
  for (const id of openApps.keys()) {
    closeAppsFor(id);
  }
}

function unregisterApp(id: string, app: RemoteMcpApp): void {
  const apps = openApps.get(id);
  if (apps === undefined) {
    return;
  }
  apps.delete(app);
  if (apps.size === 0) {
    openApps.delete(id);
  }
}

/**
 * Whether an entry is the answer a later ask may reuse.
 *
 * A server that named tools keeps them for the config and the account, so the
 * next chat does not open a second connection for the same list. A failed,
 * sign-in or empty discovery is reused only during its cooldown, so an automatic open
 * stops paying the discovery timeout on every chat while the next ask after
 * the cooldown still recovers from a transient outage or a mid-deploy catalog.
 * A person's Retry ignores the cooldown immediately.
 */
function reusable(id: string, found: RemoteMcpDiscovery | undefined, retry: boolean): boolean {
  return (
    found !== undefined &&
    ((found.outcome === 'ready' && found.tools.length > 0) || (!retry && isCoolingDown(id)))
  );
}

/**
 * The servers an automatic ask found offline, recorded as failed rather than
 * connected to: the row offers a Retry, and the next open asks them again.
 */
function failOffline(servers: readonly StoredRemoteMcpServer[]): readonly RemoteMcpServerState[] {
  for (const server of servers) {
    discovered.set(server.id, {
      tools: [],
      views: new Map(),
      serverTools: [],
      outcome: 'failed',
    });
  }
  publicationRevision += 1;
  publish();
  return snapshot;
}

/**
 * Installs one server's running entry and bumps its revision synchronously
 * before any publication, so a listener re-entering ensureRemoteMcp observes
 * the promise and joins or waits on it instead of opening a second connection.
 * Only the attempt that currently owns the entry may clear it when settling.
 */
function startDiscovery(
  server: StoredRemoteMcpServer,
  attempt: DiscoveryAttempt,
  options: { readonly key: string | undefined; readonly timeoutMs: number }
): Promise<void> {
  discovered.delete(server.id);
  clearCooldown(server.id);
  bumpRevision(server.id);
  const promise = (async () => {
    await Promise.resolve();
    try {
      await discover(server, options.timeoutMs, attempt);
    } finally {
      if (running.get(server.id)?.attempt === attempt) {
        running.delete(server.id);
      }
    }
  })();
  running.set(server.id, { attempt, key: options.key, promise });
  return promise;
}

/**
 * The pass an ask gets: the one already running for this key, or a new one.
 *
 * An automatic ask joins the running entries for the current pass key and then
 * re-evaluates the current config, so a server invalidated while it waited gets
 * a fresh discovery rather than a return without tools. A person's Retry waits
 * for that pass and then asks again, re-checking admission so two retries that
 * waited on one pass cannot both start a discovery for the same server. A
 * server another pass is discovering is not missing: its running entry is
 * installed before the first publication, so a pass for a superseded key finds
 * nothing to open and does not wait on it. The scope is checked again after the
 * wait, because an account or place change clears every entry and only a caller
 * of that scope may open a connection.
 */
async function ensurePass(
  place: ChatPlace,
  scope: string,
  request: RemoteMcpRequest
): Promise<readonly RemoteMcpServerState[]> {
  if (scope !== scopeKey) {
    return snapshot;
  }
  const key = keyFor(place);
  const joined = [...running.values()].filter(entry => entry.key === key);
  if (joined.length > 0) {
    await Promise.all(joined.map(entry => entry.promise));
    return scope !== scopeKey ? snapshot : ensurePass(place, scope, request);
  }
  const missing = listRemoteMcpServers()
    .filter(server => server.enabled)
    .filter(server => !reusable(server.id, discovered.get(server.id), request.retry === true))
    .filter(server => !running.has(server.id));
  if (missing.length === 0) {
    return snapshot;
  }
  if (request.retry !== true && connectionRefusesWrites()) {
    return failOffline(missing);
  }
  const started = generation;
  const discoveries = missing.map(server => {
    const attempt = { generation: started, config: configOf(server) };
    return startDiscovery(server, attempt, { key, timeoutMs: deadlineFor(request) });
  });
  publicationRevision += 1;
  publish();
  await Promise.all(discoveries);
  return snapshot;
}

/**
 * The pass a scoped ask gets: only the named server, wait for that server's
 * running discovery if there is one, then re-evaluate so a retry or an
 * invalidation during the wait starts the discovery it still needs. It never
 * touches the unscoped pass state or scans unrelated servers.
 */
async function ensureServerPass(
  scope: string,
  serverId: string,
  request: RemoteMcpRequest
): Promise<readonly RemoteMcpServerState[]> {
  if (scope !== scopeKey) {
    return snapshot;
  }
  const active = running.get(serverId);
  if (active !== undefined) {
    await active.promise;
    return scope !== scopeKey ? snapshot : ensureServerPass(scope, serverId, request);
  }
  const server = listRemoteMcpServers().find(entry => entry.id === serverId && entry.enabled);
  if (server === undefined) {
    return snapshot;
  }
  if (reusable(server.id, discovered.get(server.id), request.retry === true)) {
    return snapshot;
  }
  if (request.retry !== true && connectionRefusesWrites()) {
    return failOffline([server]);
  }
  const attempt = { generation, config: configOf(server) };
  const discovery = startDiscovery(server, attempt, {
    key: undefined,
    timeoutMs: deadlineFor(request),
  });
  publicationRevision += 1;
  publish();
  await discovery;
  return snapshot;
}

/**
 * Clears everything tied to one account and place together: a discovery still
 * running is fenced by the new generation, and every cached answer, view,
 * call result, in-flight tracker and open bridge belongs to the reset.
 */
function resetRuntime(nextScope: string | undefined): void {
  generation += 1;
  scopeKey = nextScope;
  forgetCache();
  discovered = new Map();
  forgetCallResults();
  forgetRemoteMcpCallViews();
  forgetViewDocuments();
  running.clear();
  closeAllApps();
  publicationRevision += 1;
  publish();
}

/**
 * Discovers the enabled servers' tools, reusing the answers already made for the
 * same config and account.
 *
 * A failed discovery or one with no tools is reused during its bounded cooldown,
 * so automatic opens do not repeat the discovery timeout on every chat; a
 * person's Retry ignores the cooldown immediately, and the next automatic ask
 * after the cooldown reconnects so a transient outage or empty catalog recovers.
 * One discovery pass runs per key at a time: an automatic ask made while one is
 * running joins it rather than opening a second connection, while a person's
 * Retry waits for it to settle and then asks again for whatever is still
 * missing, so a running pass can never answer a Retry with its own deadline's
 * failure.
 *
 * A change to one server's config costs the other servers nothing: their
 * answers, views and running discoveries are the ones their own config earned.
 * Only a change of account or place drops everything.
 *
 * After a cold start the stored list may not have been read yet, and an empty
 * list then means "not read" rather than "none": the ask waits for it, or a
 * chat opened at launch would discover nothing. An automatic ask made while
 * the app has confirmed it is offline connects to nothing, so a chat opens at
 * once rather than after the deadline. An unknown state, as at boot before
 * NetInfo settles, still connects; a person's Retry always tries.
 */
export async function ensureRemoteMcp(
  place: ChatPlace,
  request: RemoteMcpRequest = {}
): Promise<readonly RemoteMcpServerState[]> {
  if (!getRemoteMcpServersHasLoaded()) {
    await whenRemoteMcpServersLoaded();
  }
  const scope = scopeOf(place);
  if (scope !== scopeKey) {
    /* The account or the place changed, so no discovery or answer belongs to
       this one: bumping the generation stops every discovery that outlived it
       from publishing, and the cache starts empty for the new caller. */
    resetRuntime(scope);
  }
  dropStaleAnswers();
  if (request.serverId !== undefined) {
    await ensureServerPass(scope, request.serverId, request);
    if (publication?.inputs.revision !== publicationRevision) {
      publish();
    }
    return snapshot;
  }
  await ensurePass(place, scope, request);
  if (publication?.inputs.revision !== publicationRevision) {
    publish();
  }
  return snapshot;
}

/** The snapshot a screen draws: one entry per stored server, whether or not it is discovered. */
export function remoteMcpState(): readonly RemoteMcpServerState[] {
  return snapshot;
}

/** The union of the enabled servers' discovered tools, which is what a registry is built from. */
export function remoteServerTools(): readonly Tool[] {
  return publication?.tools ?? [];
}

/** The names of those tools, which is what a session is opened with. */
export function remoteServerToolNames(): readonly string[] {
  return publication?.toolNames ?? [];
}

/** The source a view is read and driven from: the server, its deps and its tools. */
function viewSourceOf(view: RemoteMcpToolView): RemoteMcpViewSource | undefined {
  const server = listRemoteMcpServers().find(held => held.id === view.serverId && held.enabled);
  const found = server === undefined ? undefined : discovered.get(server.id);
  if (server === undefined || found?.outcome !== 'ready') {
    return undefined;
  }
  const deps =
    found.deps ??
    depsFor(server, AUTOMATIC_TIMEOUT_MS, {
      generation,
      config: configOf(server),
    });
  return { server: serverValue(server), deps, tools: found.serverTools };
}

/**
 * The document a tool's view is drawn from, held to the policy it declared.
 * `signal` ends the read with the row that asked for it.
 */
export async function readRemoteMcpView(
  view: RemoteMcpToolView,
  signal?: AbortSignal
): Promise<RemoteMcpViewDocument> {
  const source = viewSourceOf(view);
  if (source === undefined) {
    return { kind: 'unavailable' };
  }
  /* A read is not a call: a row that scrolls away aborts it, and a read the
     person's own row cancelled must not be published as that server failing —
     which is what the deps' `onCallFailure` would do. The row's own Retry is
     where a read that did not answer is reported. */
  const deps: RemoteMcpClientDeps = {
    ...source.deps,
    timeoutMs: VIEW_READ_TIMEOUT_MS,
    signal,
  };
  delete deps.onCallFailure;
  const document = await readViewDocument({ ...source, deps }, view);
  return document;
}

/** The bridge for one tool's view, over the same client a model's calls use. */
export function openRemoteMcpApp(
  view: RemoteMcpToolView,
  options: { readonly context?: RemoteMcpAppContext; readonly openLink?: (uri: string) => void }
): RemoteMcpApp | undefined {
  const source = viewSourceOf(view);
  if (source === undefined) {
    return undefined;
  }
  const app = openViewBridge(source, options);
  const held: RemoteMcpApp = {
    ...app,
    close: async () => {
      unregisterApp(source.server.id, held);
      await app.close();
    },
  };
  const apps = openApps.get(source.server.id);
  if (apps === undefined) {
    openApps.set(source.server.id, new Set([held]));
  } else {
    apps.add(held);
  }
  return held;
}

/** Watches the snapshot, the way a screen subscribes to a chat. */
export function subscribeRemoteMcp(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Drops the connection now: no discovered tools and no cached identity survive,
 * and a discovery still running cannot publish over the next account.
 */
export function forgetRemoteMcp(): void {
  resetRuntime(undefined);
}

function syncWithStore(): void {
  dropStaleAnswers();
  publish();
}

/* A change to the stored list is reconciled as it is requested, so every
   intermediate state is answered even when two writes coalesce before either
   lands, and again when the write lands so the durable list stays in step. */
subscribeRemoteMcpServerMutations(syncWithStore);
subscribeRemoteMcpServers(syncWithStore);
publish();
