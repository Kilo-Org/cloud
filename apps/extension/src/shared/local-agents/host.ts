/* eslint-disable import/max-dependencies, max-lines, typescript-eslint/consistent-type-definitions -- One coordinator owns the settings watch, pairing watcher, transports, registry, and status; splitting it would spread a single state machine across modules. AGENTS.md prefers type over interface. */
import { storage as extensionStorage } from '#imports';
import { resolveExtensionApi } from '../extension-global-api';
import { isTrustedExtensionSender } from '../extension-sender';
import { createSerialAsyncChain } from '../serial-async-chain';
import {
  LOCAL_AGENTS_WATCHDOG_ALARM,
  STOP_ALL_LOCAL_AGENTS_COMMAND,
  localAgentCommandResponseSchema,
  localAgentPanelCommandSchema,
} from './commands';
import type { LocalAgentPanelCommand } from './commands';
import { createLocalAgentConnection } from './connection';
import type { LocalAgentConnection, LocalAgentEndpoint } from './connection';
import type { LocalAgentConnectionState, LocalAgentHostMissingReason } from './connection-state';
import { createLocalAgentDispatcher } from './dispatcher';
import type { LocalAgentBrowserBridge } from './browser-bridge';
import { createUnavailableBrowserBridge } from './browser-bridge';
import {
  pruneLocalAgentEndpoints,
  saveLocalAgentEndpoint,
  touchLocalAgentEndpoint,
} from './endpoints';
import { createLocalAgentHello } from './environment';
import type { LocalAgentApiAvailability } from './environment';
import type { LocalAgentExtensionHello, LocalAgentIncomingEnvelope } from './envelope';
import {
  LOCAL_AGENT_ERROR_CODES,
  LocalAgentRpcError,
  buildErrorMessage,
  buildNotification,
  buildResultMessage,
} from './jsonrpc';
import type { JsonRpcId, JsonRpcMessage } from './jsonrpc';
import { createLoopbackDial } from './loopback-transport';
import type { LoopbackSocketConnect } from './loopback-transport';
import { createNativeDial } from './native-transport';
import type { NativeMessagingRuntime } from './native-transport';
import { PAIRING_PATH, isBrokenPairingUrl, parsePairingUrl } from './pairing';
import { savePairingNotice } from './pairing-notice';
import { redeemPairingKey } from './redeem';
import type { LocalAgentFetch } from './redeem';
import { createPairingConsumption } from './pairing-consumption';
import type { LocalAgentPairingConsumption } from './pairing-consumption';
import type { LocalAgentPairingEndpoint } from './pairing';
import { createLocalAgentControllerRegistry } from './registry';
import type { LocalAgentControllerRegistry } from './registry';
import { LOCAL_AGENT_SETTINGS_STORAGE_KEY, loadLocalAgentSettings } from './settings';
import type { LocalAgentStorageArea, LocalAgentStorageWatch } from './storage';
import { saveLocalAgentStatus } from './status';
import type { LocalAgentEndpointStatus } from './status';
import { localAgentTimers } from './timers';
import type { LocalAgentTimers } from './transport-types';
import { connectLoopbackSocket } from './websocket';

/*
 * The local-agents host: one coordinator that owns the settings watch, the
 * endpoint connections, the pairing tab watcher, the watchdog alarm, and the
 * controller registry (SPEC "Extension architecture" + "Transport").
 *
 * The browser runtime that executes tools is not part of this slice; the
 * dispatcher is injected with a placeholder that answers `browser_unavailable`.
 */

const WATCHDOG_PERIOD_MINUTES = 0.5;
const NATIVE_ENDPOINT_ID = 'native';
const ABOUT_BLANK_URL = 'about:blank';
const MAX_FRESH_PAIRING_TABS = 256;
/* A URL parser turns backslashes into separators, so match the path without its leading slash. */
const PAIRING_PATH_MARKER = PAIRING_PATH.slice(1);
type PendingControllerRegistration = { stale: boolean; promise: Promise<void> };
type PairingTab = { id: number; windowId: number | undefined };
type FreshPairingTab = { observed: boolean; windowId: number | undefined };
type NavigationTargetDetails = {
  tabId?: number;
  sourceTabId?: number;
  sourceFrameId?: number;
};

const isPairingCandidateUrl = (url: string): boolean =>
  url.includes(PAIRING_PATH_MARKER) && url.includes('#');

/* A fresh pairing tab starts blank, at the pairing link, or by the browser without a URL yet. */
const isAdmissibleFreshTabUrl = (url: string | undefined): boolean =>
  url === undefined || url === '' || url === ABOUT_BLANK_URL || isPairingCandidateUrl(url);

export type LocalAgentAlarmsApi = {
  create(name: string, info: { periodInMinutes: number }): void;
  clear(name: string): Promise<boolean> | void;
  onAlarm: { addListener(listener: (alarm: { name: string }) => void): void };
};

export type LocalAgentTabsApi = {
  onCreated?: {
    addListener(
      listener: (tab: {
        id?: number;
        openerTabId?: number;
        pendingUrl?: string;
        url?: string;
        windowId?: number;
      }) => void
    ): void;
  };
  onRemoved?: {
    addListener(listener: (tabId: number) => void): void;
  };
  onUpdated: {
    addListener(
      listener: (
        tabId: number,
        changeInfo: { url?: string },
        tab: { openerTabId?: number; url?: string; windowId?: number }
      ) => void
    ): void;
  };
  get(tabId: number): Promise<{ url?: string }>;
  remove(tabId: number): Promise<void> | void;
};

export type LocalAgentWindowsApi = {
  get(windowId: number): Promise<{ type?: string } | undefined>;
};

