import { createChatProcessor } from './chat-processor';
import { createMemoryStorage } from './storage/memory';
import type { ChatEvent, ServiceEvent } from './normalizer';
import {
  createCliLiveTransport,
  REMOTE_MODEL_DISCOVERY_MAX_ATTEMPTS,
  REMOTE_MODEL_DISCOVERY_RETRY_BASE_DELAY_MS,
} from './cli-live-transport';
import type { SlashCommandInfo } from './schemas';
import { MAX_CREATE_SESSION_MUTATION_ID_LENGTH } from './create-session';
import type {
  RemoteModelCatalogV1,
  RemoteModelCatalogWireV1,
  RemoteModelState,
} from './remote-model-catalog';
import type { RemoteCommandState } from './remote-command-catalog';
import {
  CommandDeliveredError,
  UserWebCommandError,
  type UserWebCliEvent,
  type UserWebConnection,
  type UserWebSystemEvent,
} from './user-web-connection';
import type { KiloSessionId, SessionSnapshot, SessionSnapshotPageOutcome } from './types';
import type { SessionSnapshotFailure } from './snapshot-page';
import {
  CLI_SNAPSHOT_BUFFER_MAX_EVENTS,
  CLI_SNAPSHOT_REPLAY_DEADLINE_MS,
  SNAPSHOT_READ_BASE_DELAY_MS,
  SNAPSHOT_READ_MAX_RETRIES,
} from './limits';
import { deferred, kiloId, makeSnapshot, stubTextPart, stubUserMessage } from './test-helpers';
import type { RemoteAttachmentPart } from './transport';

const KILO_SESSION_ID = kiloId('kilo-ses-1');
const NEW_KILO_SESSION_ID = 'ses_12345678901234567890123456';
const ROTATED_KILO_SESSION_ID = 'ses_abcdefghijklmnopqrstuvwxyz';
const COMMAND_WIRE_CATALOG = {
  protocolVersion: 1,
  commands: [
    {
      name: 'review',
      description: 'Review changes',
      source: 'command' as const,
      hints: ['$ARGUMENTS'],
    },
    {
      name: 'compact',
      description: 'compact the current session context',
      hints: [],
    },
  ],
} satisfies { protocolVersion: 1; commands: SlashCommandInfo[] };
const PARSED_COMMAND_CATALOG: SlashCommandInfo[] = COMMAND_WIRE_CATALOG.commands.map(command => ({
  ...command,
  hints: [...command.hints],
}));
const WIRE_CATALOG = {
  all: [
    {
      id: 'anthropic',
      name: 'Anthropic',
      source: 'env',
      env: [],
      options: {},
      models: {
        'claude-sonnet-4': {
          id: 'claude-sonnet-4',
          providerID: 'anthropic',
          api: { id: 'claude-sonnet-4', url: '', npm: '' },
          name: 'Claude Sonnet 4',
          capabilities: {
            temperature: true,
            reasoning: true,
            attachment: true,
            toolcall: true,
            input: { text: true, audio: false, image: true, video: false, pdf: true },
            output: { text: true, audio: false, image: false, video: false, pdf: false },
            interleaved: false,
          },
          cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
          limit: { context: 200_000, output: 64_000 },
          status: 'active',
          options: {},
          headers: {},
          release_date: '',
          variants: { high: {} },
        },
      },
    },
  ],
  default: { anthropic: 'claude-sonnet-4' },
  connected: ['anthropic'],
  failed: [],
  protocolVersion: 1,
  currentModel: {
    model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
    variant: 'high',
  },
  defaultModel: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
  truncated: false,
} satisfies RemoteModelCatalogWireV1;
const EMPTY_WIRE_CATALOG = {
  all: [],
  default: {},
  connected: [],
  failed: [],
  protocolVersion: 1,
  truncated: false,
} satisfies RemoteModelCatalogWireV1;
// A schema-valid catalog with a connected provider whose `models` record is
// empty. It projects to zero picker options, so it must self-heal exactly like
// the fully-empty catalog rather than publish as an `idle` success.
const ZERO_MODEL_WIRE_CATALOG = {
  all: [
    {
      id: 'anthropic',
      name: 'Anthropic',
      source: 'env' as const,
      env: [],
      options: {},
      models: {},
    },
  ],
  default: {},
  connected: ['anthropic'],
  failed: [],
  protocolVersion: 1,
  truncated: false,
} satisfies RemoteModelCatalogWireV1;
const REMOTE_CATALOG = {
  protocolVersion: 1,
  providers: [
    {
      id: 'anthropic',
      name: 'Anthropic',
      models: [
        {
          id: 'claude-sonnet-4',
          name: 'Claude Sonnet 4',
          variants: ['high'],
          capabilities: { attachment: true, reasoning: true },
          limits: { context: 200_000, output: 64_000 },
        },
      ],
    },
  ],
  currentModel: {
    model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
    variant: 'high',
  },
  defaultModel: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
  truncated: false,
} satisfies RemoteModelCatalogV1;

type FakeUserWebConnection = UserWebConnection & {
  emitCli: (event: UserWebCliEvent) => void;
  emitSystem: (event: UserWebSystemEvent) => void;
  emitReconnect: () => void;
  release: jest.Mock;
};

function createConnection(): FakeUserWebConnection {
  const cliListeners: Array<(event: UserWebCliEvent) => void> = [];
  const systemListeners: Array<(event: UserWebSystemEvent) => void> = [];
  const reconnectListeners: Array<() => void> = [];
  const release = jest.fn();
  return {
    retain: jest.fn(() => jest.fn()),
    destroy: jest.fn(),
    subscribeToCliSession: jest.fn(() => release),
    sendCommand: jest.fn(() => Promise.resolve({ ok: true })),
    sendCommandToConnection: jest.fn(() => Promise.resolve({ ok: true })),
    onCliEvent: jest.fn((_sessionId, listener) => {
      cliListeners.push(listener);
      return jest.fn();
    }),
    onSystemEvent: jest.fn(listener => {
      systemListeners.push(listener);
      return jest.fn();
    }),
    onReconnect: jest.fn(listener => {
      reconnectListeners.push(listener);
      return jest.fn();
    }),
    onSessionEvent: jest.fn(() => jest.fn()),
    emitCli: (event: UserWebCliEvent) => cliListeners.forEach(listener => listener(event)),
    emitSystem: (event: UserWebSystemEvent) => systemListeners.forEach(listener => listener(event)),
    emitReconnect: () => reconnectListeners.forEach(listener => listener()),
    release,
  } as unknown as FakeUserWebConnection;
}

function createTransportWithSinks(opts?: {
  connection?: FakeUserWebConnection;
  fetchSnapshot?: (kiloSessionId: KiloSessionId) => Promise<SessionSnapshot>;
  onError?: (message: string, failure?: SessionSnapshotFailure) => void;
  onRemoteModelStateChange?: (state: RemoteModelState) => void;
  onRemoteCommandStateChange?: (state: RemoteCommandState) => void;
  onComposerCapabilityChange?: () => void;
  onCliCapabilitiesReported?: (capabilities: { attachments?: boolean } | undefined) => void;
}) {
  const userWebConnection = opts?.connection ?? createConnection();
  const chatEvents: ChatEvent[] = [];
  const serviceEvents: ServiceEvent[] = [];
  let replayCompleteCount = 0;
  const transport = createCliLiveTransport({
    kiloSessionId: KILO_SESSION_ID,
    userWebConnection,
    fetchSnapshot: opts?.fetchSnapshot,
    onError: opts?.onError,
    onRemoteModelStateChange: opts?.onRemoteModelStateChange,
    onRemoteCommandStateChange: opts?.onRemoteCommandStateChange,
    onComposerCapabilityChange: opts?.onComposerCapabilityChange,
    onCliCapabilitiesReported: opts?.onCliCapabilitiesReported,
  })({
    onChatEvent: event => chatEvents.push(event),
    onServiceEvent: event => serviceEvents.push(event),
    onReplayComplete: () => {
      replayCompleteCount += 1;
    },
  });
  return {
    userWebConnection,
    transport,
    chatEvents,
    serviceEvents,
    getReplayCompleteCount: () => replayCompleteCount,
  };
}

function emitOwner(connection: FakeUserWebConnection, connectionId = 'owner'): void {
  connection.emitSystem({
    event: 'sessions.list',
    data: {
      sessions: [{ id: KILO_SESSION_ID, status: 'active', title: 'Tracked', connectionId }],
    },
  });
}

function emitMessageUpdated(connection: FakeUserWebConnection, sessionId = KILO_SESSION_ID): void {
  connection.emitCli({
    sessionId,
    event: 'message.updated',
    data: {
      info: { id: 'msg-live', sessionID: sessionId, role: 'assistant', time: { created: 1 } },
    },
  });
}

function emitHeartbeat(
  connection: FakeUserWebConnection,
  sessions: Array<{
    id: string;
    status: string;
    title: string;
    capabilities?: { attachments?: boolean };
  }>,
  connectionId = 'owner'
): void {
  connection.emitSystem({
    event: 'sessions.heartbeat',
    data: { connectionId, sessions },
  });
}

