/**
 * CLI live transport - consumes a shared user web connection and translates
 * one remote CLI session into normalized transport events and commands.
 */
import { RELAY_ERROR_CODES } from '@kilocode/session-ingest-contracts';

import {
  normalizeCliEvent,
  isChatEvent,
  type ChatEvent,
  type NormalizedEvent,
  type ServiceEvent,
} from './normalizer';
import {
  replaySnapshotPage,
  replayStoredMessages,
  sessionSnapshotFailureMessage,
  snapshotPageFromSnapshot,
  type SessionSnapshotFailure,
} from './snapshot-page';
import { parseRemoteCommandCatalog, type RemoteCommandState } from './remote-command-catalog';
import { executeCreateSessionCommand, parseCreateSessionResponse } from './create-session';
import { parseExitSessionResponse } from './exit-session';
import {
  REMOTE_SESSION_EXIT_UNAVAILABLE,
  REMOTE_SESSION_EXIT_UPGRADE_REQUIRED_MESSAGE,
} from './remote-session-exit-messages';
import {
  cliConnectionDataSchema,
  heartbeatDataSchema,
  kiloSessionIdSchema,
  remoteModelCatalogV1Schema,
  sessionsListDataSchema,
} from './schemas';
import type { ActiveSessionData, SlashCommandInfo } from './schemas';
import type { RemoteModelState } from './remote-model-catalog';
import type {
  CreateRemoteSessionInput,
  TransportFactory,
  TransportSendInput,
  TransportSink,
} from './transport';
import type {
  KiloSessionId,
  SessionSnapshot,
  SessionSnapshotPage,
  SessionSnapshotPageOutcome,
} from './types';
import {
  UserWebCommandError,
  type UserWebCliEvent,
  type UserWebConnection,
} from './user-web-connection';
import {
  CLI_SNAPSHOT_BUFFER_MAX_EVENTS,
  CLI_SNAPSHOT_REPLAY_DEADLINE_MS,
  SNAPSHOT_READ_BASE_DELAY_MS,
  SNAPSHOT_READ_MAX_RETRIES,
} from './limits';

type CliLiveTransportConfig = {
  kiloSessionId: KiloSessionId;
  userWebConnection: UserWebConnection;
  hasPartBaseline?: (messageId: string, partId: string) => boolean;
  fetchSnapshot?:
    | ((
        kiloSessionId: KiloSessionId,
        options?: { signal?: AbortSignal }
      ) => Promise<SessionSnapshot>)
    | undefined;
  /**
   * Page-aware root snapshot fetch. When provided, every `replayCurrentSnapshot`
   * (initial bounded read AND reconnect immediate + delayed resync) uses it
   * so the transport never overwrites older messages already loaded via
   * `loadOlderMessages`. The first page that applies additionally fires
   * `onInitialPageLoaded` so the manager can record the cursor.
   *
   * The transport aborts `signal` once it stops gating live delivery on the
   * read (deadline, teardown, or a full event buffer); a provider that ignores
   * it still has its late result dropped.
   *
   * `null` represents an access-not-found outcome (worker returns 404).
   */
  fetchSnapshotPage?:
    | ((
        kiloSessionId: KiloSessionId,
        options: { cursor?: string; signal?: AbortSignal }
      ) => Promise<SessionSnapshotPageOutcome | null>)
    | undefined;
  /**
   * Called once per attach with the first successful page that applies — the
   * connect() read, a reconnect catch-up that supersedes it, or the delayed
   * resync. Later replays do NOT call this so the user's already-advanced
   * older-messages cursor is never reset to the latest 50.
   */
  onInitialPageLoaded?: ((page: SessionSnapshotPage) => void) | undefined;
  onError?: ((message: string, failure?: SessionSnapshotFailure) => void) | undefined;
  onRemoteModelStateChange?: ((state: RemoteModelState) => void) | undefined;
  onRemoteCommandStateChange?: ((state: RemoteCommandState) => void) | undefined;
  /**
   * Fired when composer readiness may have changed (owner presence gained,
   * lost, or handed off, or an owner-fence failure). The session manager
   * recomputes the canSend / canInterrupt gates.
   */
  onComposerCapabilityChange?: (() => void) | undefined;
  /**
   * Fired whenever the per-session capabilities advertised by the owning
   * CLI in `sessions.heartbeat` / `sessions.list` change (upgrade, downgrade,
   * reconnect, or absent). The payload is the latest capabilities — `undefined`
   * means the CLI has not reported any (older CLIs, mid-reconnect, or a CLI
   * whose session list dropped this session), which the session manager's
   * gate treats as supported. The session manager uses this to recompute the
   * `supportsAttachments` gate.
   */
  onCliCapabilitiesReported?:
    | ((capabilities: { attachments?: boolean | undefined } | undefined) => void)
    | undefined;
};

// How long after a reconnect to re-fetch the snapshot a second time. Covers
// the session store's persistence lag behind the live stream; bump if holes
// still appear after long backgrounding.
const RECONNECT_RESYNC_DELAY_MS = 5000;

// Bounded self-healing for remote model discovery. A CLI can answer
// `list_models` with a valid-but-empty v1 catalog (e.g. while its provider
// registry is still warming up) or fail transiently. Neither may be published
// as a terminal result: re-issue `list_models` under a capped attempt budget
// with exponential backoff so a slow, late, or briefly-failing CLI still
// converges on the full catalog. The budget resets on an owner change, on a
// non-empty catalog, and when the consumer calls `retryRemoteModels`.
export const REMOTE_MODEL_DISCOVERY_MAX_ATTEMPTS = 4;
export const REMOTE_MODEL_DISCOVERY_RETRY_BASE_DELAY_MS = 1000;
const EMPTY_REMOTE_MODEL_CATALOG_ERROR = 'Remote model catalog is empty';

// Upper bound for pending question/permission ownership tracked per transport,
// so a long-lived connection cannot retain an unbounded interaction history.
const MAX_TRACKED_INTERACTIONS = 1024;
// Per-session share of the ownership table so one session cannot fill it and
// prevent other sessions from having their interactions tracked.
const MAX_TRACKED_SESSION_INTERACTIONS = Math.max(1, MAX_TRACKED_INTERACTIONS / 16);

/**
 * Deep-copy a list of validated remote slash commands.
 *
 * Creates a new outer array, new command objects, and new hints arrays
 * so each emitted snapshot (event, internal cache, state callback) is
 * independent. Optional string/boolean fields are spread verbatim; the
 * schema has already validated them. Avoids `JSON.parse(JSON.stringify(...))`
 * because the shape is known and bounded.
 */