export type LocalAgentWebNavigationApi = {
  onCreatedNavigationTarget?: {
    addListener(listener: (details: NavigationTargetDetails) => void): void;
    removeListener?(listener: (details: NavigationTargetDetails) => void): void;
  };
};

export type LocalAgentPermissionsApi = {
  onAdded?: {
    addListener(listener: (added: { permissions?: string[] }) => void): void;
  };
  onRemoved?: {
    addListener(listener: (removed: { permissions?: string[] }) => void): void;
  };
};

export type LocalAgentRuntimeApi = NativeMessagingRuntime & {
  id?: string;
  getManifest?: () => { version?: string };
  onMessage?: {
    addListener(
      listener: (
        message: unknown,
        sender: unknown,
        sendResponse: (response: { ok: boolean }) => void
      ) => boolean | undefined
    ): void;
  };
};

export type LocalAgentCommandsApi = {
  onCommand: { addListener(listener: (command: string) => void): void };
};

export type LocalAgentsHostApis = {
  alarms?: LocalAgentAlarmsApi;
  availability: LocalAgentApiAvailability;
  /** The browser runtime side of the protocol; absent means every tool call reports `browser_unavailable`. */
  bridge?: LocalAgentBrowserBridge;
  commands?: LocalAgentCommandsApi;
  createId?: () => string;
  createSocket?: LoopbackSocketConnect;
  fetch?: LocalAgentFetch;
  now?: () => number;
  permissions?: LocalAgentPermissionsApi;
  /** Shared with the browser runtime so both halves mutate one serialized canonical store. */
  registry?: LocalAgentControllerRegistry;
  /** Resolved per call: the optional `webNavigation` permission may be granted after startup. */
  resolveWebNavigation?: () => LocalAgentWebNavigationApi | undefined;
  runtime?: LocalAgentRuntimeApi;
  storage: LocalAgentStorageArea;
  tabs?: LocalAgentTabsApi;
  timers?: LocalAgentTimers;
  userAgent: string;
  watch?: LocalAgentStorageWatch;
  webNavigation?: LocalAgentWebNavigationApi;
  windows?: LocalAgentWindowsApi;
};

export type LocalAgentsHost = {
  /** Resolves after the first settings read, success or failure. */
  ready: Promise<void>;
  stop(): void;
};

export type LocalAgentGlobalScope = {
  alarms?: LocalAgentAlarmsApi;
  commands?: LocalAgentCommandsApi;
  debugger?: unknown;
  permissions?: LocalAgentPermissionsApi;
  runtime?: LocalAgentRuntimeApi;
  scripting?: unknown;
  tabGroups?: unknown;
  tabs?: LocalAgentTabsApi;
  webNavigation?: LocalAgentWebNavigationApi;
  webRequest?: unknown;
  windows?: LocalAgentWindowsApi;
};

/** Enough of an unexpected error's own text to say what failed, without a page's worth of it. */
const UNEXPECTED_DETAIL_LIMIT = 300;

/**
 * The methods whose failure can leave a page step half done. Only a tool call runs one: `tools.list` is an
 * in-memory contract read, and every other method's own failure is compensated before it answers.
 */
const PAGE_STEP_METHOD = 'tools.call';

const errorResponse = (id: JsonRpcId, error: unknown, method: string) => {
  if (error instanceof LocalAgentRpcError) {
    const frame = buildErrorMessage({
      code: error.code,
      id,
      message: error.message,
    });

    // `needs_permission` items, `origin_changed` origins and step tokens ride in `data`; the CLI reads them there.
    return error.data === undefined
      ? frame
      : { ...frame, error: { ...frame.error, data: error.data } };
  }

  // The model reads this text: it names what failed, never the transport, and says what to do next (SPEC).
  const detail =
    error instanceof Error && error.message.trim() !== ''
      ? error.message.trim().slice(0, UNEXPECTED_DETAIL_LIMIT).replace(/\.$/u, '')
      : 'an unexpected error';
  // Only a call that ran a page step may have changed the page; advice to re-read it elsewhere is a wasted turn.
  const advice =
    method === PAGE_STEP_METHOD
      ? 'Part of it may have run; take a new page snapshot before retrying.'
      : 'Nothing on the page changed; retrying the call is safe.';

  return buildErrorMessage({
    code: LOCAL_AGENT_ERROR_CODES.internalError,
    id,
    message: `The browser could not finish the call: ${detail}. ${advice}`,
  });
};

/** Browser globals plus WXT storage, with the shipped defaults. */
export const readLocalAgentsHostApis = (): LocalAgentsHostApis => {
  const scope = globalThis as typeof globalThis & {
    browser?: LocalAgentGlobalScope;
    chrome?: LocalAgentGlobalScope;
    navigator?: { userAgent?: string };
  };
  const alarms = resolveExtensionApi(scope, 'alarms');
  const commands = resolveExtensionApi(scope, 'commands');
  const permissions = resolveExtensionApi(scope, 'permissions');
  const resolveWebNavigation = (): LocalAgentWebNavigationApi | undefined =>
    resolveExtensionApi(scope, 'webNavigation');
  const runtime = resolveExtensionApi(scope, 'runtime');
  const tabs = resolveExtensionApi(scope, 'tabs');
  const webNavigation = resolveWebNavigation();
  const windows = resolveExtensionApi(scope, 'windows');
  const storage: LocalAgentStorageArea = {
    getItem: key => extensionStorage.getItem(key),
    removeItem: key => extensionStorage.removeItem(key),
    setItem: (key, value) => extensionStorage.setItem(key, value),
  };
  // WXT's `watch` is generic over the stored value; the transport only needs the key.
  // eslint-disable-next-line promise/prefer-await-to-callbacks -- storage watcher callback signature
  const storageWatch: LocalAgentStorageWatch = (key, callback) =>
    extensionStorage.watch(key, callback);

  return {
    availability: {
      hasDebugger: resolveExtensionApi(scope, 'debugger') !== undefined,
      hasScripting: resolveExtensionApi(scope, 'scripting') !== undefined,
      hasTabGroups: resolveExtensionApi(scope, 'tabGroups') !== undefined,
      hasWebRequest: resolveExtensionApi(scope, 'webRequest') !== undefined,
    },
    storage,
    userAgent: scope.navigator?.userAgent ?? '',
    ...(alarms === undefined ? {} : { alarms }),
    ...(commands === undefined ? {} : { commands }),
    ...(permissions === undefined ? {} : { permissions }),
    ...(runtime === undefined ? {} : { runtime }),
    ...(tabs === undefined ? {} : { tabs }),
    ...(webNavigation === undefined ? {} : { webNavigation }),
    ...(windows === undefined ? {} : { windows }),
    resolveWebNavigation,
    watch: storageWatch,
  };
};