describe('CliLiveTransport unified user web connection', () => {
  it('discovers and publishes a v1 catalog for the current owner', async () => {
    const connection = createConnection();
    jest
      .mocked(connection.sendCommand)
      .mockImplementation((_sessionId, command) =>
        Promise.resolve(command === 'list_models' ? WIRE_CATALOG : { ok: true })
      );
    const states: RemoteModelState[] = [];
    const { transport } = createTransportWithSinks({
      connection,
      onRemoteModelStateChange: state => states.push(state),
    });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();

    expect(connection.sendCommand).toHaveBeenCalledWith(
      KILO_SESSION_ID,
      'list_models',
      { protocolVersion: 1 },
      'owner'
    );
    expect(states.at(-1)).toEqual({
      ownerConnectionId: 'owner',
      protocol: 'v1',
      catalog: REMOTE_CATALOG,
      refresh: 'idle',
    });
    expect(transport.canSend?.()).toBe(true);
    transport.destroy();
  });

  it('classifies any unknown-command error as legacy, but surfaces unrelated errors', async () => {
    const connection = createConnection();
    jest
      .mocked(connection.sendCommand)
      .mockRejectedValueOnce(new Error('unknown command: list_models'));
    const states: RemoteModelState[] = [];
    const { transport } = createTransportWithSinks({
      connection,
      onRemoteModelStateChange: state => states.push(state),
    });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();

    expect(states.at(-1)).toEqual({
      ownerConnectionId: 'owner',
      protocol: 'legacy',
      refresh: 'idle',
    });

    // A prefixed/reworded variant of the same "unknown command" text (e.g. a
    // slightly different old-CLI build) should still classify as legacy.
    jest
      .mocked(connection.sendCommand)
      .mockRejectedValueOnce(new Error('prefix: unknown command: list_models'));
    transport.retryRemoteModels?.();
    await Promise.resolve();
    await Promise.resolve();

    expect(states.at(-1)).toEqual({
      ownerConnectionId: 'owner',
      protocol: 'legacy',
      refresh: 'idle',
    });

    jest.mocked(connection.sendCommand).mockRejectedValueOnce(new Error('network error'));
    transport.retryRemoteModels?.();
    await Promise.resolve();
    await Promise.resolve();

    expect(states.at(-1)).toEqual({
      ownerConnectionId: 'owner',
      protocol: 'legacy',
      refresh: 'error',
      error: 'network error',
    });
    transport.destroy();
  });

  it('publishes v1 when the CLI catalog uses interleaved.field=reasoning_text', async () => {
    const catalog: RemoteModelCatalogWireV1 = structuredClone(WIRE_CATALOG);
    catalog.all[0]!.models['claude-sonnet-4']!.capabilities.interleaved = {
      field: 'reasoning_text',
    };
    const connection = createConnection();
    jest
      .mocked(connection.sendCommand)
      .mockImplementation((_sessionId, command) =>
        Promise.resolve(command === 'list_models' ? catalog : { ok: true })
      );
    const states: RemoteModelState[] = [];
    const { transport } = createTransportWithSinks({
      connection,
      onRemoteModelStateChange: state => states.push(state),
    });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();

    expect(states.at(-1)).toEqual({
      ownerConnectionId: 'owner',
      protocol: 'v1',
      catalog: REMOTE_CATALOG,
      refresh: 'idle',
    });
    expect(transport.canSend?.()).toBe(true);
    transport.destroy();
  });

  it('keeps protocol unknown and owner send capability after a malformed initial catalog', async () => {
    const connection = createConnection();
    jest.mocked(connection.sendCommand).mockResolvedValueOnce({
      protocolVersion: 1,
      providers: 'invalid',
      truncated: false,
    });
    const states: RemoteModelState[] = [];
    const { transport } = createTransportWithSinks({
      connection,
      onRemoteModelStateChange: state => states.push(state),
    });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();

    expect(states.at(-1)).toEqual({
      ownerConnectionId: 'owner',
      protocol: 'unknown',
      refresh: 'error',
      error: 'Invalid remote model catalog',
    });
    expect(states).not.toContainEqual(expect.objectContaining({ protocol: 'legacy' }));
    expect(transport.canSend?.()).toBe(true);
    transport.destroy();
  });

  it('keeps protocol unknown and owner send capability after a transient initial catalog error', async () => {
    const connection = createConnection();
    jest.mocked(connection.sendCommand).mockRejectedValueOnce(new Error('catalog timed out'));
    const states: RemoteModelState[] = [];
    const { transport } = createTransportWithSinks({
      connection,
      onRemoteModelStateChange: state => states.push(state),
    });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();

    expect(states.at(-1)).toEqual({
      ownerConnectionId: 'owner',
      protocol: 'unknown',
      refresh: 'error',
      error: 'catalog timed out',
    });
    expect(states).not.toContainEqual(expect.objectContaining({ protocol: 'legacy' }));
    expect(transport.canSend?.()).toBe(true);
    transport.destroy();
  });

  it('self-heals an empty v1 catalog instead of publishing a successful idle load', async () => {
    jest.useFakeTimers();
    try {
      const connection = createConnection();
      let modelRequest = 0;
      jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
        if (command === 'list_commands') return Promise.resolve(COMMAND_WIRE_CATALOG);
        modelRequest += 1;
        return Promise.resolve(modelRequest === 1 ? EMPTY_WIRE_CATALOG : WIRE_CATALOG);
      });
      const states: RemoteModelState[] = [];
      const { transport } = createTransportWithSinks({
        connection,
        onRemoteModelStateChange: state => states.push(state),
      });

      transport.connect();
      emitOwner(connection);
      await Promise.resolve();
      await Promise.resolve();

      // The empty catalog must not be published as an idle success.
      expect(states).not.toContainEqual(
        expect.objectContaining({ protocol: 'v1', refresh: 'idle' })
      );
      expect(states.at(-1)).toEqual({
        ownerConnectionId: 'owner',
        protocol: 'v1',
        refresh: 'error',
        error: 'Remote model catalog is empty',
      });

      await jest.advanceTimersByTimeAsync(REMOTE_MODEL_DISCOVERY_RETRY_BASE_DELAY_MS);
      await Promise.resolve();
      await Promise.resolve();

      expect(states.at(-1)).toEqual({
        ownerConnectionId: 'owner',
        protocol: 'v1',
        catalog: REMOTE_CATALOG,
        refresh: 'idle',
      });
      expect(
        jest
          .mocked(connection.sendCommand)
          .mock.calls.filter(([, command]) => command === 'list_models')
      ).toHaveLength(2);
      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps the last valid catalog when a refresh reports an empty catalog', async () => {
    jest.useFakeTimers();
    try {
      const connection = createConnection();
      let modelRequest = 0;
      jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
        if (command === 'list_commands') return Promise.resolve(COMMAND_WIRE_CATALOG);
        modelRequest += 1;
        return Promise.resolve(modelRequest === 1 ? WIRE_CATALOG : EMPTY_WIRE_CATALOG);
      });
      const states: RemoteModelState[] = [];
      const { transport } = createTransportWithSinks({
        connection,
        onRemoteModelStateChange: state => states.push(state),
      });

      transport.connect();
      emitOwner(connection);
      await Promise.resolve();
      await Promise.resolve();

      expect(states.at(-1)).toEqual({
        ownerConnectionId: 'owner',
        protocol: 'v1',
        catalog: REMOTE_CATALOG,
        refresh: 'idle',
      });

      transport.retryRemoteModels?.();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      // The empty refresh keeps the catalog validated on the last success, so
      // a pending send still finds its model instead of failing.
      expect(states.at(-1)).toEqual({
        ownerConnectionId: 'owner',
        protocol: 'v1',
        catalog: REMOTE_CATALOG,
        refresh: 'error',
        error: 'Remote model catalog is empty',
      });
      expect(states).toContainEqual({
        ownerConnectionId: 'owner',
        protocol: 'v1',
        catalog: REMOTE_CATALOG,
        refresh: 'loading',
      });
      expect(states).not.toContainEqual(
        expect.objectContaining({ refresh: 'error', catalog: undefined })
      );
      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('self-heals a zero-model v1 catalog with a connected provider', async () => {
    jest.useFakeTimers();
    try {
      const connection = createConnection();
      let modelRequest = 0;
      jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
        if (command === 'list_commands') return Promise.resolve(COMMAND_WIRE_CATALOG);
        modelRequest += 1;
        return Promise.resolve(modelRequest === 1 ? ZERO_MODEL_WIRE_CATALOG : WIRE_CATALOG);
      });
      const states: RemoteModelState[] = [];
      const { transport } = createTransportWithSinks({
        connection,
        onRemoteModelStateChange: state => states.push(state),
      });

      transport.connect();
      emitOwner(connection);
      await Promise.resolve();
      await Promise.resolve();

      // A connected provider with no models projects to zero options and must
      // not be published as an idle success that would stick.
      expect(states).not.toContainEqual(
        expect.objectContaining({ protocol: 'v1', refresh: 'idle' })
      );
      expect(states.at(-1)).toEqual({
        ownerConnectionId: 'owner',
        protocol: 'v1',
        refresh: 'error',
        error: 'Remote model catalog is empty',
      });

      await jest.advanceTimersByTimeAsync(REMOTE_MODEL_DISCOVERY_RETRY_BASE_DELAY_MS);
      await Promise.resolve();
      await Promise.resolve();

      expect(states.at(-1)).toEqual({
        ownerConnectionId: 'owner',
        protocol: 'v1',
        catalog: REMOTE_CATALOG,
        refresh: 'idle',
      });
      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('retries a transient catalog failure and stops once a non-empty catalog loads', async () => {
    jest.useFakeTimers();
    try {
      const connection = createConnection();
      let modelRequest = 0;
      jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
        if (command === 'list_commands') return Promise.resolve(COMMAND_WIRE_CATALOG);
        modelRequest += 1;
        return modelRequest === 1
          ? Promise.reject(new Error('catalog timed out'))
          : Promise.resolve(WIRE_CATALOG);
      });
      const states: RemoteModelState[] = [];
      const { transport } = createTransportWithSinks({
        connection,
        onRemoteModelStateChange: state => states.push(state),
      });

      transport.connect();
      emitOwner(connection);
      await Promise.resolve();
      await Promise.resolve();

      expect(states.at(-1)).toEqual({
        ownerConnectionId: 'owner',
        protocol: 'unknown',
        refresh: 'error',
        error: 'catalog timed out',
      });

      await jest.advanceTimersByTimeAsync(REMOTE_MODEL_DISCOVERY_RETRY_BASE_DELAY_MS);
      await Promise.resolve();
      await Promise.resolve();

      expect(states.at(-1)).toEqual({
        ownerConnectionId: 'owner',
        protocol: 'v1',
        catalog: REMOTE_CATALOG,
        refresh: 'idle',
      });

      const callsAfterRecovery = jest
        .mocked(connection.sendCommand)
        .mock.calls.filter(([, command]) => command === 'list_models').length;
      expect(callsAfterRecovery).toBe(2);

      // A published non-empty catalog stops the retry loop.
      await jest.advanceTimersByTimeAsync(60_000);
      expect(
        jest
          .mocked(connection.sendCommand)
          .mock.calls.filter(([, command]) => command === 'list_models')
      ).toHaveLength(2);
      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not schedule retries after a non-empty catalog succeeds', async () => {
    jest.useFakeTimers();
    try {
      const connection = createConnection();
      jest
        .mocked(connection.sendCommand)
        .mockImplementation((_sessionId, command) =>
          Promise.resolve(command === 'list_models' ? WIRE_CATALOG : COMMAND_WIRE_CATALOG)
        );
      const { transport } = createTransportWithSinks({ connection });

      transport.connect();
      emitOwner(connection);
      await Promise.resolve();
      await Promise.resolve();

      await jest.advanceTimersByTimeAsync(60_000);

      expect(
        jest
          .mocked(connection.sendCommand)
          .mock.calls.filter(([, command]) => command === 'list_models')
      ).toHaveLength(1);
      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('resets the discovery budget when the owner changes', async () => {
    jest.useFakeTimers();
    try {
      const connection = createConnection();
      jest
        .mocked(connection.sendCommand)
        .mockImplementation((_sessionId, command, _data, owner) => {
          if (command === 'list_commands') return Promise.resolve(COMMAND_WIRE_CATALOG);
          if (owner === 'owner-a') return Promise.reject(new Error('owner-a catalog unavailable'));
          return Promise.resolve(WIRE_CATALOG);
        });
      const states: RemoteModelState[] = [];
      const { transport } = createTransportWithSinks({
        connection,
        onRemoteModelStateChange: state => states.push(state),
      });

      transport.connect();
      emitOwner(connection, 'owner-a');
      await Promise.resolve();
      await Promise.resolve();

      // Drain the entire budget for the stuck first owner.
      await jest.advanceTimersByTimeAsync(60_000);
      const ownerAAttempts = jest
        .mocked(connection.sendCommand)
        .mock.calls.filter(
          ([, command, , owner]) => command === 'list_models' && owner === 'owner-a'
        ).length;
      expect(ownerAAttempts).toBe(REMOTE_MODEL_DISCOVERY_MAX_ATTEMPTS);

      // A new owner gets a fresh budget and converges immediately.
      emitOwner(connection, 'owner-b');
      await Promise.resolve();
      await Promise.resolve();
      expect(states.at(-1)).toEqual({
        ownerConnectionId: 'owner-b',
        protocol: 'v1',
        catalog: REMOTE_CATALOG,
        refresh: 'idle',
      });
      expect(
        jest
          .mocked(connection.sendCommand)
          .mock.calls.filter(
            ([, command, , owner]) => command === 'list_models' && owner === 'owner-b'
          )
      ).toHaveLength(1);
      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('caps discovery attempts for a stuck owner so a heartbeat cannot add a list_models per beat', async () => {
    jest.useFakeTimers();
    try {
      const connection = createConnection();
      jest
        .mocked(connection.sendCommand)
        .mockImplementation((_sessionId, command) =>
          command === 'list_commands'
            ? Promise.resolve(COMMAND_WIRE_CATALOG)
            : Promise.reject(new Error('catalog unavailable'))
        );
      const { transport } = createTransportWithSinks({ connection });

      transport.connect();
      emitOwner(connection);
      await Promise.resolve();
      await Promise.resolve();

      await jest.advanceTimersByTimeAsync(60_000);
      await Promise.resolve();
      await Promise.resolve();

      expect(
        jest
          .mocked(connection.sendCommand)
          .mock.calls.filter(([, command]) => command === 'list_models')
      ).toHaveLength(REMOTE_MODEL_DISCOVERY_MAX_ATTEMPTS);

      // Same-owner heartbeats must not call discoverModels, and the exhausted
      // budget blocks any further backoff retry even as time advances.
      for (let i = 0; i < 5; i++) {
        emitHeartbeat(connection, [{ id: KILO_SESSION_ID, status: 'active', title: 'Tracked' }]);
      }
      await jest.advanceTimersByTimeAsync(60_000);
      await Promise.resolve();

      expect(
        jest
          .mocked(connection.sendCommand)
          .mock.calls.filter(([, command]) => command === 'list_models')
      ).toHaveLength(REMOTE_MODEL_DISCOVERY_MAX_ATTEMPTS);
      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('ignores a late catalog response from a replaced owner', async () => {
    const connection = createConnection();
    let resolveFirstCatalog: ((catalog: RemoteModelCatalogWireV1) => void) | undefined;
    const firstCatalog = new Promise<RemoteModelCatalogWireV1>(resolve => {
      resolveFirstCatalog = resolve;
    });
    const sourceProvider = WIRE_CATALOG.all[0];
    const sourceModel = sourceProvider.models['claude-sonnet-4'];
    const replacementWireCatalog = {
      ...WIRE_CATALOG,
      all: [
        {
          ...sourceProvider,
          id: 'replacement-provider',
          models: {
            'claude-sonnet-4': { ...sourceModel, providerID: 'replacement-provider' },
          },
        },
      ],
      default: { 'replacement-provider': 'claude-sonnet-4' },
      connected: ['replacement-provider'],
    } satisfies RemoteModelCatalogWireV1;
    const replacementCatalog = {
      ...REMOTE_CATALOG,
      providers: [{ ...REMOTE_CATALOG.providers[0], id: 'replacement-provider' }],
    } satisfies RemoteModelCatalogV1;
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command, _data, owner) => {
      if (command === 'list_commands') return Promise.resolve(COMMAND_WIRE_CATALOG);
      return owner === 'owner-a' ? firstCatalog : Promise.resolve(replacementWireCatalog);
    });
    const states: RemoteModelState[] = [];
    const { transport } = createTransportWithSinks({
      connection,
      onRemoteModelStateChange: state => states.push(state),
    });

    transport.connect();
    emitOwner(connection, 'owner-a');
    emitOwner(connection, 'owner-b');
    await Promise.resolve();
    await Promise.resolve();

    resolveFirstCatalog?.(WIRE_CATALOG);
    await Promise.resolve();
    await Promise.resolve();

    expect(states.at(-1)).toEqual({
      ownerConnectionId: 'owner-b',
      protocol: 'v1',
      catalog: replacementCatalog,
      refresh: 'idle',
    });
    expect(states).not.toContainEqual(
      expect.objectContaining({ ownerConnectionId: 'owner-a', catalog: REMOTE_CATALOG })
    );
    transport.destroy();
  });

  it('keeps one catalog request in flight for an owner', async () => {
    const connection = createConnection();
    let resolveCatalog: ((catalog: RemoteModelCatalogWireV1) => void) | undefined;
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) =>
      command === 'list_commands'
        ? Promise.resolve(COMMAND_WIRE_CATALOG)
        : new Promise(resolve => {
            resolveCatalog = resolve;
          })
    );
    const { transport } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    transport.retryRemoteModels?.();
    connection.emitReconnect();

    expect(
      jest
        .mocked(connection.sendCommand)
        .mock.calls.filter(([, command]) => command === 'list_models')
    ).toHaveLength(1);

    resolveCatalog?.(WIRE_CATALOG);
    await Promise.resolve();
    await Promise.resolve();
    transport.destroy();
  });

  it('retains a v1 catalog when a same-owner reconnect refresh fails', async () => {
    const connection = createConnection();
    let modelCatalogRequest = 0;
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_commands') return Promise.resolve(COMMAND_WIRE_CATALOG);
      modelCatalogRequest += 1;
      return modelCatalogRequest === 1
        ? Promise.resolve(WIRE_CATALOG)
        : Promise.reject(new Error('catalog refresh timed out'));
    });
    const states: RemoteModelState[] = [];
    const { transport } = createTransportWithSinks({
      connection,
      onRemoteModelStateChange: state => states.push(state),
    });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    connection.emitReconnect();
    await Promise.resolve();
    await Promise.resolve();

    expect(states.at(-1)).toEqual({
      ownerConnectionId: 'owner',
      protocol: 'v1',
      catalog: REMOTE_CATALOG,
      refresh: 'error',
      error: 'catalog refresh timed out',
    });
    expect(
      jest
        .mocked(connection.sendCommand)
        .mock.calls.filter(([, command]) => command === 'list_models')
    ).toHaveLength(2);
    transport.destroy();
  });

  it('clears owner-scoped catalog state and rediscovers after session reappearance', async () => {
    const connection = createConnection();
    jest
      .mocked(connection.sendCommand)
      .mockImplementation((_sessionId, command) =>
        Promise.resolve(command === 'list_models' ? WIRE_CATALOG : COMMAND_WIRE_CATALOG)
      );
    const states: RemoteModelState[] = [];
    const { transport } = createTransportWithSinks({
      connection,
      onRemoteModelStateChange: state => states.push(state),
    });

    transport.connect();
    emitOwner(connection, 'owner-a');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    connection.emitSystem({ event: 'sessions.list', data: { sessions: [] } });
    expect(states.at(-1)).toEqual({
      ownerConnectionId: null,
      protocol: 'unknown',
      refresh: 'idle',
    });

    emitOwner(connection, 'owner-b');
    await Promise.resolve();
    await Promise.resolve();

    expect(
      jest
        .mocked(connection.sendCommand)
        .mock.calls.filter(([, command]) => command === 'list_models')
    ).toHaveLength(2);
    expect(
      jest
        .mocked(connection.sendCommand)
        .mock.calls.filter(([, command]) => command === 'list_models')
        .at(-1)
    ).toEqual([KILO_SESSION_ID, 'list_models', { protocolVersion: 1 }, 'owner-b']);
    transport.destroy();
  });

  it('changes send readiness with owner presence and owner-fence failures', async () => {
    const connection = createConnection();
    jest
      .mocked(connection.sendCommand)
      .mockImplementation((_sessionId, command) =>
        Promise.resolve(command === 'list_models' ? WIRE_CATALOG : { ok: true })
      );
    const capabilityChanges = jest.fn();
    const { transport } = createTransportWithSinks({
      connection,
      onComposerCapabilityChange: capabilityChanges,
    });

    transport.connect();
    expect(transport.canSend?.()).toBe(false);

    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    expect(transport.canSend?.()).toBe(true);

    jest.mocked(connection.sendCommand).mockRejectedValueOnce(
      new UserWebCommandError({
        code: 'SESSION_OWNER_CHANGED',
        message: 'Session owner changed',
      })
    );
    await expect(transport.interrupt?.()).rejects.toMatchObject({
      code: 'SESSION_OWNER_CHANGED',
    });
    expect(transport.canSend?.()).toBe(false);

    emitOwner(connection, 'replacement-owner');
    await Promise.resolve();
    await Promise.resolve();
    expect(transport.canSend?.()).toBe(true);
    expect(capabilityChanges).toHaveBeenCalled();

    connection.emitSystem({
      event: 'sessions.list',
      data: { sessions: [] },
    });
    expect(transport.canSend?.()).toBe(false);
    transport.destroy();
  });

  it('drops the owner when catalog discovery is fenced by SESSION_OWNER_CHANGED', async () => {
    const connection = createConnection();
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models') return Promise.resolve(WIRE_CATALOG);
      return Promise.reject(
        new UserWebCommandError({ code: 'SESSION_OWNER_CHANGED', message: 'Session owner changed' })
      );
    });
    const modelStates: RemoteModelState[] = [];
    const commandStates: RemoteCommandState[] = [];
    const { transport, serviceEvents } = createTransportWithSinks({
      connection,
      onRemoteModelStateChange: state => modelStates.push(state),
      onRemoteCommandStateChange: state => commandStates.push(state),
    });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();

    // Command discovery is fenced: the owner is dropped instead of the fence
    // being published as a catalog error.
    expect(commandStates.at(-1)?.ownerConnectionId).toBeNull();
    expect(commandStates.some(state => state.refresh === 'error')).toBe(false);

    // The same fence on model discovery. `sendCommand` runs synchronously when
    // the owner is adopted, so the new implementation must be in place before
    // the second owner is emitted.
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models') {
        return Promise.reject(
          new UserWebCommandError({
            code: 'SESSION_OWNER_CHANGED',
            message: 'Session owner changed',
          })
        );
      }
      return Promise.resolve(COMMAND_WIRE_CATALOG);
    });
    const modelStatesBeforeModelFence = modelStates.length;

    emitOwner(connection, 'second-owner');
    await Promise.resolve();
    await Promise.resolve();

    expect(modelStates.at(-1)?.ownerConnectionId).toBeNull();
    expect(
      modelStates.slice(modelStatesBeforeModelFence).some(state => state.refresh === 'error')
    ).toBe(false);
    expect(serviceEvents.some(event => event.type === 'stopped' && event.reason === 'error')).toBe(
      false
    );
    transport.destroy();
  });

  it('takes a session subscription lease without starting or destroying the injected connection', () => {
    const { userWebConnection, transport } = createTransportWithSinks();

    transport.connect();
    transport.destroy();
    transport.destroy();

    expect(userWebConnection.retain).not.toHaveBeenCalled();
    expect(userWebConnection.subscribeToCliSession).toHaveBeenCalledWith(KILO_SESSION_ID);
    expect(userWebConnection.release).toHaveBeenCalledTimes(1);
    expect(userWebConnection.destroy).not.toHaveBeenCalled();
  });

  it('routes root and child CLI events while dropping unrelated sessions', () => {
    const { userWebConnection, transport, chatEvents, serviceEvents } = createTransportWithSinks();
    transport.connect();

    emitMessageUpdated(userWebConnection);
    userWebConnection.emitCli({
      sessionId: 'child-session',
      parentSessionId: KILO_SESSION_ID,
      event: 'session.status',
      data: { sessionID: 'child-session', status: { type: 'busy' } },
    });
    emitMessageUpdated(userWebConnection, kiloId('unrelated'));

    expect(chatEvents).toHaveLength(1);
    expect(chatEvents[0]).toEqual(expect.objectContaining({ type: 'message.updated' }));
    expect(serviceEvents).toEqual([expect.objectContaining({ type: 'session.status' })]);
    transport.destroy();
  });

  it('only forwards matching child status and error events on the live path', () => {
    const { userWebConnection, transport, chatEvents, serviceEvents } = createTransportWithSinks();
    transport.connect();
    const child = kiloId(`ses_${'2'.repeat(26)}`);
    const frame = (event: string, data: unknown) =>
      userWebConnection.emitCli({
        sessionId: child,
        parentSessionId: KILO_SESSION_ID,
        event,
        data,
      });

    frame('cloud.message.queued', {
      messageId: 'queued-1',
      content: 'child content',
      delivery: 'queued',
    });
    frame('session.created', { info: { id: 'created-by-child' } });
    frame('session.updated', { info: { id: child } });
    frame('session.queue.changed', { sessionID: child, queued: [] });
    frame('commands.available', { commands: [] });
    frame('session.status', { sessionID: KILO_SESSION_ID, status: { type: 'busy' } });
    frame('session.error', { error: 'missing session id' });
    frame('session.error', { error: 'root mismatch', sessionID: KILO_SESSION_ID });
    frame('session.error', { error: 'sibling session', sessionID: 'other-child' });
    expect(serviceEvents).toEqual([]);

    frame('session.status', { sessionID: child, status: { type: 'busy' } });
    frame('session.error', { error: 'child error', sessionID: child });
    userWebConnection.emitCli({
      sessionId: child,
      parentSessionId: KILO_SESSION_ID,
      event: 'message.removed',
      data: { sessionID: child, messageID: 'child-message' },
    });

    expect(serviceEvents).toEqual([
      expect.objectContaining({ type: 'session.status', sessionId: child }),
      expect.objectContaining({
        type: 'session.error',
        error: 'child error',
        sessionId: child,
      }),
    ]);
    expect(chatEvents).toEqual([
      expect.objectContaining({
        type: 'message.removed',
        sessionId: child,
        messageId: 'child-message',
      }),
    ]);
    transport.destroy();
  });

  it('only forwards matching child status and error events during child recovery', async () => {
    jest.useFakeTimers();
    try {
      const child = kiloId(`ses_${'2'.repeat(26)}`);
      const childRead = deferred<SessionSnapshotPageOutcome>();
      const fetchSnapshotPage = jest
        .fn<Promise<SessionSnapshotPageOutcome | null>, [KiloSessionId, { cursor?: string }]>()
        .mockResolvedValueOnce(makeLivePage())
        .mockReturnValueOnce(childRead.promise);
      const { transport, userWebConnection, serviceEvents } = createPageTransport({
        fetchSnapshotPage,
      });
      transport.connect();
      await Promise.resolve();
      await Promise.resolve();
      serviceEvents.length = 0;

      const frame = (event: string, data: unknown) =>
        userWebConnection.emitCli({
          sessionId: child,
          parentSessionId: KILO_SESSION_ID,
          event,
          data,
        });
      frame('session.transcript.invalidate', null);
      await jest.advanceTimersByTimeAsync(5000);
      expect(fetchSnapshotPage).toHaveBeenCalledTimes(2);

      frame('cloud.message.queued', {
        messageId: 'recovered-queued',
        content: 'child content',
        delivery: 'queued',
      });
      frame('session.created', { info: { id: 'recovered-created' } });
      frame('session.updated', { info: { id: child } });
      frame('session.queue.changed', { sessionID: child, queued: [] });
      frame('commands.available', { commands: [] });
      frame('session.status', { sessionID: KILO_SESSION_ID, status: { type: 'busy' } });
      frame('session.error', { error: 'missing session id' });
      frame('session.error', { error: 'root mismatch', sessionID: KILO_SESSION_ID });
      expect(serviceEvents).toEqual([]);

      frame('session.status', { sessionID: child, status: { type: 'busy' } });
      frame('session.error', { error: 'recovered child error', sessionID: child });
      frame('question.asked', { id: 'recovered-question' });
      frame('question.replied', { requestID: 'recovered-question' });
      expect(serviceEvents).toEqual([
        expect.objectContaining({ type: 'session.status', sessionId: child }),
        expect.objectContaining({
          type: 'session.error',
          error: 'recovered child error',
          sessionId: child,
        }),
        { type: 'question.unreadable', requestId: 'recovered-question' },
        { type: 'question.replied', requestId: 'recovered-question' },
      ]);

      childRead.resolve(makeLivePage({ id: child }));
      await jest.advanceTimersByTimeAsync(0);
      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('forwards child interactive prompts and matches each resolution to its session', () => {
    const { userWebConnection, transport, serviceEvents } = createTransportWithSinks();
    transport.connect();
    const child = kiloId(`ses_${'2'.repeat(26)}`);
    const sibling = kiloId(`ses_${'3'.repeat(26)}`);
    const frame = (sessionId: string, event: string, data: unknown) =>
      userWebConnection.emitCli({
        sessionId,
        ...(sessionId === KILO_SESSION_ID ? {} : { parentSessionId: KILO_SESSION_ID }),
        event,
        data,
      });
    const question = {
      question: 'Continue?',
      header: 'Continue',
      options: [{ label: 'Yes', description: 'Continue the run' }],
    };

    frame(KILO_SESSION_ID, 'question.asked', {
      id: 'root-question',
      questions: [question],
    });
    frame(child, 'question.asked', {
      id: 'child-question',
      questions: [question],
    });
    frame(child, 'permission.asked', {
      id: 'child-permission',
      permission: 'bash',
      patterns: ['ls'],
      metadata: {},
      always: [],
    });
    frame(child, 'question.asked', { id: 'child-unreadable' });
    frame(child, 'permission.asked', { id: 'child-permission-unreadable' });

    // A child frame cannot replace an existing request or resolve a request
    // opened by the root or a sibling session.
    frame(child, 'question.asked', {
      id: 'root-question',
      questions: [question],
    });
    frame(child, 'question.replied', { requestID: 'root-question' });
    frame(sibling, 'question.replied', { requestID: 'child-question' });
    frame(sibling, 'permission.replied', { requestID: 'child-permission' });
    expect(serviceEvents.map(event => event.type)).toEqual([
      'question.asked',
      'question.asked',
      'permission.asked',
      'question.unreadable',
      'permission.unreadable',
    ]);

    frame(child, 'question.replied', { requestID: 'child-question' });
    frame(child, 'question.rejected', { requestID: 'child-unreadable' });
    frame(child, 'permission.replied', { requestID: 'child-permission' });
    frame(child, 'permission.replied', { requestID: 'child-permission-unreadable' });
    expect(serviceEvents.map(event => event.type)).toEqual([
      'question.asked',
      'question.asked',
      'permission.asked',
      'question.unreadable',
      'permission.unreadable',
      'question.replied',
      'question.rejected',
      'permission.replied',
      'permission.replied',
    ]);
    transport.destroy();
  });

  it('keeps root pending prompts owned while many child prompts arrive', () => {
    const { userWebConnection, transport, serviceEvents } = createTransportWithSinks();
    transport.connect();
    const child = kiloId(`ses_${'2'.repeat(26)}`);
    const frame = (sessionId: string, event: string, data: unknown) =>
      userWebConnection.emitCli({
        sessionId,
        ...(sessionId === KILO_SESSION_ID ? {} : { parentSessionId: KILO_SESSION_ID }),
        event,
        data,
      });

    frame(KILO_SESSION_ID, 'question.asked', { id: 'root-question' });
    for (let index = 0; index < 1100; index += 1) {
      frame(child, 'question.asked', { id: `child-question-${index}` });
    }
    const forwarded = serviceEvents.length;

    frame(child, 'question.asked', { id: 'root-question' });
    frame(child, 'question.replied', { requestID: 'root-question' });
    expect(serviceEvents).toHaveLength(forwarded);

    frame(KILO_SESSION_ID, 'question.replied', { requestID: 'root-question' });
    expect(serviceEvents.at(-1)).toEqual({
      type: 'question.replied',
      requestId: 'root-question',
    });
    transport.destroy();
  });

  it('bounds child interactions per session while keeping newer root prompts and siblings working', () => {
    const { userWebConnection, transport, serviceEvents } = createTransportWithSinks();
    transport.connect();
    const child = kiloId(`ses_${'2'.repeat(26)}`);
    const sibling = kiloId(`ses_${'3'.repeat(26)}`);
    const frame = (sessionId: string, event: string, data: unknown) =>
      userWebConnection.emitCli({
        sessionId,
        ...(sessionId === KILO_SESSION_ID ? {} : { parentSessionId: KILO_SESSION_ID }),
        event,
        data,
      });
    const ask = (id: string) => ({
      id,
      questions: [
        {
          question: 'Continue?',
          header: 'Continue',
          options: [{ label: 'Yes', description: 'Continue the run' }],
        },
      ],
    });

    for (let index = 0; index < 1100; index += 1) {
      frame(child, 'question.asked', ask(`child-question-${index}`));
    }
    const childForwarded = serviceEvents.filter(
      event => event.type === 'question.asked' && event.requestId.startsWith('child-question-')
    ).length;
    expect(childForwarded).toBeGreaterThan(0);
    expect(childForwarded).toBeLessThan(1100);

    const beforeExcess = serviceEvents.length;
    frame(child, 'question.asked', ask('child-question-excess'));
    frame(child, 'question.replied', { requestID: 'child-question-excess' });
    expect(serviceEvents).toHaveLength(beforeExcess);

    frame(child, 'question.replied', { requestID: 'child-question-0' });
    expect(serviceEvents.at(-1)).toEqual({
      type: 'question.replied',
      requestId: 'child-question-0',
    });

    frame(sibling, 'question.asked', ask('sibling-question'));
    const siblingEvent = serviceEvents.at(-1);
    expect(siblingEvent?.type).toBe('question.asked');
    expect(siblingEvent && 'requestId' in siblingEvent ? siblingEvent.requestId : undefined).toBe(
      'sibling-question'
    );
    frame(sibling, 'question.replied', { requestID: 'sibling-question' });
    expect(serviceEvents.at(-1)).toEqual({
      type: 'question.replied',
      requestId: 'sibling-question',
    });

    frame(KILO_SESSION_ID, 'question.asked', ask('root-question-a'));
    frame(KILO_SESSION_ID, 'question.asked', ask('root-question-b'));
    expect(serviceEvents.slice(-2).map(event => event.type)).toEqual([
      'question.asked',
      'question.asked',
    ]);

    const beforeRejected = serviceEvents.length;
    frame(child, 'question.asked', ask('root-question-a'));
    frame(child, 'question.replied', { requestID: 'root-question-a' });
    expect(serviceEvents).toHaveLength(beforeRejected);

    frame(KILO_SESSION_ID, 'question.replied', { requestID: 'root-question-a' });
    expect(serviceEvents.at(-1)).toEqual({
      type: 'question.replied',
      requestId: 'root-question-a',
    });
    frame(KILO_SESSION_ID, 'question.replied', { requestID: 'root-question-b' });
    expect(serviceEvents.at(-1)).toEqual({
      type: 'question.replied',
      requestId: 'root-question-b',
    });
    transport.destroy();
  });

  it('keeps existing ownership intact when the shared interaction table is full', () => {
    const { userWebConnection, transport, serviceEvents } = createTransportWithSinks();
    transport.connect();
    const frame = (sessionId: string, event: string, data: unknown) =>
      userWebConnection.emitCli({
        sessionId,
        ...(sessionId === KILO_SESSION_ID ? {} : { parentSessionId: KILO_SESSION_ID }),
        event,
        data,
      });
    const ask = (id: string) => ({
      id,
      questions: [
        {
          question: 'Continue?',
          header: 'Continue',
          options: [{ label: 'Yes', description: 'Continue the run' }],
        },
      ],
    });
    const childSession = (index: number) => kiloId(`ses_${index.toString(16).padStart(26, '0')}`);

    frame(KILO_SESSION_ID, 'question.asked', ask('root-question-first'));
    let childQuestionCount = 0;
    for (let sessionIndex = 0; sessionIndex < 16; sessionIndex += 1) {
      const asks = sessionIndex === 15 ? 63 : 64;
      for (let index = 0; index < asks; index += 1) {
        frame(childSession(sessionIndex), 'question.asked', ask(`child-${sessionIndex}-${index}`));
        childQuestionCount += 1;
      }
    }
    expect(childQuestionCount).toBe(1023);

    const newSession = childSession(16);
    const beforeFull = serviceEvents.length;
    frame(newSession, 'question.asked', ask('new-session-question'));
    frame(newSession, 'question.replied', { requestID: 'new-session-question' });
    expect(serviceEvents).toHaveLength(beforeFull);

    frame(KILO_SESSION_ID, 'question.asked', ask('root-question-second'));
    expect(serviceEvents.at(-1)?.type).toBe('question.asked');

    // The new root prompt evicts a child entry, not the first root entry.
    const beforeEvictedReply = serviceEvents.length;
    frame(childSession(0), 'question.replied', { requestID: 'child-0-0' });
    expect(serviceEvents).toHaveLength(beforeEvictedReply);
    const beforeRejected = serviceEvents.length;
    frame(childSession(0), 'question.asked', ask('root-question-first'));
    frame(childSession(0), 'question.replied', { requestID: 'root-question-first' });
    expect(serviceEvents).toHaveLength(beforeRejected);

    frame(childSession(15), 'question.replied', { requestID: 'child-15-62' });
    expect(serviceEvents.at(-1)).toEqual({
      type: 'question.replied',
      requestId: 'child-15-62',
    });
    frame(newSession, 'question.asked', ask('new-session-question'));
    expect(serviceEvents.at(-1)?.type).toBe('question.asked');
    frame(newSession, 'question.replied', { requestID: 'new-session-question' });
    expect(serviceEvents.at(-1)).toEqual({
      type: 'question.replied',
      requestId: 'new-session-question',
    });

    frame(KILO_SESSION_ID, 'question.replied', { requestID: 'root-question-first' });
    expect(serviceEvents.at(-1)).toEqual({
      type: 'question.replied',
      requestId: 'root-question-first',
    });
    frame(KILO_SESSION_ID, 'question.replied', { requestID: 'root-question-second' });
    expect(serviceEvents.at(-1)).toEqual({
      type: 'question.replied',
      requestId: 'root-question-second',
    });
    transport.destroy();
  });

  it('stops only when the known owner disconnects or drops the tracked session', () => {
    const { userWebConnection, transport, serviceEvents } = createTransportWithSinks();
    transport.connect();

    userWebConnection.emitSystem({
      event: 'sessions.list',
      data: {
        sessions: [
          { id: KILO_SESSION_ID, status: 'active', title: 'Tracked', connectionId: 'owner' },
        ],
      },
    });
    userWebConnection.emitSystem({ event: 'cli.disconnected', data: { connectionId: 'other' } });
    expect(serviceEvents).toHaveLength(0);

    userWebConnection.emitSystem({ event: 'cli.disconnected', data: { connectionId: 'owner' } });
    userWebConnection.emitSystem({ event: 'cli.disconnected', data: { connectionId: 'owner' } });
    expect(serviceEvents).toEqual([
      { type: 'commands.available', commands: [] },
      { type: 'stopped', reason: 'disconnected' },
    ]);

    userWebConnection.emitSystem({
      event: 'sessions.heartbeat',
      data: {
        connectionId: 'owner',
        sessions: [{ id: KILO_SESSION_ID, status: 'active', title: 'Tracked' }],
      },
    });
    userWebConnection.emitSystem({
      event: 'sessions.heartbeat',
      data: { connectionId: 'owner', sessions: [] },
    });
    expect(serviceEvents.filter(event => event.type === 'stopped')).toHaveLength(2);
    transport.destroy();
  });

  it('re-forwards an unchanged heartbeat status after a disconnect', () => {
    const { userWebConnection, transport, serviceEvents } = createTransportWithSinks();
    transport.connect();

    const heartbeat = (sessions: Array<{ id: string; status: string; title: string }>) => {
      userWebConnection.emitSystem({
        event: 'sessions.heartbeat',
        data: { connectionId: 'owner', sessions },
      });
    };

    heartbeat([{ id: KILO_SESSION_ID, status: 'idle', title: 'Tracked' }]);
    heartbeat([]);
    heartbeat([{ id: KILO_SESSION_ID, status: 'idle', title: 'Tracked' }]);

    // idle → stopped(disconnected) → idle again: the post-reconnect status must
    // be forwarded even though it matches the pre-disconnect one, because only
    // a session.status event clears the disconnected UI state.
    expect(serviceEvents).toEqual([
      { type: 'session.status', sessionId: KILO_SESSION_ID, status: { type: 'idle' } },
      { type: 'commands.available', commands: [] },
      { type: 'stopped', reason: 'disconnected' },
      { type: 'session.status', sessionId: KILO_SESSION_ID, status: { type: 'idle' } },
    ]);
    transport.destroy();
  });

  it('forwards a scheduled heartbeat with its wake time and re-derives on a changed wake', () => {
    const { userWebConnection, transport, serviceEvents } = createTransportWithSinks();
    transport.connect();

    const heartbeat = (session: {
      id: string;
      status: string;
      title: string;
      scheduledAt?: string;
    }) => {
      userWebConnection.emitSystem({
        event: 'sessions.heartbeat',
        data: { connectionId: 'owner', sessions: [session] },
      });
    };

    heartbeat({
      id: KILO_SESSION_ID,
      status: 'scheduled',
      title: 'Tracked',
      scheduledAt: '2026-09-24T09:00:00.000Z',
    });
    heartbeat({
      id: KILO_SESSION_ID,
      status: 'scheduled',
      title: 'Tracked',
      scheduledAt: '2026-09-24T09:00:00.000Z',
    });
    heartbeat({
      id: KILO_SESSION_ID,
      status: 'scheduled',
      title: 'Tracked',
      scheduledAt: '2026-09-24T10:00:00.000Z',
    });

    expect(serviceEvents.filter(event => event.type === 'session.status')).toEqual([
      {
        type: 'session.status',
        sessionId: KILO_SESSION_ID,
        status: { type: 'scheduled', scheduledAt: '2026-09-24T09:00:00.000Z' },
      },
      {
        type: 'session.status',
        sessionId: KILO_SESSION_ID,
        status: { type: 'scheduled', scheduledAt: '2026-09-24T10:00:00.000Z' },
      },
    ]);
    transport.destroy();
  });

  it('buffers chat during initial snapshot replay but does not delay service events', async () => {
    let resolveSnapshot: ((snapshot: SessionSnapshot) => void) | undefined;
    const fetchSnapshot = jest.fn(
      () =>
        new Promise<SessionSnapshot>(resolve => {
          resolveSnapshot = resolve;
        })
    );
    const { userWebConnection, transport, chatEvents, serviceEvents } = createTransportWithSinks({
      fetchSnapshot,
    });
    transport.connect();

    emitMessageUpdated(userWebConnection);
    userWebConnection.emitCli({
      sessionId: KILO_SESSION_ID,
      event: 'session.status',
      data: { sessionID: KILO_SESSION_ID, status: { type: 'busy' } },
    });
    expect(chatEvents).toHaveLength(0);
    expect(serviceEvents).toEqual([expect.objectContaining({ type: 'session.status' })]);

    resolveSnapshot?.(
      makeSnapshot({ id: KILO_SESSION_ID }, [
        {
          info: stubUserMessage({ id: 'msg-snapshot', sessionID: KILO_SESSION_ID }),
          parts: [
            stubTextPart({
              id: 'part-snapshot',
              sessionID: KILO_SESSION_ID,
              messageID: 'msg-snapshot',
              text: 'snapshot',
            }),
          ],
        },
      ])
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(chatEvents.map(event => event.type)).toEqual([
      'message.updated',
      'message.part.updated',
      'message.updated',
    ]);
    transport.destroy();
  });

  it('delivers the CLI part update event time to the sink', () => {
    const { userWebConnection, transport, chatEvents } = createTransportWithSinks();
    transport.connect();

    const part = {
      id: 'part-task-1',
      sessionID: KILO_SESSION_ID,
      messageID: 'msg-1',
      type: 'tool',
      callID: 'call-1',
      tool: 'task',
      state: { status: 'running', input: {}, time: { start: 1 } },
    };
    userWebConnection.emitCli({
      sessionId: KILO_SESSION_ID,
      event: 'message.part.updated',
      data: { sessionID: KILO_SESSION_ID, part, time: 1_772_214_640_111 },
    });

    expect(chatEvents).toEqual([{ type: 'message.part.updated', part, time: 1_772_214_640_111 }]);
    transport.destroy();
  });

  it('threads a settled tool part settle time through the snapshot replay', async () => {
    const taskPart = {
      id: 'part-task-1',
      sessionID: KILO_SESSION_ID,
      messageID: 'msg-1',
      type: 'tool' as const,
      callID: 'call-1',
      tool: 'task',
      state: {
        status: 'completed' as const,
        input: {},
        output: 'done',
        title: 'task',
        metadata: {},
        time: { start: 1, end: 2 },
      },
    };
    const snapshot: SessionSnapshot = {
      info: { id: KILO_SESSION_ID },
      messages: [
        {
          info: stubUserMessage({ id: 'msg-1', sessionID: KILO_SESSION_ID }),
          parts: [taskPart],
        },
      ],
    };
    const { transport, chatEvents } = createTransportWithSinks({
      fetchSnapshot: () => Promise.resolve(snapshot),
    });
    transport.connect();
    await Promise.resolve();
    await Promise.resolve();

    expect(chatEvents).toContainEqual({
      type: 'message.part.updated',
      part: taskPart,
      time: 2,
    });
    transport.destroy();
  });

  it('signals replay completion only after the snapshot has been drained', async () => {
    let resolveSnapshot: ((snapshot: SessionSnapshot) => void) | undefined;
    const fetchSnapshot = jest.fn(
      () =>
        new Promise<SessionSnapshot>(resolve => {
          resolveSnapshot = resolve;
        })
    );
    const { transport, getReplayCompleteCount } = createTransportWithSinks({ fetchSnapshot });
    transport.connect();

    expect(getReplayCompleteCount()).toBe(0);

    resolveSnapshot?.(makeSnapshot({ id: KILO_SESSION_ID }, []));
    await Promise.resolve();
    await Promise.resolve();

    expect(getReplayCompleteCount()).toBe(1);
    transport.destroy();
  });

  it('applies a live session.updated after stale snapshot metadata', async () => {
    let resolveSnapshot: ((snapshot: SessionSnapshot) => void) | undefined;
    const fetchSnapshot = jest.fn(
      () =>
        new Promise<SessionSnapshot>(resolve => {
          resolveSnapshot = resolve;
        })
    );
    const { userWebConnection, transport, serviceEvents } = createTransportWithSinks({
      fetchSnapshot,
    });
    transport.connect();
    expect(fetchSnapshot).toHaveBeenCalledTimes(1);

    userWebConnection.emitCli({
      sessionId: KILO_SESSION_ID,
      event: 'session.updated',
      data: {
        info: {
          id: KILO_SESSION_ID,
          model: { providerID: 'anthropic', id: 'live-model', variant: 'high' },
        },
      },
    });
    expect(serviceEvents).toHaveLength(0);

    resolveSnapshot?.({
      info: {
        id: KILO_SESSION_ID,
        model: { providerID: 'openai', id: 'stale-snapshot-model' },
      },
      messages: [],
    });
    await Promise.resolve();
    await Promise.resolve();

    const observedModels = serviceEvents.flatMap(event => {
      if (
        (event.type === 'session.created' || event.type === 'session.updated') &&
        event.info.model
      ) {
        return [event.info.model];
      }
      return [];
    });
    expect(serviceEvents.map(event => event.type)).toEqual(['session.created', 'session.updated']);
    expect(observedModels).toEqual([
      { providerID: 'openai', id: 'stale-snapshot-model' },
      { providerID: 'anthropic', id: 'live-model', variant: 'high' },
    ]);
    expect(observedModels.at(-1)).toEqual({
      providerID: 'anthropic',
      id: 'live-model',
      variant: 'high',
    });
    transport.destroy();
  });

  it('reports initial snapshot failure, drains buffered chat, and stays subscribed', async () => {
    jest.useFakeTimers();
    try {
      const onError = jest.fn();
      const { userWebConnection, transport, chatEvents } = createTransportWithSinks({
        fetchSnapshot: () => Promise.reject(new Error('snapshot unavailable')),
        onError,
      });
      transport.connect();
      emitMessageUpdated(userWebConnection);

      await Promise.resolve();
      await Promise.resolve();
      // A rejected read is retried under the bounded budget before it is
      // reported, so nothing surfaces while the chain is still running.
      expect(onError).not.toHaveBeenCalled();
      expect(chatEvents).toHaveLength(0);

      await jest.advanceTimersByTimeAsync(
        SNAPSHOT_READ_BASE_DELAY_MS * (2 ** SNAPSHOT_READ_MAX_RETRIES - 1)
      );

      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith('snapshot unavailable', undefined);
      expect(chatEvents).toHaveLength(1);
      expect(userWebConnection.subscribeToCliSession).toHaveBeenCalledWith(KILO_SESSION_ID);
      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('replays a new snapshot after reconnect and drains pre-reconnect buffered chat on failure', async () => {
    jest.useFakeTimers();
    try {
      const firstSnapshot = new Promise<SessionSnapshot>(() => {});
      const fetchSnapshot = jest
        .fn()
        .mockReturnValueOnce(firstSnapshot)
        .mockRejectedValueOnce(new Error('replacement unavailable'))
        .mockRejectedValue(new Error('replacement unavailable'));
      const onError = jest.fn();
      const { userWebConnection, transport, chatEvents, serviceEvents } = createTransportWithSinks({
        fetchSnapshot,
        onError,
      });
      transport.connect();
      emitMessageUpdated(userWebConnection);

      // Every attempt of the reconnect chain rejects, so the pre-reconnect
      // buffered chat is released once the chain is exhausted.
      userWebConnection.emitReconnect();
      await Promise.resolve();
      await Promise.resolve();
      expect(chatEvents).toHaveLength(0);
      await jest.advanceTimersByTimeAsync(
        SNAPSHOT_READ_BASE_DELAY_MS * (2 ** SNAPSHOT_READ_MAX_RETRIES - 1)
      );
      expect(chatEvents).toHaveLength(1);
      expect(onError).not.toHaveBeenCalled();

      // A later reconnect whose read applies replays the snapshot.
      fetchSnapshot.mockResolvedValueOnce(makeSnapshot({ id: KILO_SESSION_ID }));
      userWebConnection.emitReconnect();
      await Promise.resolve();
      await Promise.resolve();
      expect(serviceEvents).toContainEqual(expect.objectContaining({ type: 'session.created' }));
      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('sends a v1 CLI-catalog override as a structured model with a catalog-valid variant', async () => {
    const connection = createConnection();
    jest
      .mocked(connection.sendCommand)
      .mockImplementation((_sessionId, command) =>
        Promise.resolve(command === 'list_models' ? WIRE_CATALOG : { ok: true })
      );
    const { transport } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    jest.mocked(connection.sendCommand).mockClear();

    await transport.send?.({
      payload: {
        type: 'prompt',
        prompt: 'hello',
        model: { providerID: 'kilo', modelID: 'stale-model' },
        variant: 'stale-variant',
      },
      remoteModelOverride: {
        source: 'cli-catalog',
        selection: {
          model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
          variant: 'high',
        },
      },
    });

    expect(connection.sendCommand).toHaveBeenCalledWith(
      KILO_SESSION_ID,
      'send_message',
      {
        sessionID: KILO_SESSION_ID,
        parts: [{ type: 'text', text: 'hello' }],
        model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
        variant: 'high',
      },
      'owner'
    );
    transport.destroy();
  });

  it('rejects a CLI-catalog variant that is not advertised for the selected model', async () => {
    const connection = createConnection();
    jest
      .mocked(connection.sendCommand)
      .mockImplementation((_sessionId, command) =>
        Promise.resolve(command === 'list_models' ? WIRE_CATALOG : { ok: true })
      );
    const { transport } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    jest.mocked(connection.sendCommand).mockClear();

    await expect(
      transport.send?.({
        payload: { type: 'prompt', prompt: 'hello' },
        remoteModelOverride: {
          source: 'cli-catalog',
          selection: {
            model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
            variant: 'not-advertised',
          },
        },
      })
    ).rejects.toThrow('Selected remote model variant is not available in the current CLI catalog');

    expect(connection.sendCommand).not.toHaveBeenCalled();
    transport.destroy();
  });

  it('rejects a CLI-catalog override whose model is absent from the current catalog', async () => {
    const connection = createConnection();
    jest
      .mocked(connection.sendCommand)
      .mockImplementation((_sessionId, command) =>
        Promise.resolve(command === 'list_models' ? WIRE_CATALOG : { ok: true })
      );
    const { transport } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    jest.mocked(connection.sendCommand).mockClear();

    await expect(
      transport.send?.({
        payload: { type: 'prompt', prompt: 'hello' },
        remoteModelOverride: {
          source: 'cli-catalog',
          selection: { model: { providerID: 'anthropic', modelID: 'removed-model' } },
        },
      })
    ).rejects.toThrow('Selected remote model is not available in the current CLI catalog');

    expect(connection.sendCommand).not.toHaveBeenCalled();
    transport.destroy();
  });

  it('rejects an explicit override while catalog protocol is unknown', async () => {
    const connection = createConnection();
    jest
      .mocked(connection.sendCommand)
      .mockImplementation((_sessionId, command) =>
        command === 'list_models' ? new Promise(() => {}) : Promise.resolve({ ok: true })
      );
    const { transport } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    jest.mocked(connection.sendCommand).mockClear();

    await expect(
      transport.send?.({
        payload: { type: 'prompt', prompt: 'hello' },
        remoteModelOverride: {
          source: 'cli-catalog',
          selection: {
            model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
            variant: 'high',
          },
        },
      })
    ).rejects.toThrow(
      'Selected remote model override is incompatible with the connected CLI model protocol'
    );

    expect(connection.sendCommand).not.toHaveBeenCalled();
    transport.destroy();
  });

  it('rejects a legacy Gateway override while the connected CLI uses v1 catalogs', async () => {
    const connection = createConnection();
    jest
      .mocked(connection.sendCommand)
      .mockImplementation((_sessionId, command) =>
        Promise.resolve(command === 'list_models' ? WIRE_CATALOG : { ok: true })
      );
    const { transport } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    jest.mocked(connection.sendCommand).mockClear();

    await expect(
      transport.send?.({
        payload: { type: 'prompt', prompt: 'hello' },
        remoteModelOverride: {
          source: 'legacy-gateway',
          selection: { model: { providerID: 'kilo', modelID: 'anthropic/claude-sonnet-4' } },
        },
      })
    ).rejects.toThrow(
      'Selected remote model override is incompatible with the connected CLI model protocol'
    );

    expect(connection.sendCommand).not.toHaveBeenCalled();
    transport.destroy();
  });

  it('omits model and variant when no explicit override is provided', async () => {
    const connection = createConnection();
    jest
      .mocked(connection.sendCommand)
      .mockImplementation((_sessionId, command) =>
        Promise.resolve(command === 'list_models' ? WIRE_CATALOG : { ok: true })
      );
    const { transport } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    jest.mocked(connection.sendCommand).mockClear();

    await transport.send?.({
      payload: {
        type: 'prompt',
        prompt: 'use session precedence',
        model: { providerID: 'kilo', modelID: 'observed-only' },
        variant: 'stale',
      },
    });

    expect(connection.sendCommand).toHaveBeenCalledWith(
      KILO_SESSION_ID,
      'send_message',
      {
        sessionID: KILO_SESSION_ID,
        parts: [{ type: 'text', text: 'use session precedence' }],
      },
      'owner'
    );
    transport.destroy();
  });

  it('includes messageID on send_message when the client assigns a message id', async () => {
    const connection = createConnection();
    jest
      .mocked(connection.sendCommand)
      .mockImplementation((_sessionId, command) =>
        Promise.resolve(command === 'list_models' ? WIRE_CATALOG : { ok: true })
      );
    const { transport } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    jest.mocked(connection.sendCommand).mockClear();

    await transport.send?.({
      payload: { type: 'prompt', prompt: 'hello' },
      messageId: 'msg-queued-1',
    });

    expect(connection.sendCommand).toHaveBeenCalledWith(
      KILO_SESSION_ID,
      'send_message',
      {
        sessionID: KILO_SESSION_ID,
        parts: [{ type: 'text', text: 'hello' }],
        messageID: 'msg-queued-1',
      },
      'owner'
    );
    transport.destroy();
  });

  it('relays drop_queued_message with messageID without sending interrupt', async () => {
    const connection = createConnection();
    jest
      .mocked(connection.sendCommand)
      .mockImplementation((_sessionId, command) =>
        Promise.resolve(command === 'list_models' ? WIRE_CATALOG : { ok: true })
      );
    const { transport } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    jest.mocked(connection.sendCommand).mockClear();

    await expect(transport.dropQueuedMessage?.('msg-drop-1')).resolves.toEqual({
      dropped: true,
    });

    expect(connection.sendCommand).toHaveBeenCalledTimes(1);
    expect(connection.sendCommand).toHaveBeenCalledWith(
      KILO_SESSION_ID,
      'drop_queued_message',
      { protocolVersion: 1, messageID: 'msg-drop-1' },
      'owner'
    );
    expect(connection.sendCommand).not.toHaveBeenCalledWith(
      KILO_SESSION_ID,
      'interrupt',
      expect.anything(),
      'owner'
    );
    transport.destroy();
  });

  it.each([
    ['Kilo', { providerID: 'kilo', modelID: 'anthropic/claude-sonnet-4' }],
    ['non-Kilo', { providerID: 'anthropic', modelID: 'claude-sonnet-4' }],
  ])(
    'omits an observed %s model for a legacy CLI when no override exists',
    async (_label, model) => {
      const connection = createConnection();
      jest
        .mocked(connection.sendCommand)
        .mockImplementation((_sessionId, command) =>
          command === 'list_models'
            ? Promise.reject(new Error('unknown command: list_models'))
            : Promise.resolve({ ok: true })
        );
      const { transport } = createTransportWithSinks({ connection });

      transport.connect();
      emitOwner(connection);
      await Promise.resolve();
      await Promise.resolve();
      jest.mocked(connection.sendCommand).mockClear();

      await transport.send?.({
        payload: {
          type: 'prompt',
          prompt: 'use the session model',
          model,
          variant: 'observed-variant',
        },
      });

      expect(connection.sendCommand).toHaveBeenCalledWith(
        KILO_SESSION_ID,
        'send_message',
        {
          sessionID: KILO_SESSION_ID,
          parts: [{ type: 'text', text: 'use the session model' }],
        },
        'owner'
      );
      transport.destroy();
    }
  );

  it('sends an explicit legacy Gateway override as a Kilo model string', async () => {
    const connection = createConnection();
    jest
      .mocked(connection.sendCommand)
      .mockImplementation((_sessionId, command) =>
        command === 'list_models'
          ? Promise.reject(new Error('unknown command: list_models'))
          : Promise.resolve({ ok: true })
      );
    const { transport } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    jest.mocked(connection.sendCommand).mockClear();

    await transport.send?.({
      payload: {
        type: 'prompt',
        prompt: 'hello',
        model: { providerID: 'kilo', modelID: 'observed-model' },
      },
      remoteModelOverride: {
        source: 'legacy-gateway',
        selection: {
          model: { providerID: 'kilo', modelID: 'anthropic/claude-sonnet-4' },
          variant: 'high',
        },
      },
    });

    expect(connection.sendCommand).toHaveBeenCalledWith(
      KILO_SESSION_ID,
      'send_message',
      {
        sessionID: KILO_SESSION_ID,
        parts: [{ type: 'text', text: 'hello' }],
        model: 'anthropic/claude-sonnet-4',
        variant: 'high',
      },
      'owner'
    );
    transport.destroy();
  });

  it('rejects a legacy Gateway override that does not use the Kilo provider', async () => {
    const connection = createConnection();
    jest
      .mocked(connection.sendCommand)
      .mockImplementation((_sessionId, command) =>
        command === 'list_models'
          ? Promise.reject(new Error('unknown command: list_models'))
          : Promise.resolve({ ok: true })
      );
    const { transport } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    jest.mocked(connection.sendCommand).mockClear();

    await expect(
      transport.send?.({
        payload: { type: 'prompt', prompt: 'hello' },
        remoteModelOverride: {
          source: 'legacy-gateway',
          selection: { model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' } },
        },
      })
    ).rejects.toThrow(
      'Selected remote model override is incompatible with the connected CLI model protocol'
    );
    expect(connection.sendCommand).not.toHaveBeenCalled();
    transport.destroy();
  });

  it.each([
    [
      'send',
      () => ({
        payload: {
          type: 'prompt' as const,
          prompt: 'hello',
          mode: 'code',
          model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
          variant: 'high',
        },
        remoteModelOverride: {
          source: 'cli-catalog' as const,
          selection: {
            model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
            variant: 'high',
          },
        },
      }),

      'send_message',
      {
        sessionID: KILO_SESSION_ID,
        parts: [{ type: 'text', text: 'hello' }],
        agent: 'code',
        model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
        variant: 'high',
      },
    ],
    [
      'send',
      () => ({
        payload: {
          type: 'prompt' as const,
          prompt: 'hello',
          mode: 'code',
        },
      }),
      'send_message',
      {
        sessionID: KILO_SESSION_ID,
        parts: [{ type: 'text', text: 'hello' }],
        agent: 'code',
      },
    ],
    ['interrupt', () => undefined, 'interrupt', {}],
    [
      'answer',
      () => ({ requestId: 'q-1', answers: [['yes']] }),
      'question_reply',
      { requestID: 'q-1', answers: [['yes']] },
    ],
    ['reject', () => ({ requestId: 'q-2' }), 'question_reject', { requestID: 'q-2' }],
    [
      'respondToPermission',
      () => ({ requestId: 'p-1', response: 'always' }),
      'permission_respond',
      { requestID: 'p-1', reply: 'always', interactive: true },
    ],
    [
      'respondToPermission',
      () => ({ requestId: 'p-2', response: 'once' }),
      'permission_respond',
      { requestID: 'p-2', reply: 'once', interactive: true },
    ],
    [
      'respondToPermission',
      () => ({ requestId: 'p-3', response: 'reject' }),
      'permission_respond',
      { requestID: 'p-3', reply: 'reject', interactive: true },
    ],
    [
      'acceptSuggestion',
      () => ({ requestId: 's-1', index: 2 }),
      'suggestion_accept',
      { requestID: 's-1', index: 2 },
    ],
    ['dismissSuggestion', () => ({ requestId: 's-2' }), 'suggestion_dismiss', { requestID: 's-2' }],
  ])(
    'delegates %s commands through the injected connection',
    async (method, input, command, data) => {
      const connection = createConnection();
      jest
        .mocked(connection.sendCommand)
        .mockImplementation((_sessionId, commandName) =>
          Promise.resolve(commandName === 'list_models' ? WIRE_CATALOG : { ok: true })
        );
      const { userWebConnection, transport } = createTransportWithSinks({ connection });
      const invoke = transport[method as keyof typeof transport] as (
        value?: unknown
      ) => Promise<unknown>;

      transport.connect();
      emitOwner(connection);
      await Promise.resolve();
      await Promise.resolve();
      jest.mocked(userWebConnection.sendCommand).mockClear();

      await invoke(input());

      expect(userWebConnection.sendCommand).toHaveBeenCalledWith(
        KILO_SESSION_ID,
        command,
        data,
        'owner'
      );
      transport.destroy();
    }
  );

  it('sends a structured command with arguments, message ID, model, and variant', async () => {
    const connection = createConnection();
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models') return Promise.resolve(WIRE_CATALOG);
      if (command === 'list_commands') return Promise.resolve(COMMAND_WIRE_CATALOG);
      return Promise.resolve({ ok: true });
    });
    const { userWebConnection, transport } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    jest.mocked(userWebConnection.sendCommand).mockClear();

    await transport.send?.({
      payload: { type: 'command', command: 'review', arguments: 'main --fix' },
      messageId: 'msg-command-1',
      remoteModelOverride: {
        source: 'cli-catalog',
        selection: {
          model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
          variant: 'high',
        },
      },
    });

    expect(userWebConnection.sendCommand).toHaveBeenCalledWith(
      KILO_SESSION_ID,
      'send_command',
      {
        protocolVersion: 1,
        command: 'review',
        arguments: 'main --fix',
        messageID: 'msg-command-1',
        model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
        variant: 'high',
      },
      'owner'
    );
    transport.destroy();
  });

  it('sends a structured command without a message ID and without a model override', async () => {
    const connection = createConnection();
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models') return Promise.resolve(WIRE_CATALOG);
      if (command === 'list_commands') return Promise.resolve(COMMAND_WIRE_CATALOG);
      return Promise.resolve({ ok: true });
    });
    const { userWebConnection, transport } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    jest.mocked(userWebConnection.sendCommand).mockClear();

    await transport.send?.({
      payload: { type: 'command', command: 'compact', arguments: '' },
    });

    expect(userWebConnection.sendCommand).toHaveBeenCalledWith(
      KILO_SESSION_ID,
      'send_command',
      {
        protocolVersion: 1,
        command: 'compact',
        arguments: '',
      },
      'owner'
    );
    transport.destroy();
  });

  it('sends a legacy command override as a structured kilo model with the bare modelID', async () => {
    const connection = createConnection();
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models')
        return Promise.reject(new Error('unknown command: list_models'));
      if (command === 'list_commands') return Promise.resolve(COMMAND_WIRE_CATALOG);
      return Promise.resolve({ ok: true });
    });
    const { userWebConnection, transport } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    jest.mocked(userWebConnection.sendCommand).mockClear();

    await transport.send?.({
      payload: { type: 'command', command: 'review', arguments: '' },
      remoteModelOverride: {
        source: 'legacy-gateway',
        selection: {
          model: { providerID: 'kilo', modelID: 'anthropic/claude-sonnet-4' },
          variant: 'high',
        },
      },
    });

    expect(userWebConnection.sendCommand).toHaveBeenCalledWith(
      KILO_SESSION_ID,
      'send_command',
      {
        protocolVersion: 1,
        command: 'review',
        arguments: '',
        model: { providerID: 'kilo', modelID: 'anthropic/claude-sonnet-4' },
        variant: 'high',
      },
      'owner'
    );
    transport.destroy();
  });

  it('strips the kilo/ prefix from a legacy command override modelID to match CLI dispatch', async () => {
    const connection = createConnection();
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models')
        return Promise.reject(new Error('unknown command: list_models'));
      if (command === 'list_commands') return Promise.resolve(COMMAND_WIRE_CATALOG);
      return Promise.resolve({ ok: true });
    });
    const { userWebConnection, transport } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    jest.mocked(userWebConnection.sendCommand).mockClear();

    // The CLI normalizer (`dispatchedKilocodeModelId`) strips the `kilo/`
    // prefix from a legacy override modelID. For the structured
    // `send_command` wire to dispatch the same model the CLI would see from
    // a prompt wire, the modelID in the structured payload must be the
    // dispatched (stripped) form.
    await transport.send?.({
      payload: { type: 'command', command: 'review', arguments: '' },
      remoteModelOverride: {
        source: 'legacy-gateway',
        selection: {
          model: { providerID: 'kilo', modelID: 'kilo/anthropic/claude-sonnet-4' },
        },
      },
    });

    expect(userWebConnection.sendCommand).toHaveBeenCalledWith(
      KILO_SESSION_ID,
      'send_command',
      {
        protocolVersion: 1,
        command: 'review',
        arguments: '',
        model: { providerID: 'kilo', modelID: 'anthropic/claude-sonnet-4' },
      },
      'owner'
    );
    transport.destroy();
  });
});

describe('CliLiveTransport remote command catalog', () => {
  it('discovers and publishes commands for the current owner', async () => {
    const connection = createConnection();
    jest
      .mocked(connection.sendCommand)
      .mockImplementation((_sessionId, command) =>
        Promise.resolve(command === 'list_models' ? WIRE_CATALOG : COMMAND_WIRE_CATALOG)
      );
    const commandStates: RemoteCommandState[] = [];
    const { transport, serviceEvents } = createTransportWithSinks({
      connection,
      onRemoteCommandStateChange: state => commandStates.push(state),
    });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(connection.sendCommand).toHaveBeenCalledWith(
      KILO_SESSION_ID,
      'list_commands',
      { protocolVersion: 1 },
      'owner'
    );
    expect(serviceEvents.filter(event => event.type === 'commands.available')).toEqual([
      { type: 'commands.available', commands: PARSED_COMMAND_CATALOG },
    ]);
    expect(commandStates.at(-1)).toEqual({
      ownerConnectionId: 'owner',
      refresh: 'idle',
      commands: PARSED_COMMAND_CATALOG,
    });
    transport.destroy();
  });

  it('publishes an empty command catalog for a legacy CLI without list_commands support', async () => {
    const connection = createConnection();
    const onError = jest.fn();
    jest
      .mocked(connection.sendCommand)
      .mockImplementation((_sessionId, command) =>
        command === 'list_models'
          ? Promise.resolve(WIRE_CATALOG)
          : Promise.reject(new Error('unknown command: list_commands'))
      );
    const { transport, serviceEvents } = createTransportWithSinks({
      connection,
      onError,
    });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(serviceEvents.filter(event => event.type === 'commands.available')).toEqual([
      { type: 'commands.available', commands: [] },
    ]);
    expect(onError).not.toHaveBeenCalled();
    transport.destroy();
  });

  it('clears the catalog on a malformed same-owner refresh without populating fatal error', async () => {
    const connection = createConnection();
    const onError = jest.fn();
    let commandRequest = 0;
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models') return Promise.resolve(WIRE_CATALOG);
      commandRequest += 1;
      return commandRequest === 1
        ? Promise.resolve(COMMAND_WIRE_CATALOG)
        : Promise.resolve({ invalid: true });
    });
    const commandStates: RemoteCommandState[] = [];
    const { transport, serviceEvents } = createTransportWithSinks({
      connection,
      onError,
      onRemoteCommandStateChange: state => commandStates.push(state),
    });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    connection.emitReconnect();
    await Promise.resolve();
    await Promise.resolve();

    expect(serviceEvents.filter(event => event.type === 'commands.available').at(-1)).toEqual({
      type: 'commands.available',
      commands: [],
    });
    expect(commandStates.at(-1)).toEqual({
      ownerConnectionId: 'owner',
      refresh: 'error',
      message: 'Invalid remote command catalog',
      commands: [],
    });
    expect(onError).not.toHaveBeenCalled();
    transport.destroy();
  });

  it('retains the catalog on a transient same-owner refresh failure', async () => {
    const connection = createConnection();
    const onError = jest.fn();
    let rejectRefresh: ((error: Error) => void) | undefined;
    let commandRequest = 0;
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models') return Promise.resolve(WIRE_CATALOG);
      commandRequest += 1;
      if (commandRequest === 1) return Promise.resolve(COMMAND_WIRE_CATALOG);
      return new Promise((_resolve, reject) => {
        rejectRefresh = reject;
      });
    });
    const commandStates: RemoteCommandState[] = [];
    const { transport, serviceEvents } = createTransportWithSinks({
      connection,
      onError,
      onRemoteCommandStateChange: state => commandStates.push(state),
    });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    const publishedBeforeRefresh = serviceEvents.filter(
      event => event.type === 'commands.available'
    );

    connection.emitReconnect();
    expect(serviceEvents.filter(event => event.type === 'commands.available')).toEqual(
      publishedBeforeRefresh
    );

    rejectRefresh?.(new Error('command catalog timed out'));
    await Promise.resolve();
    await Promise.resolve();

    expect(serviceEvents.filter(event => event.type === 'commands.available')).toEqual(
      publishedBeforeRefresh
    );
    expect(commandStates.at(-1)).toEqual({
      ownerConnectionId: 'owner',
      refresh: 'error',
      message: 'command catalog timed out',
      commands: PARSED_COMMAND_CATALOG,
    });
    expect(onError).not.toHaveBeenCalled();
    transport.destroy();
  });

  it('clears the catalog and reports a nonfatal error on a CATALOG_TOO_LARGE relay failure', async () => {
    const connection = createConnection();
    const onError = jest.fn();
    let commandRequest = 0;
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models') return Promise.resolve(WIRE_CATALOG);
      commandRequest += 1;
      return commandRequest === 1
        ? Promise.resolve(COMMAND_WIRE_CATALOG)
        : Promise.reject(
            new UserWebCommandError({
              code: 'CATALOG_TOO_LARGE',
              message: 'Command catalog response is too large',
            })
          );
    });
    const commandStates: RemoteCommandState[] = [];
    const { transport, serviceEvents } = createTransportWithSinks({
      connection,
      onError,
      onRemoteCommandStateChange: state => commandStates.push(state),
    });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    connection.emitReconnect();
    await Promise.resolve();
    await Promise.resolve();

    expect(serviceEvents.filter(event => event.type === 'commands.available').at(-1)).toEqual({
      type: 'commands.available',
      commands: [],
    });
    expect(commandStates.at(-1)).toEqual({
      ownerConnectionId: 'owner',
      refresh: 'error',
      message: 'Command catalog response is too large',
      commands: [],
    });
    expect(onError).not.toHaveBeenCalled();
    transport.destroy();
  });

  it('publishes actionable upgrade-required state when the relay reports CLI_UPGRADE_REQUIRED', async () => {
    const connection = createConnection();
    const onError = jest.fn();
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models') return Promise.resolve(WIRE_CATALOG);
      return Promise.reject(
        new UserWebCommandError({
          code: 'CLI_UPGRADE_REQUIRED',
          message: 'Update Kilo CLI to v8.4.0 to use slash commands',
        })
      );
    });
    const commandStates: RemoteCommandState[] = [];
    const { transport, serviceEvents } = createTransportWithSinks({
      connection,
      onError,
      onRemoteCommandStateChange: state => commandStates.push(state),
    });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(serviceEvents.filter(event => event.type === 'commands.available')).toEqual([
      { type: 'commands.available', commands: [] },
    ]);
    expect(commandStates.at(-1)).toEqual({
      ownerConnectionId: 'owner',
      refresh: 'upgrade-required',
      message: 'Update Kilo CLI to v8.4.0 to use slash commands',
      commands: [],
    });
    expect(onError).not.toHaveBeenCalled();
    transport.destroy();
  });

  it('propagates actionable copy from send_command CLI_UPGRADE_REQUIRED failures', async () => {
    const connection = createConnection();
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models') return Promise.resolve(WIRE_CATALOG);
      if (command === 'list_commands') return Promise.resolve(COMMAND_WIRE_CATALOG);
      return Promise.reject(
        new UserWebCommandError({
          code: 'CLI_UPGRADE_REQUIRED',
          message: 'Update Kilo CLI to v8.4.0 to send slash commands',
        })
      );
    });
    const { transport } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    await expect(
      transport.send?.({ payload: { type: 'command', command: 'review', arguments: '' } })
    ).rejects.toThrow('Update Kilo CLI to v8.4.0 to send slash commands');
    transport.destroy();
  });

  it('keeps one command catalog request in flight per owner across reconnects', async () => {
    const connection = createConnection();
    let resolveCatalog: ((catalog: typeof COMMAND_WIRE_CATALOG) => void) | undefined;
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models') return Promise.resolve(WIRE_CATALOG);
      return new Promise(resolve => {
        resolveCatalog = resolve;
      });
    });
    const { transport } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    connection.emitReconnect();
    connection.emitReconnect();

    expect(
      jest
        .mocked(connection.sendCommand)
        .mock.calls.filter(([, command]) => command === 'list_commands')
    ).toHaveLength(1);

    resolveCatalog?.(COMMAND_WIRE_CATALOG);
    await Promise.resolve();
    await Promise.resolve();
    transport.destroy();
  });

  it('keeps command discovery independent from model discovery generation', async () => {
    const connection = createConnection();
    let resolveModelCatalog: ((catalog: RemoteModelCatalogWireV1) => void) | undefined;
    let resolveCommandCatalog: ((catalog: typeof COMMAND_WIRE_CATALOG) => void) | undefined;
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models') {
        return new Promise(resolve => {
          resolveModelCatalog = resolve;
        });
      }
      return new Promise(resolve => {
        resolveCommandCatalog = resolve;
      });
    });
    const { transport } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();

    // Resolving the model catalog must not resolve the command catalog
    // (different in-flight promises) and must not leave the command request
    // stuck — it should still be awaiting its own response.
    resolveModelCatalog?.(WIRE_CATALOG);
    await Promise.resolve();
    await Promise.resolve();
    expect(
      jest
        .mocked(connection.sendCommand)
        .mock.calls.filter(([, command]) => command === 'list_commands')
    ).toHaveLength(1);
    expect(
      jest
        .mocked(connection.sendCommand)
        .mock.calls.filter(([, command]) => command === 'list_models')
    ).toHaveLength(1);

    resolveCommandCatalog?.(COMMAND_WIRE_CATALOG);
    await Promise.resolve();
    await Promise.resolve();
    transport.destroy();
  });

  it('ignores a late command catalog from a replaced owner', async () => {
    const connection = createConnection();
    let resolveFirstCatalog: ((catalog: typeof COMMAND_WIRE_CATALOG) => void) | undefined;
    const firstCatalog = new Promise<typeof COMMAND_WIRE_CATALOG>(resolve => {
      resolveFirstCatalog = resolve;
    });
    const replacementCatalog = {
      protocolVersion: 1,
      commands: [{ name: 'compact', hints: [] }],
    };
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command, _data, owner) => {
      if (command === 'list_models') return Promise.resolve(WIRE_CATALOG);
      if (command === 'list_commands') {
        return owner === 'owner-a' ? firstCatalog : Promise.resolve(replacementCatalog);
      }
      return Promise.resolve({ ok: true });
    });
    const { transport, serviceEvents } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection, 'owner-a');
    emitOwner(connection, 'owner-b');
    await Promise.resolve();
    await Promise.resolve();

    resolveFirstCatalog?.(COMMAND_WIRE_CATALOG);
    await Promise.resolve();
    await Promise.resolve();

    expect(serviceEvents.filter(event => event.type === 'commands.available').at(-1)).toEqual({
      type: 'commands.available',
      commands: replacementCatalog.commands,
    });
    transport.destroy();
  });

  it('clears the published command catalog when connect supersedes a live owner', async () => {
    const connection = createConnection();
    jest
      .mocked(connection.sendCommand)
      .mockImplementation((_sessionId, command) =>
        Promise.resolve(command === 'list_models' ? WIRE_CATALOG : COMMAND_WIRE_CATALOG)
      );
    const { transport, serviceEvents } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(serviceEvents.filter(event => event.type === 'commands.available').at(-1)).toEqual({
      type: 'commands.available',
      commands: PARSED_COMMAND_CATALOG,
    });

    // A second connect re-enters with the owner still known, so it must take the
    // same owner-replacement path as a real owner change: drop the cached
    // catalog rather than keep serving commands the new connection may not have.
    transport.connect();

    expect(serviceEvents.filter(event => event.type === 'commands.available').at(-1)).toEqual({
      type: 'commands.available',
      commands: [],
    });
    transport.destroy();
  });

  it('keeps the command catalog when connect starts from no owner', async () => {
    const { transport, serviceEvents } = createTransportWithSinks();

    transport.connect();

    expect(serviceEvents.filter(event => event.type === 'commands.available')).toEqual([]);
    transport.destroy();
  });

  it('clears the published command catalog when the current owner disconnects', async () => {
    const connection = createConnection();
    jest
      .mocked(connection.sendCommand)
      .mockImplementation((_sessionId, command) =>
        Promise.resolve(command === 'list_models' ? WIRE_CATALOG : COMMAND_WIRE_CATALOG)
      );
    const { transport, serviceEvents } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    connection.emitSystem({ event: 'cli.disconnected', data: { connectionId: 'owner' } });

    expect(serviceEvents.filter(event => event.type === 'commands.available').at(-1)).toEqual({
      type: 'commands.available',
      commands: [],
    });
    transport.destroy();
  });

  it('rejects send_command with Remote session has no connected owner when no owner is known', async () => {
    const { transport } = createTransportWithSinks();

    await expect(
      transport.send?.({ payload: { type: 'command', command: 'review', arguments: '' } })
    ).rejects.toThrow('Remote session has no connected owner');
    transport.destroy();
  });

  it('rejects send_command with SESSION_OWNER_CHANGED error when the owner changes mid-flight', async () => {
    const connection = createConnection();
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models') return Promise.resolve(WIRE_CATALOG);
      if (command === 'list_commands') return Promise.resolve(COMMAND_WIRE_CATALOG);
      return Promise.reject(
        new UserWebCommandError({ code: 'SESSION_OWNER_CHANGED', message: 'Session owner changed' })
      );
    });
    const { transport } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    await expect(
      transport.send?.({ payload: { type: 'command', command: 'review', arguments: '' } })
    ).rejects.toMatchObject({ code: 'SESSION_OWNER_CHANGED' });
    transport.destroy();
  });

  it('keeps an ordinary prompt on send_message after command discovery is enabled', async () => {
    const connection = createConnection();
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models') return Promise.resolve(WIRE_CATALOG);
      if (command === 'list_commands') return Promise.resolve(COMMAND_WIRE_CATALOG);
      return Promise.resolve({ ok: true });
    });
    const { userWebConnection, transport } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    jest.mocked(userWebConnection.sendCommand).mockClear();

    await transport.send?.({ payload: { type: 'prompt', prompt: 'hello' } });

    expect(userWebConnection.sendCommand).toHaveBeenCalledWith(
      KILO_SESSION_ID,
      'send_message',
      {
        sessionID: KILO_SESSION_ID,
        parts: [{ type: 'text', text: 'hello' }],
      },
      'owner'
    );
    transport.destroy();
  });

  it('retains the last valid commands on a transient same-owner refresh failure (state)', async () => {
    const connection = createConnection();
    const onError = jest.fn();
    let rejectRefresh: ((error: Error) => void) | undefined;
    let commandRequest = 0;
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models') return Promise.resolve(WIRE_CATALOG);
      commandRequest += 1;
      if (commandRequest === 1) return Promise.resolve(COMMAND_WIRE_CATALOG);
      return new Promise((_resolve, reject) => {
        rejectRefresh = reject;
      });
    });
    const commandStates: RemoteCommandState[] = [];
    const { transport } = createTransportWithSinks({
      connection,
      onError,
      onRemoteCommandStateChange: state => commandStates.push(state),
    });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const idleState = commandStates.at(-1);
    expect(idleState).toEqual({
      ownerConnectionId: 'owner',
      refresh: 'idle',
      commands: PARSED_COMMAND_CATALOG,
    });

    // Reconnect triggers a new in-flight request; loading state keeps the
    // previously valid commands so consumers can keep showing them.
    connection.emitReconnect();
    await Promise.resolve();
    const loadingState = commandStates.at(-1);
    expect(loadingState).toEqual({
      ownerConnectionId: 'owner',
      refresh: 'loading',
      commands: PARSED_COMMAND_CATALOG,
    });

    rejectRefresh?.(new Error('command catalog timed out'));
    await Promise.resolve();
    await Promise.resolve();
    const errorState = commandStates.at(-1);
    expect(errorState).toEqual({
      ownerConnectionId: 'owner',
      refresh: 'error',
      message: 'command catalog timed out',
      commands: PARSED_COMMAND_CATALOG,
    });
    expect(onError).not.toHaveBeenCalled();
    transport.destroy();
  });

  it('clears cached commands on malformed, oversized, upgrade-required, disconnect, and teardown', async () => {
    const connection = createConnection();
    let commandRequest = 0;
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models') return Promise.resolve(WIRE_CATALOG);
      commandRequest += 1;
      if (commandRequest === 2) return Promise.resolve({ invalid: true });
      if (commandRequest === 4) {
        return Promise.reject(
          new UserWebCommandError({
            code: 'CATALOG_TOO_LARGE',
            message: 'Command catalog response is too large',
          })
        );
      }
      if (commandRequest === 6) {
        return Promise.reject(
          new UserWebCommandError({
            code: 'CLI_UPGRADE_REQUIRED',
            message: 'Update Kilo CLI to v8.4.0',
          })
        );
      }
      return Promise.resolve(COMMAND_WIRE_CATALOG);
    });
    const commandStates: RemoteCommandState[] = [];
    const { transport } = createTransportWithSinks({
      connection,
      onRemoteCommandStateChange: state => commandStates.push(state),
    });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(commandStates.at(-1)?.commands).toEqual(PARSED_COMMAND_CATALOG);

    connection.emitReconnect();
    await Promise.resolve();
    await Promise.resolve();
    expect(commandStates.at(-1)).toEqual({
      ownerConnectionId: 'owner',
      refresh: 'error',
      message: 'Invalid remote command catalog',
      commands: [],
    });

    connection.emitReconnect();
    await Promise.resolve();
    await Promise.resolve();
    expect(commandStates.at(-1)?.commands).toEqual(PARSED_COMMAND_CATALOG);

    connection.emitReconnect();
    await Promise.resolve();
    await Promise.resolve();
    expect(commandStates.at(-1)).toEqual({
      ownerConnectionId: 'owner',
      refresh: 'error',
      message: 'Command catalog response is too large',
      commands: [],
    });

    connection.emitReconnect();
    await Promise.resolve();
    await Promise.resolve();
    expect(commandStates.at(-1)?.commands).toEqual(PARSED_COMMAND_CATALOG);

    connection.emitReconnect();
    await Promise.resolve();
    await Promise.resolve();
    expect(commandStates.at(-1)).toEqual({
      ownerConnectionId: 'owner',
      refresh: 'upgrade-required',
      message: 'Update Kilo CLI to v8.4.0',
      commands: [],
    });

    connection.emitSystem({ event: 'cli.disconnected', data: { connectionId: 'owner' } });
    expect(commandStates.at(-1)).toEqual({
      ownerConnectionId: null,
      refresh: 'idle',
      commands: [],
    });
    transport.destroy();

    // After transport teardown the next state (if any) keeps `[]` rather
    // than resurrecting the old cache.
    expect(commandStates.at(-1)?.commands).toEqual([]);
  });

  it('publishes immutable command arrays so later mutation cannot rewrite prior state history', async () => {
    const connection = createConnection();
    jest
      .mocked(connection.sendCommand)
      .mockImplementation((_sessionId, command) =>
        Promise.resolve(command === 'list_models' ? WIRE_CATALOG : COMMAND_WIRE_CATALOG)
      );
    const commandStates: RemoteCommandState[] = [];
    const { transport } = createTransportWithSinks({
      connection,
      onRemoteCommandStateChange: state => commandStates.push(state),
    });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    const firstCommands = commandStates.at(-1)!.commands;
    expect(firstCommands).toEqual(PARSED_COMMAND_CATALOG);

    // Mutating the array reference held by the consumer must not bleed
    // into the next state — each emitted state carries its own copy.
    firstCommands.length = 0;
    connection.emitReconnect();
    await Promise.resolve();
    await Promise.resolve();
    expect(commandStates.at(-1)?.commands).toEqual(PARSED_COMMAND_CATALOG);
    transport.destroy();
  });

  it('exposes retryRemoteCommands that re-discovers after a transient failure', async () => {
    const connection = createConnection();
    let rejectFirstRefresh: ((error: Error) => void) | undefined;
    let commandRequest = 0;
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models') return Promise.resolve(WIRE_CATALOG);
      commandRequest += 1;
      if (commandRequest === 1) return Promise.resolve(COMMAND_WIRE_CATALOG);
      if (commandRequest === 2) {
        return new Promise((_resolve, reject) => {
          rejectFirstRefresh = reject;
        });
      }
      return Promise.resolve(COMMAND_WIRE_CATALOG);
    });
    const { transport } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(transport.retryRemoteCommands).toBeDefined();

    connection.emitReconnect();
    await Promise.resolve();
    expect(
      jest
        .mocked(connection.sendCommand)
        .mock.calls.filter(([, command]) => command === 'list_commands')
    ).toHaveLength(2);
    rejectFirstRefresh?.(new Error('transient timeout'));
    await Promise.resolve();
    await Promise.resolve();

    transport.retryRemoteCommands?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(
      jest
        .mocked(connection.sendCommand)
        .mock.calls.filter(([, command]) => command === 'list_commands')
    ).toHaveLength(3);

    const finalService = transport as unknown as {
      // accessor used by serviceEvent assertion helper is not exposed;
      // the cache is observed through the state callback instead.
    };
    void finalService;
    transport.destroy();
  });

  it('retryRemoteCommands is a no-op when there is no current owner', () => {
    const { transport } = createTransportWithSinks();
    transport.connect();
    expect(transport.retryRemoteCommands).toBeDefined();
    expect(() => transport.retryRemoteCommands?.()).not.toThrow();
    transport.destroy();
  });

  it('retryRemoteCommands does not issue a duplicate request while one is in flight', async () => {
    const connection = createConnection();
    let resolveCatalog: ((catalog: typeof COMMAND_WIRE_CATALOG) => void) | undefined;
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models') return Promise.resolve(WIRE_CATALOG);
      return new Promise(resolve => {
        resolveCatalog = resolve;
      });
    });
    const { transport } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    const initialCalls = jest
      .mocked(connection.sendCommand)
      .mock.calls.filter(([, command]) => command === 'list_commands').length;

    transport.retryRemoteCommands?.();
    transport.retryRemoteCommands?.();
    transport.retryRemoteCommands?.();

    expect(
      jest
        .mocked(connection.sendCommand)
        .mock.calls.filter(([, command]) => command === 'list_commands')
    ).toHaveLength(initialCalls);

    resolveCatalog?.(COMMAND_WIRE_CATALOG);
    await Promise.resolve();
    await Promise.resolve();
    transport.destroy();
  });

  it('isolates the commands.available event from later mutation of the outer array, command fields, and hints', async () => {
    const connection = createConnection();
    let rejectSecond: ((error: Error) => void) | undefined;
    let commandRequest = 0;
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models') return Promise.resolve(WIRE_CATALOG);
      commandRequest += 1;
      if (commandRequest === 1) return Promise.resolve(COMMAND_WIRE_CATALOG);
      return new Promise((_resolve, reject) => {
        rejectSecond = reject;
      });
    });
    const commandStates: RemoteCommandState[] = [];
    const { transport, serviceEvents } = createTransportWithSinks({
      connection,
      onRemoteCommandStateChange: state => commandStates.push(state),
    });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const availableEvent = serviceEvents.find(
      (event): event is Extract<typeof event, { type: 'commands.available' }> =>
        event.type === 'commands.available'
    );
    expect(availableEvent).toBeDefined();
    const eventCommands = availableEvent!.commands;
    const eventFirst = eventCommands[0];
    expect(eventFirst).toBeDefined();

    // (b) Mutate a command object field — name. The event and the cache
    // currently share this command object reference.
    eventFirst.name = 'hijacked';

    // (c) Mutate a nested hints array on the first command.
    eventFirst.hints.length = 0;

    // (a) Mutate the outer array of the event.
    eventCommands.length = 0;
    eventCommands.push({
      name: 'mutated',
      description: 'consumer-injected',
      hints: ['$ARGUMENTS'],
    });

    // Trigger a retry that hangs, then reject with a transient error.
    // The transient error path surfaces the cached value via state.
    transport.retryRemoteCommands?.();
    await Promise.resolve();
    rejectSecond?.(new Error('transient timeout'));
    await Promise.resolve();
    await Promise.resolve();

    // The error state must still carry the original validated catalog,
    // not the consumer-mutated data. If the cache were corrupted by
    // the event mutations, the state would carry the mutated values.
    expect(commandStates.at(-1)?.commands).toEqual(PARSED_COMMAND_CATALOG);
    transport.destroy();
  });

  it('isolates RemoteCommandState.commands from later mutation of the outer array, command fields, and hints', async () => {
    const connection = createConnection();
    let rejectSecond: ((error: Error) => void) | undefined;
    let commandRequest = 0;
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models') return Promise.resolve(WIRE_CATALOG);
      commandRequest += 1;
      if (commandRequest === 1) return Promise.resolve(COMMAND_WIRE_CATALOG);
      return new Promise((_resolve, reject) => {
        rejectSecond = reject;
      });
    });
    const commandStates: RemoteCommandState[] = [];
    const { transport } = createTransportWithSinks({
      connection,
      onRemoteCommandStateChange: state => commandStates.push(state),
    });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Grab the commands array from the last published state.
    const stateCommands = commandStates.at(-1)!.commands;
    expect(stateCommands).toEqual(PARSED_COMMAND_CATALOG);
    const stateFirst = stateCommands[0];
    expect(stateFirst).toBeDefined();

    // (b) Mutate a command object field — name. The state and the cache
    // currently share this command object reference.
    stateFirst.name = 'hijacked';

    // (c) Mutate a nested hints array on the first command.
    stateFirst.hints.length = 0;

    // (a) Mutate the outer array.
    stateCommands.length = 0;
    stateCommands.push({
      name: 'mutated',
      description: 'consumer-injected',
      hints: ['$ARGUMENTS'],
    });

    // Trigger a retry that hangs, then reject with a transient error.
    // The transient error path surfaces the cached value via state.
    transport.retryRemoteCommands?.();
    await Promise.resolve();
    rejectSecond?.(new Error('transient timeout'));
    await Promise.resolve();
    await Promise.resolve();

    expect(commandStates.at(-1)?.commands).toEqual(PARSED_COMMAND_CATALOG);
    transport.destroy();
  });
});