export function deepCopyCommands(commands: SlashCommandInfo[]): SlashCommandInfo[] {
  return commands.map(command => ({
    ...command,
    hints: command.hints.slice(),
  }));
}

type DiscoveryRequest = {
  ownerConnectionId: string;
  isCurrent: () => boolean;
  settle: () => void;
};

/**
 * One in-flight snapshot read that gates live delivery. It settles exactly
 * once — by page, failure, the replay deadline, buffer overflow, or teardown —
 * and anything that lands later is dropped.
 */
type SnapshotRead = {
  controller: AbortController;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Pending backoff before the next attempt of a retryable failure. */
  retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** Attempts already retried in this episode. */
  retries: number;
  settled: boolean;
  /** Settle a stalled read: abort it, then release the buffer as retryable. */
  fail: () => void;
};

/**
 * One in-flight request slot for a catalog discovery kind. Each kind owns its
 * own generation counter, so one kind finishing or failing never invalidates
 * the other's request. A request is current only while its transport
 * generation, its slot generation, and the tracked owner all still match what
 * they were when the request was issued.
 */
function createDiscoveryRequestSlot(
  readOwnerConnectionId: () => string | null,
  readTransportGeneration: () => number
): {
  begin: (ownerConnectionId: string) => DiscoveryRequest | null;
  reset: () => void;
} {
  let requestGeneration = 0;
  let inFlight: { ownerConnectionId: string; generation: number } | null = null;
  return {
    begin(ownerConnectionId) {
      if (inFlight?.ownerConnectionId === ownerConnectionId) return null;
      requestGeneration += 1;
      const expectedRequestGeneration = requestGeneration;
      const expectedGeneration = readTransportGeneration();
      inFlight = { ownerConnectionId, generation: expectedRequestGeneration };
      return {
        ownerConnectionId,
        isCurrent: () =>
          expectedGeneration === readTransportGeneration() &&
          expectedRequestGeneration === requestGeneration &&
          readOwnerConnectionId() === ownerConnectionId,
        settle: () => {
          if (inFlight?.generation === expectedRequestGeneration) inFlight = null;
        },
      };
    },
    reset() {
      requestGeneration += 1;
      inFlight = null;
    },
  };
}

type InteractionIdentity = {
  key: string;
  resolution: boolean;
};

function interactionIdentity(event: ServiceEvent): InteractionIdentity | null {
  switch (event.type) {
    case 'question.asked':
    case 'question.unreadable':
      return { key: `question:${event.requestId}`, resolution: false };
    case 'question.replied':
    case 'question.rejected':
      return { key: `question:${event.requestId}`, resolution: true };
    case 'permission.asked':
    case 'permission.unreadable':
      return { key: `permission:${event.requestId}`, resolution: false };
    case 'permission.replied':
      return { key: `permission:${event.requestId}`, resolution: true };
    default:
      return null;
  }
}

/**
 * Records a non-root session's ownership of a pending interaction without
 * evicting another session's entry. Both the whole table and each session's
 * share are bounded; an interaction that would exceed either bound is not
 * tracked so the caller drops the event instead of mutating existing ownership.
 */
function trackSessionInteraction(
  owners: Map<string, string>,
  key: string,
  sessionId: string,
  max: number,
  maxPerSession: number
): boolean {
  const existing = owners.get(key);
  if (existing !== undefined) {
    if (existing !== sessionId) return false;
    owners.delete(key);
    owners.set(key, sessionId);
    return true;
  }
  if (owners.size >= max) return false;
  let sessionCount = 0;
  for (const owner of owners.values()) {
    if (owner !== sessionId) continue;
    sessionCount += 1;
    if (sessionCount >= maxPerSession) return false;
  }
  owners.set(key, sessionId);
  return true;
}

/**
 * Records the root session's ownership of a pending interaction. Root events
 * are always forwarded, so this only updates ownership and evicts a non-root
 * entry first when the table is full, keeping root-owned interactions intact
 * while child sessions occupy the remaining capacity.
 */
function trackRootInteraction(
  owners: Map<string, string>,
  key: string,
  sessionId: string,
  max: number
): void {
  const existing = owners.get(key);
  if (existing === undefined && owners.size >= max) {
    for (const [candidateKey, owner] of owners) {
      if (owner !== sessionId) {
        owners.delete(candidateKey);
        break;
      }
    }
    if (owners.size >= max) {
      const oldest = owners.keys().next().value;
      if (oldest !== undefined) owners.delete(oldest);
    }
  }
  owners.delete(key);
  owners.set(key, sessionId);
}