const presentedState = (
  state: LocalAgentConnectionState,
  hostMissingReason: LocalAgentHostMissingReason | undefined
): LocalAgentConnectionState => {
  if (
    hostMissingReason === undefined ||
    state.kind === 'connected' ||
    state.kind === 'off' ||
    state.kind === 'host_missing'
  ) {
    return state;
  }

  // A missing host's retry attempt is the same presentation: the CLI still needs installing.
  return { kind: 'host_missing', reason: hostMissingReason };
};

const statusOf = (
  connections: Map<string, LocalAgentConnection>,
  lastConnectedAt: Map<string, number>,
  hostMissingReasons: Map<string, LocalAgentHostMissingReason>
): LocalAgentEndpointStatus[] => {
  const statuses: LocalAgentEndpointStatus[] = [];

  for (const connection of connections.values()) {
    const hostMissingReason = hostMissingReasons.get(connection.endpoint.endpointId);

    if (connection.endpoint.transport === 'loopback') {
      const seen = lastConnectedAt.get(connection.endpoint.hubId);

      statuses.push({
        // Stored socket URLs passed `parseLoopbackSocketUrl`, so they always parse.
        address: new URL(connection.endpoint.ws).host,
        endpointId: connection.endpoint.endpointId,
        hubId: connection.endpoint.hubId,
        ...(seen === undefined ? {} : { lastConnectedAt: seen }),
        state: presentedState(connection.state(), hostMissingReason),
        transport: 'loopback',
      });
    } else {
      statuses.push({
        endpointId: connection.endpoint.endpointId,
        state: presentedState(connection.state(), hostMissingReason),
        transport: 'native',
      });
    }
  }

  return statuses;
};

/**
 * The side panel presents connection states by kind: attempt counters, retry
 * deadlines, and transient reconnect phases are not distinct presentations.
 */
const statusDedupeState = (state: LocalAgentConnectionState) => {
  if (state.kind === 'off' || state.kind === 'connected') {
    return { kind: state.kind };
  }

  if (state.kind === 'host_missing') {
    return { kind: state.kind, reason: state.reason };
  }

  return { kind: 'retrying' };
};

const statusDedupeKey = (endpoints: LocalAgentEndpointStatus[]): string =>
  JSON.stringify(
    endpoints.map(endpoint => ({
      ...endpoint,
      state: statusDedupeState(endpoint.state),
    }))
  );