describe('CliLiveTransport createSession', () => {
  it('rejects when no owner is known', async () => {
    const { transport } = createTransportWithSinks();
    await expect(transport.createSession?.()).rejects.toThrow(
      'Remote session has no connected owner'
    );
    transport.destroy();
  });

  it('sends create_session via sendCommand against the current session and owner and returns the branded id', async () => {
    const connection = createConnection();
    jest
      .mocked(connection.sendCommand)
      .mockResolvedValue({ protocolVersion: 1, sessionID: NEW_KILO_SESSION_ID });
    const { transport, userWebConnection } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Clear discovery calls so we can assert exactly the create_session call.
    jest.mocked(userWebConnection.sendCommand).mockClear();
    const result = await transport.createSession?.();
    expect(result).toBe(NEW_KILO_SESSION_ID);
    expect(userWebConnection.sendCommand).toHaveBeenCalledWith(
      KILO_SESSION_ID,
      'create_session',
      { protocolVersion: 1 },
      'owner'
    );
    expect(userWebConnection.sendCommandToConnection).not.toHaveBeenCalled();
    transport.destroy();
  });

  it('rejects a malformed response without retrying or changing owner', async () => {
    const connection = createConnection();
    jest.mocked(connection.sendCommand).mockResolvedValue({ invalid: true });
    const { transport, userWebConnection } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    jest.mocked(userWebConnection.sendCommand).mockClear();
    await expect(transport.createSession?.()).rejects.toThrow('Invalid create_session response');
    // No second create_session call — never auto-retry.
    expect(
      jest
        .mocked(userWebConnection.sendCommand)
        .mock.calls.filter(([, command]) => command === 'create_session')
    ).toHaveLength(1);
    expect(userWebConnection.sendCommandToConnection).not.toHaveBeenCalled();
    expect(transport.canSend?.()).toBe(true);
    transport.destroy();
  });

  it('propagates a CLI_UPGRADE_REQUIRED error with the actionable message', async () => {
    const connection = createConnection();
    jest.mocked(connection.sendCommand).mockRejectedValue(
      new UserWebCommandError({
        code: 'CLI_UPGRADE_REQUIRED',
        message: 'Creating remote sessions from mobile requires a newer Kilo CLI.',
      })
    );
    const { transport, userWebConnection } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    jest.mocked(userWebConnection.sendCommand).mockClear();
    await expect(transport.createSession?.()).rejects.toThrow(
      'Creating remote sessions from mobile requires a newer Kilo CLI.'
    );
    expect(
      jest
        .mocked(userWebConnection.sendCommand)
        .mock.calls.filter(([, command]) => command === 'create_session')
    ).toHaveLength(1);
    expect(userWebConnection.sendCommandToConnection).not.toHaveBeenCalled();
    transport.destroy();
  });

  it('clears the owner on a SESSION_OWNER_CHANGED error and re-throws', async () => {
    const connection = createConnection();
    const commandStates: RemoteCommandState[] = [];
    const { transport, userWebConnection } = createTransportWithSinks({
      connection,
      onRemoteCommandStateChange: state => commandStates.push(state),
    });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    jest.mocked(userWebConnection.sendCommand).mockClear();
    jest
      .mocked(userWebConnection.sendCommand)
      .mockRejectedValue(
        new UserWebCommandError({ code: 'SESSION_OWNER_CHANGED', message: 'Session owner changed' })
      );

    await expect(transport.createSession?.()).rejects.toMatchObject({
      code: 'SESSION_OWNER_CHANGED',
    });
    expect(commandStates.at(-1)?.ownerConnectionId).toBeNull();
    expect(userWebConnection.sendCommandToConnection).not.toHaveBeenCalled();
    transport.destroy();
  });

  it('uses the owner snapshot at call time when the owner changes mid-flight', async () => {
    const connection = createConnection();
    let resolveCreate: ((value: { protocolVersion: 1; sessionID: string }) => void) | undefined;
    const { transport, userWebConnection } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection, 'owner-a');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    jest.mocked(userWebConnection.sendCommand).mockClear();
    jest.mocked(userWebConnection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command !== 'create_session') return Promise.resolve({ ok: true });
      return new Promise(resolve => {
        resolveCreate = resolve;
      });
    });
    const createPromise = transport.createSession?.();
    await Promise.resolve();
    // Owner rotates mid-flight.
    connection.emitSystem({
      event: 'sessions.list',
      data: {
        sessions: [
          { id: KILO_SESSION_ID, status: 'active', title: 'Tracked', connectionId: 'owner-b' },
        ],
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    resolveCreate?.({ protocolVersion: 1, sessionID: ROTATED_KILO_SESSION_ID });
    await expect(createPromise).resolves.toBe(ROTATED_KILO_SESSION_ID);
    // The snapshot we used was 'owner-a' even though the current owner is now 'owner-b'.
    expect(userWebConnection.sendCommand).toHaveBeenCalledWith(
      KILO_SESSION_ID,
      'create_session',
      { protocolVersion: 1 },
      'owner-a'
    );
    expect(userWebConnection.sendCommandToConnection).not.toHaveBeenCalled();
    transport.destroy();
  });

  it('does not retry a network failure', async () => {
    const connection = createConnection();
    jest
      .mocked(connection.sendCommand)
      .mockRejectedValue(new Error('Connection lost during reconnect'));
    const { transport, userWebConnection } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    jest.mocked(userWebConnection.sendCommand).mockClear();
    await expect(transport.createSession?.()).rejects.toThrow('Connection lost during reconnect');
    expect(
      jest
        .mocked(userWebConnection.sendCommand)
        .mock.calls.filter(([, command]) => command === 'create_session')
    ).toHaveLength(1);
    expect(userWebConnection.sendCommandToConnection).not.toHaveBeenCalled();
    transport.destroy();
  });

  it('sends extended inheritance fields in create_session wire data', async () => {
    const connection = createConnection();
    jest
      .mocked(connection.sendCommand)
      .mockResolvedValue({ protocolVersion: 1, sessionID: NEW_KILO_SESSION_ID });
    const { transport, userWebConnection } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    jest.mocked(userWebConnection.sendCommand).mockClear();
    const result = await transport.createSession?.({
      agent: 'architect',
      model: { providerID: 'anthropic', modelID: 'claude-sonnet-4', variant: 'high' },
      orgId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    });
    expect(result).toBe(NEW_KILO_SESSION_ID);
    expect(userWebConnection.sendCommand).toHaveBeenCalledWith(
      KILO_SESSION_ID,
      'create_session',
      {
        protocolVersion: 1,
        agent: 'architect',
        model: { providerID: 'anthropic', modelID: 'claude-sonnet-4', variant: 'high' },
        orgId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      },
      'owner'
    );
    transport.destroy();
  });

  it('sends directory in create_session wire data and bare-retries it for an old CLI', async () => {
    const connection = createConnection();
    const { transport, userWebConnection } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    jest.mocked(userWebConnection.sendCommand).mockClear();
    jest
      .mocked(userWebConnection.sendCommand)
      .mockRejectedValueOnce(new CommandDeliveredError('invalid create_session command'))
      .mockResolvedValueOnce({ protocolVersion: 1, sessionID: NEW_KILO_SESSION_ID });

    const result = await transport.createSession?.({ directory: 'child' });
    expect(result).toBe(NEW_KILO_SESSION_ID);
    const createCalls = jest
      .mocked(userWebConnection.sendCommand)
      .mock.calls.filter(([, command]) => command === 'create_session');
    expect(createCalls).toHaveLength(2);
    expect(createCalls[0]?.[2]).toEqual({ protocolVersion: 1, directory: 'child' });
    expect(createCalls[1]?.[2]).toEqual({ protocolVersion: 1 });
    transport.destroy();
  });

  it('retries once with bare protocolVersion on exact invalid create_session command', async () => {
    const connection = createConnection();
    const { transport, userWebConnection } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    jest.mocked(userWebConnection.sendCommand).mockClear();
    jest
      .mocked(userWebConnection.sendCommand)
      .mockRejectedValueOnce(new CommandDeliveredError('invalid create_session command'))
      .mockResolvedValueOnce({ protocolVersion: 1, sessionID: NEW_KILO_SESSION_ID });

    const result = await transport.createSession?.({ agent: 'code' });
    expect(result).toBe(NEW_KILO_SESSION_ID);
    const createCalls = jest
      .mocked(userWebConnection.sendCommand)
      .mock.calls.filter(([, command]) => command === 'create_session');
    expect(createCalls).toHaveLength(2);
    expect(createCalls[0]?.[2]).toEqual({ protocolVersion: 1, agent: 'code' });
    expect(createCalls[1]?.[2]).toEqual({ protocolVersion: 1 });
    transport.destroy();
  });

  it('does not retry invalid create_session when wire data had no extended fields', async () => {
    const connection = createConnection();
    const { transport, userWebConnection } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    jest.mocked(userWebConnection.sendCommand).mockClear();
    jest
      .mocked(userWebConnection.sendCommand)
      .mockRejectedValue(new CommandDeliveredError('invalid create_session command'));

    await expect(transport.createSession?.()).rejects.toBeInstanceOf(CommandDeliveredError);
    const createCalls = jest
      .mocked(userWebConnection.sendCommand)
      .mock.calls.filter(([, command]) => command === 'create_session');
    expect(createCalls).toHaveLength(1);
    expect(createCalls[0]?.[2]).toEqual({ protocolVersion: 1 });
    transport.destroy();
  });

  it('sends cloneFromKiloSessionId on create_session wire data', async () => {
    const connection = createConnection();
    jest
      .mocked(connection.sendCommand)
      .mockResolvedValue({ protocolVersion: 1, sessionID: NEW_KILO_SESSION_ID });
    const { transport, userWebConnection } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    jest.mocked(userWebConnection.sendCommand).mockClear();
    const result = await transport.createSession?.({
      cloneFromKiloSessionId: 'ses_clone_123456789012345678901',
    });
    expect(result).toBe(NEW_KILO_SESSION_ID);
    expect(userWebConnection.sendCommand).toHaveBeenCalledWith(
      KILO_SESSION_ID,
      'create_session',
      { protocolVersion: 1, cloneFromKiloSessionId: 'ses_clone_123456789012345678901' },
      'owner'
    );
    transport.destroy();
  });

  it('does not bare-retry an invalid create_session command when a clone id is present', async () => {
    const connection = createConnection();
    const { transport, userWebConnection } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    jest.mocked(userWebConnection.sendCommand).mockClear();
    jest
      .mocked(userWebConnection.sendCommand)
      .mockRejectedValue(new CommandDeliveredError('invalid create_session command'));

    await expect(
      transport.createSession?.({
        cloneFromKiloSessionId: 'ses_clone_123456789012345678901',
        agent: 'code',
      })
    ).rejects.toBeInstanceOf(CommandDeliveredError);
    const createCalls = jest
      .mocked(userWebConnection.sendCommand)
      .mock.calls.filter(([, command]) => command === 'create_session');
    expect(createCalls).toHaveLength(1);
    expect(createCalls[0]?.[2]).toEqual({
      protocolVersion: 1,
      agent: 'code',
      cloneFromKiloSessionId: 'ses_clone_123456789012345678901',
    });
    transport.destroy();
  });

  it('does not retry other delivered errors', async () => {
    const connection = createConnection();
    const { transport, userWebConnection } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    jest.mocked(userWebConnection.sendCommand).mockClear();
    jest
      .mocked(userWebConnection.sendCommand)
      .mockRejectedValue(new CommandDeliveredError('Session owner not found'));

    await expect(transport.createSession?.({ agent: 'code' })).rejects.toBeInstanceOf(
      CommandDeliveredError
    );
    expect(
      jest
        .mocked(userWebConnection.sendCommand)
        .mock.calls.filter(([, command]) => command === 'create_session')
    ).toHaveLength(1);
    transport.destroy();
  });

  it('surfaces the shared invalid create_session string after one bare retry fails', async () => {
    const connection = createConnection();
    const { transport, userWebConnection } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    jest.mocked(userWebConnection.sendCommand).mockClear();
    jest
      .mocked(userWebConnection.sendCommand)
      .mockRejectedValue(new CommandDeliveredError('invalid create_session command'));

    await expect(transport.createSession?.({ agent: 'code' })).rejects.toBeInstanceOf(
      CommandDeliveredError
    );
    expect(
      jest
        .mocked(userWebConnection.sendCommand)
        .mock.calls.filter(([, command]) => command === 'create_session')
    ).toHaveLength(2);
    transport.destroy();
  });

  it('derives the extended and bare wire identities from the caller mutation id', async () => {
    const connection = createConnection();
    const { transport, userWebConnection } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    jest.mocked(userWebConnection.sendCommand).mockClear();
    jest
      .mocked(userWebConnection.sendCommand)
      .mockRejectedValueOnce(new CommandDeliveredError('invalid create_session command'))
      .mockResolvedValueOnce({ protocolVersion: 1, sessionID: NEW_KILO_SESSION_ID });

    await transport.createSession?.({ mutationId: 'intent-1', agent: 'code' });

    const createCalls = jest
      .mocked(userWebConnection.sendCommand)
      .mock.calls.filter(([, command]) => command === 'create_session');
    expect(createCalls).toHaveLength(2);
    expect(createCalls[0]?.[4]).toBe('intent-1:ext');
    expect(createCalls[1]?.[4]).toBe('intent-1:bare');
    transport.destroy();
  });

  it('sends no wire mutation id when the caller supplies none', async () => {
    const connection = createConnection();
    jest
      .mocked(connection.sendCommand)
      .mockResolvedValue({ protocolVersion: 1, sessionID: NEW_KILO_SESSION_ID });
    const { transport, userWebConnection } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    jest.mocked(userWebConnection.sendCommand).mockClear();
    await transport.createSession?.({ agent: 'code' });

    const createCalls = jest
      .mocked(userWebConnection.sendCommand)
      .mock.calls.filter(([, command]) => command === 'create_session');
    expect(createCalls).toHaveLength(1);
    expect(createCalls[0]).toHaveLength(4);
    transport.destroy();
  });

  it('rejects a create intent key that cannot fit the relay wire bound', async () => {
    const connection = createConnection();
    const { transport, userWebConnection } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    jest.mocked(userWebConnection.sendCommand).mockClear();
    await expect(
      transport.createSession?.({
        mutationId: 'k'.repeat(MAX_CREATE_SESSION_MUTATION_ID_LENGTH + 1),
      })
    ).rejects.toThrow(
      `Create intent key must be at most ${MAX_CREATE_SESSION_MUTATION_ID_LENGTH} characters`
    );
    expect(
      jest
        .mocked(userWebConnection.sendCommand)
        .mock.calls.filter(([, command]) => command === 'create_session')
    ).toHaveLength(0);
    transport.destroy();
  });

  it('keeps the longest accepted create intent key inside the relay wire bound', async () => {
    const connection = createConnection();
    const { transport, userWebConnection } = createTransportWithSinks({ connection });
    const key = 'k'.repeat(MAX_CREATE_SESSION_MUTATION_ID_LENGTH);

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    jest.mocked(userWebConnection.sendCommand).mockClear();
    jest
      .mocked(userWebConnection.sendCommand)
      .mockRejectedValueOnce(new CommandDeliveredError('invalid create_session command'))
      .mockResolvedValueOnce({ protocolVersion: 1, sessionID: NEW_KILO_SESSION_ID });

    await transport.createSession?.({ mutationId: key, agent: 'code' });

    const createCalls = jest
      .mocked(userWebConnection.sendCommand)
      .mock.calls.filter(([, command]) => command === 'create_session');
    expect(createCalls[0]?.[4]).toBe(`${key}:ext`);
    expect(createCalls[1]?.[4]).toBe(`${key}:bare`);
    expect(createCalls[1]?.[4]).toHaveLength(128);
    transport.destroy();
  });
});