function createCliLiveTransport(config: CliLiveTransportConfig): TransportFactory {
  return (sink: TransportSink) => {
    let generation = 0;
    let cleanup: (() => void) | null = null;
    let sessionStopped = false;
    let ownerConnectionId: string | null = null;
    let lastForwardedHeartbeatStatus: string | null = null;
    // Origin session of each pending question/permission request, keyed by kind
    // and request id. Child-session frames may add and resolve only their own
    // prompts, never a root or sibling session's prompt.
    const interactionOwners = new Map<string, string>();
    /**
     * Latest per-session capabilities observed in a `sessions.heartbeat` or
     * `sessions.list` payload for this session. `undefined` means the CLI
     * has not reported any (older CLIs, mid-reconnect, or a heartbeat/list
     * payload that omitted this session). Compared structurally on every
     * new observation; only emitted on a real change.
     */
    let currentCapabilities: { attachments?: boolean | undefined } | undefined = undefined;
    function publishCapabilities(next: { attachments?: boolean | undefined } | undefined): void {
      const previousAttachments = currentCapabilities?.attachments;
      const nextAttachments = next?.attachments;
      if (previousAttachments === nextAttachments) return;
      currentCapabilities = next;
      config.onCliCapabilitiesReported?.(next);
    }
    const modelDiscovery = createDiscoveryRequestSlot(
      () => ownerConnectionId,
      () => generation
    );
    // Command catalog discovery runs on its own generation so it stays
    // independent of model discovery: a model refresh that completes or
    // fails must not drop an in-flight command catalog request.
    const commandDiscovery = createDiscoveryRequestSlot(
      () => ownerConnectionId,
      () => generation
    );
    let remoteModelState: RemoteModelState = {
      ownerConnectionId: null,
      protocol: 'unknown',
      refresh: 'idle',
    };
    // Attempts consumed from the current owner's model-discovery budget, and
    // the pending backoff retry timer. Both are owner-scoped: an owner change
    // or an explicit retry resets the budget, and losing the owner / tearing
    // down the transport clears the timer.
    let modelDiscoveryAttempts = 0;
    let modelRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let remoteCommandState: RemoteCommandState = {
      ownerConnectionId: null,
      refresh: 'idle',
      commands: [],
      canExitSession: undefined,
    };
    // Last successfully parsed remote command catalog, deep-copied on
    // every publish so later mutation of consumer-held arrays, command
    // objects, or nested hints cannot corrupt prior state history.
    let lastValidCommands: SlashCommandInfo[] = [];
    function publishRemoteModelState(next: RemoteModelState): void {
      remoteModelState = next;
      config.onRemoteModelStateChange?.(next);
    }

    function clearModelRetryTimer(): void {
      if (modelRetryTimer) {
        clearTimeout(modelRetryTimer);
        modelRetryTimer = null;
      }
    }

    function resetModelDiscoveryBudget(): void {
      modelDiscoveryAttempts = 0;
      clearModelRetryTimer();
    }

    /**
     * Schedule one backoff retry of `list_models` for the current owner when
     * the attempt budget still allows it. A pending timer is never doubled up:
     * a retry already in flight means the next failure's schedule is a no-op.
     */
    function scheduleModelRetry(expectedOwnerConnectionId: string): void {
      if (ownerConnectionId !== expectedOwnerConnectionId) return;
      if (modelDiscoveryAttempts >= REMOTE_MODEL_DISCOVERY_MAX_ATTEMPTS) return;
      if (modelRetryTimer) return;

      const delay =
        REMOTE_MODEL_DISCOVERY_RETRY_BASE_DELAY_MS * 2 ** Math.max(0, modelDiscoveryAttempts - 1);
      modelRetryTimer = setTimeout(() => {
        modelRetryTimer = null;
        if (ownerConnectionId !== expectedOwnerConnectionId) return;
        discoverModels(expectedOwnerConnectionId);
      }, delay);
    }

    function publishRemoteCommandState(next: RemoteCommandState): void {
      remoteCommandState = {
        ...next,
        commands: deepCopyCommands(next.commands),
      };
      config.onRemoteCommandStateChange?.(next);
    }

    /**
     * A relay `SESSION_OWNER_CHANGED` means the request was fenced against a
     * different connection, so the locally tracked owner is stale: drop it
     * (which resets both discovery slots) and report the failure as handled.
     */
    function handleOwnerChanged(error: unknown): boolean {
      if (
        error instanceof UserWebCommandError &&
        error.code === RELAY_ERROR_CODES.SESSION_OWNER_CHANGED
      ) {
        setOwnerConnectionId(null);
        return true;
      }
      return false;
    }

    function canExitSession(): boolean {
      return (
        remoteCommandState.canExitSession === true && remoteCommandState.ownerConnectionId !== null
      );
    }

    function publishCommands(commands: SlashCommandInfo[]): void {
      const snapshotted = deepCopyCommands(commands);
      lastValidCommands = snapshotted;
      sink.onServiceEvent({
        type: 'commands.available',
        commands: deepCopyCommands(snapshotted),
      });
    }

    function snapshotCommands(): SlashCommandInfo[] {
      return deepCopyCommands(lastValidCommands);
    }

    // One definition of what "the owner changed" means for model state, command
    // state, capabilities and the command cache. Callers own only the state that
    // is specific to their path, and must assign `ownerConnectionId` first.
    function resetOwnerState(previousOwnerConnectionId: string | null): void {
      // A new (or absent) owner gets a fresh self-healing budget.
      resetModelDiscoveryBudget();
      modelDiscovery.reset();
      commandDiscovery.reset();
      publishRemoteModelState({
        ownerConnectionId,
        protocol: 'unknown',
        refresh: ownerConnectionId ? 'loading' : 'idle',
      });
      // Owner replacement clears the command cache; emit an empty catalog
      // event and the matching idle state so consumers can re-render. A
      // transition from no owner preserves whatever cache exists.
      if (previousOwnerConnectionId) publishCommands([]);
      publishRemoteCommandState({
        ownerConnectionId,
        refresh: 'idle',
        commands: snapshotCommands(),
        canExitSession: undefined,
      });
      // A CLI handoff or a permanent drop invalidates whatever the prior
      // owner reported. The session manager's gate is optimistic, so it keeps
      // the feature available until the new owner's next heartbeat /
      // sessions.list reports an explicit negative. Empty currentCapabilities
      // also drives the existing 'idle' reset on the consumer side.
      publishCapabilities(undefined);
      config.onComposerCapabilityChange?.();
    }

    function setOwnerConnectionId(nextOwnerConnectionId: string | null): void {
      if (ownerConnectionId === nextOwnerConnectionId) return;

      const previousOwnerConnectionId = ownerConnectionId;
      ownerConnectionId = nextOwnerConnectionId;
      resetOwnerState(previousOwnerConnectionId);

      if (nextOwnerConnectionId) {
        discoverModels(nextOwnerConnectionId);
        discoverCommands(nextOwnerConnectionId);
      }
    }

    function handleCatalogFailure(error: unknown, request: DiscoveryRequest): void {
      if (!request.isCurrent()) return;

      if (handleOwnerChanged(error)) return;

      if (error instanceof Error && error.message.includes('unknown command')) {
        publishRemoteModelState({
          ownerConnectionId: request.ownerConnectionId,
          protocol: 'legacy',
          refresh: 'idle',
        });
        return;
      }

      publishRemoteModelState({
        ownerConnectionId: request.ownerConnectionId,
        protocol: remoteModelState.protocol,
        ...(remoteModelState.catalog ? { catalog: remoteModelState.catalog } : {}),
        refresh: 'error',
        error: error instanceof Error ? error.message : 'Failed to discover remote models',
      });
      // Transient failures must not be terminal: keep retrying under the
      // bounded budget so a late/slow CLI still produces the full catalog.
      scheduleModelRetry(request.ownerConnectionId);
    }

    function discoverModels(expectedOwnerConnectionId: string): void {
      const request = modelDiscovery.begin(expectedOwnerConnectionId);
      if (!request) return;

      modelDiscoveryAttempts += 1;
      publishRemoteModelState({
        ownerConnectionId: expectedOwnerConnectionId,
        protocol: remoteModelState.protocol,
        ...(remoteModelState.catalog ? { catalog: remoteModelState.catalog } : {}),
        refresh: 'loading',
      });

      void config.userWebConnection
        .sendCommand(
          config.kiloSessionId,
          'list_models',
          { protocolVersion: 1 },
          expectedOwnerConnectionId
        )
        .then(
          result => {
            if (!request.isCurrent()) return;

            const parsed = remoteModelCatalogV1Schema.safeParse(result);
            if (!parsed.success) {
              handleCatalogFailure(new Error('Invalid remote model catalog'), request);
              return;
            }

            // Count models, not providers: the wire schema allows a connected
            // provider with an empty `models` record, and that catalog projects
            // to zero picker options. Such a shape is not a successful load
            // either, so it must self-heal under the budget instead of
            // publishing an empty `idle` catalog that would stick.
            const hasModel = parsed.data.providers.some(provider => provider.models.length > 0);
            if (!hasModel) {
              publishRemoteModelState({
                ownerConnectionId: expectedOwnerConnectionId,
                protocol: 'v1',
                ...(remoteModelState.catalog ? { catalog: remoteModelState.catalog } : {}),
                refresh: 'error',
                error: EMPTY_REMOTE_MODEL_CATALOG_ERROR,
              });
              scheduleModelRetry(expectedOwnerConnectionId);
              return;
            }

            // Non-empty catalog: the discovery budget has paid off. Reset it
            // so a later owner-scoped refresh (reconnect, retry) starts fresh.
            resetModelDiscoveryBudget();
            publishRemoteModelState({
              ownerConnectionId: expectedOwnerConnectionId,
              protocol: 'v1',
              catalog: parsed.data,
              refresh: 'idle',
            });
          },
          error => handleCatalogFailure(error, request)
        )
        .finally(request.settle);
    }

    function publishCommandFailure(
      expectedOwnerConnectionId: string,
      refresh: RemoteCommandState['refresh'],
      options?: { message?: string | undefined; clearCatalog?: boolean | undefined }
    ): void {
      if (options?.clearCatalog) publishCommands([]);
      publishRemoteCommandState({
        ownerConnectionId: expectedOwnerConnectionId,
        refresh,
        commands: snapshotCommands(),
        canExitSession: undefined,
        ...(options?.message !== undefined ? { message: options.message } : {}),
      });
    }

    function handleCommandCatalogFailure(
      error: unknown,
      request: DiscoveryRequest,
      clearCatalog: boolean
    ): void {
      if (!request.isCurrent()) return;

      if (handleOwnerChanged(error)) return;

      // Exact relay `CLI_UPGRADE_REQUIRED` is non-fatal: clear the catalog
      // and surface actionable copy through the command state so the chat
      // composer can prompt the user to upgrade. Never populate the global
      // session error atom for this.
      if (error instanceof UserWebCommandError && error.code === 'CLI_UPGRADE_REQUIRED') {
        publishCommandFailure(request.ownerConnectionId, 'upgrade-required', {
          message: error.message,
          clearCatalog: true,
        });
        return;
      }

      // Legacy CLI without `list_commands` support: treat as "no commands
      // available" rather than a failure so the composer can hide suggestions.
      if (error instanceof Error && error.message.includes('unknown command')) {
        publishCommandFailure(request.ownerConnectionId, 'idle', { clearCatalog: true });
        return;
      }

      const message = error instanceof Error ? error.message : 'Failed to discover remote commands';
      if (clearCatalog) {
        publishCommandFailure(request.ownerConnectionId, 'error', {
          message,
          clearCatalog: true,
        });
        return;
      }
      // Transient failure on a same-owner refresh: keep the previously
      // published catalog and report the error through state without
      // populating the fatal session error atom.
      publishCommandFailure(request.ownerConnectionId, 'error', { message });
    }

    function discoverCommands(expectedOwnerConnectionId: string): void {
      const request = commandDiscovery.begin(expectedOwnerConnectionId);
      if (!request) return;

      publishRemoteCommandState({
        ownerConnectionId: expectedOwnerConnectionId,
        refresh: 'loading',
        commands: snapshotCommands(),
        canExitSession: undefined,
      });

      void config.userWebConnection
        .sendCommand(
          config.kiloSessionId,
          'list_commands',
          { protocolVersion: 1 },
          expectedOwnerConnectionId
        )
        .then(
          result => {
            if (!request.isCurrent()) return;

            const parsed = parseRemoteCommandCatalog(result);
            if (!parsed.ok) {
              handleCommandCatalogFailure(
                new Error('Invalid remote command catalog'),
                request,
                true
              );
              return;
            }

            publishCommands(parsed.commands);
            publishRemoteCommandState({
              ownerConnectionId: expectedOwnerConnectionId,
              refresh: 'idle',
              commands: snapshotCommands(),
              canExitSession: parsed.canExitSession,
            });
          },
          error =>
            handleCommandCatalogFailure(
              error,
              request,
              // A relay `CATALOG_TOO_LARGE` reports the response is over
              // the 512 KiB size cap; clear the prior catalog so the
              // composer can present a clean state.
              error instanceof UserWebCommandError && error.code === 'CATALOG_TOO_LARGE'
            )
        )
        .finally(request.settle);
    }

    function forwardNormalizedEvent(sessionId: string, normalized: NormalizedEvent): void {
      if (isChatEvent(normalized)) {
        sink.onChatEvent(normalized);
        return;
      }
      const interaction = interactionIdentity(normalized);
      if (sessionId === config.kiloSessionId) {
        if (interaction) {
          if (interaction.resolution) {
            interactionOwners.delete(interaction.key);
          } else {
            trackRootInteraction(
              interactionOwners,
              interaction.key,
              sessionId,
              MAX_TRACKED_INTERACTIONS
            );
          }
        }
        sink.onServiceEvent(normalized);
        return;
      }
      if (interaction) {
        const owner = interactionOwners.get(interaction.key);
        if (interaction.resolution) {
          if (owner !== sessionId) return;
          interactionOwners.delete(interaction.key);
        } else if (
          !trackSessionInteraction(
            interactionOwners,
            interaction.key,
            sessionId,
            MAX_TRACKED_INTERACTIONS,
            MAX_TRACKED_SESSION_INTERACTIONS
          )
        ) {
          return;
        }
        sink.onServiceEvent(normalized);
        return;
      }
      if (
        (normalized.type === 'session.status' || normalized.type === 'session.error') &&
        normalized.sessionId === sessionId
      ) {
        sink.onServiceEvent(normalized);
      }
    }

    function handleEventMessage(
      sessionId: string,
      parentSessionId: string | undefined,
      event: string,
      data: unknown
    ): void {
      if (sessionId !== config.kiloSessionId && parentSessionId !== config.kiloSessionId) return;

      const normalized = normalizeCliEvent(event, data);
      if (!normalized) return;

      forwardNormalizedEvent(sessionId, normalized);
    }

    function stopForDisconnectedSession(): void {
      if (sessionStopped) return;
      sink.onServiceEvent({ type: 'stopped', reason: 'disconnected' });
      sessionStopped = true;
      // The disconnected state is only cleared by a session.status event, so
      // the next post-reconnect heartbeat must always forward one — even when
      // the CLI comes back with the same status it had before the drop.
      lastForwardedHeartbeatStatus = null;
    }

    // Heartbeats carry the CLI's current per-session status. Forwarding it
    // re-derives activity after a reconnect: a terminal `session.status: idle`
    // fired while the socket was dead is never replayed, which otherwise
    // leaves the UI stuck on a busy indicator forever. A `scheduled` status
    // carries the wake time, which is part of the dedupe key so a changed wake
    // re-derives instead of being swallowed as a repeat.
    function forwardHeartbeatStatus(status: string, scheduledAt?: string): void {
      if (status !== 'idle' && status !== 'busy' && status !== 'scheduled') return;
      const key = status === 'scheduled' ? `scheduled:${scheduledAt ?? ''}` : status;
      if (key === lastForwardedHeartbeatStatus) return;
      lastForwardedHeartbeatStatus = key;
      sink.onServiceEvent({
        type: 'session.status',
        sessionId: config.kiloSessionId,
        status:
          status === 'scheduled'
            ? { type: 'scheduled', ...(scheduledAt ? { scheduledAt } : {}) }
            : { type: status },
      });
    }

    /**
     * Apply one `sessions.list` / `sessions.heartbeat` observation of this
     * session. A payload that lists it names the owner connection to adopt,
     * together with its status and capabilities; one that omits it stops the
     * session. The events differ in where the owner id comes from — the matched
     * `sessions.list` row versus the `sessions.heartbeat` envelope — and in what
     * an omitted session means: `sessions.list` reports every session, so its
     * silence clears the owner, while a heartbeat comes from any connected CLI,
     * so only the owner's own heartbeat may clear it.
     */
    function applySessionObservation(
      session: ActiveSessionData | undefined,
      ownerId: string | undefined,
      clearOwnerWhenAbsent: boolean
    ): void {
      if (session && ownerId !== undefined) {
        setOwnerConnectionId(ownerId);
        sessionStopped = false;
        forwardHeartbeatStatus(session.status, session.scheduledAt);
        publishCapabilities(session.capabilities);
        return;
      }

      if (clearOwnerWhenAbsent || ownerId === ownerConnectionId) {
        setOwnerConnectionId(null);
        stopForDisconnectedSession();
      }
    }

    function handleSystemMessage(event: string, data: unknown): void {
      if (event === 'cli.disconnected') {
        const parsed = cliConnectionDataSchema.safeParse(data);
        if (parsed.success && ownerConnectionId === parsed.data.connectionId) {
          setOwnerConnectionId(null);
          stopForDisconnectedSession();
        }
        return;
      }

      if (event === 'sessions.list') {
        const parsed = sessionsListDataSchema.safeParse(data);
        if (!parsed.success) return;

        const session = parsed.data.sessions.find(item => item.id === config.kiloSessionId);
        applySessionObservation(session, session?.connectionId, true);
        return;
      }

      if (event === 'sessions.heartbeat') {
        const parsed = heartbeatDataSchema.safeParse(data);
        if (!parsed.success) return;

        const session = parsed.data.sessions.find(item => item.id === config.kiloSessionId);
        applySessionObservation(session, parsed.data.connectionId, false);
      }
    }

    async function sendCommand(
      command: string,
      data: unknown,
      mutationId?: string
    ): Promise<unknown> {
      const expectedOwnerConnectionId = ownerConnectionId;
      if (!expectedOwnerConnectionId) throw new Error('Remote session has no connected owner');

      try {
        return await config.userWebConnection.sendCommand(
          config.kiloSessionId,
          command,
          data,
          expectedOwnerConnectionId,
          ...(mutationId !== undefined ? [mutationId] : [])
        );
      } catch (error) {
        if (
          error instanceof UserWebCommandError &&
          error.code === RELAY_ERROR_CODES.SESSION_OWNER_CHANGED
        ) {
          setOwnerConnectionId(null);
        }
        throw error;
      }
    }

    function getRemoteModelFields(input: TransportSendInput):
      | { kind: 'none' }
      | {
          kind: 'structured';
          model: { providerID: string; modelID: string };
          variant?: string;
        }
      | { kind: 'legacy'; model: string; variant?: string } {
      const override = input.remoteModelOverride;
      if (!override) return { kind: 'none' };

      if (remoteModelState.protocol === 'v1' && override.source === 'cli-catalog') {
        const provider = remoteModelState.catalog?.providers.find(
          item => item.id === override.selection.model.providerID
        );
        const model = provider?.models.find(item => item.id === override.selection.model.modelID);
        if (!model) {
          throw new Error('Selected remote model is not available in the current CLI catalog');
        }

        const variant = override.selection.variant;
        if (variant && !model.variants.includes(variant)) {
          throw new Error(
            'Selected remote model variant is not available in the current CLI catalog'
          );
        }
        return {
          kind: 'structured',
          model: override.selection.model,
          ...(variant ? { variant } : {}),
        };
      }

      if (
        remoteModelState.protocol === 'legacy' &&
        override.source === 'legacy-gateway' &&
        override.selection.model.providerID === 'kilo'
      ) {
        return {
          kind: 'legacy',
          model: override.selection.model.modelID,
          ...(override.selection.variant ? { variant: override.selection.variant } : {}),
        };
      }

      throw new Error(
        'Selected remote model override is incompatible with the connected CLI model protocol'
      );
    }

    function releaseConnection(): void {
      clearModelRetryTimer();
      cleanup?.();
      cleanup = null;
    }

    // Teardown shared by `disconnect()` and `destroy()`: the generation bump
    // must happen before the owner reset so in-flight discovery results are
    // rejected.
    function detach(): void {
      generation += 1;
      interactionOwners.clear();
      setOwnerConnectionId(null);
      releaseConnection();
    }

    return {
      connect() {
        generation += 1;
        const expectedGeneration = generation;
        releaseConnection();
        sessionStopped = false;
        lastForwardedHeartbeatStatus = null;
        interactionOwners.clear();
        const previousOwnerConnectionId = ownerConnectionId;
        ownerConnectionId = null;
        resetOwnerState(previousOwnerConnectionId);
        let resyncTimer: ReturnType<typeof setTimeout> | undefined;
        const pendingRefreshes = new Map<KiloSessionId, number>();
        type PartDelta = Extract<ChatEvent, { type: 'message.part.delta' }>;
        type ChildRecovery = {
          messages: Map<string, boolean>;
          parts: Set<string>;
          deferredDeltas: Map<string, PartDelta[]>;
          deferredDeltaCount: number;
        };
        const touchedChildren = new Map<string, ChildRecovery>();

        let bufferedCliEvents: UserWebCliEvent[] | null = [];
        let readSessionId = config.kiloSessionId;
        let bufferedEventsFromSupersededSnapshot: UserWebCliEvent[] = [];
        let snapshotReplayGeneration = 0;
        // The read that currently gates live delivery, if any.
        let snapshotRead: SnapshotRead | null = null;
        let initialPageRecorded = false;

        // Mark one attempt settled and clear its deadline. Returns false when
        // it had already settled, so every settle path is a no-op after the
        // first.
        const settleSnapshotRead = (read: SnapshotRead): boolean => {
          if (read.settled) return false;
          read.settled = true;
          clearTimeout(read.timer);
          read.timer = undefined;
          clearTimeout(read.retryTimer);
          read.retryTimer = undefined;
          if (snapshotRead === read) snapshotRead = null;
          return true;
        };

        // Stop gating on the current read without reporting it: a newer replay
        // superseded it, or the transport is going away.
        const cancelSnapshotRead = (): void => {
          const read = snapshotRead;
          if (read !== null && settleSnapshotRead(read)) read.controller.abort();
        };

        const drainBufferedCliEvents = (): void => {
          const events = bufferedCliEvents;
          bufferedCliEvents = null;
          const drain = () => {
            for (const msg of events ?? []) {
              handleEventMessage(msg.sessionId, msg.parentSessionId, msg.event, msg.data);
            }
          };
          if (sink.batch) sink.batch(drain);
          else drain();
          sink.onReplayComplete?.();
          schedulePendingRefresh();
        };

        function releaseChildDeltas(touched: ChildRecovery): void {
          for (const [partId, deltas] of touched.deferredDeltas) {
            if (touched.parts.has(partId)) continue;
            for (const event of deltas) {
              if (touched.messages.get(event.messageId) === true) continue;
              touched.parts.add(partId);
              sink.onChatEvent(event);
            }
          }
          touched.deferredDeltas.clear();
        }

        const replayCurrentSnapshot = (
          reportError: boolean,
          sessionId = config.kiloSessionId
        ): void => {
          const isRoot = sessionId === config.kiloSessionId;
          const touched = isRoot
            ? undefined
            : (touchedChildren.get(sessionId) ?? {
                messages: new Map<string, boolean>(),
                parts: new Set<string>(),
                deferredDeltas: new Map<string, PartDelta[]>(),
                deferredDeltaCount: 0,
              });
          if (touched) touchedChildren.set(sessionId, touched);
          const finishRead = (replay?: () => void): void => {
            if (isRoot) {
              drainBufferedCliEvents();
              return;
            }
            touchedChildren.delete(sessionId);
            const finishChild = () => {
              replay?.();
              if (touched) releaseChildDeltas(touched);
            };
            if (sink.batch) sink.batch(finishChild);
            else finishChild();
            schedulePendingRefresh();
          };
          snapshotReplayGeneration += 1;
          const expectedSnapshotReplayGeneration = snapshotReplayGeneration;
          cancelSnapshotRead();
          readSessionId = sessionId;
          if (isRoot) {
            if (bufferedCliEvents) bufferedEventsFromSupersededSnapshot.push(...bufferedCliEvents);
            bufferedCliEvents = [];
          }

          if (!config.fetchSnapshot && !config.fetchSnapshotPage) {
            finishRead();
            return;
          }

          // Failure delivery shared by every unsuccessful settle of the
          // episode: a rejected read, the deadline, or a full event buffer.
          const releaseBufferedEvents = (
            error: unknown,
            failure?: SessionSnapshotFailure
          ): void => {
            if (
              expectedGeneration !== generation ||
              expectedSnapshotReplayGeneration !== snapshotReplayGeneration
            ) {
              return;
            }
            if (reportError) {
              const message = error instanceof Error ? error.message : 'Failed to fetch snapshot';
              config.onError?.(message, failure);
            }
            if (isRoot) {
              bufferedCliEvents = [
                ...bufferedEventsFromSupersededSnapshot,
                ...(bufferedCliEvents ?? []),
              ];
              bufferedEventsFromSupersededSnapshot = [];
            }
            finishRead();
          };

          const isCurrent = (): boolean =>
            expectedGeneration === generation &&
            expectedSnapshotReplayGeneration === snapshotReplayGeneration;

          // End the episode: the read settles once and the failure is reported
          // once, however many attempts it took.
          const endEpisode = (error: unknown, failure?: SessionSnapshotFailure): void => {
            if (settleSnapshotRead(read)) releaseBufferedEvents(error, failure);
          };

          const read: SnapshotRead = {
            controller: new AbortController(),
            timer: undefined,
            retryTimer: undefined,
            retries: 0,
            settled: false,
            fail: () => {
              if (read.settled) return;
              read.controller.abort();
              const failure = sessionSnapshotFailureMessage('retryable_failure');
              endEpisode(new Error(failure.message), failure);
            },
          };
          snapshotRead = read;

          // One attempt: its own controller and deadline, so the next attempt
          // starts un-aborted and gets the full deadline again.
          const attemptRead = (): void => {
            const controller = new AbortController();
            read.controller = controller;
            read.timer = setTimeout(read.fail, CLI_SNAPSHOT_REPLAY_DEADLINE_MS);
            let attemptSettled = false;
            const settleAttempt = (): boolean => {
              if (attemptSettled) return false;
              attemptSettled = true;
              clearTimeout(read.timer);
              read.timer = undefined;
              return true;
            };

            const settleFailure = (
              error: unknown,
              failure: SessionSnapshotFailure | undefined,
              retryable: boolean
            ): void => {
              if (!settleAttempt()) return;
              if (!isCurrent()) {
                // A newer replay already took over the buffer; stop this one
                // without releasing anything.
                settleSnapshotRead(read);
                return;
              }
              // The deadline or a full buffer may have ended the episode while
              // this attempt was in flight; it must not schedule a retry then.
              if (read.settled) return;
              if (retryable && read.retries < SNAPSHOT_READ_MAX_RETRIES) {
                const retry = read.retries;
                read.retries += 1;
                // The buffer keeps gating live delivery across the backoff, so
                // a newer event cannot overtake what the retried page replays.
                read.retryTimer = setTimeout(
                  () => {
                    read.retryTimer = undefined;
                    if (read.settled || !isCurrent()) return;
                    attemptRead();
                  },
                  SNAPSHOT_READ_BASE_DELAY_MS * 2 ** retry
                );
                return;
              }
              endEpisode(error, failure);
            };

            const onPage = (page: SessionSnapshotPage): void => {
              if (!settleAttempt()) return;
              if (!settleSnapshotRead(read)) return;
              if (!isCurrent()) return;
              if (isRoot && !initialPageRecorded) {
                initialPageRecorded = true;
                config.onInitialPageLoaded?.(page);
              }
              let childReplay: (() => void) | undefined;
              if (isRoot) {
                bufferedEventsFromSupersededSnapshot = [];
                replaySnapshotPage(sink, page);
              } else if (page.info.id === sessionId && touched) {
                childReplay = () =>
                  replayStoredMessages(page.messages, event => {
                    if (event.type === 'message.updated' && touched.messages.has(event.info.id))
                      return;
                    if (event.type === 'message.part.updated') {
                      if (
                        touched.messages.get(event.part.messageID) === true ||
                        touched.parts.has(event.part.id)
                      )
                        return;
                      // CLI deltas carry no offset or sequence, so a stored part might already include them.
                      touched.deferredDeltas.delete(event.part.id);
                    }
                    sink.onChatEvent(event);
                  });
              }
              finishRead(childReplay);
            };
            const onRejection = (error: unknown): void => {
              settleFailure(error, undefined, true);
            };

            if (config.fetchSnapshotPage) {
              void config.fetchSnapshotPage(sessionId, { signal: controller.signal }).then(page => {
                if (page && page.kind === 'success') {
                  onPage(page);
                  return;
                }
                if (page === null) {
                  settleFailure(new Error('Session not found'), undefined, false);
                  return;
                }
                const failure = sessionSnapshotFailureMessage(page.kind);
                settleFailure(
                  new Error(failure.message),
                  failure,
                  page.kind === 'retryable_failure'
                );
              }, onRejection);
              return;
            }

            if (config.fetchSnapshot) {
              void config.fetchSnapshot(sessionId, { signal: controller.signal }).then(snapshot => {
                onPage(snapshotPageFromSnapshot(snapshot));
              }, onRejection);
            }
          };
          attemptRead();
        };

        function schedulePendingRefresh(): void {
          clearTimeout(resyncTimer);
          resyncTimer = undefined;
          if (snapshotRead || expectedGeneration !== generation) return;
          let nextSession: KiloSessionId | undefined;
          let nextDue = Infinity;
          for (const [sessionId, due] of pendingRefreshes) {
            if (due < nextDue) {
              nextSession = sessionId;
              nextDue = due;
            }
          }
          if (nextSession === undefined) return;
          const sessionId = nextSession;
          resyncTimer = setTimeout(
            () => {
              resyncTimer = undefined;
              pendingRefreshes.delete(sessionId);
              replayCurrentSnapshot(false, sessionId);
            },
            Math.max(0, nextDue - Date.now())
          );
        }

        replayCurrentSnapshot(true);
        const offCli = config.userWebConnection.onCliEvent(config.kiloSessionId, msg => {
          if (msg.event === 'session.transcript.invalidate') {
            const target =
              msg.sessionId === config.kiloSessionId
                ? config.kiloSessionId
                : msg.parentSessionId === config.kiloSessionId
                  ? kiloSessionIdSchema.safeParse(msg.sessionId).data
                  : undefined;
            if (target) {
              pendingRefreshes.set(target, Date.now() + RECONNECT_RESYNC_DELAY_MS);
              schedulePendingRefresh();
            }
            return;
          }
          if (msg.sessionId !== config.kiloSessionId) {
            const touched = touchedChildren.get(msg.sessionId);
            if (touched) {
              if (msg.parentSessionId !== config.kiloSessionId) return;
              const event = normalizeCliEvent(msg.event, msg.data);
              switch (event?.type) {
                case 'message.updated':
                  if (!touched.messages.has(event.info.id))
                    touched.messages.set(event.info.id, false);
                  break;
                case 'message.removed':
                  touched.messages.set(event.messageId, true);
                  break;
                case 'message.part.updated':
                  touched.parts.add(event.part.id);
                  break;
                case 'message.part.delta': {
                  if (config.hasPartBaseline?.(event.messageId, event.partId)) {
                    touched.parts.add(event.partId);
                    break;
                  }
                  if (touched.deferredDeltaCount === CLI_SNAPSHOT_BUFFER_MAX_EVENTS) {
                    if (touched.deferredDeltas.size > 0) releaseChildDeltas(touched);
                    touched.parts.add(event.partId);
                    break;
                  }
                  const pending = touched.deferredDeltas.get(event.partId);
                  if (pending) pending.push(event);
                  else touched.deferredDeltas.set(event.partId, [event]);
                  touched.deferredDeltaCount++;
                  return;
                }
                case 'message.part.removed':
                  touched.parts.add(event.partId);
                  break;
              }
              if (event) {
                forwardNormalizedEvent(msg.sessionId, event);
              }
              return;
            }
          } else if (bufferedCliEvents) {
            const event = normalizeCliEvent(msg.event, msg.data);
            if (
              event &&
              (isChatEvent(event) ||
                event.type === 'session.created' ||
                event.type === 'session.updated')
            ) {
              // Events kept from superseded reads share the bound, so repeated
              // reconnects cannot grow the buffer.
              if (
                bufferedCliEvents.length + bufferedEventsFromSupersededSnapshot.length <
                CLI_SNAPSHOT_BUFFER_MAX_EVENTS - 1
              ) {
                bufferedCliEvents.push(msg);
                return;
              }
              snapshotRead?.fail();
            }
          }
          handleEventMessage(msg.sessionId, msg.parentSessionId, msg.event, msg.data);
        });
        const offSystem = config.userWebConnection.onSystemEvent(msg => {
          handleSystemMessage(msg.event, msg.data);
        });
        const offReconnect = config.userWebConnection.onReconnect(() => {
          // Publish the absent capabilities immediately. The session manager's
          // gate is optimistic, so it keeps reporting supported until the next
          // heartbeat / sessions.list either re-advertises the capability or
          // explicitly denies it.
          publishCapabilities(undefined);
          if (snapshotRead && readSessionId !== config.kiloSessionId) {
            pendingRefreshes.set(readSessionId, Date.now() + RECONNECT_RESYNC_DELAY_MS);
          }
          replayCurrentSnapshot(false);
          // The snapshot store lags the live stream, and the CLI only forwards
          // events "from now" after a resubscribe — parts finalized while the
          // socket was dead are in neither. One delayed re-sync picks them up
          // once persistence catches up.
          pendingRefreshes.set(config.kiloSessionId, Date.now() + RECONNECT_RESYNC_DELAY_MS);
          schedulePendingRefresh();
          if (ownerConnectionId) {
            discoverModels(ownerConnectionId);
            discoverCommands(ownerConnectionId);
          }
        });
        const releaseSubscription = config.userWebConnection.subscribeToCliSession(
          config.kiloSessionId
        );
        let released = false;
        cleanup = () => {
          if (released) return;
          released = true;
          cancelSnapshotRead();
          clearTimeout(resyncTimer);
          offCli();
          offSystem();
          offReconnect();
          releaseSubscription();
        };
      },

      canSend: () => ownerConnectionId !== null,
      retryRemoteModels: () => {
        // An explicit retry grants a fresh bounded budget and cancels any
        // pending backoff timer before re-issuing immediately.
        resetModelDiscoveryBudget();
        if (ownerConnectionId) discoverModels(ownerConnectionId);
      },
      retryRemoteCommands: () => {
        // Mirrors `retryRemoteModels`: only acts when an owner is known.
        // `discoverCommands` itself deduplicates in-flight requests per
        // owner, so duplicate retry calls collapse safely.
        if (ownerConnectionId) discoverCommands(ownerConnectionId);
      },
      createSession: async (input?: CreateRemoteSessionInput) => {
        // `create_session` is session-scoped: it must include the current Kilo
        // sessionId so the CLI can select the workspace, and it must be fenced
        // to the owner we currently trust. Reuse `sendCommand` so the owner is
        // snapshotted before the await and SESSION_OWNER_CHANGED is handled.
        // Extended fields degrade via a single bare retry on the exact
        // old-CLI delivered error; other failures are hard rejects.
        const result = await executeCreateSessionCommand(
          (data, mutationId) => sendCommand('create_session', data, mutationId),
          input
        );
        const parsed = parseCreateSessionResponse(result);
        if (!parsed.ok) {
          throw new Error('Invalid create_session response');
        }
        return parsed.kiloSessionId;
      },
      exitSession: async () => {
        if (remoteCommandState.refresh === 'upgrade-required') {
          throw new Error(
            remoteCommandState.message ?? REMOTE_SESSION_EXIT_UPGRADE_REQUIRED_MESSAGE
          );
        }
        if (!canExitSession()) {
          throw new Error(REMOTE_SESSION_EXIT_UNAVAILABLE);
        }

        // `exit_cli` is the compatibility wire command name for
        // session-detach — the product-facing name is "session exit".
        const result = await sendCommand('exit_cli', { protocolVersion: 1 });
        if (!parseExitSessionResponse(result).ok) {
          throw new Error('Invalid exit_cli response');
        }
      },
      send: async (input: TransportSendInput) => {
        if (input.payload.type === 'command') {
          const remoteModel = getRemoteModelFields(input);
          return sendCommand('send_command', {
            protocolVersion: 1,
            command: input.payload.command,
            arguments: input.payload.arguments,
            ...(input.messageId ? { messageID: input.messageId } : {}),
            ...(remoteModel.kind === 'none'
              ? {}
              : {
                  // `send_command` requires a structured model: never emit a
                  // bare string. Legacy CLI overrides arrive as a bare
                  // model string; map them to the kilo provider and strip
                  // any `kilo/` prefix so the wire modelID matches what
                  // `dispatchedKilocodeModelId` would emit for the
                  // equivalent prompt wire.
                  model:
                    remoteModel.kind === 'structured'
                      ? remoteModel.model
                      : {
                          providerID: 'kilo',
                          modelID: remoteModel.model.replace(/^kilo\//, ''),
                        },
                  ...(remoteModel.variant ? { variant: remoteModel.variant } : {}),
                }),
          });
        }
        const payload = input.payload;
        const remoteModel = getRemoteModelFields(input);
        const parts: Array<
          | { type: 'text'; text: string }
          | {
              type: 'file';
              mime: string;
              filename: string;
              url: string;
            }
        > = [{ type: 'text', text: payload.prompt }];
        if (input.attachmentParts && input.attachmentParts.length > 0) {
          for (const part of input.attachmentParts) {
            parts.push({
              type: 'file',
              mime: part.mime,
              filename: part.filename,
              url: part.url,
            });
          }
        }
        return sendCommand('send_message', {
          sessionID: config.kiloSessionId,
          parts,
          // Old form is `send_message` without `messageID`; include it once the
          // client assigns an id so the CLI can correlate the queued turn.
          // Remove the omission when every client sends it.
          ...(input.messageId ? { messageID: input.messageId } : {}),
          ...(payload.mode ? { agent: payload.mode } : {}),
          ...(remoteModel.kind === 'none'
            ? {}
            : {
                model: remoteModel.model,
                ...(remoteModel.variant ? { variant: remoteModel.variant } : {}),
              }),
        });
      },
      interrupt: () => sendCommand('interrupt', {}),
      dropQueuedMessage: async messageId => {
        // The kilocode handler ACKs success only when the queue actually
        // dropped it (it throws "message not queued" otherwise), so a resolved
        // `drop_queued_message` command means the queued message was dropped.
        await sendCommand('drop_queued_message', { protocolVersion: 1, messageID: messageId });
        return { dropped: true };
      },
      answer: payload =>
        sendCommand('question_reply', {
          requestID: payload.requestId,
          answers: payload.answers,
        }),
      reject: payload =>
        sendCommand('question_reject', {
          requestID: payload.requestId,
        }),
      // Human reply from the app UI: mark it interactive so the CLI's skill-shell
      // gate accepts approvals (VS Code does the same for every human reply).
      // Old CLIs zod-strip the unknown key, so this is safe for every CLI version.
      respondToPermission: payload =>
        sendCommand('permission_respond', {
          requestID: payload.requestId,
          reply: payload.response,
          interactive: true,
        }),
      acceptSuggestion: payload =>
        sendCommand('suggestion_accept', {
          requestID: payload.requestId,
          index: payload.index,
        }),
      dismissSuggestion: payload =>
        sendCommand('suggestion_dismiss', {
          requestID: payload.requestId,
        }),

      disconnect() {
        detach();
      },

      destroy() {
        detach();
      },
    };
  };
}

export { createCliLiveTransport };
export type { CliLiveTransportConfig };