export const startLocalAgentsHost = (
  options: LocalAgentsHostApis = readLocalAgentsHostApis()
): LocalAgentsHost => {
  const {
    alarms,
    availability,
    commands,
    permissions,
    runtime,
    storage,
    tabs,
    userAgent,
    watch,
    webNavigation,
    windows,
  } = options;
  const resolveWebNavigation = options.resolveWebNavigation ?? (() => webNavigation);
  const now = options.now ?? (() => Date.now());
  const createId = options.createId ?? (() => crypto.randomUUID());
  const timers = options.timers ?? localAgentTimers;
  const connectSocket = options.createSocket ?? connectLoopbackSocket;
  const fetchImpl: LocalAgentFetch = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const registry =
    options.registry ??
    createLocalAgentControllerRegistry({ createHandle: createId, now, storage });
  const bridge = options.bridge ?? createUnavailableBrowserBridge();
  const dispatcher = createLocalAgentDispatcher({ bridge, registry });
  const hello = createLocalAgentHello({
    availability,
    extensionVersion: runtime?.getManifest?.().version,
    userAgent,
  });

  const connections = new Map<string, LocalAgentConnection>();
  const controllerConnections = new Map<string, LocalAgentConnection>();
  const pendingControllerRegistrations = new Map<
    LocalAgentConnection,
    Map<string, PendingControllerRegistration>
  >();
  /* Per loopback hub, the last time it was reachable, for the settings section's reconnecting/unreachable split. */
  const lastConnectedAt = new Map<string, number>();
  /* Per endpoint, a missing native host stays presented as missing through the retry attempts that follow it. */
  const hostMissingReasons = new Map<string, LocalAgentHostMissingReason>();
  const cleanup: (() => void)[] = [];
  const publish = createSerialAsyncChain();
  /* Pairing navigations can arrive before the first settings read answers. */
  const pendingPairings: { endpoint: LocalAgentPairingEndpoint; tab: PairingTab }[] = [];
  /* One fragment pairs once, and only once its handshake succeeded. */
  const consumedPairings: LocalAgentPairingConsumption = createPairingConsumption({ now });
  /* Fragments being processed now: the second navigation must not duplicate it. */
  const inFlightPairings = new Set<string>();
  /* Fresh tabs with no opener; only these may pair or show a broken-link notice. */
  const freshPairingTabs = new Map<number, FreshPairingTab>();
  /* Tabs a page opened in a new view; noopener removes openerTabId but the browser still reports this. */
  const pageOpenedTabs = new Set<number>();
  let tracksPageOpenedTabs = false;
  let pageOpenedTrackingInstalled = false;
  let pageOpenedNavigationTarget:
    | NonNullable<LocalAgentWebNavigationApi['onCreatedNavigationTarget']>
    | undefined = undefined;
  /* Fragment key per connection attempt, so only the connection that proved it can consume it. */
  const pairingKeysByConnection = new WeakMap<LocalAgentConnection, string>();
  const ready = Promise.withResolvers<void>();
  let enabled = false;
  let settingsLoaded = false;
  let stopped = false;
  let publishedStatus = '';

  const publishStatus = (): Promise<void> =>
    publish.enqueue(async () => {
      const endpoints = statusOf(connections, lastConnectedAt, hostMissingReasons);
      const serialized = statusDedupeKey(endpoints);

      if (serialized === publishedStatus) {
        return;
      }

      await saveLocalAgentStatus(storage, endpoints);
      publishedStatus = serialized;
    });

  /** Connection-driven bookkeeping must never surface as an unhandled rejection. */
  const runTask = (task: () => Promise<void>): void => {
    void (async (): Promise<void> => {
      try {
        await task();
      } catch {
        // Transient bookkeeping failures surface through the connection state.
      }
    })();
  };

  const removePendingRegistration = (
    connection: LocalAgentConnection,
    controllerId: string
  ): void => {
    const pending = pendingControllerRegistrations.get(connection);
    const entry = pending?.get(controllerId);

    if (pending === undefined || entry === undefined) {
      return;
    }

    entry.stale = true;
    pending.delete(controllerId);

    if (pending.size === 0) {
      pendingControllerRegistrations.delete(connection);
    }
  };

  const removePendingForController = (controllerId: string): void => {
    for (const [connection, pending] of pendingControllerRegistrations) {
      const entry = pending.get(controllerId);

      if (entry !== undefined) {
        entry.stale = true;
        pending.delete(controllerId);
      }

      if (pending.size === 0) {
        pendingControllerRegistrations.delete(connection);
      }
    }
  };

  const removePendingForConnection = (connection: LocalAgentConnection): string[] => {
    const pending = pendingControllerRegistrations.get(connection);

    if (pending === undefined) {
      return [];
    }

    for (const entry of pending.values()) {
      entry.stale = true;
    }

    pendingControllerRegistrations.delete(connection);

    return [...pending.keys()];
  };

  const removeAllPendingRegistrations = (): void => {
    for (const pending of pendingControllerRegistrations.values()) {
      for (const entry of pending.values()) {
        entry.stale = true;
      }
    }

    pendingControllerRegistrations.clear();
  };

  const hasPendingRegistrationOnOtherConnection = (
    controllerId: string,
    connection: LocalAgentConnection
  ): boolean => {
    for (const [other, pending] of pendingControllerRegistrations) {
      if (other !== connection && pending.get(controllerId)?.stale === false) {
        return true;
      }
    }

    return false;
  };

  /** A controller the user disconnected stays out of the registry for good; its `session.open` answers `user_stopped`. */
  const ensureController = async (
    connection: LocalAgentConnection,
    controllerId: string
  ): Promise<void> => {
    if (controllerConnections.get(controllerId) === connection) {
      return;
    }

    const existing = pendingControllerRegistrations.get(connection)?.get(controllerId);

    if (existing !== undefined && !existing.stale) {
      await existing.promise;

      return;
    }

    const entry: PendingControllerRegistration = { promise: Promise.resolve(), stale: false };
    let pending = pendingControllerRegistrations.get(connection);

    if (pending === undefined) {
      pending = new Map();
      pendingControllerRegistrations.set(connection, pending);
    }

    pending.set(controllerId, entry);

    const registration = (async (): Promise<void> => {
      try {
        const { endpoint } = connection;
        const registered = await registry.registerController({
          controllerId,
          transport: endpoint.transport,
          ...(endpoint.transport === 'loopback' ? { hubId: endpoint.hubId } : {}),
        });

        if (registered && !entry.stale) {
          controllerConnections.set(controllerId, connection);
        }
      } finally {
        const current = pendingControllerRegistrations.get(connection);

        if (current !== undefined && current.get(controllerId) === entry) {
          current.delete(controllerId);

          if (current.size === 0) {
            pendingControllerRegistrations.delete(connection);
          }
        }
      }
    })();

    entry.promise = registration;

    await registration;
  };

  const handleRpc = async (
    connection: LocalAgentConnection,
    controllerId: string,
    message: JsonRpcMessage
  ): Promise<void> => {
    if (message.kind !== 'request') {
      // V1 has no CLI notifications, and this slice sends no requests to the CLI.
      return;
    }

    try {
      const result = await dispatcher.handle(controllerId, message.method, message.params);

      connection.send(controllerId, buildResultMessage(message.id, result));
    } catch (error) {
      connection.send(controllerId, errorResponse(message.id, error, message.method));
    }
  };

  const handleEnvelope = (
    connection: LocalAgentConnection,
    envelope: LocalAgentIncomingEnvelope
  ): void => {
    // Its arrival already reset Chrome's idle timer for this worker; there is nothing to do.
    if (envelope.type === 'hub.keepalive') {
      return;
    }

    if (envelope.type === 'controller.connected') {
      runTask(async () => {
        await ensureController(connection, envelope.controllerId);
      });

      return;
    }

    if (envelope.type === 'controller.disconnected') {
      const owner = controllerConnections.get(envelope.controllerId);

      // A stale disconnect from a former owner must not drop the controller another connection took over.
      if (owner !== undefined && owner !== connection) {
        removePendingRegistration(connection, envelope.controllerId);

        return;
      }

      controllerConnections.delete(envelope.controllerId);
      removePendingForController(envelope.controllerId);
      runTask(async () => {
        const removed = await registry.removeController(envelope.controllerId);
        const sessions = removed?.sessions ?? [];

        // A controller the CLI ended still has browser sessions to release (groups, leases, refs).
        if (sessions.length > 0) {
          await bridge.endSessions(
            sessions.map(session => ({
              controllerId: envelope.controllerId,
              sessionHandle: session.sessionHandle,
            }))
          );
        }
      });

      return;
    }

    runTask(async () => {
      await ensureController(connection, envelope.controllerId);
      await handleRpc(connection, envelope.controllerId, envelope.message);
    });
  };

  /**
   * A dropped connection ends its controllers' sessions: the hub may come back
   * with new controllerIds, so the old rows could never be resumed. A CLI that
   * is still there gets `session_lost` for the old handle and opens a new session.
   */
  const forgetControllersOf = async (connection: LocalAgentConnection): Promise<void> => {
    const controllerIds = new Set<string>();

    for (const [controllerId, mapped] of controllerConnections) {
      if (mapped === connection) {
        controllerIds.add(controllerId);
      }
    }

    for (const controllerId of removePendingForConnection(connection)) {
      const mapped = controllerConnections.get(controllerId);

      // Another connection may have taken the controller over while this one's registration was in flight.
      if (mapped === undefined || mapped === connection) {
        controllerIds.add(controllerId);
      }
    }

    const removals = [...controllerIds].filter(controllerId => {
      // Another connection has a registration in flight: let it take the controller over instead of removing its row.
      if (hasPendingRegistrationOnOtherConnection(controllerId, connection)) {
        if (controllerConnections.get(controllerId) === connection) {
          controllerConnections.delete(controllerId);
        }

        return false;
      }

      return true;
    });

    await Promise.all(
      removals.map(async controllerId => {
        controllerConnections.delete(controllerId);
        const removed = await registry.removeController(controllerId);

        // A dropped connection's sessions cannot resume: their groups end like a Stop all, but the user did not stop them.
        await bridge.endSessions(
          (removed?.sessions ?? []).map(session => ({
            controllerId,
            sessionHandle: session.sessionHandle,
          }))
        );
      })
    );
  };

  const addConnection = (
    endpoint: LocalAgentEndpoint,
    extensionHello: LocalAgentExtensionHello
  ) => {
    let lastState: LocalAgentConnectionState = { kind: 'off' };
    const dial =
      endpoint.transport === 'native'
        ? createNativeDial({ hello: extensionHello, runtime: runtime ?? {}, timers })
        : createLoopbackDial({ connectSocket, endpoint, hello: extensionHello, timers });
    const connection = createLocalAgentConnection({
      dial,
      endpoint,
      now,
      onEnvelope: envelope => {
        handleEnvelope(connection, envelope);
      },
      onStateChange: next => {
        const wasConnected = lastState.kind === 'connected';

        if (wasConnected && next.kind !== 'connected') {
          void forgetControllersOf(connection);
        }

        if (next.kind === 'connected' && endpoint.transport === 'loopback') {
          consumeIfConnected(connection);
        }

        noteUnreachablePairing(connection, next);

        // Entering or leaving `connected` proves the hub was reachable just now.
        if (endpoint.transport === 'loopback' && wasConnected !== (next.kind === 'connected')) {
          const at = now();

          lastConnectedAt.set(endpoint.hubId, at);
          runTask(() => touchLocalAgentEndpoint(storage, endpoint.hubId, at));
        }

        if (next.kind === 'host_missing') {
          hostMissingReasons.set(endpoint.endpointId, next.reason);
        } else if (next.kind === 'connected' || next.kind === 'off') {
          hostMissingReasons.delete(endpoint.endpointId);
        }

        lastState = next;
        void publishStatus();
      },
      timers,
    });

    connections.set(endpoint.endpointId, connection);

    return connection;
  };

  /**
   * `close()` fires the state change that calls `forgetControllersOf`, so the
   * controller mapping must still exist when it runs; deleting it first would
   * leave the registry rows behind.
   */
  const closeConnection = (connection: LocalAgentConnection): void => {
    connection.close();
    connections.delete(connection.endpoint.endpointId);

    if (connection.endpoint.transport === 'loopback') {
      lastConnectedAt.delete(connection.endpoint.hubId);
    }
  };

  const revokeAll = async (reason: 'switch_off' | 'user_stop'): Promise<void> => {
    removeAllPendingRegistrations();
    const revoked = await registry.takeAllSessions();

    // Every stopped session ends in the runtime too: its group turns grey (D12) and its leases are released.
    try {
      if (revoked.length > 0) {
        await bridge.endSessions(revoked);
      }
    } finally {
      // The rows are already gone, so a CLI that is not told now never learns its session stopped.
      for (const { controllerId, sessionHandle } of revoked) {
        controllerConnections
          .get(controllerId)
          ?.send(controllerId, buildNotification('session.revoked', { reason, sessionHandle }));
      }

      controllerConnections.clear();
    }
  };

  const disconnectController = async (controllerId: string): Promise<void> => {
    const connection = controllerConnections.get(controllerId);

    removePendingForController(controllerId);
    // Unmapped before the registry write: a call racing the click asks the registry, which refuses it.
    controllerConnections.delete(controllerId);
    // The registry remembers the ended handles as stopped by the user: a late call answers `user_stopped`, also after a restart.
    const removed = await registry.revokeController(controllerId);
    const sessions = removed?.sessions ?? [];

    try {
      await bridge.endSessions(
        sessions.map(session => ({ controllerId, sessionHandle: session.sessionHandle }))
      );
    } finally {
      for (const session of sessions) {
        connection?.send(
          controllerId,
          buildNotification('session.revoked', {
            reason: 'disconnect',
            sessionHandle: session.sessionHandle,
          })
        );
      }
    }
  };

  const reconcile = async (): Promise<void> => {
    if (!enabled || stopped) {
      return;
    }

    const endpoints = await pruneLocalAgentEndpoints(storage, {
      isConnected: hubId => connections.get(hubId)?.state().kind === 'connected',
      now: now(),
    });

    // The switch can turn off while the endpoint list loads; a late close must not resurrect it.
    if (!enabled || stopped) {
      return;
    }

    if (!connections.has(NATIVE_ENDPOINT_ID)) {
      addConnection({ endpointId: NATIVE_ENDPOINT_ID, transport: 'native' }, hello).connect();
    }

    for (const endpoint of endpoints) {
      const existing = connections.get(endpoint.hubId);

      // A second pairing for the same hub replaces its key and socket URL; stop the stale dials.
      if (
        existing?.endpoint.transport === 'loopback' &&
        (existing.endpoint.key !== endpoint.key || existing.endpoint.ws !== endpoint.ws)
      ) {
        closeConnection(existing);
      }

      // A stamp taken while the list loaded is newer than the stored one.
      lastConnectedAt.set(
        endpoint.hubId,
        Math.max(endpoint.lastConnectedAt, lastConnectedAt.get(endpoint.hubId) ?? 0)
      );

      if (!connections.has(endpoint.hubId)) {
        addConnection(
          {
            endpointId: endpoint.hubId,
            hubId: endpoint.hubId,
            key: endpoint.key,
            transport: 'loopback',
            ws: endpoint.ws,
          },
          hello
        ).connect();
      }
    }

    for (const connection of connections.values()) {
      if (
        connection.endpoint.transport === 'loopback' &&
        !endpoints.some(endpoint => endpoint.hubId === connection.endpoint.endpointId)
      ) {
        closeConnection(connection);
      }
    }

    for (const connection of connections.values()) {
      connection.connect();
    }

    await publishStatus();
  };

  /**
   * Idempotent: a retried settings read must apply again, because the previous
   * attempt may have failed after it set `enabled` but before it finished.
   */
  const applyEnabled = async (next: boolean): Promise<void> => {
    enabled = next;

    if (!enabled) {
      await revokeAll('switch_off');

      for (const connection of connections.values()) {
        closeConnection(connection);
      }

      await alarms?.clear(LOCAL_AGENTS_WATCHDOG_ALARM);
      await publishStatus();

      return;
    }

    alarms?.create(LOCAL_AGENTS_WATCHDOG_ALARM, { periodInMinutes: WATCHDOG_PERIOD_MINUTES });
    await reconcile();
  };

  const pairingKey = (endpoint: LocalAgentPairingEndpoint): string =>
    `${endpoint.hubId}|${endpoint.token}|${endpoint.ws}`;

  /**
   * A fragment whose token was redeemed but whose socket keeps failing would
   * otherwise leave the panel on "waiting" with no hint; the dial backing off
   * means the hub was not reachable on the socket the CLI handed out.
   */
  const noteUnreachablePairing = (
    connection: LocalAgentConnection,
    state: LocalAgentConnectionState
  ): void => {
    if (state.kind === 'backoff' && pairingKeysByConnection.has(connection)) {
      void savePairingNotice(storage, 'unreachable');
    }
  };

  /**
   * Marks a fragment used once the connection whose key came from that fragment
   * reports `connected`. Another connection for the same hub proves only its own
   * key, so it must not consume a fragment it never proved. A fragment seen while
   * the switch was off, or one whose handshake failed, stays unused.
   */
  const consumeIfConnected = (connection: LocalAgentConnection): void => {
    const key = pairingKeysByConnection.get(connection);

    if (key === undefined || connection.state().kind !== 'connected') {
      return;
    }

    consumedPairings.add(key);
    pairingKeysByConnection.delete(connection);
    void savePairingNotice(storage, null);
  };

  const isNormalPairingWindow = async (
    windowsApi: LocalAgentWindowsApi,
    windowId: number
  ): Promise<boolean> => {
    try {
      const target = await windowsApi.get(windowId);

      return target?.type === 'normal';
    } catch {
      return false;
    }
  };

  const acceptPairing = async (
    endpoint: LocalAgentPairingEndpoint,
    tab: PairingTab,
    fragmentKey: string
  ): Promise<void> => {
    try {
      if (!tracksPageOpenedTabs || pageOpenedTabs.has(tab.id)) {
        return;
      }

      // Only a normal window can host a pairing tab; popup windows and failed lookups are refused.
      if (
        windows !== undefined &&
        tab.windowId !== undefined &&
        !(await isNormalPairingWindow(windows, tab.windowId))
      ) {
        return;
      }

      if (!tracksPageOpenedTabs || pageOpenedTabs.has(tab.id)) {
        return;
      }

      // The fragment is single-use: close the tab before redeeming.
      // The token then never lingers in the address bar.
      try {
        await tabs?.remove(tab.id);
      } catch {
        // Already gone (the user closed it) — nothing to do.
      }

      await savePairingNotice(storage, null);

      const redeemed = await redeemPairingKey({
        fetchImpl,
        hubId: endpoint.hubId,
        token: endpoint.token,
        ws: endpoint.ws,
      });

      if (!redeemed.ok) {
        // Every reason has a settings hint; none of them ends the attempt silently.
        await savePairingNotice(storage, redeemed.reason);

        return;
      }

      await saveLocalAgentEndpoint(storage, redeemed.endpoint, now());
      await reconcile();

      const connection = connections.get(endpoint.hubId);

      // Bind the fragment to the connection that dials its key.
      // If that dial already completed, consume it now.
      if (
        connection !== undefined &&
        connection.endpoint.transport === 'loopback' &&
        connection.endpoint.key === redeemed.endpoint.key &&
        connection.endpoint.ws === redeemed.endpoint.ws
      ) {
        pairingKeysByConnection.set(connection, fragmentKey);
        consumeIfConnected(connection);
        noteUnreachablePairing(connection, connection.state());
      }
    } finally {
      inFlightPairings.delete(fragmentKey);
    }
  };

  const startPairing = (
    endpoint: LocalAgentPairingEndpoint,
    tab: PairingTab,
    key: string
  ): void => {
    inFlightPairings.add(key);
    void (async (): Promise<void> => {
      try {
        await acceptPairing(endpoint, tab, key);
      } catch {
        inFlightPairings.delete(key);
      }
    })();
  };

  /** A pairing link this extension cannot read: its tab closes and the notice says the link is invalid. */
  const rejectBrokenPairing = (tab: PairingTab, url: string): void => {
    void (async (): Promise<void> => {
      // The switch value is unknown until the first settings read answers.
      await ready.promise;

      if (!enabled || stopped || !tracksPageOpenedTabs || pageOpenedTabs.has(tab.id)) {
        return;
      }

      if (
        windows !== undefined &&
        tab.windowId !== undefined &&
        !(await isNormalPairingWindow(windows, tab.windowId))
      ) {
        return;
      }

      if (!tracksPageOpenedTabs || pageOpenedTabs.has(tab.id)) {
        return;
      }

      try {
        // The tab may have moved on while the settings read was pending; only the broken page is closed.
        const current = await tabs?.get(tab.id);

        if (current?.url === url) {
          await tabs?.remove(tab.id);
        }
      } catch {
        // Already gone (the user closed it) — nothing to do.
      }

      try {
        await savePairingNotice(storage, 'invalid');
      } catch {
        // The next pairing attempt writes its own notice.
      }
    })();
  };

  const notePairingLinkPermission = (): void => {
    void (async (): Promise<void> => {
      await ready.promise;

      // Once tracking is active the permission prompt is hidden, so only report while it is missing.
      if (!enabled || stopped || tracksPageOpenedTabs) {
        return;
      }

      try {
        await savePairingNotice(storage, 'permission_required');
      } catch {
        // The next pairing attempt writes its own notice.
      }
    })();
  };

  const flushPendingPairings = (): void => {
    for (const { endpoint, tab } of pendingPairings.splice(0)) {
      const key = pairingKey(endpoint);

      if (enabled && !stopped && !consumedPairings.has(key) && !inFlightPairings.has(key)) {
        startPairing(endpoint, tab, key);
      }
    }
  };

  const refreshSettings = async (): Promise<void> => {
    const settings = await loadLocalAgentSettings(storage);
    const firstLoad = !settingsLoaded;

    await applyEnabled(settings.enabled);

    // Only a completed first apply proves the switch state.
    // A failure keeps the buffer for the next storage event.
    settingsLoaded = true;

    if (firstLoad) {
      flushPendingPairings();
    }
  };

  const refreshSettingsQuietly = (): void => {
    void (async (): Promise<void> => {
      try {
        await refreshSettings();
      } catch {
        // A failed settings read leaves the switch off; the next storage event retries.
      } finally {
        ready.resolve();
      }
    })();
  };

  const stopAll = async (): Promise<void> => {
    await revokeAll('user_stop');
  };

  const handlePanelCommand = (command: LocalAgentPanelCommand): Promise<void> =>
    command.kind === 'stop_all' ? stopAll() : disconnectController(command.controllerId);

  alarms?.onAlarm.addListener(alarm => {
    if (alarm.name === LOCAL_AGENTS_WATCHDOG_ALARM && enabled) {
      void reconcile();
    }
  });

  const rememberPageOpenedTab = (tabId: number): void => {
    freshPairingTabs.delete(tabId);
    pageOpenedTabs.delete(tabId);

    if (pageOpenedTabs.size >= MAX_FRESH_PAIRING_TABS) {
      const oldest = pageOpenedTabs.values().next();

      if (oldest.done !== true) {
        pageOpenedTabs.delete(oldest.value);
      }
    }

    pageOpenedTabs.add(tabId);
  };

  const onCreatedNavigationTarget = (details: NavigationTargetDetails): void => {
    if (stopped || details.tabId === undefined) {
      return;
    }

    rememberPageOpenedTab(details.tabId);
  };

  const installPageOpenedTracking = (): void => {
    if (stopped || pageOpenedTrackingInstalled) {
      return;
    }

    const navigationTarget = resolveWebNavigation()?.onCreatedNavigationTarget;

    if (navigationTarget === undefined) {
      tracksPageOpenedTabs = false;
      return;
    }

    try {
      navigationTarget.addListener(onCreatedNavigationTarget);
      pageOpenedNavigationTarget = navigationTarget;
      pageOpenedTrackingInstalled = true;
      tracksPageOpenedTabs = true;
    } catch {
      // Optional permission not granted yet; the grant listener below retries.
      tracksPageOpenedTabs = false;
    }
  };

  const uninstallPageOpenedTracking = (): void => {
    const navigationTarget = pageOpenedNavigationTarget;
    pageOpenedNavigationTarget = undefined;
    pageOpenedTrackingInstalled = false;
    tracksPageOpenedTabs = false;
    freshPairingTabs.clear();
    pendingPairings.splice(0);

    try {
      navigationTarget?.removeListener?.(onCreatedNavigationTarget);
    } catch {
      // The API is already unavailable once the permission is gone.
    }
  };

  installPageOpenedTracking();

  try {
    permissions?.onAdded?.addListener(added => {
      if (added.permissions?.includes('webNavigation') === true) {
        installPageOpenedTracking();
      }
    });
    permissions?.onRemoved?.addListener(removed => {
      if (removed.permissions?.includes('webNavigation') === true) {
        uninstallPageOpenedTracking();
      }
    });
  } catch {
    // Without a permission listener, tracking stays at whatever the startup attempt established.
  }

  tabs?.onCreated?.addListener(tab => {
    const { id } = tab;

    if (stopped || id === undefined) {
      return;
    }

    // A refused startup registration has no later grant event when the permission was already held.
    // The next tab edge retries it. This tab is still marked unobserved because it predates the retry.
    const observed = tracksPageOpenedTabs;

    if (!pageOpenedTrackingInstalled) {
      installPageOpenedTracking();
    }

    if (tab.openerTabId !== undefined || pageOpenedTabs.has(id)) {
      return;
    }

    if (!isAdmissibleFreshTabUrl(tab.pendingUrl) || !isAdmissibleFreshTabUrl(tab.url)) {
      return;
    }

    freshPairingTabs.delete(id);

    if (freshPairingTabs.size >= MAX_FRESH_PAIRING_TABS) {
      const oldest = freshPairingTabs.keys().next();

      if (oldest.done !== true) {
        freshPairingTabs.delete(oldest.value);
      }
    }

    freshPairingTabs.set(id, { observed, windowId: tab.windowId });
  });

  tabs?.onRemoved?.addListener(tabId => {
    freshPairingTabs.delete(tabId);
    pageOpenedTabs.delete(tabId);
  });

  tabs?.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (stopped) {
      return;
    }

    // Only a committed navigation to a pairing page can pair; skip everything else before parsing.
    const { url } = changeInfo;

    if (url === undefined || url === '') {
      return;
    }

    const freshTab = freshPairingTabs.get(tabId);

    if (freshTab === undefined || pageOpenedTabs.has(tabId)) {
      return;
    }

    // The first real URL spends the tab's fresh status, whether or not it can pair.
    if (url === ABOUT_BLANK_URL) {
      return;
    }

    freshPairingTabs.delete(tabId);

    // A page can open this URL itself; the CLI opens a fresh tab without an opener.
    if (tab.openerTabId !== undefined) {
      return;
    }

    if (settingsLoaded && !enabled) {
      return;
    }

    if (!isPairingCandidateUrl(url)) {
      return;
    }

    const endpoint = parsePairingUrl(url);

    // Without navigation-target observation active for the whole tab lifetime, a fresh tab
    // Cannot be attributed to the CLI; ask for permission only while it is still missing.
    if (!freshTab.observed || !tracksPageOpenedTabs) {
      if (endpoint !== null || isBrokenPairingUrl(url)) {
        notePairingLinkPermission();
      }

      return;
    }

    const pairingTab: PairingTab = { id: tabId, windowId: tab.windowId ?? freshTab.windowId };

    if (endpoint === null) {
      if (isBrokenPairingUrl(url)) {
        rejectBrokenPairing(pairingTab, url);
      }

      return;
    }

    const key = pairingKey(endpoint);

    if (consumedPairings.has(key) || inFlightPairings.has(key)) {
      return;
    }

    // Before the first settings read the switch value is unknown, so buffer the pairing.
    if (!settingsLoaded) {
      if (!pendingPairings.some(item => pairingKey(item.endpoint) === key)) {
        pendingPairings.push({ endpoint, tab: pairingTab });
      }

      return;
    }

    startPairing(endpoint, pairingTab, key);
  });

  commands?.onCommand.addListener(command => {
    if (command === STOP_ALL_LOCAL_AGENTS_COMMAND) {
      void stopAll();
    }
  });

  runtime?.onMessage?.addListener((message, sender, sendResponse) => {
    if (!isTrustedExtensionSender(sender, runtime?.id)) {
      return;
    }

    const parsed = localAgentPanelCommandSchema.safeParse(message);

    if (!parsed.success) {
      return;
    }

    void (async (): Promise<void> => {
      let ok = false;

      try {
        await handlePanelCommand(parsed.data);
        ok = true;
      } catch {
        ok = false;
      }

      sendResponse(localAgentCommandResponseSchema.parse({ ok }));
    })();

    return true;
  });

  if (watch !== undefined) {
    cleanup.push(watch(LOCAL_AGENT_SETTINGS_STORAGE_KEY, refreshSettingsQuietly));
  }

  refreshSettingsQuietly();

  return {
    ready: ready.promise,
    stop: () => {
      stopped = true;
      uninstallPageOpenedTracking();
      freshPairingTabs.clear();
      pageOpenedTabs.clear();
      registry.invalidate();

      for (const remove of cleanup) {
        remove();
      }

      // Closing first lets each connection's teardown queue removals behind its in-flight registrations.
      for (const connection of connections.values()) {
        closeConnection(connection);
      }

      removeAllPendingRegistrations();
    },
  };
};