describe('CliLiveTransport exitSession', () => {
  const EXIT_COMMAND_CATALOG = {
    protocolVersion: 1,
    canExitSession: true,
    commands: [],
  };

  async function connectWithCommandCatalog(
    commandCatalog: unknown = EXIT_COMMAND_CATALOG,
    exitResult: unknown = {}
  ) {
    const connection = createConnection();
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models') return Promise.resolve(WIRE_CATALOG);
      if (command === 'list_commands') return Promise.resolve(commandCatalog);
      if (command === 'exit_cli') return Promise.resolve(exitResult);
      return Promise.resolve({ ok: true });
    });
    const fixture = createTransportWithSinks({ connection });
    fixture.transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    return { connection, ...fixture };
  }

  it('sends exit_cli exactly once against the current session and owner', async () => {
    const { transport, userWebConnection } = await connectWithCommandCatalog();
    jest.mocked(userWebConnection.sendCommand).mockClear();

    await expect(transport.exitSession?.()).resolves.toBeUndefined();

    expect(userWebConnection.sendCommand).toHaveBeenCalledTimes(1);
    expect(userWebConnection.sendCommand).toHaveBeenCalledWith(
      KILO_SESSION_ID,
      'exit_cli',
      { protocolVersion: 1 },
      'owner'
    );
    expect(userWebConnection.sendCommandToConnection).not.toHaveBeenCalled();
    transport.destroy();
  });

  it('rejects unavailable while a same-owner refresh is still in flight', async () => {
    // The new `canExitSession` gate is strict: only a successful catalog
    // parse sets the flag, so a still-loading or transient-failing refresh
    // drops the previous flag to `undefined` and fails closed. This is
    // stronger than the prior synthetic-exit-command pattern: a CLI that
    // has downgraded between refreshes can no longer be trusted.
    const connection = createConnection();
    let commandRequest = 0;
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models') return Promise.resolve(WIRE_CATALOG);
      if (command === 'list_commands') {
        commandRequest += 1;
        return commandRequest === 1 ? Promise.resolve(EXIT_COMMAND_CATALOG) : new Promise(() => {});
      }
      return Promise.resolve({});
    });
    const { transport, userWebConnection } = createTransportWithSinks({ connection });
    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    connection.emitReconnect();
    await Promise.resolve();
    jest.mocked(userWebConnection.sendCommand).mockClear();

    await expect(transport.exitSession?.()).rejects.toMatchObject({
      message: 'Remote session exit is unavailable for the current session',
    });
    expect(userWebConnection.sendCommand).not.toHaveBeenCalled();
    transport.destroy();
  });

  it('rejects unavailable after a transient same-owner refresh error', async () => {
    // Same as above: a transient refresh error drops `canExitSession` to
    // `undefined` (the prior cached commands are retained, but the flag is
    // not). Retry-safe; a successful next parse restores the flag.
    const connection = createConnection();
    let commandRequest = 0;
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models') return Promise.resolve(WIRE_CATALOG);
      if (command === 'list_commands') {
        commandRequest += 1;
        return commandRequest === 1
          ? Promise.resolve(EXIT_COMMAND_CATALOG)
          : Promise.reject(new Error('catalog timed out'));
      }
      return Promise.resolve({});
    });
    const { transport, userWebConnection } = createTransportWithSinks({ connection });
    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    connection.emitReconnect();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    jest.mocked(userWebConnection.sendCommand).mockClear();

    await expect(transport.exitSession?.()).rejects.toMatchObject({
      message: 'Remote session exit is unavailable for the current session',
    });
    expect(userWebConnection.sendCommand).not.toHaveBeenCalled();
    transport.destroy();
  });

  it.each([null, [], { extra: true }])(
    'rejects malformed result %p without retrying',
    async result => {
      const { transport, userWebConnection } = await connectWithCommandCatalog(
        EXIT_COMMAND_CATALOG,
        result
      );
      jest.mocked(userWebConnection.sendCommand).mockClear();

      await expect(transport.exitSession?.()).rejects.toThrow('Invalid exit_cli response');
      expect(userWebConnection.sendCommand).toHaveBeenCalledTimes(1);
      transport.destroy();
    }
  );

  it('does not retry a network failure', async () => {
    const { transport, userWebConnection } = await connectWithCommandCatalog();
    jest
      .mocked(userWebConnection.sendCommand)
      .mockRejectedValueOnce(new Error('Connection lost before CLI acknowledgement'));
    jest.mocked(userWebConnection.sendCommand).mockClear();

    await expect(transport.exitSession?.()).rejects.toThrow(
      'Connection lost before CLI acknowledgement'
    );
    expect(userWebConnection.sendCommand).toHaveBeenCalledTimes(1);
    transport.destroy();
  });

  it('uses the owner snapshot at call time', async () => {
    const { connection, transport, userWebConnection } = await connectWithCommandCatalog();
    let resolveExit: ((result: {}) => void) | undefined;
    jest.mocked(userWebConnection.sendCommand).mockClear();
    jest.mocked(userWebConnection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command !== 'exit_cli') return Promise.resolve({});
      return new Promise(resolve => {
        resolveExit = resolve;
      });
    });

    const exitPromise = transport.exitSession?.();
    connection.emitSystem({
      event: 'sessions.list',
      data: {
        sessions: [
          { id: KILO_SESSION_ID, status: 'active', title: 'Tracked', connectionId: 'owner-b' },
        ],
      },
    });
    resolveExit?.({});

    await expect(exitPromise).resolves.toBeUndefined();
    expect(userWebConnection.sendCommand).toHaveBeenCalledWith(
      KILO_SESSION_ID,
      'exit_cli',
      { protocolVersion: 1 },
      'owner'
    );
    transport.destroy();
  });

  it.each([
    {
      label: 'catalog without canExitSession (old CLI)',
      catalog: { protocolVersion: 1, commands: [] },
    },
    {
      label: 'canExitSession: false',
      catalog: { protocolVersion: 1, canExitSession: false, commands: [] },
    },
  ])('rejects unavailable for $label', async ({ catalog }) => {
    const { transport, userWebConnection } = await connectWithCommandCatalog(catalog);
    jest.mocked(userWebConnection.sendCommand).mockClear();

    await expect(transport.exitSession?.()).rejects.toMatchObject({
      message: 'Remote session exit is unavailable for the current session',
    });
    expect(userWebConnection.sendCommand).not.toHaveBeenCalled();
    transport.destroy();
  });

  it('rejects unavailable while the command catalog is loading', async () => {
    const connection = createConnection();
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models') return Promise.resolve(WIRE_CATALOG);
      if (command === 'list_commands') return new Promise(() => {});
      return Promise.resolve({});
    });
    const { transport, userWebConnection } = createTransportWithSinks({ connection });
    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    jest.mocked(userWebConnection.sendCommand).mockClear();

    await expect(transport.exitSession?.()).rejects.toMatchObject({
      message: 'Remote session exit is unavailable for the current session',
    });
    expect(userWebConnection.sendCommand).not.toHaveBeenCalled();
    transport.destroy();
  });

  it('rejects unavailable after command catalog error', async () => {
    const connection = createConnection();
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models') return Promise.resolve(WIRE_CATALOG);
      if (command === 'list_commands') return Promise.reject(new Error('catalog unavailable'));
      return Promise.resolve({});
    });
    const { transport, userWebConnection } = createTransportWithSinks({ connection });
    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    jest.mocked(userWebConnection.sendCommand).mockClear();

    await expect(transport.exitSession?.()).rejects.toMatchObject({
      message: 'Remote session exit is unavailable for the current session',
    });
    expect(userWebConnection.sendCommand).not.toHaveBeenCalled();
    transport.destroy();
  });

  it('rejects unavailable after owner disconnect', async () => {
    const { connection, transport, userWebConnection } = await connectWithCommandCatalog();
    connection.emitSystem({ event: 'cli.disconnected', data: { connectionId: 'owner' } });
    jest.mocked(userWebConnection.sendCommand).mockClear();

    await expect(transport.exitSession?.()).rejects.toMatchObject({
      message: 'Remote session exit is unavailable for the current session',
    });
    expect(userWebConnection.sendCommand).not.toHaveBeenCalled();
    transport.destroy();
  });

  it('rejects unavailable while an owner replacement has an empty catalog', async () => {
    const { connection, transport, userWebConnection } = await connectWithCommandCatalog();
    connection.emitSystem({
      event: 'sessions.list',
      data: {
        sessions: [
          { id: KILO_SESSION_ID, status: 'active', title: 'Tracked', connectionId: 'owner-b' },
        ],
      },
    });
    jest.mocked(userWebConnection.sendCommand).mockClear();

    await expect(transport.exitSession?.()).rejects.toMatchObject({
      message: 'Remote session exit is unavailable for the current session',
    });
    expect(userWebConnection.sendCommand).not.toHaveBeenCalled();
    transport.destroy();
  });

  it('rejects with the exact upgrade-required message', async () => {
    const connection = createConnection();
    const upgradeMessage =
      'Remote slash commands require a newer Kilo CLI. Update Kilo CLI and reconnect.';
    jest.mocked(connection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models') return Promise.resolve(WIRE_CATALOG);
      if (command === 'list_commands') {
        return Promise.reject(
          new UserWebCommandError({ code: 'CLI_UPGRADE_REQUIRED', message: upgradeMessage })
        );
      }
      return Promise.resolve({});
    });
    const { transport, userWebConnection } = createTransportWithSinks({ connection });
    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    jest.mocked(userWebConnection.sendCommand).mockClear();

    await expect(transport.exitSession?.()).rejects.toThrow(upgradeMessage);
    expect(userWebConnection.sendCommand).not.toHaveBeenCalled();
    transport.destroy();
  });
});

// Page-seam + reconnect: transport uses fetchSnapshotPage for the initial
// bounded read AND for reconnect/delayed resync replays. Only the first page
// that applies fires onInitialPageLoaded, so a reconnect never resets the
// user's already-advanced older-pages cursor back to the latest 50 — and a
// reconnect page that supersedes the in-flight read still seeds it.

type FetchPage = (
  kiloSessionId: KiloSessionId,
  options: { cursor?: string; signal?: AbortSignal }
) => Promise<SessionSnapshotPageOutcome | null>;

type CreatePageTransportOptions = {
  fetchSnapshotPage: FetchPage;
  fetchSnapshot?: (
    kiloSessionId: KiloSessionId,
    options?: { signal?: AbortSignal }
  ) => Promise<SessionSnapshot>;
  onInitialPageLoaded?: (page: {
    info: { id: string };
    messages: Array<{ info: { id: string; sessionID: string }; parts: unknown[] }>;
    nextCursor: string | null;
    omittedItemCount: number;
  }) => void;
  onError?: (message: string, failure?: SessionSnapshotFailure) => void;
};

function createPageTransport(options: CreatePageTransportOptions) {
  const chatEvents: ChatEvent[] = [];
  const serviceEvents: ServiceEvent[] = [];
  let replayCompleteCount = 0;
  const userWebConnection = createConnection();
  const fetchSnapshotPage = jest.fn(options.fetchSnapshotPage);
  const onInitialPageLoaded = jest.fn(options.onInitialPageLoaded ?? (() => undefined));
  const onError = jest.fn(options.onError ?? (() => undefined));

  const transport = createCliLiveTransport({
    kiloSessionId: KILO_SESSION_ID,
    userWebConnection,
    ...(options.fetchSnapshot ? { fetchSnapshot: options.fetchSnapshot } : {}),
    fetchSnapshotPage,
    onInitialPageLoaded,
    onError,
  })({
    onChatEvent: event => chatEvents.push(event),
    onServiceEvent: event => serviceEvents.push(event),
    onReplayComplete: () => {
      replayCompleteCount += 1;
    },
  });

  return {
    transport,
    userWebConnection,
    chatEvents,
    serviceEvents,
    fetchSnapshotPage,
    onInitialPageLoaded,
    onError,
    getReplayCompleteCount: () => replayCompleteCount,
  };
}

function makeLivePage(
  options: {
    nextCursor?: string | null;
    omittedItemCount?: number;
    id?: string;
  } = {}
): Extract<SessionSnapshotPageOutcome, { kind: 'success' }> {
  return {
    kind: 'success',
    info: { id: options.id ?? KILO_SESSION_ID },
    messages: [],
    nextCursor: options.nextCursor ?? null,
    omittedItemCount: options.omittedItemCount ?? 0,
  };
}

describe('CliLiveTransport page-seam + reconnect', () => {
  it('uses fetchSnapshotPage for the initial bounded read and reports it via onInitialPageLoaded', async () => {
    const page = makeLivePage({ nextCursor: 'cursor-A', omittedItemCount: 2 });
    const { transport, fetchSnapshotPage, onInitialPageLoaded, serviceEvents } =
      createPageTransport({
        fetchSnapshotPage: async () => page,
      });

    transport.connect();
    await Promise.resolve();
    await Promise.resolve();

    expect(fetchSnapshotPage).toHaveBeenCalledWith(KILO_SESSION_ID, {
      signal: expect.any(AbortSignal),
    });
    expect(onInitialPageLoaded).toHaveBeenCalledWith(page);
    // session.created from the page must have flowed through.
    expect(serviceEvents.filter(event => event.type === 'session.created')).toHaveLength(1);
    transport.destroy();
  });

  it('does not call onInitialPageLoaded again on a reconnect replay (cursor preserved)', async () => {
    const initial = makeLivePage({ nextCursor: 'cursor-A', omittedItemCount: 0 });
    const reconnect = makeLivePage({ nextCursor: 'cursor-B', omittedItemCount: 0 });
    const fetchSnapshotPage = jest
      .fn<Promise<SessionSnapshotPageOutcome | null>, [KiloSessionId, { cursor?: string }]>()
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(reconnect);
    const onInitialPageLoaded = jest.fn();
    const {
      transport,
      userWebConnection,
      fetchSnapshotPage: _fetch,
    } = createPageTransport({
      fetchSnapshotPage,
      onInitialPageLoaded,
    });

    transport.connect();
    await Promise.resolve();
    await Promise.resolve();
    expect(onInitialPageLoaded).toHaveBeenCalledTimes(1);
    expect(onInitialPageLoaded).toHaveBeenLastCalledWith(initial);

    // Reconnect replay: the transport re-fetches the page (so the manager's
    // already-advanced older-pages cursor is not overwritten), but it must
    // NOT fire onInitialPageLoaded again — that hook is the manager's signal
    // to advance `loadOlderGeneration`, which would reset the cursor.
    userWebConnection.emitReconnect();
    await Promise.resolve();
    await Promise.resolve();

    expect(_fetch.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(onInitialPageLoaded).toHaveBeenCalledTimes(1);
    transport.destroy();
  });

  it('seeds the cursor from a reconnect page that supersedes the in-flight initial read', async () => {
    jest.useFakeTimers();
    try {
      const reconnectPage = makeLivePage({ nextCursor: 'cursor-R', omittedItemCount: 1 });
      // This package's `lib` target predates `Promise.withResolvers`.
      let resolveInitial!: (page: SessionSnapshotPageOutcome | null) => void;
      const initialRead = new Promise<SessionSnapshotPageOutcome | null>(resolve => {
        resolveInitial = resolve;
      });
      const fetchSnapshotPage = jest
        .fn<Promise<SessionSnapshotPageOutcome | null>, [KiloSessionId, { cursor?: string }]>()
        .mockReturnValueOnce(initialRead)
        .mockResolvedValueOnce(reconnectPage);
      const onInitialPageLoaded = jest.fn();
      const { transport, userWebConnection } = createPageTransport({
        fetchSnapshotPage,
        onInitialPageLoaded,
      });

      transport.connect();
      await Promise.resolve();
      expect(onInitialPageLoaded).not.toHaveBeenCalled();

      // The shared socket reconnects while the connect() read is still in
      // flight. Its page is the first one that applies, so it must seed the
      // manager's older-pages cursor even though the connect() read started
      // first.
      userWebConnection.emitReconnect();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(onInitialPageLoaded).toHaveBeenCalledTimes(1);
      expect(onInitialPageLoaded).toHaveBeenLastCalledWith(reconnectPage);

      // The superseded connect() read lands afterwards: it must not seed a
      // second time and must not clear the recorded cursor.
      resolveInitial(makeLivePage({ nextCursor: 'cursor-S' }));
      await Promise.resolve();
      await Promise.resolve();
      expect(onInitialPageLoaded).toHaveBeenCalledTimes(1);
      expect(onInitialPageLoaded).toHaveBeenLastCalledWith(reconnectPage);
      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not call onInitialPageLoaded on the delayed resync replay', async () => {
    jest.useFakeTimers();
    try {
      const initial = makeLivePage({ nextCursor: 'cursor-A' });
      const fetchSnapshotPage = jest
        .fn<Promise<SessionSnapshotPageOutcome | null>, [KiloSessionId, { cursor?: string }]>()
        .mockResolvedValueOnce(initial)
        .mockResolvedValue(makeLivePage({ nextCursor: 'cursor-B' }));
      const onInitialPageLoaded = jest.fn();
      const { transport, userWebConnection } = createPageTransport({
        fetchSnapshotPage,
        onInitialPageLoaded,
      });

      transport.connect();
      await Promise.resolve();
      await Promise.resolve();
      expect(onInitialPageLoaded).toHaveBeenCalledTimes(1);

      userWebConnection.emitReconnect();
      jest.advanceTimersByTime(5000);
      await Promise.resolve();
      await Promise.resolve();

      // Still only the initial page fired the hook; reconnect + resync
      // replays never reset the user's older-pages cursor.
      expect(onInitialPageLoaded).toHaveBeenCalledTimes(1);
      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('surfaces retryable_failure on the initial read via onError but stays subscribed', async () => {
    jest.useFakeTimers();
    try {
      const onError = jest.fn();
      const {
        transport,
        userWebConnection,
        onInitialPageLoaded,
        serviceEvents,
        fetchSnapshotPage,
      } = createPageTransport({
        fetchSnapshotPage: async () => ({ kind: 'retryable_failure' }),
        onError,
      });

      transport.connect();
      await Promise.resolve();
      await Promise.resolve();

      // A retryable page is retried under the bounded budget; the failure is
      // reported once, when the chain is exhausted.
      expect(onError).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(
        SNAPSHOT_READ_BASE_DELAY_MS * (2 ** SNAPSHOT_READ_MAX_RETRIES - 1)
      );

      expect(fetchSnapshotPage).toHaveBeenCalledTimes(1 + SNAPSHOT_READ_MAX_RETRIES);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith('Session history temporarily unavailable', {
        kind: 'retryable_failure',
        message: 'Session history temporarily unavailable',
      });
      expect(onInitialPageLoaded).not.toHaveBeenCalled();
      // No session.created was emitted because no successful page replayed.
      expect(serviceEvents.filter(event => event.type === 'session.created')).toHaveLength(0);
      expect(userWebConnection.subscribeToCliSession).toHaveBeenCalledWith(KILO_SESSION_ID);
      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('retries a rejected page read and applies the successful retry', async () => {
    jest.useFakeTimers();
    try {
      const page = makeLivePage({ nextCursor: 'cursor-A' });
      const fetchSnapshotPage = jest
        .fn<Promise<SessionSnapshotPageOutcome | null>, [KiloSessionId, { cursor?: string }]>()
        .mockRejectedValueOnce(new Error('page read failed'))
        .mockResolvedValueOnce(page);
      const onError = jest.fn();
      const {
        transport,
        userWebConnection,
        chatEvents,
        serviceEvents,
        onInitialPageLoaded,
        getReplayCompleteCount,
      } = createPageTransport({ fetchSnapshotPage, onError });

      transport.connect();
      await Promise.resolve();
      await Promise.resolve();
      emitMessageUpdated(userWebConnection);
      await Promise.resolve();
      // Both the page and the live event behind it wait for the retry.
      expect(chatEvents).toHaveLength(0);
      expect(serviceEvents).toHaveLength(0);

      await jest.advanceTimersByTimeAsync(SNAPSHOT_READ_BASE_DELAY_MS);
      await Promise.resolve();
      await Promise.resolve();

      expect(fetchSnapshotPage).toHaveBeenCalledTimes(2);
      expect(onError).not.toHaveBeenCalled();
      expect(onInitialPageLoaded).toHaveBeenCalledTimes(1);
      expect(onInitialPageLoaded).toHaveBeenCalledWith(page);
      expect(serviceEvents.filter(event => event.type === 'session.created')).toHaveLength(1);
      expect(chatEvents).toHaveLength(1);
      expect(getReplayCompleteCount()).toBe(1);
      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('buffers a live event across the retry backoff and drains it once the chain is exhausted', async () => {
    jest.useFakeTimers();
    try {
      const fetchSnapshotPage = jest
        .fn<Promise<SessionSnapshotPageOutcome | null>, [KiloSessionId, { cursor?: string }]>()
        .mockResolvedValue({ kind: 'retryable_failure' });
      const onError = jest.fn();
      const {
        transport,
        userWebConnection,
        chatEvents,
        onInitialPageLoaded,
        getReplayCompleteCount,
      } = createPageTransport({ fetchSnapshotPage, onError });

      transport.connect();
      await Promise.resolve();
      await Promise.resolve();
      emitMessageUpdated(userWebConnection);
      await Promise.resolve();
      expect(chatEvents).toHaveLength(0);

      await jest.advanceTimersByTimeAsync(
        SNAPSHOT_READ_BASE_DELAY_MS * (2 ** SNAPSHOT_READ_MAX_RETRIES - 1)
      );
      await Promise.resolve();
      await Promise.resolve();

      expect(fetchSnapshotPage).toHaveBeenCalledTimes(1 + SNAPSHOT_READ_MAX_RETRIES);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith('Session history temporarily unavailable', {
        kind: 'retryable_failure',
        message: 'Session history temporarily unavailable',
      });
      expect(chatEvents).toHaveLength(1);
      expect(getReplayCompleteCount()).toBe(1);
      expect(onInitialPageLoaded).not.toHaveBeenCalled();
      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('cancels a pending retry when a newer replay supersedes it', async () => {
    jest.useFakeTimers();
    try {
      const fetchSnapshotPage = jest
        .fn<Promise<SessionSnapshotPageOutcome | null>, [KiloSessionId, { cursor?: string }]>()
        .mockRejectedValue(new Error('page read failed'));
      const { transport, userWebConnection } = createPageTransport({ fetchSnapshotPage });

      transport.connect();
      await Promise.resolve();
      await Promise.resolve();
      expect(fetchSnapshotPage).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(1);

      // The reconnect cancels the connect() retry and starts its own episode,
      // whose first attempt runs immediately.
      userWebConnection.emitReconnect();
      await Promise.resolve();
      await Promise.resolve();
      expect(fetchSnapshotPage).toHaveBeenCalledTimes(2);

      await jest.advanceTimersByTimeAsync(SNAPSHOT_READ_BASE_DELAY_MS);
      await Promise.resolve();
      await Promise.resolve();

      // Only the surviving episode's retry read the snapshot; the cancelled
      // one would have added a third call at the same 500 ms mark.
      expect(fetchSnapshotPage).toHaveBeenCalledTimes(3);
      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('clears a pending retry on destroy', async () => {
    jest.useFakeTimers();
    try {
      const fetchSnapshotPage = jest
        .fn<Promise<SessionSnapshotPageOutcome | null>, [KiloSessionId, { cursor?: string }]>()
        .mockRejectedValue(new Error('page read failed'));
      const { transport } = createPageTransport({ fetchSnapshotPage });

      transport.connect();
      await Promise.resolve();
      await Promise.resolve();
      expect(jest.getTimerCount()).toBe(1);

      transport.destroy();
      expect(jest.getTimerCount()).toBe(0);

      await jest.advanceTimersByTimeAsync(SNAPSHOT_READ_BASE_DELAY_MS * 10);
      expect(fetchSnapshotPage).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('surfaces too_large and invalid_data typed failures via onError', async () => {
    for (const failure of [
      { kind: 'too_large' as const, expected: 'Session history too large to load' },
      { kind: 'invalid_data' as const, expected: 'Session history is unavailable' },
    ]) {
      const onError = jest.fn();
      const { transport, onInitialPageLoaded } = createPageTransport({
        fetchSnapshotPage: async () => failure,
        onError,
      });
      transport.connect();
      await Promise.resolve();
      await Promise.resolve();
      expect(onError).toHaveBeenCalledWith(failure.expected, {
        kind: failure.kind,
        message: failure.expected,
      });
      expect(onInitialPageLoaded).not.toHaveBeenCalled();
      transport.destroy();
    }
  });

  it('treats a null page result as session not found via onError', async () => {
    const onError = jest.fn();
    const { transport, onInitialPageLoaded } = createPageTransport({
      fetchSnapshotPage: async () => null,
      onError,
    });

    transport.connect();
    await Promise.resolve();
    await Promise.resolve();

    expect(onError).toHaveBeenCalledWith('Session not found', undefined);
    expect(onInitialPageLoaded).not.toHaveBeenCalled();
    transport.destroy();
  });

  it('prefers fetchSnapshotPage over legacy fetchSnapshot when both are provided', async () => {
    const page = makeLivePage({ nextCursor: 'cursor-A' });
    const fetchSnapshot = jest.fn(() =>
      Promise.reject(new Error('legacy fetchSnapshot must not be called'))
    );
    const { transport, fetchSnapshotPage, onInitialPageLoaded } = createPageTransport({
      fetchSnapshotPage: async () => page,
      fetchSnapshot,
    });

    transport.connect();
    await Promise.resolve();
    await Promise.resolve();

    expect(fetchSnapshotPage).toHaveBeenCalledTimes(1);
    expect(fetchSnapshot).not.toHaveBeenCalled();
    expect(onInitialPageLoaded).toHaveBeenCalledWith(page);
    transport.destroy();
  });

  it.each(['live first', 'page first', 'reconnect'] as const)(
    'keeps live child events authoritative during history recovery: %s',
    async order => {
      jest.useFakeTimers();
      try {
        const child = kiloId(`ses_${'2'.repeat(26)}`);
        const childFrame = { sessionId: child, parentSessionId: KILO_SESSION_ID };
        const row = (id: string) => ({
          info: stubUserMessage({ id, sessionID: child }),
          parts: [stubTextPart({ id: `part-${id}`, messageID: id, sessionID: child, text: 'A' })],
        });
        const visible = row('visible');
        const removedPart = stubTextPart({
          id: 'part-removed',
          messageID: visible.info.id,
          sessionID: child,
        });
        visible.parts.push(removedPart);
        const removed = row('removed');
        const newMessage = row('new');
        const history = { ...makeLivePage({ id: child }), messages: [visible, removed] };
        const childRead = deferred<SessionSnapshotPageOutcome>();
        const reconnectRead = deferred<SessionSnapshotPageOutcome>();
        const fetchPage = jest
          .fn<Promise<SessionSnapshotPageOutcome | null>, [KiloSessionId, { cursor?: string }]>()
          .mockResolvedValueOnce(makeLivePage())
          .mockReturnValueOnce(childRead.promise);
        if (order === 'reconnect') {
          fetchPage.mockReturnValueOnce(reconnectRead.promise).mockResolvedValueOnce(history);
        }
        const { transport, userWebConnection, chatEvents } = createPageTransport({
          fetchSnapshotPage: fetchPage,
        });
        transport.connect();
        await Promise.resolve();
        userWebConnection.emitCli({
          ...childFrame,
          event: 'message.updated',
          data: { info: removed.info },
        });
        userWebConnection.emitCli({
          ...childFrame,
          event: 'message.updated',
          data: { info: visible.info },
        });
        userWebConnection.emitCli({
          ...childFrame,
          event: 'session.transcript.invalidate',
          data: null,
        });
        await jest.advanceTimersByTimeAsync(5000);
        expect(fetchPage.mock.calls.map(([id]) => id)).toEqual([KILO_SESSION_ID, child]);
        emitMessageUpdated(userWebConnection);
        expect(chatEvents.at(-1)?.type).toBe('message.updated');

        if (order === 'page first') {
          childRead.resolve(history);
          await jest.advanceTimersByTimeAsync(0);
        } else if (order === 'reconnect') {
          userWebConnection.emitReconnect();
        }
        const emit = (event: string, data: unknown) =>
          userWebConnection.emitCli({ ...childFrame, event, data });
        emit('message.removed', { sessionID: child, messageID: removed.info.id });
        expect(chatEvents.at(-1)).toMatchObject({
          type: 'message.removed',
          messageId: removed.info.id,
        });
        emit('message.part.removed', {
          sessionID: child,
          messageID: visible.info.id,
          partID: removedPart.id,
        });
        expect(chatEvents.at(-1)).toMatchObject({
          type: 'message.part.removed',
          partId: removedPart.id,
        });
        emit('message.updated', { info: newMessage.info });
        expect(chatEvents.at(-1)).toMatchObject({
          type: 'message.updated',
          info: { id: newMessage.info.id },
        });
        emit('message.part.updated', { part: { ...visible.parts[0], text: 'AB' } });
        expect(chatEvents.at(-1)).toMatchObject({
          type: 'message.part.updated',
          part: { text: 'AB' },
        });

        const beforeReplay = chatEvents.length;
        if (order === 'reconnect') {
          reconnectRead.resolve(makeLivePage());
          await jest.advanceTimersByTimeAsync(5000);
          expect(fetchPage.mock.calls.map(([id]) => id)).toEqual([
            KILO_SESSION_ID,
            child,
            KILO_SESSION_ID,
            child,
          ]);
        } else {
          childRead.resolve(history);
          await jest.advanceTimersByTimeAsync(0);
        }
        expect(chatEvents.slice(beforeReplay)).toEqual(
          order === 'page first'
            ? []
            : [expect.objectContaining({ type: 'message.updated', info: visible.info })]
        );
        transport.destroy();
      } finally {
        jest.useRealTimers();
      }
    }
  );

  it.each([
    ['existing baseline', true, true, 'AB', false],
    ['absent baseline with stored part', false, true, 'A', false],
    ['absent baseline without stored part', false, false, 'B', false],
    [
      'overflow without stored part',
      false,
      false,
      `${'x'.repeat(CLI_SNAPSHOT_BUFFER_MAX_EVENTS)}BC`,
      true,
    ],
    [
      'overflow with stale stored part',
      false,
      true,
      `${'x'.repeat(CLI_SNAPSHOT_BUFFER_MAX_EVENTS)}BC`,
      true,
    ],
  ] as const)(
    'recovers child deltas with %s',
    async (_scenario, hasBaseline, pageHasPart, expected, overflow) => {
      jest.useFakeTimers();
      try {
        const child = kiloId(`ses_${'2'.repeat(26)}`);
        const childFrame = { sessionId: child, parentSessionId: KILO_SESSION_ID };
        const info = stubUserMessage({ id: 'message', sessionID: child });
        const part = stubTextPart({ id: 'part', messageID: info.id, sessionID: child, text: 'A' });
        const storage = createMemoryStorage();
        const processor = createChatProcessor(storage);
        processor.process({ type: 'message.updated', info });
        if (hasBaseline) processor.process({ type: 'message.part.updated', part });
        const held = deferred<SessionSnapshotPageOutcome>();
        const userWebConnection = createConnection();
        const transport = createCliLiveTransport({
          kiloSessionId: KILO_SESSION_ID,
          userWebConnection,
          hasPartBaseline: (messageId, partId) => storage.getPart(messageId, partId) !== undefined,
          fetchSnapshotPage: async id => (id === child ? held.promise : makeLivePage()),
        })({ onChatEvent: event => processor.process(event), onServiceEvent: jest.fn() });
        transport.connect();
        await Promise.resolve();
        userWebConnection.emitCli({
          ...childFrame,
          event: 'session.transcript.invalidate',
          data: null,
        });
        await jest.advanceTimersByTimeAsync(5000);
        const emitDelta = (delta: string) =>
          userWebConnection.emitCli({
            ...childFrame,
            event: 'message.part.delta',
            data: { sessionID: child, messageID: info.id, partID: part.id, field: 'text', delta },
          });
        if (overflow) {
          for (let i = 0; i < CLI_SNAPSHOT_BUFFER_MAX_EVENTS; i++) emitDelta('x');
          expect(storage.getPart(info.id, part.id)).toBeUndefined();
        }
        emitDelta('B');
        if (overflow) {
          expect(storage.getPart(info.id, part.id)).toMatchObject({
            text: `${'x'.repeat(CLI_SNAPSHOT_BUFFER_MAX_EVENTS)}B`,
          });
          emitDelta('C');
        }
        if (hasBaseline) expect(storage.getPart(info.id, part.id)).toMatchObject({ text: 'AB' });
        else if (overflow)
          expect(storage.getPart(info.id, part.id)).toMatchObject({ text: expected });
        else expect(storage.getPart(info.id, part.id)).toBeUndefined();
        held.resolve({
          ...makeLivePage({ id: child }),
          messages: [{ info, parts: pageHasPart ? [part] : [] }],
        });
        await jest.advanceTimersByTimeAsync(0);
        expect(storage.getPart(info.id, part.id)).toMatchObject({ text: expected });
        transport.destroy();
      } finally {
        jest.useRealTimers();
      }
    }
  );

  it('coalesces a child snapshot replay with its deferred deltas in one batch', async () => {
    jest.useFakeTimers();
    try {
      const child = kiloId(`ses_${'2'.repeat(26)}`);
      const childFrame = { sessionId: child, parentSessionId: KILO_SESSION_ID };
      const info = stubUserMessage({ id: 'message', sessionID: child });
      const part = stubTextPart({ id: 'part', messageID: info.id, sessionID: child, text: 'A' });
      const held = deferred<SessionSnapshotPageOutcome>();
      const userWebConnection = createConnection();
      let batchDepth = 0;
      let batchCalls = 0;
      const events: Array<{ type: string; depth: number }> = [];
      const transport = createCliLiveTransport({
        kiloSessionId: KILO_SESSION_ID,
        userWebConnection,
        hasPartBaseline: () => false,
        fetchSnapshotPage: async id => (id === child ? held.promise : makeLivePage()),
      })({
        batch<T>(fn: () => T): T {
          batchCalls += 1;
          batchDepth += 1;
          try {
            return fn();
          } finally {
            batchDepth -= 1;
          }
        },
        onChatEvent: event => events.push({ type: event.type, depth: batchDepth }),
        onServiceEvent: jest.fn(),
      });
      transport.connect();
      await jest.advanceTimersByTimeAsync(0);
      events.length = 0;
      batchCalls = 0;

      userWebConnection.emitCli({
        ...childFrame,
        event: 'session.transcript.invalidate',
        data: null,
      });
      await jest.advanceTimersByTimeAsync(5000);
      userWebConnection.emitCli({
        ...childFrame,
        event: 'message.part.delta',
        data: { sessionID: child, messageID: info.id, partID: part.id, field: 'text', delta: 'B' },
      });
      held.resolve({
        ...makeLivePage({ id: child }),
        messages: [{ info, parts: [] }],
      });
      await jest.advanceTimersByTimeAsync(0);

      expect(batchCalls).toBe(1);
      expect(events).toEqual([
        { type: 'message.updated', depth: 1 },
        { type: 'message.part.delta', depth: 1 },
      ]);
      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('waits for the latest invalidation and never supersedes a slow snapshot refresh', async () => {
    jest.useFakeTimers();
    try {
      const initial = makeLivePage();
      const part = stubTextPart({
        id: 'part-omitted',
        sessionID: KILO_SESSION_ID,
        messageID: 'msg-omitted',
        text: 'recovered from history',
      });
      const refreshed = {
        ...initial,
        messages: [
          {
            info: stubUserMessage({ id: part.messageID, sessionID: KILO_SESSION_ID }),
            parts: [part],
          },
        ],
      };
      const slowRead = deferred<SessionSnapshotPageOutcome>();
      const { transport, userWebConnection, chatEvents, fetchSnapshotPage } = createPageTransport({
        fetchSnapshotPage: jest
          .fn<Promise<SessionSnapshotPageOutcome | null>, [KiloSessionId, { cursor?: string }]>()
          .mockResolvedValueOnce(initial)
          .mockReturnValueOnce(slowRead.promise)
          .mockResolvedValue(refreshed),
      });
      transport.connect();
      await Promise.resolve();
      const invalidate = () =>
        userWebConnection.emitCli({
          sessionId: KILO_SESSION_ID,
          event: 'session.transcript.invalidate',
          data: null,
        });
      invalidate();
      await jest.advanceTimersByTimeAsync(4000);
      invalidate();
      await jest.advanceTimersByTimeAsync(4999);
      expect(fetchSnapshotPage).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(fetchSnapshotPage).toHaveBeenCalledTimes(2);
      const slowSignal = fetchSnapshotPage.mock.calls[1]?.[1].signal;
      invalidate();
      await jest.advanceTimersByTimeAsync(5000);
      expect(fetchSnapshotPage).toHaveBeenCalledTimes(2);
      expect(slowSignal?.aborted).toBe(false);
      slowRead.resolve(initial);
      await jest.advanceTimersByTimeAsync(1);
      expect(fetchSnapshotPage).toHaveBeenCalledTimes(3);
      expect(chatEvents).toContainEqual(
        expect.objectContaining({
          type: 'message.part.updated',
          part: expect.objectContaining({ id: part.id }),
        })
      );
      emitMessageUpdated(userWebConnection);
      expect(chatEvents.at(-1)?.type).toBe('message.updated');
      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('drains buffered live events only after a successful reconnect page', async () => {
    let resolveReconnectPage: ((page: SessionSnapshotPageOutcome | null) => void) | undefined;
    const initial = makeLivePage({ nextCursor: 'cursor-A' });
    const fetchSnapshotPage = jest
      .fn<Promise<SessionSnapshotPageOutcome | null>, [KiloSessionId, { cursor?: string }]>()
      .mockResolvedValueOnce(initial)
      .mockReturnValueOnce(
        new Promise<SessionSnapshotPageOutcome | null>(resolve => {
          resolveReconnectPage = resolve;
        })
      );
    const { transport, userWebConnection, chatEvents } = createPageTransport({
      fetchSnapshotPage,
    });

    transport.connect();
    await Promise.resolve();
    await Promise.resolve();
    // After the initial bounded read, the buffer is drained; emitting now
    // passes the event straight through.
    emitMessageUpdated(userWebConnection);
    await Promise.resolve();
    expect(chatEvents).toHaveLength(1);

    // Trigger a reconnect, then emit a new live event while the page is
    // still in flight. It must be buffered, not emitted ahead of the page.
    userWebConnection.emitReconnect();
    await Promise.resolve();
    await Promise.resolve();
    expect(chatEvents).toHaveLength(1);

    emitMessageUpdated(userWebConnection);
    await Promise.resolve();
    expect(chatEvents).toHaveLength(1);

    // Resolving the reconnect page must drain the buffered event AFTER the
    // page replay so we never show a newer message over an older snapshot.
    resolveReconnectPage?.(makeLivePage({ nextCursor: 'cursor-B' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(chatEvents).toHaveLength(2);
    transport.destroy();
  });

  it('swallows a rejected reconnect page without leaving events stranded', async () => {
    jest.useFakeTimers();
    try {
      const initial = makeLivePage({ nextCursor: 'cursor-A' });
      const fetchSnapshotPage = jest
        .fn<Promise<SessionSnapshotPageOutcome | null>, [KiloSessionId, { cursor?: string }]>()
        .mockResolvedValueOnce(initial)
        .mockRejectedValue(new Error('reconnect refetch failed'));
      const onError = jest.fn();
      const { transport, userWebConnection, chatEvents, getReplayCompleteCount } =
        createPageTransport({
          fetchSnapshotPage,
          onError,
        });

      transport.connect();
      await Promise.resolve();
      await Promise.resolve();

      // The initial page applied, so this live event passes straight through.
      emitMessageUpdated(userWebConnection);
      expect(chatEvents).toHaveLength(1);

      userWebConnection.emitReconnect();
      await Promise.resolve();
      await Promise.resolve();
      emitMessageUpdated(userWebConnection);
      await Promise.resolve();
      // The event emitted during the reconnect is buffered behind the retry
      // chain, not delivered ahead of the page it waits for.
      expect(chatEvents).toHaveLength(1);

      await jest.advanceTimersByTimeAsync(
        SNAPSHOT_READ_BASE_DELAY_MS * (2 ** SNAPSHOT_READ_MAX_RETRIES - 1)
      );

      // Initial reconnect errors must not surface to the manager — the live
      // stream carries on. The buffered event must still be drained, once.
      expect(onError).not.toHaveBeenCalled();
      expect(fetchSnapshotPage).toHaveBeenCalledTimes(2 + SNAPSHOT_READ_MAX_RETRIES);
      expect(chatEvents).toHaveLength(2);
      expect(
        chatEvents.filter(event => event.type === 'message.updated' && event.info.id === 'msg-live')
      ).toHaveLength(2);
      expect(getReplayCompleteCount()).toBeGreaterThanOrEqual(2);
      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('releases the buffer at the replay deadline when a page read stalls', async () => {
    jest.useFakeTimers();
    try {
      // This package's `lib` target predates `Promise.withResolvers`.
      let resolvePage!: (page: SessionSnapshotPageOutcome | null) => void;
      let readOptions: { cursor?: string; signal?: AbortSignal } | undefined;
      const {
        transport,
        userWebConnection,
        chatEvents,
        onError,
        onInitialPageLoaded,
        getReplayCompleteCount,
      } = createPageTransport({
        fetchSnapshotPage: (_kiloSessionId, options) => {
          readOptions = options;
          return new Promise<SessionSnapshotPageOutcome | null>(resolve => {
            resolvePage = resolve;
          });
        },
      });

      transport.connect();
      await Promise.resolve();

      // The live event waits behind the stalled read; it must not be held for
      // the whole attach.
      emitMessageUpdated(userWebConnection);
      expect(chatEvents).toHaveLength(0);
      expect(getReplayCompleteCount()).toBe(0);

      jest.advanceTimersByTime(CLI_SNAPSHOT_REPLAY_DEADLINE_MS);
      await Promise.resolve();

      expect(readOptions?.signal?.aborted).toBe(true);
      expect(chatEvents).toHaveLength(1);
      expect(getReplayCompleteCount()).toBe(1);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith('Session history temporarily unavailable', {
        kind: 'retryable_failure',
        message: 'Session history temporarily unavailable',
      });
      expect(onInitialPageLoaded).not.toHaveBeenCalled();

      // A page that lands after the deadline is dropped rather than replayed
      // over the event already delivered.
      resolvePage(makeLivePage());
      await Promise.resolve();
      await Promise.resolve();
      expect(chatEvents).toHaveLength(1);
      expect(onInitialPageLoaded).not.toHaveBeenCalled();
      expect(getReplayCompleteCount()).toBe(1);
      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('settles the read when the buffer reaches the cap and delivers every event in order once', async () => {
    const { transport, userWebConnection, chatEvents, onError, getReplayCompleteCount } =
      createPageTransport({
        fetchSnapshotPage: () => new Promise<SessionSnapshotPageOutcome | null>(() => undefined),
      });

    transport.connect();
    await Promise.resolve();

    for (let index = 0; index < CLI_SNAPSHOT_BUFFER_MAX_EVENTS; index += 1) {
      userWebConnection.emitCli({
        sessionId: KILO_SESSION_ID,
        event: 'message.updated',
        data: {
          info: {
            id: `msg-${index}`,
            sessionID: KILO_SESSION_ID,
            role: 'assistant',
            time: { created: 1 },
          },
        },
      });
    }

    const deliveredIds = chatEvents.map(event =>
      event.type === 'message.updated' ? event.info.id : event.type
    );
    expect(deliveredIds).toEqual(
      Array.from({ length: CLI_SNAPSHOT_BUFFER_MAX_EVENTS }, (_, index) => `msg-${index}`)
    );
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith('Session history temporarily unavailable', {
      kind: 'retryable_failure',
      message: 'Session history temporarily unavailable',
    });
    expect(getReplayCompleteCount()).toBe(1);
    transport.destroy();
  });

  it('applies the buffer cap across reads superseded by reconnects', async () => {
    const { transport, userWebConnection, chatEvents } = createPageTransport({
      fetchSnapshotPage: () => new Promise<SessionSnapshotPageOutcome | null>(() => undefined),
    });
    transport.connect();
    await Promise.resolve();

    for (let index = 0; index < CLI_SNAPSHOT_BUFFER_MAX_EVENTS; index += 1) {
      if (index % 300 === 299) userWebConnection.emitReconnect();
      userWebConnection.emitCli({
        sessionId: KILO_SESSION_ID,
        event: 'message.updated',
        data: {
          info: {
            id: `msg-${index}`,
            sessionID: KILO_SESSION_ID,
            role: 'assistant',
            time: { created: 1 },
          },
        },
      });
    }

    expect(
      chatEvents.map(event => (event.type === 'message.updated' ? event.info.id : event.type))
    ).toEqual(Array.from({ length: CLI_SNAPSHOT_BUFFER_MAX_EVENTS }, (_, index) => `msg-${index}`));
    transport.destroy();
  });

  it('releases the buffer when it reaches the cap during a retry backoff', async () => {
    jest.useFakeTimers();
    try {
      const fetchSnapshotPage = jest
        .fn<Promise<SessionSnapshotPageOutcome | null>, [KiloSessionId, { cursor?: string }]>()
        .mockRejectedValue(new Error('page read failed'));
      const { transport, userWebConnection, chatEvents, onError, getReplayCompleteCount } =
        createPageTransport({ fetchSnapshotPage });

      transport.connect();
      await Promise.resolve();
      await Promise.resolve();
      // The first attempt was rejected, so the episode is in its backoff with
      // no read in flight.
      expect(fetchSnapshotPage).toHaveBeenCalledTimes(1);

      for (let index = 0; index < CLI_SNAPSHOT_BUFFER_MAX_EVENTS; index += 1) {
        userWebConnection.emitCli({
          sessionId: KILO_SESSION_ID,
          event: 'message.updated',
          data: {
            info: {
              id: `msg-${index}`,
              sessionID: KILO_SESSION_ID,
              role: 'assistant',
              time: { created: 1 },
            },
          },
        });
      }

      // The cap releases the episode instead of delivering a newer event ahead
      // of the buffered ones.
      const deliveredIds = chatEvents.map(event =>
        event.type === 'message.updated' ? event.info.id : event.type
      );
      expect(deliveredIds).toEqual(
        Array.from({ length: CLI_SNAPSHOT_BUFFER_MAX_EVENTS }, (_, index) => `msg-${index}`)
      );
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith('Session history temporarily unavailable', {
        kind: 'retryable_failure',
        message: 'Session history temporarily unavailable',
      });
      expect(getReplayCompleteCount()).toBe(1);

      // The pending backoff was cancelled by the release.
      await jest.advanceTimersByTimeAsync(SNAPSHOT_READ_BASE_DELAY_MS * 10);
      expect(fetchSnapshotPage).toHaveBeenCalledTimes(1);
      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('aborts the pending read on destroy and drops the buffered event', async () => {
    jest.useFakeTimers();
    try {
      let readOptions: { cursor?: string; signal?: AbortSignal } | undefined;
      const { transport, userWebConnection, chatEvents, getReplayCompleteCount } =
        createPageTransport({
          fetchSnapshotPage: (_kiloSessionId, options) => {
            readOptions = options;
            return new Promise<SessionSnapshotPageOutcome | null>(() => undefined);
          },
        });

      transport.connect();
      await Promise.resolve();
      expect(readOptions?.signal?.aborted).toBe(false);

      emitMessageUpdated(userWebConnection);
      expect(chatEvents).toHaveLength(0);

      transport.destroy();

      expect(readOptions?.signal?.aborted).toBe(true);
      expect(jest.getTimerCount()).toBe(0);
      await Promise.resolve();
      expect(chatEvents).toHaveLength(0);
      expect(getReplayCompleteCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('CliLiveTransport remote attachment capabilities', () => {
  it('publishes heartbeat attachments: true via onCliCapabilitiesReported', async () => {
    const connection = createConnection();
    jest
      .mocked(connection.sendCommand)
      .mockImplementation((_sessionId, command) =>
        Promise.resolve(command === 'list_models' ? WIRE_CATALOG : { ok: true })
      );
    const capabilities: ({ attachments?: boolean } | undefined)[] = [];
    const { transport, userWebConnection } = createTransportWithSinks({
      connection,
      onCliCapabilitiesReported: capability => capabilities.push(capability),
    });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();

    emitHeartbeat(userWebConnection, [
      {
        id: KILO_SESSION_ID,
        status: 'active',
        title: 'Tracked',
        capabilities: { attachments: true },
      },
    ]);

    expect(capabilities.at(-1)).toEqual({ attachments: true });

    emitHeartbeat(userWebConnection, [
      {
        id: KILO_SESSION_ID,
        status: 'active',
        title: 'Tracked',
        capabilities: { attachments: false },
      },
    ]);

    expect(capabilities.at(-1)).toEqual({ attachments: false });
    transport.destroy();
  });

  it('publishes sessions.list capability changes via onCliCapabilitiesReported', async () => {
    const connection = createConnection();
    jest
      .mocked(connection.sendCommand)
      .mockImplementation((_sessionId, command) =>
        Promise.resolve(command === 'list_models' ? WIRE_CATALOG : { ok: true })
      );
    const capabilities: ({ attachments?: boolean } | undefined)[] = [];
    const { transport, userWebConnection } = createTransportWithSinks({
      connection,
      onCliCapabilitiesReported: capability => capabilities.push(capability),
    });

    transport.connect();
    userWebConnection.emitSystem({
      event: 'sessions.list',
      data: {
        sessions: [
          {
            id: KILO_SESSION_ID,
            status: 'active',
            title: 'Tracked',
            connectionId: 'owner',
            capabilities: { attachments: true },
          },
        ],
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(capabilities.at(-1)).toEqual({ attachments: true });

    userWebConnection.emitSystem({
      event: 'sessions.list',
      data: {
        sessions: [
          {
            id: KILO_SESSION_ID,
            status: 'active',
            title: 'Tracked',
            connectionId: 'owner',
            capabilities: { attachments: false },
          },
        ],
      },
    });

    expect(capabilities.at(-1)).toEqual({ attachments: false });
    transport.destroy();
  });

  it('publishes undefined on reconnect then re-advertises via heartbeat', async () => {
    const connection = createConnection();
    jest
      .mocked(connection.sendCommand)
      .mockImplementation((_sessionId, command) =>
        Promise.resolve(command === 'list_models' ? WIRE_CATALOG : { ok: true })
      );
    const capabilities: ({ attachments?: boolean } | undefined)[] = [];
    const { transport, userWebConnection } = createTransportWithSinks({
      connection,
      onCliCapabilitiesReported: capability => capabilities.push(capability),
    });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();

    emitHeartbeat(userWebConnection, [
      {
        id: KILO_SESSION_ID,
        status: 'active',
        title: 'Tracked',
        capabilities: { attachments: true },
      },
    ]);
    expect(capabilities.at(-1)).toEqual({ attachments: true });

    userWebConnection.emitReconnect();
    await Promise.resolve();
    await Promise.resolve();

    // The gate must close immediately on reconnect, before the next
    // heartbeat/sessions.list has a chance to re-advertise.
    expect(capabilities.at(-1)).toBeUndefined();

    emitHeartbeat(userWebConnection, [
      {
        id: KILO_SESSION_ID,
        status: 'active',
        title: 'Tracked',
        capabilities: { attachments: true },
      },
    ]);
    expect(capabilities.at(-1)).toEqual({ attachments: true });

    transport.destroy();
  });
});

describe('CliLiveTransport send_message parts', () => {
  it('appends file parts after the text part in send_message', async () => {
    const connection = createConnection();
    jest
      .mocked(connection.sendCommand)
      .mockImplementation((_sessionId, command) =>
        Promise.resolve(command === 'list_models' ? WIRE_CATALOG : { ok: true })
      );
    const { userWebConnection, transport } = createTransportWithSinks({ connection });

    transport.connect();
    emitOwner(connection);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    jest.mocked(userWebConnection.sendCommand).mockClear();

    const attachmentParts: RemoteAttachmentPart[] = [
      {
        type: 'file',
        mime: 'text/plain',
        filename: 'msg-uuid.txt',
        url: 'https://r2.example.com/msg-uuid.txt',
      },
      {
        type: 'file',
        mime: 'image/png',
        filename: 'msg-uuid.png',
        url: 'https://r2.example.com/msg-uuid.png',
      },
    ];

    await transport.send?.({
      payload: { type: 'prompt', prompt: 'look at these files' },
      attachmentParts,
    });

    expect(userWebConnection.sendCommand).toHaveBeenCalledWith(
      KILO_SESSION_ID,
      'send_message',
      {
        sessionID: KILO_SESSION_ID,
        parts: [
          { type: 'text', text: 'look at these files' },
          {
            type: 'file',
            mime: 'text/plain',
            filename: 'msg-uuid.txt',
            url: 'https://r2.example.com/msg-uuid.txt',
          },
          {
            type: 'file',
            mime: 'image/png',
            filename: 'msg-uuid.png',
            url: 'https://r2.example.com/msg-uuid.png',
          },
        ],
      },
      'owner'
    );
    transport.destroy();
  });
});
