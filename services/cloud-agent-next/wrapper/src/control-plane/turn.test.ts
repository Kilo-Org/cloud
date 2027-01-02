import { describe, expect, it, mock } from 'bun:test';
import {
  CONTROL_PLANE_REVIEW_PUBLICATION_RESULT_EVENT,
  type ControlPlanePromptPayload,
  type ControlPlaneRouteSpec,
  type ControlPlaneWrapperFrame,
} from '../../../src/shared/control-plane-protocol.js';
import { CONTROL_PLANE_TIMERS } from '../../../src/shared/control-plane-timers.js';
import { DrainSessionError, type WrapperKiloClient } from '../kilo-api.js';
import { DEFAULT_CONDENSE_TIMEOUT_MS } from '../condense-on-complete.js';
import type { Harness, ModelCatalogCheck } from './harness.js';
import { createKiloHarness } from './kilo-harness.js';
import { createKilo2Harness } from './kilo2-harness.js';
import { createKilo2Lifecycle } from './kilo2-lifecycle.js';
import { kilo2MessageSchema } from './kilo2-api.js';
import { kilo2MessageActivity } from './kilo2-message-activity.js';
import { nativeTurnError } from './kilo2-native-error.js';
import { createKilo2EventFeed } from './kilo2-event-feed.js';
import type { ControlDiagnosticFields } from '../../../src/shared/control-diagnostics.js';
import type { KiloFeedEvent } from './kilo-event-feed.js';
import { runtimeKey } from './prepare.js';
import { runDirectoryRewrite } from '../control/worktree-operations.js';
import {
  createTurnManager,
  MAX_TURN_ATTACHMENTS,
  MAX_TURN_PROMPTS,
  MEMORY_HOLD_WARNING,
  type TurnKiloRuntime,
  type TurnManagerDeps,
  type TurnScheduler,
} from './turn.js';

const DIRECTORY = '/workspace/session';
const KILO_SESSION = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
const SESSION_ID = 'workspace_test';
const runningState = {
  sessionId: KILO_SESSION,
  directory: DIRECTORY,
  nativeRuntimeId: 'rt',
  execution: 1,
  startedAt: 0,
  progressed: true,
  activity: 'running' as const,
};

const SESSION_TIMERS = {
  heartbeatIntervalMs: 1000,
  heartbeatAckTimeoutMs: 3000,
  heartbeatNegotiationMs: 100,
  cloneMs: 1000,
  restoreMs: 1000,
  captureMs: 1000,
  kiloRuntimeStartMs: 1000,
  kiloSessionMs: 1000,
  sseSilenceMs: 1000,
  healthRequestMs: 1000,
  sseReconnectLimit: 6,
  sseReconnectWindowMs: 1000,
  kiloRestartLimit: 3,
  kiloRestartWindowMs: 1000,
  noProgressMs: 20 * 60_000,
  turnHardCapMs: CONTROL_PLANE_TIMERS.wrapper.turnHardCapMs,
  reconnectBackoffMinMs: 10,
  reconnectBackoffMaxMs: 100,
};

type PromptCall = {
  sessionId: string;
  agent?: string;
  messageId: string;
  prompt?: string;
  parts?: unknown[];
  model?: { providerID?: string; modelID: string };
  signal?: AbortSignal;
};
type SummaryCall = {
  sessionId: string;
  messageId?: string;
  model: { modelID: string };
  auto?: boolean;
};
type CommandCall = { sessionId: string; command: string; messageId?: string; args?: string };
type QuestionCall = { questionId: string; answers: string[][]; directory?: string };
type RejectCall = { questionId: string; directory?: string };
type PermissionCall = {
  permissionId: string;
  response: string;
  message?: string;
  directory?: string;
  interactive?: boolean;
};
type DrainCall = {
  sessionId: string;
  directory?: string;
  token?: string;
  signal?: AbortSignal;
};

type FakeClient = ReturnType<typeof createFakeClient>;

function createFakeClient(
  onDispatch: (id: string) => void = () => undefined,
  onDrain: (opts: DrainCall) => void = () => undefined,
  nativeDrain = true,
  catalogCheck?: Harness['checkModelCatalog']
) {
  const prompts: PromptCall[] = [];
  const summaries: SummaryCall[] = [];
  const commands: CommandCall[] = [];
  const aborts: string[] = [];
  const questionAnswers: QuestionCall[] = [];
  const questionRejections: RejectCall[] = [];
  const permissionAnswers: PermissionCall[] = [];
  const drains: DrainCall[] = [];
  let promptImpl: (opts: PromptCall) => Promise<void> = async () => undefined;
  let commandImpl: (opts: CommandCall) => Promise<unknown> = async () => ({});
  let summaryImpl: (opts: SummaryCall) => Promise<boolean> = async () => true;
  let probeImpl: WrapperKiloClient['probeMessagePart'];
  let permissionImpl: () => Promise<boolean> = async () => true;
  let rejectQuestionImpl: () => Promise<boolean> = async () => true;
  let abortImpl: () => Promise<boolean> = async () => true;
  let automaticDrainMarker = true;
  let drainImpl: (opts: DrainCall) => Promise<boolean> = async () => true;
  const client = {
    sendPromptAsync: async (opts: PromptCall) => {
      prompts.push(opts);
      onDispatch(opts.sessionId);
      await promptImpl(opts);
    },
    summarizeSession: async (opts: SummaryCall) => {
      summaries.push(opts);
      onDispatch(opts.sessionId);
      return summaryImpl(opts);
    },
    sendCommand: async (opts: CommandCall) => {
      commands.push(opts);
      onDispatch(opts.sessionId);
      return commandImpl(opts);
    },
    abortSession: async (opts: { sessionId: string }) => {
      aborts.push(opts.sessionId);
      return abortImpl();
    },
    drainSession: async (opts: DrainCall) => {
      drains.push(opts);
      const result = await drainImpl(opts);
      if (result && automaticDrainMarker) onDrain(opts);
      return result;
    },
    answerQuestion: async (questionId: string, answers: string[][], directory?: string) => {
      questionAnswers.push({ questionId, answers, directory });
      return true;
    },
    rejectQuestion: async (questionId: string, directory?: string) => {
      questionRejections.push({ questionId, directory });
      return rejectQuestionImpl();
    },
    answerPermission: async (
      permissionId: string,
      response: string,
      message?: string,
      interactive?: boolean,
      directory?: string
    ) => {
      permissionAnswers.push({
        permissionId,
        response,
        message,
        directory,
        ...(interactive !== undefined ? { interactive } : {}),
      });
      return permissionImpl();
    },
    listCommands: async () => ({
      commands: [{ name: 'compact', description: 'Compact the conversation' }],
      dropped: 0,
      overLimit: false,
    }),
    probeMessagePart: (...args: Parameters<NonNullable<WrapperKiloClient['probeMessagePart']>>) =>
      probeImpl?.(...args) ?? Promise.resolve(null),
  } as unknown as WrapperKiloClient;
  return {
    client: {
      ...createKiloHarness({
        client,
        server: { url: 'http://127.0.0.1:1' },
        directory: DIRECTORY,
      }),
      // The native v2 capability is explicit; the real v1 adapter never exposes it.
      ...(nativeDrain ? { drainSession: client.drainSession } : {}),
      ...(catalogCheck === undefined ? {} : { checkModelCatalog: catalogCheck }),
    },
    prompts,
    summaries,
    commands,
    aborts,
    questionAnswers,
    questionRejections,
    permissionAnswers,
    drains,
    setPermissionImpl: (impl: () => Promise<boolean>) => {
      permissionImpl = impl;
    },
    setRejectQuestionImpl: (impl: () => Promise<boolean>) => {
      rejectQuestionImpl = impl;
    },
    setAbortImpl: (impl: () => Promise<boolean>) => {
      abortImpl = impl;
    },
    setAutomaticDrainMarker: (enabled: boolean) => {
      automaticDrainMarker = enabled;
    },
    setDrainImpl: (impl: (opts: DrainCall) => Promise<boolean>) => {
      drainImpl = impl;
    },
    setPromptImpl: (impl: (opts: PromptCall) => Promise<void>) => {
      promptImpl = impl;
    },
    setCommandImpl: (impl: (opts: CommandCall) => Promise<unknown>) => {
      commandImpl = impl;
    },
    setSummaryImpl: (impl: (opts: SummaryCall) => Promise<boolean>) => {
      summaryImpl = impl;
    },
    setProbeImpl: (impl: NonNullable<WrapperKiloClient['probeMessagePart']>) => {
      probeImpl = impl;
    },
  };
}

function routeSpec(overrides: Partial<ControlPlaneRouteSpec> = {}): ControlPlaneRouteSpec {
  return {
    sessionId: SESSION_ID,
    kiloSessionId: KILO_SESSION,
    directory: DIRECTORY,
    attemptId: 'attempt-1',
    ...overrides,
  };
}

type FinalizationExtra = {
  finalization?: { autoCommit?: boolean; condenseOnComplete?: boolean };
};

function promptPayload(
  messageId: string,
  extra: FinalizationExtra = {}
): ControlPlanePromptPayload {
  return {
    messageId,
    turn: { type: 'prompt', prompt: 'hello' },
    agent: { mode: 'code', model: 'test/model' },
    ...extra,
  };
}

function commandPayload(
  messageId: string,
  command: string,
  extra: FinalizationExtra = {}
): ControlPlanePromptPayload {
  return {
    messageId,
    turn: { type: 'command', command, arguments: '' },
    agent: { mode: 'code', model: 'test/model' },
    ...extra,
  };
}

function kiloEvent(
  type: string,
  properties: Record<string, unknown>,
  runtimeKey?: string
): KiloFeedEvent {
  return {
    type,
    properties,
    nativeRuntimeId: 'rt',
    ...(runtimeKey === undefined ? {} : { runtimeKey }),
  };
}

function completedKiloTurn(): KiloFeedEvent {
  return kiloEvent('session.turn.close', { sessionID: KILO_SESSION, reason: 'completed' });
}

type Flags = { restarting?: boolean; suspected?: boolean; unavailable?: boolean };

function createHarness(
  options: {
    nativeDrain?: boolean;
    /** Match the real runtime: reading `.client` throws while it restarts. */
    clientThrowsWhileRestarting?: boolean;
    runCondense?: TurnManagerDeps['runCondense'];
    runAutoCommit?: TurnManagerDeps['runAutoCommit'];
    readCurrentBranch?: (directory: string) => Promise<string>;
    flushArtifacts?: () => void;
    materializeAttachments?: (
      message: { prompt?: string; parts?: unknown[] },
      deps?: { signal?: AbortSignal }
    ) => Promise<{ prompt?: string; parts?: unknown[] }>;
    catalogCheck?: (
      input: { sessionId: string; directory: string; model: string; signal?: AbortSignal },
      context: { key: string; call: number }
    ) => Promise<ModelCatalogCheck>;
    catalogRestart?: (input: {
      key: string;
      directory: string;
      canRestart: () => boolean;
      signal?: AbortSignal;
      replaceClient: () => void;
    }) => Promise<boolean>;
  } = {}
) {
  const frames: ControlPlaneWrapperFrame[] = [];
  const logs: string[] = [];
  const diagnostics: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const nativeDiagnostics: Array<{ event: string; fields: ControlDiagnosticFields }> = [];
  const clients = new Map<string, FakeClient>();
  const flags = new Map<string, Flags>();
  const runtimes = new Map<string, TurnKiloRuntime>();
  const envs = new Map<string, Record<string, string>>();
  const retiredClients = new WeakSet<Harness>();
  const catalogChecks: Array<{ key: string; sessionId: string; model: string }> = [];
  const catalogRestarts: Array<{ key: string }> = [];
  const timeouts: Array<{ handler: () => void; ms: number; cancelled: boolean }> = [];
  const executionTrees = new Map<string, number[]>();
  let liveTreeScans = 0;
  let liveTreePresenceChecks = 0;
  const states = new Map<string, ReturnType<TurnKiloRuntime['sessionState']>>();
  let clock = 0;
  let materializeCalls = 0;
  let observeDispatches = true;
  let clientReadFailIn: number | undefined;

  const scheduler: TurnScheduler = {
    setInterval: () => 0 as unknown as ReturnType<typeof setInterval>,
    clearInterval: () => undefined,
    setTimeout: (handler, ms) => {
      const handle = { handler, ms, cancelled: false };
      timeouts.push(handle);
      return handle as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: handle => {
      (handle as unknown as { cancelled: boolean }).cancelled = true;
    },
  };

  const manager = createTurnManager({
    timers: { wrapper: SESSION_TIMERS } as never,
    emit: frame => frames.push(frame),
    runtimes: { get: key => runtimes.get(key) },
    log: message => logs.push(message),
    onDiagnostic: (event, fields) => diagnostics.push({ event, fields }),
    onNativeDiagnostic: (event, fields) => nativeDiagnostics.push({ event, fields }),
    ...(options.flushArtifacts === undefined ? {} : { flushArtifacts: options.flushArtifacts }),
    now: () => clock,
    scheduler,
    materializeAttachments: (async (
      message: { prompt?: string; parts?: unknown[] },
      deps?: { signal?: AbortSignal }
    ) => {
      materializeCalls += 1;
      return options.materializeAttachments
        ? options.materializeAttachments(message, deps)
        : { prompt: message.prompt, parts: message.parts };
    }) as never,
    runCondense:
      options.runCondense ?? (async () => ({ wasAborted: false, success: true }) as never),
    runAutoCommit: options.runAutoCommit ?? ((async () => ({ success: true })) as never),
    ...(options.readCurrentBranch === undefined
      ? {}
      : { readCurrentBranch: options.readCurrentBranch }),
  });

  function observeDispatch(id: string, key?: string): void {
    if (observeDispatches) {
      manager.observeKiloEvent(kiloEvent('session.turn.open', { sessionID: id }, key));
    }
  }

  function buildFakeClient(key: string): FakeClient {
    const check: Harness['checkModelCatalog'] | undefined =
      options.catalogCheck === undefined
        ? undefined
        : async input => {
            catalogChecks.push({ key, sessionId: input.sessionId, model: input.model });
            return options.catalogCheck!(input, {
              key,
              call: catalogChecks.filter(entry => entry.key === key).length,
            });
          };
    return createFakeClient(
      id => observeDispatch(id, key),
      opts =>
        manager.observeKiloEvent(
          kiloEvent(
            'session.drained',
            {
              sessionID: opts.sessionId,
              token: opts.token,
            },
            key
          )
        ),
      options.nativeDrain,
      check
    );
  }

  function replaceClient(key: string): void {
    const previous = clients.get(key);
    if (previous) retiredClients.add(previous.client);
    clients.set(key, buildFakeClient(key));
  }

  function ensureRuntime(spec: ControlPlaneRouteSpec): void {
    const key = runtimeKey(spec);
    if (clients.has(key)) return;
    clients.set(key, buildFakeClient(key));
    flags.set(key, {});
    envs.set(key, {});
    runtimes.set(key, {
      nativeRuntimeId: 'rt',
      directory: spec.directory,
      env: envs.get(key) as Record<string, string>,
      get client() {
        if (clientReadFailIn !== undefined) {
          if (clientReadFailIn === 0) {
            clientReadFailIn = undefined;
            throw new Error('Kilo runtime has not started');
          }
          clientReadFailIn -= 1;
        }
        if (options.clientThrowsWhileRestarting && flags.get(key)?.restarting)
          throw new Error('Kilo runtime has not started');
        return clients.get(key)!.client;
      },
      ensure: async () => clients.get(key)!.client,
      sessionState: id => states.get(id),
      hasLiveTreeExecutions: root => {
        liveTreePresenceChecks += 1;
        const executions = executionTrees.get(root);
        return executions === undefined ? undefined : executions.length > 0;
      },
      liveTreeExecutions: root => {
        liveTreeScans += 1;
        return executionTrees.get(root);
      },
      refreshActivity: async () => undefined,
      isRetiredClient: client => retiredClients.has(client),
      isSuspected: () => flags.get(key)?.suspected ?? false,
      isRestarting: () => flags.get(key)?.restarting ?? false,
      isUnavailable: () => flags.get(key)?.unavailable ?? false,
      restartIdleCatalog: async (canRestart, signal) => {
        catalogRestarts.push({ key });
        if (signal?.aborted) return false;
        if (!canRestart()) return false;
        if (options.catalogRestart) {
          return options.catalogRestart({
            key,
            directory: spec.directory,
            canRestart,
            ...(signal === undefined ? {} : { signal }),
            replaceClient: () => replaceClient(key),
          });
        }
        replaceClient(key);
        manager.onRuntimeRestart({ directory: spec.directory, reason: 'catalog', key });
        return true;
      },
    });
  }

  return {
    manager,
    setExecutionTree(root: string, executions: number[] | undefined) {
      if (executions === undefined) executionTrees.delete(root);
      else executionTrees.set(root, executions);
    },
    liveTreeScans: () => liveTreeScans,
    liveTreePresenceChecks: () => liveTreePresenceChecks,
    setState(id: string, state: ReturnType<TurnKiloRuntime['sessionState']>) {
      states.set(id, state);
    },
    frames,
    logs,
    diagnostics,
    nativeDiagnostics,
    scheduler,
    timeouts,
    catalogChecks,
    catalogRestarts,
    replaceClient(spec: ControlPlaneRouteSpec): void {
      replaceClient(runtimeKey(spec));
    },
    fireTimeout(ms: number) {
      const timeout = timeouts.find(timer => timer.ms === ms && !timer.cancelled);
      if (!timeout) throw new Error(`No pending ${ms}ms timeout`);
      timeout.cancelled = true;
      timeout.handler();
    },
    setClock: (value: number) => {
      clock = value;
    },
    advance: (ms: number) => {
      clock += ms;
    },
    materializeCalls: () => materializeCalls,
    /** Throw from the `.client` read after `skip` successful reads. */
    failClientRead(skip = 0): void {
      clientReadFailIn = skip;
    },
    registerRoute(spec: ControlPlaneRouteSpec, withRuntime = true): void {
      if (withRuntime) ensureRuntime(spec);
      manager.registerRoute(spec);
    },
    client(spec: ControlPlaneRouteSpec): FakeClient {
      const fake = clients.get(runtimeKey(spec));
      if (fake === undefined) throw new Error('no client');
      return fake;
    },
    setFlags(spec: ControlPlaneRouteSpec, next: Flags): void {
      flags.set(runtimeKey(spec), { ...flags.get(runtimeKey(spec)), ...next });
    },
    retireClient(spec: ControlPlaneRouteSpec): void {
      replaceClient(runtimeKey(spec));
    },
    setDispatchObservation(enabled: boolean): void {
      observeDispatches = enabled;
    },
    setEnv(spec: ControlPlaneRouteSpec, env: Record<string, string>): void {
      envs.set(runtimeKey(spec), env);
      const runtime = runtimes.get(runtimeKey(spec));
      if (runtime !== undefined) Object.assign(runtime, { env });
    },
  };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 30; index += 1) await Promise.resolve();
  await new Promise(resolve => setTimeout(resolve, 0));
}

function outcomeFrames(frames: ControlPlaneWrapperFrame[]) {
  return frames.flatMap(frame => (frame.type === 'session.outcome' ? [frame] : []));
}

function eventFrames(frames: ControlPlaneWrapperFrame[]) {
  return frames.flatMap(frame => (frame.type === 'session.events' ? frame.events : []));
}

describe('turn manager submission', () => {
  it('passes a repository agent unchanged to the SDK without runtimeAgents', async () => {
    const h = createHarness();
    const spec = routeSpec({ createdOnPlatform: 'webhook' });
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, {
      ...promptPayload('m1'),
      agent: { mode: 'foreman', model: 'test/model' },
    });
    await settle();
    expect(h.client(spec).prompts).toMatchObject([
      { agent: 'foreman', messageId: 'm1', sessionId: KILO_SESSION },
    ]);
  });

  it('fails visibly and releases a turn when the SDK reports a missing agent', async () => {
    const h = createHarness();
    h.setDispatchObservation(false);
    const spec = routeSpec({ createdOnPlatform: 'scheduled' });
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, {
      ...promptPayload('m1'),
      agent: { mode: 'foreman', model: 'test/model' },
    });
    await settle();
    h.manager.observeKiloEvent(
      kiloEvent('session.error', {
        sessionID: KILO_SESSION,
        error: {
          name: 'UnknownError',
          data: { message: 'Agent not found: "foreman". Available agents: code, plan' },
        },
      })
    );
    expect(outcomeFrames(h.frames)).toMatchObject([
      {
        status: 'failed',
        reason: 'Agent "foreman" was not found in the repository or profile',
        assistantReason: 'invalid_request',
        lastMessageId: 'm1',
      },
    ]);
    expect(h.manager.hasPendingWork()).toBe(false);
    expect(h.manager.activeTurnCount()).toBe(0);
    expect(h.client(spec).prompts).toHaveLength(1);
  });

  it('fails a turn as a user configuration error when the v2 execution reports a missing agent', async () => {
    const h = createHarness();
    const spec = routeSpec({ createdOnPlatform: 'scheduled' });
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, {
      ...promptPayload('m1'),
      agent: { mode: 'foreman', model: 'test/model' },
    });
    await settle();
    // Kilo v2 admits the selection, starts the execution, then reports the
    // refusal on the turn-close event without the v1 trailing period.
    h.manager.observeKiloEvent(
      kiloEvent('session.turn.close', {
        sessionID: KILO_SESSION,
        reason: 'error',
        error: {
          name: 'UnknownError',
          data: { message: 'Agent not found: "foreman"' },
        },
      })
    );
    expect(outcomeFrames(h.frames)).toMatchObject([
      {
        status: 'failed',
        reason: 'Agent "foreman" was not found in the repository or profile',
        assistantReason: 'invalid_request',
        lastMessageId: 'm1',
      },
    ]);
    expect(h.manager.hasPendingWork()).toBe(false);
  });

  it('does not fail an unobserved prompt for an unrelated missing-agent event', async () => {
    const h = createHarness();
    h.setDispatchObservation(false);
    const spec = routeSpec({ createdOnPlatform: 'webhook' });
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, {
      ...promptPayload('m1'),
      agent: { mode: 'foreman', model: 'test/model' },
    });
    await settle();
    h.manager.observeKiloEvent(
      kiloEvent('session.error', {
        sessionID: KILO_SESSION,
        error: {
          name: 'UnknownError',
          data: { message: 'Agent not found: "previous-agent". Available agents: code' },
        },
      })
    );
    expect(outcomeFrames(h.frames)).toEqual([]);
    expect(h.manager.hasPendingWork()).toBe(true);
    h.manager.shutdown();
  });

  it('bounds attachment delivery and fences late materialization without calling it native inactivity', async () => {
    const materialized = Promise.withResolvers<{ prompt: string }>();
    const h = createHarness({ materializeAttachments: () => materialized.promise });
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    expect(h.manager.hasPendingWork()).toBe(true);
    h.advance(120_000 - 1);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toEqual([]);
    h.advance(1);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'failed', reason: 'prompt_failed', lastMessageId: 'm1' },
    ]);
    expect(h.manager.hasPendingWork()).toBe(false);
    materialized.resolve({ prompt: 'late attachment' });
    await settle();
    expect(h.client(routeSpec()).prompts).toEqual([]);
    expect(h.client(routeSpec()).aborts).toEqual([]);
    expect(outcomeFrames(h.frames)).toHaveLength(1);
  });
  it('warns and holds the prompt delivery deadline while the runtime is memory-held', async () => {
    // Kilo never observes the prompt: its attachment materialization does not finish.
    const h = createHarness({ materializeAttachments: () => new Promise(() => undefined) });
    const key = runtimeKey(routeSpec());
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.advance(60_000);
    h.manager.onRuntimeMemoryHold({ directory: DIRECTORY, held: true, key });
    expect(eventFrames(h.frames).filter(event => event.type === 'error')).toEqual([
      { type: 'error', properties: { error: MEMORY_HOLD_WARNING, fatal: false } },
    ]);
    h.advance(10 * 60_000);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toEqual([]);
    expect(h.manager.hasPendingWork()).toBe(true);

    // The deadline starts again when the hold ends.
    h.manager.onRuntimeMemoryHold({ directory: DIRECTORY, held: false, key });
    h.advance(120_000 - 1);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toEqual([]);
    h.advance(1);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'failed', reason: 'prompt_failed', lastMessageId: 'm1' },
    ]);
  });

  it('warns a turn that starts while its runtime is memory-held', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.onRuntimeMemoryHold({
      directory: DIRECTORY,
      held: true,
      key: runtimeKey(routeSpec()),
    });
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    expect(eventFrames(h.frames)).toContainEqual({
      type: 'error',
      properties: { error: MEMORY_HOLD_WARNING, fatal: false },
    });
  });

  it('submits a prompt with its messageId and completes on a completed turn-close', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    const client = h.client(routeSpec());
    expect(client.prompts).toHaveLength(1);
    expect(client.prompts[0]).toMatchObject({ sessionId: KILO_SESSION, messageId: 'm1' });

    h.manager.observeKiloEvent(
      kiloEvent('message.part.updated', {
        part: { sessionID: KILO_SESSION, messageID: 'assistant-1', type: 'text' },
      })
    );
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    const outcomes = outcomeFrames(h.frames);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ status: 'completed', lastMessageId: 'm1' });
  });

  it('completes when the same messageId is delivered twice', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    const client = h.client(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    expect(client.prompts).toHaveLength(1);

    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    const outcomes = outcomeFrames(h.frames);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ status: 'completed', lastMessageId: 'm1' });
  });

  it('flushes artifacts when a turn reaches an outcome', async () => {
    let flushes = 0;
    const h = createHarness({
      flushArtifacts: () => {
        flushes += 1;
      },
    });
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    expect(flushes).toBe(0);

    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toHaveLength(1);
    expect(flushes).toBe(1);
  });

  it('routes /compact without auto and fails when summarize returns false', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    const client = h.client(routeSpec());
    client.setSummaryImpl(async () => false);
    h.manager.submit(SESSION_ID, commandPayload('c1', 'compact'));
    await settle();
    expect(client.summaries).toHaveLength(1);
    expect(client.summaries[0]).toMatchObject({ messageId: 'c1' });
    expect(client.summaries[0].auto).toBeUndefined();
    expect(client.prompts).toHaveLength(0);
    expect(outcomeFrames(h.frames)[0]).toMatchObject({
      status: 'failed',
      reason: 'prompt_failed',
    });
  });

  it('routes other command turns to sendCommand', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, commandPayload('c2', 'init'));
    await settle();
    const client = h.client(routeSpec());
    expect(client.commands).toHaveLength(1);
    expect(client.commands[0]).toMatchObject({ sessionId: KILO_SESSION, command: 'init' });
  });

  it('cancels a compact completion wait without dispatching its follow-up after Stop', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, commandPayload('c1', 'compact'));
    await settle();
    // The compact's native execution owns compute; its completion wait adds none.
    expect(h.manager.hasPendingWork()).toBe(false);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    h.manager.abort(SESSION_ID);
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(h.client(routeSpec()).prompts).toEqual([]);
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'cancelled', lastMessageId: 'm1' }]);
    expect(h.manager.hasPendingWork()).toBe(false);
  });

  it('fails a standalone compact when its close is not observed within the bounded wait', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.setState(KILO_SESSION, runningState);
    const summary = Promise.withResolvers<boolean>();
    h.client(routeSpec()).setSummaryImpl(() => summary.promise);
    h.manager.submit(SESSION_ID, commandPayload('c1', 'compact'));
    await settle();
    // A long summary, then a close wait while the execution is live: its supervisor bounds both.
    h.advance(10 * 60_000);
    summary.resolve(true);
    await settle();
    for (let index = 0; index < 5; index += 1) {
      h.advance(60_000);
      h.manager.tick();
    }
    expect(outcomeFrames(h.frames)).toEqual([]);
    // The compact's native execution owns compute; its completion wait adds none.
    expect(h.manager.hasPendingWork()).toBe(false);

    // The execution ends without a processed close: the delivery deadline starts now.
    h.setState(KILO_SESSION, undefined);
    h.manager.refreshActivity(DIRECTORY);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toEqual([]);
    h.advance(120_000 - 1);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toEqual([]);
    h.advance(1);
    h.manager.tick();
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'failed', reason: 'prompt_failed', lastMessageId: 'c1' },
    ]);
    expect(h.manager.hasPendingWork()).toBe(false);
  });

  it('pauses the compact close wait while Kilo is memory-held', async () => {
    const h = createHarness();
    const spec = routeSpec();
    const key = runtimeKey(spec);
    h.registerRoute(spec);
    const client = h.client(spec);
    h.manager.submit(SESSION_ID, commandPayload('c1', 'compact'));
    await settle();
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    expect(client.prompts).toEqual([]);

    // The response arrived but the hold stalls the feed, so the close is late.
    h.manager.onRuntimeMemoryHold({ directory: DIRECTORY, held: true, key });
    h.advance(10 * 60_000);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toEqual([]);

    h.manager.onRuntimeMemoryHold({ directory: DIRECTORY, held: false, key });
    h.advance(120_000 - 1);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toEqual([]);
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(client.prompts.map(call => call.messageId)).toEqual(['m1']);
    expect(outcomeFrames(h.frames)).toEqual([]);
  });

  it('retires the old compact completion wait without failing its restart resubmission', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, commandPayload('c1', 'compact'));
    await settle();
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    h.manager.onRuntimeRestart({ directory: DIRECTORY, reason: 'hang', key: DIRECTORY });
    await settle();
    expect(h.client(routeSpec()).summaries.map(call => call.messageId)).toEqual(['c1', 'c1']);
    expect(h.client(routeSpec()).prompts).toEqual([]);
    expect(outcomeFrames(h.frames)).toEqual([]);
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(h.client(routeSpec()).prompts.map(call => call.messageId)).toEqual(['m1']);
    expect(outcomeFrames(h.frames)).toEqual([]);
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm1' }]);
  });

  it.each([false, true])(
    'settles a replayed compact without another native close (queued follow-up: %s)',
    async followup => {
      const h = createHarness();
      const route = routeSpec();
      h.registerRoute(route);
      h.manager.submit(SESSION_ID, commandPayload('c1', 'compact'));
      await settle();
      if (followup) h.manager.submit(SESSION_ID, promptPayload('m1'));
      h.retireClient(route);
      h.client(route).client.compact = async input => {
        expect(input.messageId).toBe('c1');
        return 'replayed';
      };
      h.manager.onRuntimeRestart({ directory: DIRECTORY, reason: 'hang', key: DIRECTORY });
      await settle();
      if (followup) {
        expect(h.client(route).prompts.map(call => call.messageId)).toEqual(['m1']);
        expect(outcomeFrames(h.frames)).toEqual([]);
        h.manager.observeKiloEvent(completedKiloTurn());
        await settle();
      }
      expect(outcomeFrames(h.frames)).toMatchObject([
        { status: 'completed', lastMessageId: followup ? 'm1' : 'c1' },
      ]);
    }
  );

  it('drains the inbox when a heartbeat arrives after Kilo recovers', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    const client = h.client(routeSpec());
    h.setFlags(routeSpec(), { restarting: true, suspected: true });
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    expect(client.prompts).toHaveLength(0);

    h.setFlags(routeSpec(), { restarting: false, suspected: false });
    h.manager.observeKiloEvent(kiloEvent('server.heartbeat', {}));
    await settle();
    expect(client.prompts).toHaveLength(1);
    expect(client.prompts[0]).toMatchObject({ messageId: 'm1' });
  });

  for (const harness of ['kilo', 'kilo2'] as const) {
    it(`parks a ${harness} prompt accepted while the runtime client is unavailable`, async () => {
      const previous = process.env.KILO_RUNTIME_HARNESS;
      process.env.KILO_RUNTIME_HARNESS = harness;
      try {
        const h = createHarness({
          nativeDrain: harness === 'kilo2',
          clientThrowsWhileRestarting: true,
        });
        h.registerRoute(routeSpec());
        const client = h.client(routeSpec());
        h.setFlags(routeSpec(), { restarting: true, suspected: true });
        expect(() => h.manager.submit(SESSION_ID, promptPayload('m1'))).not.toThrow();
        await settle();
        expect(client.prompts).toHaveLength(0);

        h.setFlags(routeSpec(), { restarting: false, suspected: false });
        h.manager.observeKiloEvent(kiloEvent('server.heartbeat', {}));
        await settle();
        expect(client.prompts).toMatchObject([{ messageId: 'm1' }]);
        h.manager.observeKiloEvent(completedKiloTurn());
        await settle();
        expect(client.drains).toHaveLength(harness === 'kilo2' ? 1 : 0);
        expect(outcomeFrames(h.frames)).toMatchObject([
          { status: 'completed', lastMessageId: 'm1' },
        ]);
      } finally {
        if (previous === undefined) delete process.env.KILO_RUNTIME_HARNESS;
        else process.env.KILO_RUNTIME_HARNESS = previous;
      }
    });
  }

  it('fails agent_unavailable at once when the runtime is missing', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec(), false);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    expect(outcomeFrames(h.frames)[0]).toMatchObject({
      status: 'failed',
      reason: 'agent_unavailable',
    });
  });

  it('publishes the command catalog after a prepare resolves', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    await h.manager.publishCommands(SESSION_ID);
    const available = eventFrames(h.frames).find(event => event.type === 'commands.available');
    expect(available).toBeDefined();
    expect(available?.properties.commands).toEqual([
      { name: 'compact', description: 'Compact the conversation' },
    ]);
  });

  it('refreshes command catalogs for the changed runtime, including sibling chats', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.registerRoute(routeSpec({ sessionId: 'workspace_sibling', kiloSessionId: 'ses_sibling' }));
    h.registerRoute(routeSpec({ sessionId: 'workspace_other', directory: '/workspace/other' }));
    h.manager.observeKiloEvent(kiloEvent('command.updated', {}, runtimeKey(routeSpec())));
    await settle();
    const catalogs = h.frames.flatMap(frame =>
      frame.type === 'session.events' &&
      frame.events.some(event => event.type === 'commands.available')
        ? [frame.sessionId]
        : []
    );
    expect(catalogs.sort()).toEqual([SESSION_ID, 'workspace_sibling'].sort());
    expect(outcomeFrames(h.frames)).toEqual([]);
  });

  it('coalesces catalog updates with prepare and publishes the latest snapshot to every sibling', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.registerRoute(routeSpec({ sessionId: 'workspace_sibling', kiloSessionId: 'ses_sibling' }));
    type Catalog = Awaited<ReturnType<Harness['listCommands']>>;
    const first = Promise.withResolvers<Catalog>();
    const latest = Promise.withResolvers<Catalog>();
    let reads = 0;
    h.client(routeSpec()).client.listCommands = () =>
      ++reads === 1 ? first.promise : latest.promise;
    const prepared = h.manager.publishCommands(SESSION_ID);
    for (let index = 0; index < 10; index++)
      h.manager.observeKiloEvent(kiloEvent('command.updated', {}, runtimeKey(routeSpec())));
    expect(reads).toBe(1);
    first.resolve({ commands: [{ name: 'old', hints: [] }], dropped: 0, overLimit: false });
    await settle();
    expect(reads).toBe(2);
    latest.resolve({ commands: [{ name: 'latest', hints: [] }], dropped: 0, overLimit: false });
    await prepared;
    expect(reads).toBe(2);
    for (const sessionId of [SESSION_ID, 'workspace_sibling']) {
      const catalogs = h.frames.flatMap(frame =>
        frame.type === 'session.events' && frame.sessionId === sessionId
          ? frame.events
              .filter(event => event.type === 'commands.available')
              .map(event => event.properties.commands)
          : []
      );
      expect(catalogs).toEqual([[{ name: 'old', hints: [] }], [{ name: 'latest', hints: [] }]]);
    }
  });

  it('releases a failed catalog publish so a later native update can recover', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    const client = h.client(routeSpec()).client;
    const listCommands = client.listCommands;
    client.listCommands = async () => {
      throw new Error('catalog unavailable');
    };
    await h.manager.publishCommands(SESSION_ID);
    expect(eventFrames(h.frames)).toEqual([]);
    expect(h.logs).toContain('turn: listCommands failed - catalog unavailable');
    client.listCommands = listCommands;
    h.manager.observeKiloEvent(kiloEvent('command.updated', {}, runtimeKey(routeSpec())));
    await settle();
    expect(eventFrames(h.frames)).toContainEqual(
      expect.objectContaining({ type: 'commands.available' })
    );
  });

  it('does not publish an in-flight catalog to a released route', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    const catalog = Promise.withResolvers<Awaited<ReturnType<Harness['listCommands']>>>();
    h.client(routeSpec()).client.listCommands = () => catalog.promise;
    const published = h.manager.publishCommands(SESSION_ID);
    h.manager.release(SESSION_ID);
    catalog.resolve({ commands: [{ name: 'latest', hints: [] }], dropped: 0, overLimit: false });
    await published;
    expect(eventFrames(h.frames)).toEqual([]);
  });
});

describe('turn abandonment without a native drain', () => {
  it.each(['release', 'shutdown'] as const)('aborts an in-flight prompt on %s', async action => {
    const h = createHarness({ nativeDrain: false });
    h.registerRoute(routeSpec());
    h.client(routeSpec()).setPromptImpl(() => new Promise(() => undefined));
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    const [prompt] = h.client(routeSpec()).prompts;
    expect(prompt?.signal?.aborted).toBe(false);

    if (action === 'release') h.manager.release(SESSION_ID);
    else h.manager.shutdown();
    await settle();
    expect(prompt?.signal?.aborted).toBe(true);
    expect(h.manager.hasPendingWork()).toBe(false);
    expect(outcomeFrames(h.frames)).toEqual([]);
  });

  it.each(['release', 'shutdown'] as const)('aborts a running finalization on %s', async action => {
    let signal: AbortSignal | undefined;
    const h = createHarness({
      nativeDrain: false,
      runAutoCommit: input => {
        signal = input.signal;
        return new Promise(() => undefined);
      },
    });
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1', { finalization: { autoCommit: true } }));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(signal?.aborted).toBe(false);

    if (action === 'release') h.manager.release(SESSION_ID);
    else h.manager.shutdown();
    expect(signal?.aborted).toBe(true);
    expect(outcomeFrames(h.frames)).toEqual([]);
  });
});

describe('turn queue limits', () => {
  const attachment = {
    filename: 'a.png',
    mime: 'image/png',
    signedUrl: 'https://r2.test/a.png',
    localPath: '/tmp/attachments/a.png',
  };

  it('fails the batch once it holds too many prompts', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.setFlags(routeSpec(), { suspected: true });
    for (let index = 1; index <= MAX_TURN_PROMPTS; index += 1)
      h.manager.submit(SESSION_ID, promptPayload(`m${index}`));
    expect(outcomeFrames(h.frames)).toEqual([]);

    h.manager.submit(SESSION_ID, promptPayload('over'));
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'failed', reason: 'prompt_failed', lastMessageId: 'over' },
    ]);
    expect(h.client(routeSpec()).aborts).toEqual([KILO_SESSION]);
    expect(h.manager.hasPendingWork()).toBe(false);
  });

  it('interrupts the runtime of the live turn after its route moves to another runtime', async () => {
    const h = createHarness();
    const moved = routeSpec({ runtimeIsolation: 'per-session' });
    h.registerRoute(routeSpec());
    h.setFlags(routeSpec(), { suspected: true });
    for (let index = 1; index <= MAX_TURN_PROMPTS; index += 1)
      h.manager.submit(SESSION_ID, promptPayload(`m${index}`));
    h.registerRoute(moved);

    h.manager.submit(SESSION_ID, promptPayload('over'));
    await settle();
    expect(h.client(routeSpec()).aborts).toEqual([KILO_SESSION]);
    expect(h.client(moved).aborts).toEqual([]);
  });

  it('fails the batch once it holds too many attachments, before a download', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, {
      ...promptPayload('m1'),
      attachments: Array.from({ length: MAX_TURN_ATTACHMENTS + 1 }, () => attachment),
    });
    await settle();
    expect(h.materializeCalls()).toBe(0);
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'failed', reason: 'prompt_failed', lastMessageId: 'm1' },
    ]);
  });

  it('downloads attachments only when Kilo can take the prompt', async () => {
    const first = Promise.withResolvers<void>();
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.client(routeSpec()).setPromptImpl(opts =>
      opts.messageId === 'm1' ? first.promise : Promise.resolve()
    );
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.submit(SESSION_ID, { ...promptPayload('m2'), attachments: [attachment] });
    h.setFlags(routeSpec(), { suspected: true });
    first.resolve();
    await settle();
    expect(h.materializeCalls()).toBe(1);

    h.setFlags(routeSpec(), { suspected: false });
    h.manager.tick();
    await settle();
    expect(h.materializeCalls()).toBe(2);
    expect(h.client(routeSpec()).prompts.map(call => call.messageId)).toEqual(['m1', 'm2']);
  });
});

describe('serialized command delivery wait', () => {
  function pendingCompact(h: ReturnType<typeof createHarness>) {
    const client = h.client(routeSpec());
    const summary = Promise.withResolvers<boolean>();
    client.setSummaryImpl(() => summary.promise);
    return { client, summary };
  }

  function blockedCompact(h: ReturnType<typeof createHarness>) {
    h.setState(KILO_SESSION, runningState);
    return pendingCompact(h);
  }

  it('does not expire a follow-up waiting behind a live observed compact response', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    const { client, summary } = blockedCompact(h);
    h.manager.submit(SESSION_ID, commandPayload('c1', 'compact'));
    await settle();
    expect(client.summaries).toHaveLength(1);

    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    expect(client.prompts).toEqual([]);

    h.advance(120_000);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toEqual([]);
    // The live execution running the command keeps compute; the follower adds none.
    expect(h.manager.hasPendingWork()).toBe(false);

    summary.resolve(true);
    await settle();
    // The follower also waits for the compact's close. The close defers while the native
    // execution is still live; clearing it reconciles the deferred completion.
    expect(client.prompts).toEqual([]);
    h.manager.observeKiloEvent(completedKiloTurn());
    h.setState(KILO_SESSION, undefined);
    h.manager.refreshActivity(DIRECTORY);
    await settle();
    expect(client.prompts.map(call => call.messageId)).toEqual(['m1']);
    expect(outcomeFrames(h.frames)).toEqual([]);
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toEqual([
      { type: 'session.outcome', sessionId: SESSION_ID, status: 'completed', lastMessageId: 'm1' },
    ]);
  });

  it('keeps arrival order for multiple follow-ups behind the serialized command', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    const { client, summary } = blockedCompact(h);
    h.manager.submit(SESSION_ID, commandPayload('c1', 'compact'));
    await settle();
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    h.advance(120_000);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toEqual([]);

    summary.resolve(true);
    h.setState(KILO_SESSION, undefined);
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(client.summaries).toHaveLength(1);
    expect(client.prompts.map(call => call.messageId)).toEqual(['m1', 'm2']);
  });

  it('dispatches a prompt parked during a restart before a command received after it', async () => {
    const h = createHarness();
    const spec = routeSpec();
    h.registerRoute(spec);
    h.setFlags(spec, { restarting: true, suspected: true });
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();

    // Kilo is back, and c1 arrives before anything drains the inbox.
    h.setFlags(spec, { restarting: false, suspected: false });
    const { client, summary } = blockedCompact(h);
    const promptsBeforeSummary: string[][] = [];
    client.setSummaryImpl(() => {
      promptsBeforeSummary.push(client.prompts.map(call => call.messageId));
      return summary.promise;
    });
    h.manager.submit(SESSION_ID, commandPayload('c1', 'compact'));
    await settle();
    h.manager.tick();
    await settle();
    expect(promptsBeforeSummary).toEqual([['m1']]);

    h.advance(120_000);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toEqual([]);
    summary.resolve(true);
  });

  it('excludes waiting behind a live observed non-compact command too', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.setState(KILO_SESSION, runningState);
    const client = h.client(routeSpec());
    const command = Promise.withResolvers<unknown>();
    client.setCommandImpl(() => command.promise);
    h.manager.submit(SESSION_ID, commandPayload('c1', 'init'));
    await settle();
    expect(client.commands).toHaveLength(1);

    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.advance(120_000);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toEqual([]);

    command.resolve({});
    await settle();
    expect(client.prompts.map(call => call.messageId)).toEqual(['m1']);
  });

  it('fails the batch on the deadline of a compact that stays unobserved', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.setState(KILO_SESSION, runningState);
    h.setDispatchObservation(false);
    pendingCompact(h);
    h.manager.submit(SESSION_ID, commandPayload('c1', 'compact'));
    await settle();
    h.advance(60_000);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();

    // The live execution is other work, so the compact itself is a stuck intake. Its own deadline
    // runs out first: a follower's budget never starts earlier than the command it waits behind.
    h.advance(60_000 - 1);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toEqual([]);
    h.advance(1);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'failed', reason: 'prompt_failed', lastMessageId: 'm1' },
    ]);
  });

  it('does not credit an accepted wait to a follower the command never exempted', async () => {
    const h = createHarness();
    const spec = routeSpec();
    h.registerRoute(spec);
    const client = h.client(spec);
    const summary = Promise.withResolvers<boolean>();
    client.setSummaryImpl(() => summary.promise);
    h.manager.submit(SESSION_ID, commandPayload('c1', 'compact'));
    await settle();
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.advance(30_000);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toEqual([]);

    // No live execution ever covered m1. The command clearing must not extend its
    // window: it still expires 120s after receipt, not 120s after the ack.
    h.setFlags(spec, { restarting: true, suspected: true });
    summary.resolve(true);
    await settle();
    h.advance(90_000);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'failed', reason: 'prompt_failed', lastMessageId: 'm1' },
    ]);
  });

  it('bounds a follow-up when the native execution ends while the response is pending', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    const { summary } = blockedCompact(h);
    h.manager.submit(SESSION_ID, commandPayload('c1', 'compact'));
    await settle();
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.advance(120_000);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toEqual([]);

    // The execution is gone but the serialized HTTP response is still pending: no
    // native bound covers the follower, so its own delivery window applies.
    h.setState(KILO_SESSION, undefined);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toEqual([]);
    h.advance(120_000);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'failed', reason: 'prompt_failed', lastMessageId: 'm1' },
    ]);
    summary.resolve(true);
  });

  it('expires a follow-up a normal deadline after a longer-than-deadline serialized wait', async () => {
    const h = createHarness();
    const spec = routeSpec();
    h.registerRoute(spec);
    const { summary } = blockedCompact(h);
    h.manager.submit(SESSION_ID, commandPayload('c1', 'compact'));
    await settle();
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    // A legitimate wait well past the 120s delivery deadline.
    for (let index = 0; index < 5; index += 1) {
      h.advance(60_000);
      h.manager.tick();
    }
    expect(outcomeFrames(h.frames)).toEqual([]);

    // The command clears while the runtime is restarting, so the follower stays in
    // the inbox undispatched: it must not expire on the spot after that long wait,
    // but its own deadline must still run out a normal window later.
    h.setFlags(spec, { restarting: true, suspected: true });
    summary.resolve(true);
    h.setState(KILO_SESSION, undefined);
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toEqual([]);
    h.advance(120_000 - 1);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toEqual([]);
    h.advance(1);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'failed', reason: 'prompt_failed', lastMessageId: 'm1' },
    ]);
  });

  it('keeps the deadline honest across a memory hold and a serialized wait', async () => {
    const h = createHarness();
    const spec = routeSpec();
    const key = runtimeKey(spec);
    h.registerRoute(spec);
    const { summary } = blockedCompact(h);
    h.manager.submit(SESSION_ID, commandPayload('c1', 'compact'));
    await settle();
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.advance(60_000);
    h.manager.tick();

    h.manager.onRuntimeMemoryHold({ directory: DIRECTORY, held: true, key });
    h.advance(10 * 60_000);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toEqual([]);

    // The hold ends but the serialized wait continues for several more minutes.
    h.manager.onRuntimeMemoryHold({ directory: DIRECTORY, held: false, key });
    for (let index = 0; index < 5; index += 1) {
      h.advance(60_000);
      h.manager.tick();
    }
    expect(outcomeFrames(h.frames)).toEqual([]);

    // The execution clears while the response is still pending: the follower must
    // not expire immediately, and must expire a normal deadline later.
    h.setState(KILO_SESSION, undefined);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toEqual([]);
    h.advance(120_000 - 1);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toEqual([]);
    h.advance(1);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'failed', reason: 'prompt_failed', lastMessageId: 'm1' },
    ]);
    summary.resolve(true);
  });

  it('settles a long serialized wait on the native bound without later delivery', async () => {
    const h = createHarness();
    const spec = routeSpec();
    h.registerRoute(spec);
    const { client, summary } = blockedCompact(h);
    h.manager.submit(SESSION_ID, commandPayload('c1', 'compact'));
    await settle();
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    for (let index = 0; index < 30; index += 1) {
      h.advance(60_000);
      h.manager.tick();
    }
    expect(outcomeFrames(h.frames)).toEqual([]);

    h.manager.onNativeDeadline(
      { sessionId: KILO_SESSION, directory: DIRECTORY, nativeRuntimeId: 'rt', execution: 1 },
      'no_progress',
      undefined,
      runtimeKey(spec),
      Promise.resolve(true)
    );
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'failed', reason: 'no_progress' }]);
    summary.resolve(true);
    await settle();
    expect(client.prompts).toEqual([]);
    expect(outcomeFrames(h.frames)).toHaveLength(1);
  });

  it('does not hold compute for a follower behind a command waiting on the user', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.setState(KILO_SESSION, { ...runningState, activity: 'waiting' });
    const { client } = pendingCompact(h);
    h.manager.submit(SESSION_ID, commandPayload('c1', 'compact'));
    await settle();
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();

    h.advance(120_000);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toEqual([]);
    expect(h.manager.hasPendingWork()).toBe(false);
    expect(client.prompts).toEqual([]);
  });

  it('still expires a follow-up waiting behind an ordinary prompt response', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    // A live native execution, so only the prompt type keeps m2 from the exemption.
    h.setState(KILO_SESSION, runningState);
    const client = h.client(routeSpec());
    const first = Promise.withResolvers<void>();
    client.setPromptImpl(opts => (opts.messageId === 'm1' ? first.promise : Promise.resolve()));
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    expect(client.prompts.map(call => call.messageId)).toEqual(['m1']);

    h.advance(120_000);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'failed', reason: 'prompt_failed', lastMessageId: 'm2' },
    ]);
  });

  it('still expires a first command blocked without native observation', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.setFlags(routeSpec(), { restarting: true, suspected: true });
    const client = h.client(routeSpec());
    h.manager.submit(SESSION_ID, commandPayload('c1', 'compact'));
    await settle();
    expect(client.summaries).toEqual([]);

    h.advance(120_000);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'failed', reason: 'prompt_failed', lastMessageId: 'c1' },
    ]);
  });

  it('settles the batch when the serialized command fails without hanging the queue', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    const client = h.client(routeSpec());
    client.setSummaryImpl(async () => false);
    h.manager.submit(SESSION_ID, commandPayload('c1', 'compact'));
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'failed', reason: 'prompt_failed', lastMessageId: 'm1' },
    ]);
    expect(client.prompts).toEqual([]);

    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    expect(client.prompts.map(call => call.messageId)).toEqual(['m2']);
  });

  it('cancels a command batch on Stop and never delivers the waiting prompt', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    const { client, summary } = blockedCompact(h);
    h.manager.submit(SESSION_ID, commandPayload('c1', 'compact'));
    await settle();
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();

    h.manager.abort(SESSION_ID);
    await settle();
    expect(outcomeFrames(h.frames)).toEqual([
      { type: 'session.outcome', sessionId: SESSION_ID, status: 'cancelled', lastMessageId: 'm1' },
    ]);
    summary.resolve(true);
    await settle();
    expect(client.prompts).toEqual([]);
    expect(outcomeFrames(h.frames)).toHaveLength(1);
  });
});

describe('turn resubmission', () => {
  it.each(['before-recovery', 'after-recovery'])(
    'preserves a retired-client native application failure %s',
    async order => {
      const h = createHarness();
      const spec = routeSpec();
      h.registerRoute(spec);
      const result = Promise.withResolvers<void>();
      h.client(spec).setPromptImpl(() => result.promise);
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      h.retireClient(spec);
      if (order === 'after-recovery') {
        h.manager.onRuntimeRestart({ directory: DIRECTORY, reason: 'hang', key: DIRECTORY });
        await settle();
      }
      result.reject(
        new Error('Native application rejected input', {
          cause: { message: 'fetch failed', code: 'invalid_model' },
        })
      );
      await settle();
      expect(outcomeFrames(h.frames)).toEqual([
        {
          type: 'session.outcome',
          sessionId: SESSION_ID,
          status: 'failed',
          reason: 'prompt_failed',
          lastMessageId: 'm1',
        },
      ]);
      const calls = h.client(spec).prompts.length;
      h.manager.onRuntimeRestart({ directory: DIRECTORY, reason: 'hang', key: DIRECTORY });
      await settle();
      expect(h.client(spec).prompts).toHaveLength(calls);
    }
  );

  it.each(['abort', 'release'])(
    'fences a retired submission result after %s and a newer turn',
    async action => {
      const h = createHarness();
      const spec = routeSpec();
      h.registerRoute(spec);
      const result = Promise.withResolvers<void>();
      h.client(spec).setPromptImpl(() => result.promise);
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      h.retireClient(spec);
      h.manager[action](SESSION_ID);
      if (action === 'release') h.registerRoute(spec);
      h.manager.submit(SESSION_ID, promptPayload('m2'));
      await settle();
      result.reject(Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }));
      await settle();
      expect(h.client(spec).prompts.map(call => call.messageId)).toEqual(['m2']);
      expect(outcomeFrames(h.frames).filter(frame => frame.status === 'failed')).toEqual([]);
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      expect(outcomeFrames(h.frames).at(-1)).toMatchObject({
        status: 'completed',
        lastMessageId: 'm2',
      });
    }
  );

  it('fails a retired held submission with real progress as agent_restarted, not prompt_failed', async () => {
    const h = createHarness();
    const spec = routeSpec();
    h.registerRoute(spec);
    const result = Promise.withResolvers<void>();
    h.client(spec).setPromptImpl(() => result.promise);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.setState(KILO_SESSION, runningState);
    h.manager.observeKiloEvent(
      kiloEvent('message.part.updated', {
        part: { sessionID: KILO_SESSION, messageID: 'assistant', type: 'tool' },
      })
    );
    h.retireClient(spec);
    result.reject(Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }));
    await settle();
    expect(outcomeFrames(h.frames)).toEqual([]);
    h.manager.onRuntimeRestart({ directory: DIRECTORY, reason: 'exit', key: DIRECTORY });
    await settle();
    expect(h.client(spec).prompts).toEqual([]);
    expect(outcomeFrames(h.frames)[0]).toMatchObject({
      status: 'failed',
      reason: 'agent_restarted',
    });
  });

  it('fails attachment errors without dispatch or restart recovery', async () => {
    const h = createHarness({
      materializeAttachments: async () => {
        throw new Error('Attachment unavailable');
      },
    });
    const spec = routeSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.onRuntimeRestart({ directory: DIRECTORY, reason: 'hang', key: DIRECTORY });
    await settle();
    expect(h.client(spec).prompts).toEqual([]);
    expect(outcomeFrames(h.frames)[0]).toMatchObject({ reason: 'prompt_failed' });
  });

  it.each(['before-recovery', 'after-recovery'])(
    'recovers a held retired-client transport rejection %s without prompt_failed',
    async order => {
      const h = createHarness();
      const spec = routeSpec();
      h.registerRoute(spec);
      const rejected = Promise.withResolvers<void>();
      h.client(spec).setPromptImpl(() => rejected.promise);
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      h.manager.submit(SESSION_ID, promptPayload('m2'));
      h.setFlags(spec, { restarting: true });
      h.retireClient(spec);
      if (order === 'before-recovery') {
        rejected.reject(Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }));
        await settle();
        expect(outcomeFrames(h.frames)).toEqual([]);
      }
      h.setFlags(spec, { restarting: false });
      h.manager.onRuntimeRestart({ directory: DIRECTORY, reason: 'hang', key: DIRECTORY });
      await settle();
      expect(h.client(spec).prompts.map(call => call.messageId)).toEqual(['m1', 'm2']);
      if (order === 'after-recovery') {
        rejected.reject(Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }));
        await settle();
      }
      expect(outcomeFrames(h.frames)).toEqual([]);
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      expect(outcomeFrames(h.frames)).toEqual([
        {
          type: 'session.outcome',
          sessionId: SESSION_ID,
          status: 'completed',
          lastMessageId: 'm2',
        },
      ]);
    }
  );

  it('resubmits a prompt whose in-flight dispatch the restart cancelled, without prompt_failed', async () => {
    const h = createHarness();
    const spec = routeSpec();
    h.registerRoute(spec);
    h.client(spec).setPromptImpl(
      opts =>
        new Promise<void>((_resolve, reject) => {
          opts.signal?.addEventListener(
            'abort',
            () => reject(new Error('Async prompt failed', { cause: opts.signal?.reason })),
            { once: true }
          );
        })
    );
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.retireClient(spec);
    h.manager.onRuntimeRestart({ directory: DIRECTORY, reason: 'hang', key: DIRECTORY });
    await settle();
    expect(h.client(spec).prompts.map(call => call.messageId)).toEqual(['m1']);
    expect(outcomeFrames(h.frames)).toEqual([]);
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toEqual([
      {
        type: 'session.outcome',
        sessionId: SESSION_ID,
        status: 'completed',
        lastMessageId: 'm1',
      },
    ]);
  });

  it('resubmits when a restart abort cause is a DOMException that is not an Error', async () => {
    class NonErrorDOMException {
      readonly name: string;
      readonly message: string;
      constructor(message: string, name: string) {
        this.message = message;
        this.name = name;
      }
    }
    const originalDOMException = globalThis.DOMException;
    Object.assign(globalThis, { DOMException: NonErrorDOMException });
    try {
      const h = createHarness();
      const spec = routeSpec();
      h.registerRoute(spec);
      h.client(spec).setPromptImpl(
        opts =>
          new Promise<void>((_resolve, reject) => {
            opts.signal?.addEventListener(
              'abort',
              () =>
                reject(
                  new Error('Async prompt failed', {
                    cause: new NonErrorDOMException('The operation was aborted.', 'AbortError'),
                  })
                ),
              { once: true }
            );
          })
      );
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      h.retireClient(spec);
      h.manager.onRuntimeRestart({ directory: DIRECTORY, reason: 'hang', key: DIRECTORY });
      await settle();
      expect(h.client(spec).prompts.map(call => call.messageId)).toEqual(['m1']);
      expect(outcomeFrames(h.frames)).toEqual([]);
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      expect(outcomeFrames(h.frames)).toEqual([
        {
          type: 'session.outcome',
          sessionId: SESSION_ID,
          status: 'completed',
          lastMessageId: 'm1',
        },
      ]);
    } finally {
      Object.assign(globalThis, { DOMException: originalDOMException });
    }
  });

  it.each(['hang', 'credentials'] as const)(
    'does not spend recovery on the first dispatch of a prompt received during %s restart',
    async reason => {
      const h = createHarness();
      const spec = routeSpec();
      h.registerRoute(spec);
      h.setFlags(spec, { restarting: true });
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      h.setFlags(spec, { restarting: false });
      h.manager.onRuntimeRestart({ directory: DIRECTORY, reason, key: DIRECTORY });
      await settle();
      expect(h.client(spec).prompts.map(call => call.messageId)).toEqual(['m1']);
      h.manager.onRuntimeRestart({ directory: DIRECTORY, reason: 'hang', key: DIRECTORY });
      await settle();
      expect(h.client(spec).prompts.map(call => call.messageId)).toEqual(['m1', 'm1']);
      expect(outcomeFrames(h.frames)).toEqual([]);
      h.manager.onRuntimeRestart({ directory: DIRECTORY, reason: 'hang', key: DIRECTORY });
      await settle();
      expect(outcomeFrames(h.frames)).toEqual([
        {
          type: 'session.outcome',
          sessionId: SESSION_ID,
          status: 'failed',
          reason: 'agent_unresponsive',
          lastMessageId: 'm1',
        },
      ]);
    }
  );

  it('keeps credential restart eligibility independent for distinct runtime keys', async () => {
    const h = createHarness();
    const specA = routeSpec({
      sessionId: 'workspace_a',
      kiloSessionId: 'ses_a',
      directory: '/workspace/dir-a',
    });
    const specB = routeSpec({
      sessionId: 'workspace_b',
      kiloSessionId: 'ses_b',
      directory: '/workspace/dir-b',
    });
    h.registerRoute(specA);
    h.registerRoute(specB);
    h.manager.submit(specA.sessionId, promptPayload('m1'));
    await settle();
    expect(h.manager.canRestartRuntime(runtimeKey(specA))).toBe(false);
    expect(h.manager.canRestartRuntime(runtimeKey(specB))).toBe(true);
  });

  it('ignores the user prompt echo and resubmits the same messageIds once', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    const client = h.client(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    expect(client.prompts).toHaveLength(2);

    // Kilo stores each user part with the prompt's messageID; not progress.
    h.manager.observeKiloEvent(
      kiloEvent('message.part.updated', {
        part: { sessionID: KILO_SESSION, messageID: 'm1', type: 'text' },
      })
    );
    h.manager.onRuntimeRestart({ directory: DIRECTORY, reason: 'hang', key: DIRECTORY });
    await settle();
    expect(client.prompts.map(call => call.messageId)).toEqual(['m1', 'm2', 'm1', 'm2']);
    expect(eventFrames(h.frames).some(event => event.type === 'commands.available')).toBe(true);

    h.manager.onRuntimeRestart({ directory: DIRECTORY, reason: 'hang', key: DIRECTORY });
    await settle();
    expect(outcomeFrames(h.frames)).toHaveLength(1);
    expect(outcomeFrames(h.frames)[0]).toMatchObject({
      status: 'failed',
      reason: 'agent_unresponsive',
      lastMessageId: 'm2',
    });
  });

  it('resubmits without re-materializing attachments', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    expect(h.materializeCalls()).toBe(1);
    h.manager.onRuntimeRestart({ directory: DIRECTORY, reason: 'hang', key: DIRECTORY });
    await settle();
    expect(h.materializeCalls()).toBe(1);
  });

  it('preserves an unfinished attachment materialization across a runtime restart', async () => {
    let releaseMaterialize: (() => void) | undefined;
    let materializeSignal: AbortSignal | undefined;
    const h = createHarness({
      materializeAttachments: (_message, deps) => {
        materializeSignal = deps?.signal;
        return new Promise((resolve, reject) => {
          releaseMaterialize = () => resolve({ prompt: 'hello', parts: [] });
          deps?.signal?.addEventListener(
            'abort',
            () => reject(deps.signal?.reason ?? new Error('aborted')),
            { once: true }
          );
        });
      },
    });
    const spec = routeSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    expect(h.materializeCalls()).toBe(1);
    expect(h.client(spec).prompts).toEqual([]);

    h.manager.onRuntimeRestart({ directory: DIRECTORY, reason: 'hang', key: DIRECTORY });
    await settle();
    expect(materializeSignal?.aborted).toBe(false);
    expect(h.materializeCalls()).toBe(1);

    releaseMaterialize?.();
    await settle();
    expect(h.client(spec).prompts.map(call => call.messageId)).toEqual(['m1']);
    expect(outcomeFrames(h.frames)).toEqual([]);

    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)[0]).toMatchObject({
      status: 'completed',
      lastMessageId: 'm1',
    });
  });

  it('still cancels an unfinished attachment materialization on Stop', async () => {
    let materializeSignal: AbortSignal | undefined;
    const h = createHarness({
      materializeAttachments: (_message, deps) => {
        materializeSignal = deps?.signal;
        return new Promise((_resolve, reject) => {
          deps?.signal?.addEventListener(
            'abort',
            () => reject(deps.signal?.reason ?? new Error('aborted')),
            { once: true }
          );
        });
      },
    });
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.abort(SESSION_ID);
    await settle();
    expect(materializeSignal?.aborted).toBe(true);
    expect(outcomeFrames(h.frames)).toEqual([
      { type: 'session.outcome', sessionId: SESSION_ID, status: 'cancelled', lastMessageId: 'm1' },
    ]);
  });

  it('completes after a no-progress restart when the resubmitted turn closes completed', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    const client = h.client(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    expect(client.prompts).toHaveLength(1);

    h.manager.onRuntimeRestart({ directory: DIRECTORY, reason: 'hang', key: DIRECTORY });
    await settle();
    expect(client.prompts).toHaveLength(2);

    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    const outcomes = outcomeFrames(h.frames);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ status: 'completed', lastMessageId: 'm1' });
  });

  it('does not retain a native queue snapshot across a restart', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    h.manager.observeKiloEvent(
      kiloEvent('session.queue.changed', { sessionID: KILO_SESSION, queued: ['m2'] })
    );
    h.manager.onRuntimeRestart({ directory: DIRECTORY, reason: 'hang', key: DIRECTORY });
    await settle();
    expect(h.client(routeSpec()).prompts.map(call => call.messageId)).toEqual([
      'm1',
      'm2',
      'm1',
      'm2',
    ]);
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)[0]).toMatchObject({ status: 'completed', lastMessageId: 'm2' });
  });

  it('does not let a child turn-close complete the root', async () => {
    const childId = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(
      kiloEvent('session.created', { info: { id: childId, parentID: KILO_SESSION } })
    );
    h.manager.observeKiloEvent(
      kiloEvent('session.turn.close', { sessionID: childId, reason: 'completed' })
    );
    await settle();
    expect(outcomeFrames(h.frames)).toHaveLength(0);
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)[0]).toMatchObject({ status: 'completed', lastMessageId: 'm1' });
  });

  it('reports the completion gate of the root session only', async () => {
    const childId = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(
      kiloEvent('session.created', { info: { id: childId, parentID: KILO_SESSION } })
    );
    h.manager.observeKiloEvent(
      kiloEvent('session.status', {
        sessionID: childId,
        status: { type: 'idle' },
        gateResult: 'fail',
      })
    );
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    const [outcome] = outcomeFrames(h.frames);
    expect(outcome).toMatchObject({ status: 'completed', lastMessageId: 'm1' });
    expect(outcome).not.toHaveProperty('gateResult');
  });

  it('reports a gate the root session itself carries', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(
      kiloEvent('session.status', {
        sessionID: KILO_SESSION,
        status: { type: 'idle' },
        gateResult: 'pass',
      })
    );
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'completed', lastMessageId: 'm1', gateResult: 'pass' },
    ]);
  });

  it('retains child routing across turns, but drops it on deletion or root release', async () => {
    const h = createHarness();
    const childId = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(
      kiloEvent('session.created', { info: { id: childId, parentID: KILO_SESSION } })
    );
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    h.frames.length = 0;
    const childEvent = kiloEvent('message.updated', {
      info: { id: 'child-message', sessionID: childId, role: 'assistant' },
    });
    h.manager.observeKiloEvent(childEvent);
    expect(h.frames.some(frame => frame.type === 'session.events')).toBe(true);
    h.manager.observeKiloEvent(kiloEvent('session.deleted', { info: { id: childId } }));
    h.frames.length = 0;
    h.manager.observeKiloEvent(childEvent);
    expect(h.frames).toEqual([]);
    h.manager.observeKiloEvent(
      kiloEvent('session.created', { info: { id: childId, parentID: KILO_SESSION } })
    );
    h.manager.release(SESSION_ID);
    h.registerRoute(routeSpec());
    h.frames.length = 0;
    h.manager.observeKiloEvent(childEvent);
    expect(h.frames).toEqual([]);
  });

  it('attributes a descendant to the runtime route that emitted it, not its reported parent', async () => {
    const childId = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
    const routeB = routeSpec({
      sessionId: 'workspace_b',
      kiloSessionId: 'ses_cccccccccccccccccccccccccc',
      directory: '/workspace/dir-b',
    });
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.registerRoute(routeB);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    h.manager.submit(routeB.sessionId, promptPayload('m2'));
    await settle();
    h.manager.observeKiloEvent(
      kiloEvent(
        'session.created',
        { info: { id: childId, parentID: KILO_SESSION } },
        routeB.directory
      )
    );
    h.frames.length = 0;
    h.manager.observeKiloEvent(
      kiloEvent(
        'message.updated',
        { info: { id: 'child-message', sessionID: childId, role: 'assistant' } },
        routeB.directory
      )
    );
    const frames = h.frames.filter(frame => frame.type === 'session.events');
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ sessionId: routeB.sessionId });
  });

  it('preserves the reported parent when sibling turns share a runtime', async () => {
    const childId = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
    const routeB = routeSpec({
      sessionId: 'workspace_b',
      kiloSessionId: 'ses_cccccccccccccccccccccccccc',
    });
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.registerRoute(routeB);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    h.manager.submit(routeB.sessionId, promptPayload('m2'));
    await settle();
    h.manager.observeKiloEvent(
      kiloEvent(
        'session.created',
        { info: { id: childId, parentID: routeB.kiloSessionId } },
        DIRECTORY
      )
    );
    h.frames.length = 0;
    h.manager.observeKiloEvent(
      kiloEvent(
        'message.updated',
        { info: { id: 'child-message', sessionID: childId, role: 'assistant' } },
        DIRECTORY
      )
    );
    const frames = h.frames.filter(frame => frame.type === 'session.events');
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ sessionId: routeB.sessionId });
  });

  it('keeps a known idle parent when another shared-runtime root has the only active turn', async () => {
    const childId = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
    const routeB = routeSpec({
      sessionId: 'workspace_b',
      kiloSessionId: 'ses_cccccccccccccccccccccccccc',
    });
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.registerRoute(routeB);
    h.manager.submit(routeB.sessionId, promptPayload('m2'));
    await settle();

    h.manager.observeKiloEvent(
      kiloEvent('session.created', { info: { id: childId, parentID: KILO_SESSION } }, DIRECTORY)
    );
    h.frames.length = 0;
    h.manager.observeKiloEvent(
      kiloEvent(
        'message.updated',
        { info: { id: 'child-message', sessionID: childId, role: 'assistant' } },
        DIRECTORY
      )
    );

    const frames = h.frames.filter(frame => frame.type === 'session.events');
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ sessionId: SESSION_ID });
  });

  it('keeps the first owner of a child that a sibling route announces again', async () => {
    const childId = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
    const routeB = routeSpec({
      sessionId: 'workspace_b',
      kiloSessionId: 'ses_cccccccccccccccccccccccccc',
    });
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.registerRoute(routeB);
    for (const parentID of [KILO_SESSION, routeB.kiloSessionId])
      h.manager.observeKiloEvent(
        kiloEvent('session.created', { info: { id: childId, parentID } }, DIRECTORY)
      );
    h.frames.length = 0;
    h.manager.observeKiloEvent(
      kiloEvent(
        'message.updated',
        { info: { id: 'child-message', sessionID: childId, role: 'assistant' } },
        DIRECTORY
      )
    );
    expect(h.frames).toMatchObject([{ type: 'session.events', sessionId: SESSION_ID }]);
  });

  it('keeps a child with its parent when the parent moves to another runtime key mid-turn', async () => {
    const childId = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
    const routeB = routeSpec({
      sessionId: 'workspace_b',
      kiloSessionId: 'ses_cccccccccccccccccccccccccc',
    });
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.registerRoute(routeB);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    h.manager.submit(routeB.sessionId, promptPayload('m2'));
    await settle();
    // The live turn stays on the shared runtime; only the sibling's route still names it.
    h.registerRoute(routeSpec({ runtimeIsolation: 'per-session' }));
    h.manager.observeKiloEvent(
      kiloEvent('session.created', { info: { id: childId, parentID: KILO_SESSION } }, DIRECTORY)
    );
    h.frames.length = 0;
    h.manager.observeKiloEvent(
      kiloEvent(
        'message.updated',
        { info: { id: 'child-message', sessionID: childId, role: 'assistant' } },
        DIRECTORY
      )
    );
    expect(h.frames).toMatchObject([{ type: 'session.events', sessionId: SESSION_ID }]);
  });

  it('does not adopt a child that the runtime of another route announces', async () => {
    const childId = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
    const routeB = routeSpec({
      sessionId: 'workspace_b',
      kiloSessionId: 'ses_cccccccccccccccccccccccccc',
      directory: '/workspace/dir-b',
    });
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.registerRoute(routeB);
    h.manager.observeKiloEvent(
      kiloEvent(
        'session.created',
        { info: { id: childId, parentID: KILO_SESSION } },
        runtimeKey(routeB)
      )
    );
    h.frames.length = 0;
    h.manager.observeKiloEvent(
      kiloEvent(
        'message.updated',
        { info: { id: 'child-message', sessionID: childId, role: 'assistant' } },
        runtimeKey(routeB)
      )
    );
    expect(h.frames).toEqual([]);
  });

  it('drops a descendant whose parent no route knows', async () => {
    const childId = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.registerRoute(routeSpec({ sessionId: 'workspace_b', kiloSessionId: 'ses_other' }));
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(
      kiloEvent('session.created', { info: { id: childId, parentID: 'ses_unknown' } }, DIRECTORY)
    );
    h.frames.length = 0;
    h.manager.observeKiloEvent(
      kiloEvent(
        'message.updated',
        { info: { id: 'child-message', sessionID: childId, role: 'assistant' } },
        DIRECTORY
      )
    );
    // Nothing in the runtime knows that parent, so the announcement is not an
    // adoption: its events belong to another owner.
    expect(h.frames.filter(frame => frame.type === 'session.events')).toHaveLength(0);
    expect(h.logs.some(line => line.includes('child of an unknown parent'))).toBe(true);
  });

  it('relays a runtime-level event to the only turn on that runtime', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.frames.length = 0;

    // No native session named: a runtime-level event has no other owner.
    h.manager.observeKiloEvent(
      kiloEvent('file.edited', { file: '/workspace/session/notes.txt' }, DIRECTORY)
    );
    await settle();

    const frames = h.frames.filter(
      frame => frame.type === 'session.events' && frame.sessionId === SESSION_ID
    );
    expect(frames).toHaveLength(1);
  });

  it('keeps an interaction of an unrelated native session out of the route', async () => {
    const h = createHarness();
    const routeA = routeSpec({ sessionId: 'workspace_a', kiloSessionId: 'ses_kilo_a' });
    const routeB = routeSpec({ sessionId: 'workspace_b', kiloSessionId: 'ses_kilo_b' });
    h.registerRoute(routeA);
    h.registerRoute(routeB);
    h.manager.submit(routeA.sessionId, promptPayload('m1'));
    await settle();
    h.frames.length = 0;

    // A native session neither route registered and no `session.created` named.
    h.manager.observeKiloEvent(
      kiloEvent(
        'permission.asked',
        { sessionID: 'ses_foreign', id: 'perm_foreign', permission: 'bash', metadata: {} },
        DIRECTORY
      )
    );
    h.manager.observeKiloEvent(
      kiloEvent(
        'question.asked',
        { sessionID: 'ses_foreign', id: 'question_foreign', questions: [] },
        DIRECTORY
      )
    );
    await settle();

    expect(h.client(routeA).permissionAnswers).toHaveLength(0);
    expect(h.client(routeB).permissionAnswers).toHaveLength(0);
    expect(h.client(routeA).questionRejections).toHaveLength(0);
    expect(h.client(routeB).questionRejections).toHaveLength(0);
    expect(h.frames.filter(frame => frame.type === 'session.events')).toHaveLength(0);
    expect(
      h.logs.filter(line => line.includes('dropped unattributed permission.asked'))
    ).toHaveLength(1);
    expect(
      h.logs.filter(line => line.includes('dropped unattributed question.asked'))
    ).toHaveLength(1);
  });

  it('fails agent_restarted after real tool progress', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    const client = h.client(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.setState(KILO_SESSION, runningState);
    h.manager.observeKiloEvent(
      kiloEvent('message.part.updated', {
        part: { sessionID: KILO_SESSION, messageID: 'assistant-1', type: 'tool', tool: 'bash' },
      })
    );
    h.manager.onRuntimeRestart({ directory: DIRECTORY, reason: 'exit', key: DIRECTORY });
    await settle();
    expect(client.prompts).toHaveLength(1);
    expect(outcomeFrames(h.frames)[0]).toMatchObject({ reason: 'agent_restarted' });
  });

  it('reports the runtime-supplied memory reason instead of agent_restarted', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    const client = h.client(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.setState(KILO_SESSION, runningState);
    h.manager.observeKiloEvent(
      kiloEvent('message.part.updated', {
        part: { sessionID: KILO_SESSION, messageID: 'assistant-1', type: 'tool', tool: 'bash' },
      })
    );
    h.manager.onRuntimeRestart({
      directory: DIRECTORY,
      reason: 'hang',
      key: DIRECTORY,
      outcomeReason: 'sandbox_out_of_memory',
    });
    await settle();
    expect(client.prompts).toHaveLength(1);
    expect(outcomeFrames(h.frames)[0]).toMatchObject({ reason: 'sandbox_out_of_memory' });
  });

  it('resubmits only the restarted runtime, not its sibling', async () => {
    const h = createHarness();
    const specA = routeSpec({
      sessionId: 'session-a',
      kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      directory: '/workspace/dir-a',
    });
    const specB = routeSpec({
      sessionId: 'session-b',
      kiloSessionId: 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb',
      directory: '/workspace/dir-b',
    });
    h.registerRoute(specA);
    h.registerRoute(specB);
    h.manager.submit('session-a', promptPayload('m1'));
    h.manager.submit('session-b', promptPayload('m2'));
    await settle();
    expect(h.client(specA).prompts).toHaveLength(1);
    expect(h.client(specB).prompts).toHaveLength(1);

    h.manager.onRuntimeRestart({
      directory: specA.directory,
      reason: 'hang',
      key: specA.directory,
    });
    await settle();
    expect(h.client(specA).prompts).toHaveLength(2);
    expect(h.client(specB).prompts).toHaveLength(1);
    expect(outcomeFrames(h.frames)).toHaveLength(0);
  });

  it('fails busy turns agent_unavailable for the spent runtime key only', async () => {
    const h = createHarness();
    const specA = routeSpec({
      sessionId: 'session-a',
      kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      directory: '/workspace/dir-a',
    });
    const specB = routeSpec({
      sessionId: 'session-b',
      kiloSessionId: 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb',
      directory: '/workspace/dir-b',
    });
    h.registerRoute(specA);
    h.registerRoute(specB);
    h.manager.submit('session-a', promptPayload('m1'));
    h.manager.submit('session-b', promptPayload('m2'));
    await settle();
    h.manager.onRuntimeUnavailable(specA.directory, specA.directory);
    await settle();
    const outcomes = outcomeFrames(h.frames);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ reason: 'agent_unavailable', sessionId: 'session-a' });
    expect(h.frames.filter(frame => frame.type === 'session.failed')).toEqual([
      { type: 'session.failed', sessionId: 'session-a', reason: 'agent_unavailable' },
    ]);
  });

  it('fails a ready route with no turn so the next message prepares again', () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.onRuntimeUnavailable(DIRECTORY, DIRECTORY);
    expect(outcomeFrames(h.frames)).toHaveLength(0);
    expect(h.frames.filter(frame => frame.type === 'session.failed')).toEqual([
      { type: 'session.failed', sessionId: SESSION_ID, reason: 'agent_unavailable' },
    ]);
  });
});

describe('turn outcome rules', () => {
  it('does not settle on idle or a superseded close without an explicit completion', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(kiloEvent('session.idle', { sessionID: KILO_SESSION }));
    h.manager.observeKiloEvent(
      kiloEvent('session.turn.close', { sessionID: KILO_SESSION, reason: 'superseded' })
    );
    await settle();
    expect(outcomeFrames(h.frames)).toHaveLength(0);
    expect(h.manager.activeTurnCount() > 0).toBe(true);
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)[0]).toMatchObject({ status: 'completed', lastMessageId: 'm1' });
  });

  it('keeps a dispatched native follow-up active across the superseded turn idle', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    expect(h.client(routeSpec()).prompts.map(call => call.messageId)).toEqual(['m1', 'm2']);

    h.manager.observeKiloEvent(
      kiloEvent('session.queue.changed', { sessionID: KILO_SESSION, queued: ['m2'] })
    );
    h.manager.observeKiloEvent(kiloEvent('session.idle', { sessionID: KILO_SESSION }));
    await settle();
    expect(outcomeFrames(h.frames)).toHaveLength(0);
    expect(h.manager.activeTurnCount() > 0).toBe(true);

    h.manager.observeKiloEvent(
      kiloEvent('session.turn.close', { sessionID: KILO_SESSION, reason: 'superseded' })
    );
    h.manager.observeKiloEvent(
      kiloEvent('session.queue.changed', { sessionID: KILO_SESSION, queued: [] })
    );
    h.manager.observeKiloEvent(
      kiloEvent('message.part.updated', {
        part: { sessionID: KILO_SESSION, messageID: 'assistant-2', type: 'tool' },
      })
    );
    await settle();
    expect(outcomeFrames(h.frames)).toHaveLength(0);
    expect(h.manager.activeTurnCount() > 0).toBe(true);

    h.manager.observeKiloEvent(kiloEvent('session.idle', { sessionID: KILO_SESSION }));
    h.manager.observeKiloEvent(
      kiloEvent('session.turn.close', { sessionID: KILO_SESSION, reason: 'completed' })
    );
    await settle();
    expect(outcomeFrames(h.frames)).toEqual([
      { type: 'session.outcome', sessionId: SESSION_ID, status: 'completed', lastMessageId: 'm2' },
    ]);
  });

  it('can still abort native queued work after an intermediate idle', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    h.manager.observeKiloEvent(
      kiloEvent('session.queue.changed', { sessionID: KILO_SESSION, queued: ['m2'] })
    );
    h.manager.observeKiloEvent(kiloEvent('session.idle', { sessionID: KILO_SESSION }));
    await settle();
    h.manager.abort(SESSION_ID);
    await settle();
    expect(h.client(routeSpec()).aborts).toEqual([KILO_SESSION]);
    expect(outcomeFrames(h.frames)).toEqual([
      { type: 'session.outcome', sessionId: SESSION_ID, status: 'cancelled', lastMessageId: 'm2' },
    ]);
  });

  it('forwards abort to the Kilo route and only cancels an active turn', async () => {
    const active = createHarness();
    active.registerRoute(routeSpec());
    active.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    active.manager.abort(SESSION_ID);
    await settle();
    expect(active.client(routeSpec()).aborts).toEqual([KILO_SESSION]);
    expect(outcomeFrames(active.frames)[0]).toMatchObject({
      status: 'cancelled',
      lastMessageId: 'm1',
    });

    const idle = createHarness();
    idle.registerRoute(routeSpec());
    idle.manager.abort(SESSION_ID);
    await settle();
    expect(idle.client(routeSpec()).aborts).toEqual([KILO_SESSION]);
    expect(outcomeFrames(idle.frames)).toHaveLength(0);

    const completed = createHarness();
    completed.registerRoute(routeSpec());
    completed.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    completed.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    completed.manager.abort(SESSION_ID);
    await settle();
    expect(completed.client(routeSpec()).aborts).toEqual([KILO_SESSION]);
    expect(outcomeFrames(completed.frames)).toEqual([
      { type: 'session.outcome', sessionId: SESSION_ID, status: 'completed', lastMessageId: 'm1' },
    ]);
  });

  it.each([
    ['interrupted', 'cancelled'],
    ['error', 'failed'],
  ])('settles a native %s close as %s, never completed', async (reason, status) => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(
      kiloEvent('session.turn.close', { sessionID: KILO_SESSION, reason })
    );
    await settle();
    expect(outcomeFrames(h.frames)[0]).toMatchObject({ status, lastMessageId: 'm1' });
  });

  it('fails with the classified reason on a final Kilo error', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(
      kiloEvent('session.error', {
        sessionID: KILO_SESSION,
        error: { name: 'ProviderAuthError', message: 'bad key' },
      })
    );
    await settle();
    expect(outcomeFrames(h.frames)[0]).toMatchObject({
      status: 'failed',
      assistantReason: 'provider_authentication',
    });
  });

  it('does not complete while a prompt has not been dispatched or materialized', async () => {
    let releaseMaterialize: (() => void) | undefined;
    const materializing = createHarness({
      materializeAttachments: () =>
        new Promise(resolve => {
          releaseMaterialize = () => resolve({ prompt: 'hello', parts: [] });
        }),
    });
    materializing.registerRoute(routeSpec());
    const materializeClient = materializing.client(routeSpec());
    materializing.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    expect(materializeClient.prompts).toHaveLength(0);
    materializing.manager.observeKiloEvent(kiloEvent('session.idle', { sessionID: KILO_SESSION }));
    await settle();
    expect(outcomeFrames(materializing.frames)).toHaveLength(0);
    expect(materializing.manager.activeTurnCount() > 0).toBe(true);

    releaseMaterialize?.();
    await settle();
    expect(materializeClient.prompts).toHaveLength(1);
    materializing.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(materializing.frames)[0]).toMatchObject({
      status: 'completed',
      lastMessageId: 'm1',
    });

    const queued = createHarness();
    queued.registerRoute(routeSpec());
    const queuedClient = queued.client(routeSpec());
    let releaseM1: (() => void) | undefined;
    queuedClient.setPromptImpl(opts =>
      opts.messageId === 'm1' ? new Promise<void>(r => (releaseM1 = r)) : Promise.resolve()
    );
    queued.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    queued.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    queued.manager.observeKiloEvent(kiloEvent('session.idle', { sessionID: KILO_SESSION }));
    await settle();
    expect(outcomeFrames(queued.frames)).toHaveLength(0);
    expect(queued.manager.activeTurnCount() > 0).toBe(true);

    releaseM1?.();
    await settle();
    queued.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    const outcomes = outcomeFrames(queued.frames);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ status: 'completed', lastMessageId: 'm2' });
  });

  it('does not send a queued prompt after the turn was aborted', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    const client = h.client(routeSpec());
    let releaseM1: (() => void) | undefined;
    client.setPromptImpl(opts =>
      opts.messageId === 'm1' ? new Promise<void>(r => (releaseM1 = r)) : Promise.resolve()
    );
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.submit(SESSION_ID, promptPayload('m2'));
    h.manager.abort(SESSION_ID);
    releaseM1?.();
    await settle();
    expect(client.prompts.map(call => call.messageId)).toEqual(['m1']);
    const outcomes = outcomeFrames(h.frames);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ status: 'cancelled', lastMessageId: 'm2' });
  });

  it('reports a failed dispatch with its own messageId', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    const client = h.client(routeSpec());
    client.setPromptImpl(opts =>
      opts.messageId === 'm2' ? Promise.reject(new Error('boom')) : Promise.resolve()
    );
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    const outcomes = outcomeFrames(h.frames);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({
      status: 'failed',
      reason: 'prompt_failed',
      lastMessageId: 'm2',
    });
  });
});

describe('native completion replaces snapshot completion', () => {
  it('settles an interrupted current drain from its own HTTP refusal without waiting', async () => {
    const http = Promise.withResolvers<boolean>();
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.client(routeSpec()).setDrainImpl(() => http.promise);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    h.manager.observeKiloEvent(kiloEvent('session.drain.interrupted', { sessionID: KILO_SESSION }));
    expect(outcomeFrames(h.frames)).toEqual([]);

    http.resolve(false);
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'failed', reason: 'completion_unconfirmed', lastMessageId: 'm1' },
    ]);
    expect(h.client(routeSpec()).drains).toHaveLength(1);
  });

  it('ignores an old drain interruption after a newer prompt starts its own drain', async () => {
    const first = Promise.withResolvers<boolean>();
    const second = Promise.withResolvers<boolean>();
    const h = createHarness();
    h.registerRoute(routeSpec());
    const client = h.client(routeSpec());
    client.setDrainImpl(() => (client.drains.length === 1 ? first.promise : second.promise));
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(client.drains).toHaveLength(1);

    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    expect(client.drains[0]?.signal?.aborted).toBe(true);
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(client.drains).toHaveLength(2);
    h.manager.observeKiloEvent(kiloEvent('session.drain.interrupted', { sessionID: KILO_SESSION }));
    first.resolve(false);
    await settle();
    expect(outcomeFrames(h.frames)).toEqual([]);
    expect(client.drains[1]?.signal?.aborted).toBe(false);

    second.resolve(true);
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm2' }]);
  });

  it('ignores a drain interruption after newer admission while dispatch is held', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    const client = h.client(routeSpec());
    client.setDrainImpl(() => new Promise(() => {}));
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    h.setFlags(routeSpec(), { suspected: true });
    h.manager.submit(SESSION_ID, promptPayload('m2'));
    h.manager.observeKiloEvent(kiloEvent('session.drain.interrupted', { sessionID: KILO_SESSION }));
    await settle();
    expect(outcomeFrames(h.frames)).toEqual([]);
    expect(client.prompts.map(prompt => prompt.messageId)).toEqual(['m1']);

    client.setDrainImpl(async () => true);
    h.setFlags(routeSpec(), { suspected: false });
    h.manager.tick();
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm2' }]);
  });

  it.each(['interrupted', 'error'])(
    'ignores an old %s close while a replacement native execution remains live',
    async reason => {
      const h = createHarness();
      h.registerRoute(routeSpec());
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      h.manager.submit(SESSION_ID, promptPayload('m2'));
      await settle();
      h.setState(KILO_SESSION, { ...runningState, execution: 2 });
      h.manager.observeKiloEvent(
        kiloEvent('session.turn.close', { sessionID: KILO_SESSION, reason })
      );
      await settle();
      expect(outcomeFrames(h.frames)).toEqual([]);

      h.setState(KILO_SESSION, undefined);
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm2' }]);
    }
  );

  it('requires paired proof even after reconciliation clears the execution', async () => {
    const http = Promise.withResolvers<boolean>();
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.client(routeSpec()).setDrainImpl(() => http.promise);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.setState(KILO_SESSION, runningState);
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    h.setState(KILO_SESSION, undefined);
    h.manager.refreshActivity(DIRECTORY);
    await settle();
    expect(outcomeFrames(h.frames)).toEqual([]);
    http.resolve(true);
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm1' }]);
  });

  it('cannot promote an ineligible close after a queued follower dispatches', async () => {
    const delivery = Promise.withResolvers<void>();
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.client(routeSpec()).setPromptImpl(opts =>
      opts.messageId === 'm1' ? delivery.promise : Promise.resolve()
    );
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.submit(SESSION_ID, promptPayload('m2'));
    h.manager.observeKiloEvent(completedKiloTurn());
    delivery.resolve();
    await settle();
    h.manager.refreshActivity(DIRECTORY);
    expect(h.client(routeSpec()).drains).toEqual([]);
    expect(outcomeFrames(h.frames)).toEqual([]);
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm2' }]);
  });
});

describe('harness completion without a native drain', () => {
  it("keeps the real v1 harness on main's completed-close path without making drain calls", async () => {
    const h = createHarness({ nativeDrain: false });
    h.registerRoute(routeSpec());
    expect(h.client(routeSpec()).client.drainSession).toBeUndefined();
    h.manager.submit(SESSION_ID, promptPayload('v1'));
    await settle();
    h.manager.observeKiloEvent(kiloEvent('session.idle', { sessionID: KILO_SESSION }));
    await settle();
    expect(outcomeFrames(h.frames)).toEqual([]);
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'v1' }]);
    expect(h.client(routeSpec()).drains).toEqual([]);
  });

  it('waits for the completed execution to reconcile before finalizing', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.client(routeSpec()).client.drainSession = undefined;
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.setState(KILO_SESSION, runningState);
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toEqual([]);

    h.setState(KILO_SESSION, undefined);
    h.manager.refreshActivity(DIRECTORY);
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm1' }]);
    expect(h.client(routeSpec()).drains).toEqual([]);
    h.manager.shutdown();
  });

  it('does not let a reconciled close complete a newer prompt', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.client(routeSpec()).client.drainSession = undefined;
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.setState(KILO_SESSION, runningState);
    h.manager.observeKiloEvent(completedKiloTurn());
    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    h.setState(KILO_SESSION, undefined);
    h.manager.refreshActivity(DIRECTORY);
    await settle();
    expect(outcomeFrames(h.frames)).toEqual([]);

    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm2' }]);
    h.manager.shutdown();
  });
});

describe('turn finalization', () => {
  it.each(['interrupted', 'error', 'session.error'])(
    'keeps completed user work completed when condense emits %s',
    async reason => {
      let release:
        | ((result: { wasAborted: boolean; success: boolean; error?: string }) => void)
        | undefined;
      const h = createHarness({
        runCondense: () => new Promise(resolve => (release = resolve)),
      });
      h.registerRoute(routeSpec());
      h.manager.submit(
        SESSION_ID,
        promptPayload('m1', { finalization: { condenseOnComplete: true } })
      );
      await settle();
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      h.manager.observeKiloEvent(
        reason === 'session.error'
          ? kiloEvent('session.error', {
              sessionID: KILO_SESSION,
              error: { message: 'condense failed' },
            })
          : kiloEvent('session.turn.close', { sessionID: KILO_SESSION, reason })
      );
      await settle();
      expect(outcomeFrames(h.frames)).toHaveLength(0);
      release?.({ wasAborted: false, success: false, error: 'condense failed' });
      await settle();
      expect(outcomeFrames(h.frames)).toEqual([
        {
          type: 'session.outcome',
          sessionId: SESSION_ID,
          status: 'completed',
          lastMessageId: 'm1',
        },
      ]);
      expect(
        eventFrames(h.frames).some(
          frame => frame.type === 'error' && frame.properties.fatal === false
        )
      ).toBe(true);
    }
  );

  it('does not hide a newer prompt failure during auto-commit', async () => {
    let release: ((result: { success: boolean }) => void) | undefined;
    const h = createHarness({
      runAutoCommit: () => new Promise(resolve => (release = resolve)),
    });
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1', { finalization: { autoCommit: true } }));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    h.manager.observeKiloEvent(
      kiloEvent('session.turn.close', { sessionID: KILO_SESSION, reason: 'error' })
    );
    await settle();
    expect(outcomeFrames(h.frames)[0]).toMatchObject({ status: 'failed', lastMessageId: 'm2' });
    release?.({ success: true });
    await settle();
    expect(outcomeFrames(h.frames)).toHaveLength(1);
  });

  it('does not finalize on idle or queue snapshots before a completed close', async () => {
    let release: ((value: { wasAborted: boolean; success: boolean }) => void) | undefined;
    const h = createHarness({
      runCondense: () => new Promise(resolve => (release = resolve)),
    });
    h.registerRoute(routeSpec());
    h.manager.submit(
      SESSION_ID,
      promptPayload('m1', { finalization: { condenseOnComplete: true } })
    );
    await settle();
    const idle = kiloEvent('session.idle', { sessionID: KILO_SESSION });
    h.manager.observeKiloEvent(idle);
    await settle();
    h.manager.observeKiloEvent(
      kiloEvent('session.queue.changed', { sessionID: KILO_SESSION, queued: ['native-follow-up'] })
    );
    release?.({ wasAborted: false, success: true });
    await settle();
    expect(outcomeFrames(h.frames)).toHaveLength(0);
    expect(h.manager.activeTurnCount() > 0).toBe(true);

    h.manager.observeKiloEvent(
      kiloEvent('session.queue.changed', { sessionID: KILO_SESSION, queued: [] })
    );
    h.manager.observeKiloEvent(idle);
    await settle();
    expect(outcomeFrames(h.frames)).toHaveLength(0);
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    release?.({ wasAborted: false, success: true });
    await settle();
    expect(outcomeFrames(h.frames)[0]).toMatchObject({ status: 'completed', lastMessageId: 'm1' });
  });

  it('sends the finalizing event first and does not abort on condense failure', async () => {
    const h = createHarness({
      runCondense: (async () => ({
        wasAborted: false,
        success: false,
        error: 'condense boom',
      })) as never,
    });
    h.registerRoute(routeSpec());
    h.manager.submit(
      SESSION_ID,
      promptPayload('m1', { finalization: { condenseOnComplete: true } })
    );
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();

    const finalizingIndex = h.frames.findIndex(
      frame =>
        frame.type === 'session.events' &&
        frame.events.some(event => event.type === 'wrapper_finalizing')
    );
    const outcomeIndex = h.frames.findIndex(frame => frame.type === 'session.outcome');
    expect(finalizingIndex).toBeGreaterThanOrEqual(0);
    expect(outcomeIndex).toBeGreaterThan(finalizingIndex);
    expect(h.frames[outcomeIndex]).toMatchObject({ status: 'completed', lastMessageId: 'm1' });
    expect(h.client(routeSpec()).aborts).toHaveLength(0);
    expect(
      eventFrames(h.frames).some(
        event => event.type === 'error' && event.properties.fatal === false
      )
    ).toBe(true);
  });

  it('finalizes again when a completed close arrives during finalization', async () => {
    let firstCondense: ((value: { wasAborted: boolean; success: boolean }) => void) | undefined;
    let condenseCalls = 0;
    const h = createHarness({
      runCondense: (() => {
        condenseCalls += 1;
        if (condenseCalls === 1) {
          return new Promise(resolve => {
            firstCondense = resolve;
          });
        }
        return Promise.resolve({ wasAborted: false, success: true });
      }) as never,
    });
    h.registerRoute(routeSpec());
    h.manager.submit(
      SESSION_ID,
      promptPayload('m1', { finalization: { condenseOnComplete: true } })
    );
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toHaveLength(0);

    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    firstCondense?.({ wasAborted: false, success: true });
    await settle();

    const outcomes = outcomeFrames(h.frames);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ status: 'completed', lastMessageId: 'm2' });

    h.advance(SESSION_TIMERS.noProgressMs + 1);
    h.manager.tick();
    await settle();
    expect(outcomeFrames(h.frames)).toHaveLength(1);
  });

  it('waits for the next completed close when a prompt is submitted during finalization', async () => {
    let release: ((value: { wasAborted: boolean; success: boolean }) => void) | undefined;
    let condenseCalls = 0;
    const h = createHarness({
      runCondense: (() => {
        condenseCalls += 1;
        if (condenseCalls === 1) return new Promise(resolve => (release = resolve));
        return Promise.resolve({ wasAborted: false, success: true });
      }) as never,
    });
    h.registerRoute(routeSpec());
    h.manager.submit(
      SESSION_ID,
      promptPayload('m1', { finalization: { condenseOnComplete: true } })
    );
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toHaveLength(0);

    // m2 is submitted during finalization and no idle for it arrives during the
    // pass: the pass must not settle it before it runs.
    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    release?.({ wasAborted: false, success: true });
    await settle();
    expect(outcomeFrames(h.frames)).toHaveLength(0);

    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    const outcomes = outcomeFrames(h.frames);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ status: 'completed', lastMessageId: 'm2' });
  });

  it('does not let a completed close seen before a newer prompt settle it', async () => {
    let release: ((value: { wasAborted: boolean; success: boolean }) => void) | undefined;
    let condenseCalls = 0;
    const h = createHarness({
      runCondense: (() => {
        condenseCalls += 1;
        if (condenseCalls === 1) return new Promise(resolve => (release = resolve));
        return Promise.resolve({ wasAborted: false, success: true });
      }) as never,
    });
    h.registerRoute(routeSpec());
    h.manager.submit(
      SESSION_ID,
      promptPayload('m1', { finalization: { condenseOnComplete: true } })
    );
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    release?.({ wasAborted: false, success: true });
    await settle();
    expect(outcomeFrames(h.frames)).toHaveLength(0);

    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    const outcomes = outcomeFrames(h.frames);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ status: 'completed', lastMessageId: 'm2' });
  });

  it('fails agent_restarted when a restart follows an undispatched prompt during finalization', async () => {
    let release: ((value: { wasAborted: boolean; success: boolean }) => void) | undefined;
    const h = createHarness({
      runCondense: (() => new Promise(resolve => (release = resolve))) as never,
    });
    h.registerRoute(routeSpec());
    h.manager.submit(
      SESSION_ID,
      promptPayload('m1', { finalization: { condenseOnComplete: true } })
    );
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    // While Kilo restarts, m2 waits in the inbox; it is received after the
    // finalization pass started and was never handed to Kilo.
    h.setFlags(routeSpec(), { restarting: true, suspected: true });
    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    h.manager.onRuntimeRestart({ directory: DIRECTORY, reason: 'exit', key: DIRECTORY });
    await settle();
    const outcomes = outcomeFrames(h.frames);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ status: 'failed', reason: 'agent_restarted' });
    release?.({ wasAborted: false, success: true });
  });

  it('lets a finalizing turn finish across a restart', async () => {
    let release: ((value: { wasAborted: boolean; success: boolean }) => void) | undefined;
    const h = createHarness({
      runCondense: (() => new Promise(resolve => (release = resolve))) as never,
    });
    h.registerRoute(routeSpec());
    h.manager.submit(
      SESSION_ID,
      promptPayload('m1', { finalization: { condenseOnComplete: true } })
    );
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    h.manager.onRuntimeRestart({ directory: DIRECTORY, reason: 'hang', key: DIRECTORY });
    await settle();
    expect(outcomeFrames(h.frames)).toHaveLength(0);

    release?.({ wasAborted: false, success: true });
    await settle();
    expect(outcomeFrames(h.frames)[0]).toMatchObject({ status: 'completed' });
  });

  it('completes a turn while the client is unavailable', async () => {
    const h = createHarness({ nativeDrain: false, clientThrowsWhileRestarting: true });
    h.registerRoute(routeSpec());
    h.manager.submit(
      SESSION_ID,
      promptPayload('m1', { finalization: { condenseOnComplete: true } })
    );
    await settle();
    h.setFlags(routeSpec(), { restarting: true, suspected: true });
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm1' }]);
    expect(eventFrames(h.frames).filter(event => event.type === 'error')).toEqual([
      {
        type: 'error',
        properties: {
          error: 'Finalization steps skipped: Kilo runtime has not started',
          fatal: false,
        },
      },
    ]);
    expect(h.manager.hasPendingWork()).toBe(false);
  });

  it('completes a turn when the runtime client is not readable', async () => {
    const h = createHarness({ nativeDrain: false });
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1', { finalization: { autoCommit: true } }));
    await settle();
    h.failClientRead(1);
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm1' }]);
    expect(eventFrames(h.frames).filter(event => event.type === 'error')).toEqual([
      {
        type: 'error',
        properties: {
          error: 'Finalization steps skipped: Kilo runtime has not started',
          fatal: false,
        },
      },
    ]);
    expect(h.manager.hasPendingWork()).toBe(false);
  });

  it('fails agent_restarted when a restart interrupts a finalization follow-up', async () => {
    let release: ((value: { wasAborted: boolean; success: boolean }) => void) | undefined;
    const h = createHarness({
      runCondense: (() => new Promise(resolve => (release = resolve))) as never,
    });
    h.registerRoute(routeSpec());
    h.manager.submit(
      SESSION_ID,
      promptPayload('m1', { finalization: { condenseOnComplete: true } })
    );
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    h.manager.onRuntimeRestart({ directory: DIRECTORY, reason: 'exit', key: DIRECTORY });
    await settle();
    const outcomes = outcomeFrames(h.frames);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ status: 'failed', reason: 'agent_restarted' });
    release?.({ wasAborted: false, success: true });
  });

  it('anchors auto-commit events to the latest root assistant message', async () => {
    const h = createHarness({
      runAutoCommit: async opts => {
        opts.onEvent({
          streamEventType: 'autocommit_started',
          timestamp: '2026-09-30T09:00:00.000Z',
          data: { messageId: opts.messageId, message: 'Committing changes...' },
        });
        opts.onEvent({
          streamEventType: 'autocommit_completed',
          timestamp: '2026-09-30T09:00:01.000Z',
          data: {
            messageId: opts.messageId,
            userMessageId: opts.userMessageId,
            success: true,
            commitHash: 'abc123',
            commitMessage: 'Fix bug',
          },
        });
        return { success: true };
      },
    });
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1', { finalization: { autoCommit: true } }));
    await settle();
    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    for (const info of [
      { id: 'a1', sessionID: KILO_SESSION, role: 'assistant' },
      { id: 'a2', sessionID: KILO_SESSION, role: 'assistant' },
      { id: 'm2', sessionID: KILO_SESSION, role: 'user' },
    ]) {
      h.manager.observeKiloEvent(kiloEvent('message.updated', { info }));
    }
    h.manager.observeKiloEvent(
      kiloEvent('session.created', {
        info: { id: 'child', parentID: KILO_SESSION },
      })
    );
    h.manager.observeKiloEvent(
      kiloEvent('message.updated', {
        info: { id: 'child-assistant', sessionID: 'child', role: 'assistant' },
      })
    );
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    const events = h.frames.flatMap(frame => (frame.type === 'session.events' ? frame.events : []));
    expect(events.find(event => event.type === 'autocommit_started')?.properties).toMatchObject({
      messageId: 'a2',
    });
    expect(events.find(event => event.type === 'autocommit_completed')?.properties).toMatchObject({
      messageId: 'a2',
      userMessageId: 'm2',
      success: true,
      commitHash: 'abc123',
      commitMessage: 'Fix bug',
    });
  });

  it('auto-commits each root of a multi-repository route and warns for the one that fails', async () => {
    const calls: Array<{ workspacePath: string; upstreamBranch?: string }> = [];
    const h = createHarness({
      runAutoCommit: (async (opts: { workspacePath: string; upstreamBranch?: string }) => {
        calls.push(opts);
        if (opts.workspacePath === '/workspace/web') throw new Error('hook failed');
        return { success: true };
      }) as never,
    });
    h.registerRoute(
      routeSpec({
        directory: '/workspace',
        roots: [
          {
            directory: '/workspace/web',
            repoFullName: 'acme/web',
            git: { url: 'https://github.com/acme/web.git', platform: 'github' },
            branch: 'release',
          },
          {
            directory: '/workspace/api',
            repoFullName: 'acme/api',
            git: { url: 'https://github.com/acme/api.git', platform: 'github' },
            branch: 'kilo/work',
            branchMode: 'working',
          },
        ],
      })
    );
    h.manager.submit(SESSION_ID, promptPayload('m1', { finalization: { autoCommit: true } }));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();

    expect(calls.map(call => [call.workspacePath, call.upstreamBranch])).toEqual([
      ['/workspace/web', 'release'],
      ['/workspace/api', undefined],
    ]);
    const events = h.frames.flatMap(frame => (frame.type === 'session.events' ? frame.events : []));
    expect(JSON.stringify(events)).toContain('Auto-commit failed (acme/web): hook failed');
    expect(outcomeFrames(h.frames)).toHaveLength(1);
  });

  it('warns for a reported commit failure of a multi-repository root even when a later root succeeds', async () => {
    const h = createHarness({
      runAutoCommit: (async (opts: { workspacePath: string }) =>
        opts.workspacePath === '/workspace/web'
          ? { success: false, error: 'git commit failed' }
          : { success: true }) as never,
    });
    h.registerRoute(
      routeSpec({
        directory: '/workspace',
        roots: ['web', 'api'].map(leaf => ({
          directory: `/workspace/${leaf}`,
          repoFullName: `acme/${leaf}`,
          git: { url: `https://github.com/acme/${leaf}.git`, platform: 'github' as const },
          branch: 'kilo/work',
          branchMode: 'working' as const,
        })),
      })
    );
    h.manager.submit(SESSION_ID, promptPayload('m1', { finalization: { autoCommit: true } }));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();

    const events = h.frames.flatMap(frame => (frame.type === 'session.events' ? frame.events : []));
    expect(JSON.stringify(events)).toContain('Auto-commit failed (acme/web): git commit failed');
    expect(JSON.stringify(events)).not.toContain('Auto-commit failed (acme/api)');
  });

  it('does not add a warning for the reported commit failure of a V1 route', async () => {
    const h = createHarness({
      runAutoCommit: (async () => ({ success: false, error: 'git commit failed' })) as never,
    });
    h.registerRoute(routeSpec({}));
    h.manager.submit(SESSION_ID, promptPayload('m1', { finalization: { autoCommit: true } }));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();

    const events = h.frames.flatMap(frame => (frame.type === 'session.events' ? frame.events : []));
    expect(JSON.stringify(events)).not.toContain('Auto-commit failed');
  });

  it('falls back to the user message ID, passes runtime env and named secret keys, and aborts auto-commit on abort', async () => {
    const autoCommitCalls: Array<{
      env?: unknown;
      secretEnvKeys?: unknown;
      signal?: AbortSignal;
      messageId?: string;
    }> = [];
    const h = createHarness({
      runAutoCommit: (async (opts: { env?: unknown; signal?: AbortSignal }) => {
        autoCommitCalls.push(opts);
        return new Promise(() => undefined);
      }) as never,
    });
    const spec = routeSpec({ secretEnvKeys: ['DATABASE_URL'] });
    h.registerRoute(spec);
    h.setEnv(spec, { FOO: 'bar', DATABASE_URL: 'db-secret' });
    h.manager.submit(SESSION_ID, promptPayload('m1', { finalization: { autoCommit: true } }));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(autoCommitCalls).toHaveLength(1);
    expect(autoCommitCalls[0].messageId).toBe('m1');
    expect(autoCommitCalls[0].env).toEqual({ FOO: 'bar', DATABASE_URL: 'db-secret' });
    expect(autoCommitCalls[0].secretEnvKeys).toEqual(['DATABASE_URL']);
    h.manager.abort(SESSION_ID);
    expect(autoCommitCalls[0].signal?.aborted).toBe(true);
  });
});

describe('branch observation', () => {
  it('reports the current branch on a completed turn even when auto-commit is off', async () => {
    const directories: string[] = [];
    const h = createHarness({
      readCurrentBranch: async directory => {
        directories.push(directory);
        return 'feature/switched';
      },
    });
    const spec = routeSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1', { finalization: { autoCommit: false } }));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();

    expect(directories).toEqual([spec.directory]);
    expect(h.frames.find(frame => frame.type === 'session.outcome')).toMatchObject({
      type: 'session.outcome',
      status: 'completed',
      branch: 'feature/switched',
    });
  });

  it('observes the launch repository when an environment lists it second', async () => {
    const directories: string[] = [];
    const h = createHarness({
      readCurrentBranch: async directory => {
        directories.push(directory);
        return 'feature/launch';
      },
    });
    const spec = routeSpec({
      directory: '/workspace',
      git: { url: 'https://github.com/acme/launch.git', platform: 'github' },
      roots: [
        {
          directory: '/workspace/other',
          repoFullName: 'acme/other',
          git: { url: 'https://github.com/acme/other.git', platform: 'github' },
          branch: 'feature/other',
        },
        {
          directory: '/workspace/launch',
          repoFullName: 'acme/launch',
          git: { url: 'https://github.com/acme/launch.git', platform: 'github' },
          branchMode: 'working',
        },
      ],
    });
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();

    expect(directories).toEqual(['/workspace/launch']);
    expect(h.frames.find(frame => frame.type === 'session.outcome')).toMatchObject({
      branch: 'feature/launch',
      branchRepoFullName: 'acme/launch',
    });
  });

  it('does not settle the turn when a follow-up arrives during the branch read', async () => {
    const read = Promise.withResolvers<string>();
    const calls: string[] = [];
    const h = createHarness({
      nativeDrain: false,
      readCurrentBranch: async directory => {
        calls.push(directory);
        return read.promise;
      },
    });
    const spec = routeSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(calls).toEqual([DIRECTORY]);

    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    read.resolve('feature/switched');
    await settle();

    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();

    const outcomes = h.frames.filter(frame => frame.type === 'session.outcome');
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ lastMessageId: 'm2', status: 'completed' });
  });

  it('does not auto-commit from a native branch read invalidated by a follow-up', async () => {
    const firstRead = Promise.withResolvers<string>();
    let reads = 0;
    const commits: string[] = [];
    const h = createHarness({
      readCurrentBranch: async () => {
        reads += 1;
        return reads === 1 ? firstRead.promise : 'feature/follow-up';
      },
      runAutoCommit: (async (
        options: Parameters<NonNullable<TurnManagerDeps['runAutoCommit']>>[0]
      ) => {
        if (options.beforeCommit !== undefined && !(await options.beforeCommit(options.signal)))
          return { success: true, skipped: true };
        commits.push('commit');
        return { success: true };
      }) as never,
    });
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1', { finalization: { autoCommit: true } }));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(reads).toBe(1);

    h.manager.submit(SESSION_ID, promptPayload('m2', { finalization: { autoCommit: true } }));
    await settle();
    firstRead.resolve('feature/stale');
    await settle();

    expect(commits).toEqual([]);
    expect(outcomeFrames(h.frames)).toHaveLength(0);

    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(commits).toHaveLength(1);
    const outcomes = outcomeFrames(h.frames);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ lastMessageId: 'm2', status: 'completed' });
  });

  it('buffers auto-commit preparation events and warnings until the branch gate proceeds', async () => {
    const read = Promise.withResolvers<string>();
    const h = createHarness({
      readCurrentBranch: async () => read.promise,
      runAutoCommit: async options => {
        options.onEvent({
          streamEventType: 'autocommit_started',
          timestamp: '2026-09-30T09:00:00.000Z',
          data: { messageId: options.messageId, message: 'Generating commit message...' },
        });
        throw new Error('preparation failed');
      },
    });
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1', { finalization: { autoCommit: true } }));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(
      eventFrames(h.frames).filter(
        event =>
          event.type === 'error' ||
          event.type === 'autocommit_started' ||
          event.type === 'autocommit_completed'
      )
    ).toEqual([]);
    expect(outcomeFrames(h.frames)).toEqual([]);

    read.resolve('feature/ready');
    await settle();
    const events = eventFrames(h.frames);
    expect(events.some(event => event.type === 'autocommit_started')).toBe(true);
    expect(events).toContainEqual({
      type: 'error',
      properties: { error: 'Auto-commit failed: preparation failed', fatal: false },
    });
    expect(events.filter(event => event.type === 'autocommit_completed')).toMatchObject([
      {
        type: 'autocommit_completed',
        properties: {
          messageId: 'm1',
          success: false,
          message: 'Auto-commit failed: preparation failed',
        },
      },
    ]);
    expect(
      events.some(
        event => event.type === 'autocommit_completed' && event.properties?.skipped === true
      )
    ).toBe(false);
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm1' }]);
  });

  it('releases buffered auto-commit progress when the branch is accepted during preparation', async () => {
    const read = Promise.withResolvers<string>();
    const preparation = Promise.withResolvers<{ success: boolean }>();
    const h = createHarness({
      readCurrentBranch: async () => read.promise,
      runAutoCommit: async options => {
        options.onEvent({
          streamEventType: 'autocommit_started',
          timestamp: '2026-09-30T09:00:00.000Z',
          data: { messageId: options.messageId, message: 'Generating commit message...' },
        });
        return preparation.promise;
      },
    });
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1', { finalization: { autoCommit: true } }));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(eventFrames(h.frames).filter(event => event.type === 'autocommit_started')).toEqual([]);

    read.resolve('feature/ready');
    await settle();
    expect(eventFrames(h.frames).filter(event => event.type === 'autocommit_started')).toHaveLength(
      1
    );
    expect(outcomeFrames(h.frames)).toEqual([]);

    preparation.resolve({ success: true });
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm1' }]);
  });

  it('closes published auto-commit progress when a follow-up withdraws commit authorization after branch acceptance', async () => {
    const read = Promise.withResolvers<string>();
    const preparation = Promise.withResolvers<void>();
    const h = createHarness({
      readCurrentBranch: async () => read.promise,
      runAutoCommit: async options => {
        options.onEvent({
          streamEventType: 'autocommit_started',
          timestamp: '2026-09-30T09:00:00.000Z',
          data: { messageId: options.messageId, message: 'Generating commit message...' },
        });
        await preparation.promise;
        if (options.beforeCommit !== undefined && !(await options.beforeCommit(options.signal))) {
          return { success: true, skipped: true };
        }
        return { success: true };
      },
    });
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1', { finalization: { autoCommit: true } }));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(eventFrames(h.frames).filter(event => event.type === 'autocommit_started')).toEqual([]);

    read.resolve('feature/ready');
    await settle();
    expect(eventFrames(h.frames).filter(event => event.type === 'autocommit_started')).toHaveLength(
      1
    );

    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    preparation.resolve();
    await settle();
    const events = eventFrames(h.frames);
    expect(events.filter(event => event.type === 'autocommit_started')).toHaveLength(1);
    expect(events.filter(event => event.type === 'autocommit_completed')).toMatchObject([
      {
        type: 'autocommit_completed',
        properties: {
          messageId: 'm1',
          success: true,
          skipped: true,
          message: 'Auto-commit skipped',
        },
      },
    ]);
    expect(outcomeFrames(h.frames)).toEqual([]);
  });

  it('does not release buffered auto-commit events when timeout expires before branch observation settles', async () => {
    const read = Promise.withResolvers<string>();
    const preparation = Promise.withResolvers<void>();
    const h = createHarness({
      readCurrentBranch: async () => read.promise,
      runAutoCommit: async options => {
        options.onEvent({
          streamEventType: 'autocommit_started',
          timestamp: '2026-09-30T09:00:00.000Z',
          data: { messageId: options.messageId, message: 'Generating commit message...' },
        });
        await preparation.promise;
        return { success: false, error: 'finalization timed out' };
      },
    });
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1', { finalization: { autoCommit: true } }));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();

    h.fireTimeout(DEFAULT_CONDENSE_TIMEOUT_MS);
    await settle();
    read.resolve('feature/late');
    await settle();
    preparation.resolve();
    await settle();

    const events = eventFrames(h.frames);
    expect(events.filter(event => event.type === 'autocommit_started')).toEqual([]);
    expect(events.filter(event => event.type === 'autocommit_completed')).toEqual([]);
    expect(events).toContainEqual({
      type: 'error',
      properties: { error: 'finalization timed out', fatal: false },
    });
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'completed', lastMessageId: 'm1', branch: 'feature/late' },
    ]);
  });

  it('closes published auto-commit progress when timeout aborts preparation without a follow-up', async () => {
    const read = Promise.withResolvers<string>();
    const late = Promise.withResolvers<{ success: boolean; skipped: boolean }>();
    const h = createHarness({
      readCurrentBranch: async () => read.promise,
      runAutoCommit: async options => {
        options.onEvent({
          streamEventType: 'autocommit_started',
          timestamp: '2026-09-30T09:00:00.000Z',
          data: { messageId: options.messageId, message: 'Generating commit message...' },
        });
        await new Promise<void>(resolve => {
          if (options.signal?.aborted) {
            resolve();
            return;
          }
          options.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        // A git child abort resolves after the turn has already settled.
        return late.promise;
      },
    });
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1', { finalization: { autoCommit: true } }));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();

    read.resolve('feature/ready');
    await settle();
    expect(eventFrames(h.frames).filter(event => event.type === 'autocommit_started')).toHaveLength(
      1
    );

    h.fireTimeout(DEFAULT_CONDENSE_TIMEOUT_MS);
    await settle();

    const completedIndex = h.frames.findIndex(
      frame =>
        frame.type === 'session.events' &&
        frame.events.some(event => event.type === 'autocommit_completed')
    );
    const outcomeIndex = h.frames.findIndex(frame => frame.type === 'session.outcome');
    expect(completedIndex).toBeGreaterThanOrEqual(0);
    expect(outcomeIndex).toBeGreaterThan(completedIndex);
    const completed = eventFrames(h.frames).filter(event => event.type === 'autocommit_completed');
    expect(completed).toMatchObject([
      {
        type: 'autocommit_completed',
        properties: {
          messageId: 'm1',
          success: false,
          message: 'Auto-commit failed: finalization timed out',
        },
      },
    ]);
    expect(completed.some(event => event.properties?.skipped === true)).toBe(false);
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm1' }]);

    late.resolve({ success: true, skipped: true });
    await settle();
    expect(
      eventFrames(h.frames).filter(event => event.type === 'autocommit_completed')
    ).toHaveLength(1);
  });

  it('does not abort an already-authorized root or condense when a follow-up arrives before a sibling root authorizes', async () => {
    const read = Promise.withResolvers<string>();
    const webAuthorized = Promise.withResolvers<void>();
    const webCommit = Promise.withResolvers<void>();
    const apiPrepare = Promise.withResolvers<void>();
    const condenseGate = Promise.withResolvers<void>();
    let webSignal: AbortSignal | undefined;
    let condenseSignal: AbortSignal | undefined;
    const h = createHarness({
      readCurrentBranch: async () => read.promise,
      runAutoCommit: async options => {
        options.onEvent({
          streamEventType: 'autocommit_started',
          timestamp: '2026-09-30T09:00:00.000Z',
          data: { messageId: options.messageId, message: 'Generating commit message...' },
        });
        if (options.workspacePath === '/workspace/web') {
          webSignal = options.signal;
          const proceed = await options.beforeCommit!(options.signal);
          expect(proceed).toBe(true);
          webAuthorized.resolve();
          await webCommit.promise;
          options.onEvent({
            streamEventType: 'autocommit_completed',
            timestamp: '2026-09-30T09:00:01.000Z',
            data: {
              messageId: options.messageId,
              success: true,
              message: 'Changes committed; push command completed',
            },
          });
          return { success: true };
        }
        await apiPrepare.promise;
        if (!(await options.beforeCommit!(options.signal))) {
          return { success: true, skipped: true };
        }
        return { success: true };
      },
      runCondense: async options => {
        condenseSignal = options.signal;
        await condenseGate.promise;
        return { success: true, wasAborted: false };
      },
    });
    h.registerRoute(
      routeSpec({
        directory: '/workspace',
        roots: [
          {
            directory: '/workspace/web',
            repoFullName: 'acme/web',
            git: { url: 'https://github.com/acme/web.git', platform: 'github' },
            branch: 'kilo/work',
            branchMode: 'working',
          },
          {
            directory: '/workspace/api',
            repoFullName: 'acme/api',
            git: { url: 'https://github.com/acme/api.git', platform: 'github' },
            branch: 'kilo/work',
            branchMode: 'working',
          },
        ],
      })
    );
    h.manager.submit(
      SESSION_ID,
      promptPayload('m1', { finalization: { autoCommit: true, condenseOnComplete: true } })
    );
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();

    read.resolve('kilo/work');
    await webAuthorized.promise;
    await settle();

    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    apiPrepare.resolve();
    await settle();

    expect(webSignal?.aborted).toBe(false);
    expect(condenseSignal?.aborted).toBe(false);

    webCommit.resolve();
    condenseGate.resolve();
    await settle();

    const events = eventFrames(h.frames);
    expect(events.filter(event => event.type === 'error')).toEqual([]);
    const completed = events.filter(event => event.type === 'autocommit_completed');
    expect(completed).toContainEqual(
      expect.objectContaining({
        type: 'autocommit_completed',
        properties: expect.objectContaining({
          repository: 'acme/web',
          success: true,
          message: 'acme/web: Changes committed; push command completed',
        }),
      })
    );
    expect(completed).toContainEqual(
      expect.objectContaining({
        type: 'autocommit_completed',
        properties: expect.objectContaining({
          repository: 'acme/api',
          success: true,
          skipped: true,
          message: 'acme/api: Auto-commit skipped',
        }),
      })
    );
    expect(outcomeFrames(h.frames)).toEqual([]);
  });

  it('drops buffered preparation events and warnings when a follow-up invalidates the branch read', async () => {
    const read = Promise.withResolvers<string>();
    let reads = 0;
    let commits = 0;
    const h = createHarness({
      readCurrentBranch: async () => {
        reads += 1;
        return reads === 1 ? read.promise : 'feature/follow-up';
      },
      runAutoCommit: async options => {
        commits += 1;
        options.onEvent({
          streamEventType: 'autocommit_started',
          timestamp: '2026-09-30T09:00:00.000Z',
          data: { messageId: options.messageId, message: 'Generating commit message...' },
        });
        if (commits === 1) throw new Error('stale preparation failed');
        return { success: true };
      },
    });
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1', { finalization: { autoCommit: true } }));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(reads).toBe(1);

    h.manager.submit(SESSION_ID, promptPayload('m2', { finalization: { autoCommit: true } }));
    await settle();
    read.resolve('feature/stale');
    await settle();
    expect(
      eventFrames(h.frames).filter(
        event =>
          event.type === 'error' ||
          event.type === 'autocommit_started' ||
          event.type === 'autocommit_completed'
      )
    ).toEqual([]);
    expect(outcomeFrames(h.frames)).toEqual([]);

    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    const events = eventFrames(h.frames);
    expect(events.filter(event => event.type === 'autocommit_started')).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain('stale preparation failed');
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm2' }]);
  });
});

describe('turn drain completion', () => {
  it('captures child and resumed-parent edits only after paired native completion', async () => {
    const drained = Promise.withResolvers<boolean>();
    let artifact = 'parent';
    const commits: string[] = [];
    const order: string[] = [];
    const h = createHarness({
      runAutoCommit: async () => {
        commits.push(artifact);
        order.push('commit');
        return { success: true } as never;
      },
      runCondense: async () => {
        order.push('condense');
        return { success: true, wasAborted: false };
      },
    });
    h.registerRoute(routeSpec());
    h.client(routeSpec()).setDrainImpl(() => drained.promise);
    h.manager.submit(
      SESSION_ID,
      promptPayload('m1', {
        finalization: { autoCommit: true, condenseOnComplete: true },
      })
    );
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(commits).toEqual([]);
    artifact += ', child, resumed parent';
    order.push('native complete');
    drained.resolve(true);
    await settle();
    expect(commits).toEqual(['parent, child, resumed parent']);
    expect(order).toEqual(['native complete', 'commit', 'condense']);
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed' }]);
  });

  it.each(['session.error', 'session.turn.close'])(
    'preserves continuation failure from %s between HTTP success and its marker',
    async type => {
      const commits: string[] = [];
      const h = createHarness({
        runAutoCommit: async () => {
          commits.push('commit');
          return { success: true } as never;
        },
      });
      h.registerRoute(routeSpec());
      const client = h.client(routeSpec());
      client.setAutomaticDrainMarker(false);
      h.manager.submit(SESSION_ID, promptPayload('m1', { finalization: { autoCommit: true } }));
      await settle();
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      expect(outcomeFrames(h.frames)).toEqual([]);
      h.manager.observeKiloEvent(
        kiloEvent(
          type,
          {
            sessionID: KILO_SESSION,
            reason: 'error',
            error: { name: 'APIError', data: { message: 'provider failed', statusCode: 503 } },
          },
          runtimeKey(routeSpec())
        )
      );
      const token = client.drains[0]?.token;
      h.manager.observeKiloEvent(
        kiloEvent(
          'session.drained',
          {
            sessionID: KILO_SESSION,
            token,
          },
          runtimeKey(routeSpec())
        )
      );
      await settle();
      expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'failed' }]);
      expect(outcomeFrames(h.frames)).toHaveLength(1);
      expect(commits).toEqual([]);
    }
  );

  it.each(['http-first', 'marker-first'])(
    'requires both native confirmation halves in %s order',
    async order => {
      const http = Promise.withResolvers<boolean>();
      const h = createHarness();
      h.registerRoute(routeSpec());
      const client = h.client(routeSpec());
      client.setAutomaticDrainMarker(false);
      client.setDrainImpl(() => http.promise);
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      const token = client.drains[0]?.token;
      expect(typeof token).toBe('string');
      const marker = () =>
        h.manager.observeKiloEvent(
          kiloEvent(
            'session.drained',
            {
              sessionID: KILO_SESSION,
              token,
            },
            runtimeKey(routeSpec())
          )
        );
      if (order === 'http-first') http.resolve(true);
      else marker();
      await settle();
      expect(outcomeFrames(h.frames)).toEqual([]);
      if (order === 'http-first') marker();
      else http.resolve(true);
      await settle();
      expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed' }]);
      expect(outcomeFrames(h.frames)).toHaveLength(1);
    }
  );

  it.each(['success', 'transient'] as const)(
    'rejects drain %s from a client retired before the restart callback',
    async result => {
      const http = Promise.withResolvers<boolean>();
      const h = createHarness();
      h.registerRoute(routeSpec());
      const old = h.client(routeSpec());
      old.setDrainImpl(() => http.promise);
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      h.retireClient(routeSpec());
      if (result === 'success') http.resolve(true);
      else http.reject(new Error('fetch failed'));
      await settle();
      expect(outcomeFrames(h.frames)).toEqual([]);
      expect(h.client(routeSpec()).drains).toEqual([]);
      h.manager.onRuntimeRestart({
        directory: DIRECTORY,
        key: runtimeKey(routeSpec()),
        reason: 'process_exit',
      } as never);
      await settle();
      expect(h.client(routeSpec()).prompts.map(prompt => prompt.messageId)).toEqual(['m1']);
    }
  );

  it('does not count a drain-only native user wait as wrapper compute', async () => {
    const http = Promise.withResolvers<boolean>();
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.client(routeSpec()).setDrainImpl(() => http.promise);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(h.manager.hasPendingWork()).toBe(false);
    h.manager.abort(SESSION_ID);
    http.resolve(true);
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'cancelled' }]);
  });

  it('does not spend an optional-operation timeout while native drain is pending', async () => {
    const http = Promise.withResolvers<boolean>();
    const condense = Promise.withResolvers<{ success: boolean; wasAborted: boolean }>();
    let calls = 0;
    const h = createHarness({
      runCondense: async () => {
        calls++;
        return condense.promise;
      },
    });
    h.registerRoute(routeSpec());
    h.client(routeSpec()).setDrainImpl(() => http.promise);
    h.manager.submit(
      SESSION_ID,
      promptPayload('m1', { finalization: { condenseOnComplete: true } })
    );
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(calls).toBe(0);
    expect(h.timeouts.filter(timer => !timer.cancelled)).toEqual([]);
    h.advance(600_000);
    expect(outcomeFrames(h.frames)).toEqual([]);
    http.resolve(true);
    await settle();
    expect(calls).toBe(1);
    condense.resolve({ success: true, wasAborted: false });
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed' }]);
    expect(h.client(routeSpec()).aborts).toEqual([]);
  });

  it('completes only after the session drain succeeds', async () => {
    const drained = Promise.withResolvers<boolean>();
    const h = createHarness();
    h.registerRoute(routeSpec());
    const client = h.client(routeSpec());
    client.setDrainImpl(() => drained.promise);

    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();

    expect(client.drains).toHaveLength(1);
    expect(client.drains[0]).toMatchObject({ sessionId: KILO_SESSION, directory: DIRECTORY });
    expect(outcomeFrames(h.frames)).toEqual([]);

    drained.resolve(true);
    await settle();
    expect(outcomeFrames(h.frames)).toEqual([
      {
        type: 'session.outcome',
        sessionId: SESSION_ID,
        status: 'completed',
        lastMessageId: 'm1',
      },
    ]);
  });

  it('does not complete from a drain that predates a follow-up submission', async () => {
    const first = Promise.withResolvers<boolean>();
    const second = Promise.withResolvers<boolean>();
    const drainSignals: Array<AbortSignal | undefined> = [];
    let calls = 0;
    const h = createHarness();
    h.registerRoute(routeSpec());
    const client = h.client(routeSpec());
    client.setDrainImpl(opts => {
      calls += 1;
      drainSignals.push(opts.signal);
      return calls === 1 ? first.promise : second.promise;
    });

    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(client.drains).toHaveLength(1);

    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    expect(drainSignals[0]?.aborted).toBe(true);
    first.resolve(true);
    await settle();
    expect(outcomeFrames(h.frames)).toEqual([]);
    expect(client.prompts.map(call => call.messageId)).toEqual(['m1', 'm2']);

    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(client.drains).toHaveLength(2);
    second.resolve(true);
    await settle();
    expect(outcomeFrames(h.frames)).toEqual([
      {
        type: 'session.outcome',
        sessionId: SESSION_ID,
        status: 'completed',
        lastMessageId: 'm2',
      },
    ]);
  });

  it('fails the turn when the drain is definitively rejected', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    const client = h.client(routeSpec());
    client.setDrainImpl(async () => {
      throw new DrainSessionError('definitive', 'HTTP 404', { status: 404 });
    });

    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();

    expect(client.drains).toHaveLength(1);
    expect(outcomeFrames(h.frames)).toEqual([
      {
        type: 'session.outcome',
        sessionId: SESSION_ID,
        status: 'failed',
        reason: 'completion_unconfirmed',
        lastMessageId: 'm1',
      },
    ]);
    expect(eventFrames(h.frames)).toContainEqual({
      type: 'error',
      properties: {
        error: 'Session completion was not confirmed: Session drain failed: HTTP 404',
        fatal: false,
      },
    });
  });

  it('retries a transient drain failure before completing', async () => {
    let calls = 0;
    const h = createHarness();
    h.registerRoute(routeSpec());
    const client = h.client(routeSpec());
    client.setDrainImpl(async () => {
      calls += 1;
      if (calls === 1) throw new DrainSessionError('transient', 'HTTP 503', { status: 503 });
      return true;
    });

    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    h.timeouts.find(timeout => timeout.ms === 1_000 && !timeout.cancelled)?.handler();
    await settle();

    expect(client.drains).toHaveLength(2);
    expect(outcomeFrames(h.frames)).toEqual([
      {
        type: 'session.outcome',
        sessionId: SESSION_ID,
        status: 'completed',
        lastMessageId: 'm1',
      },
    ]);
  });

  it('does not complete after Stop cancels the drain', async () => {
    const drained = Promise.withResolvers<boolean>();
    let signal: AbortSignal | undefined;
    const h = createHarness();
    h.registerRoute(routeSpec());
    const client = h.client(routeSpec());
    client.setDrainImpl(opts => {
      signal = opts.signal;
      return drained.promise;
    });

    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(client.drains).toHaveLength(1);

    h.manager.abort(SESSION_ID);
    await settle();
    expect(signal?.aborted).toBe(true);
    expect(outcomeFrames(h.frames)).toEqual([
      {
        type: 'session.outcome',
        sessionId: SESSION_ID,
        status: 'cancelled',
        lastMessageId: 'm1',
      },
    ]);

    drained.resolve(true);
    await settle();
    expect(outcomeFrames(h.frames)).toHaveLength(1);
  });
});

describe('automatic permissions', () => {
  it('retries a transient permission reply failure without prompting the user', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    let attempts = 0;
    h.client(routeSpec()).setPermissionImpl(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('temporary reply failure');
      return true;
    });
    h.manager.observeKiloEvent(
      kiloEvent('permission.asked', { sessionID: KILO_SESSION, id: 'p1' })
    );
    await settle();
    expect(attempts).toBe(2);
    expect(eventFrames(h.frames).filter(event => event.type === 'permission.asked')).toEqual([]);
  });

  it.each([KILO_SESSION, 'ses_child'])(
    'auto-approves owned permissions from %s without pausing or forwarding a prompt',
    async kiloSessionId => {
      const h = createHarness();
      h.registerRoute(routeSpec());
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      h.manager.observeKiloEvent(
        kiloEvent('session.created', { info: { id: 'ses_child', parentID: KILO_SESSION } })
      );
      const event = kiloEvent('permission.asked', {
        sessionID: kiloSessionId,
        id: 'p1',
        permission: 'read',
        patterns: ['apps/web/.env.test'],
      });
      h.manager.observeKiloEvent(event);
      h.manager.observeKiloEvent(event);
      await settle();

      expect(h.client(routeSpec()).permissionAnswers).toEqual([
        { permissionId: 'p1', response: 'always', message: undefined, directory: DIRECTORY },
      ]);

      expect(eventFrames(h.frames).filter(event => event.type === 'permission.asked')).toEqual([]);
      h.manager.observeKiloEvent(
        kiloEvent('permission.replied', { sessionID: kiloSessionId, requestID: 'p1' })
      );
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed' }]);
    }
  );

  it('does not answer unrelated permissions or user questions, or resume a question on an automatic permission reply', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(
      kiloEvent('permission.asked', { sessionID: 'ses_unrelated', id: 'p_other' })
    );
    h.manager.observeKiloEvent(kiloEvent('question.asked', { sessionID: KILO_SESSION, id: 'q1' }));
    h.manager.observeKiloEvent(
      kiloEvent('permission.asked', { sessionID: KILO_SESSION, id: 'p1' })
    );
    await settle();
    h.manager.observeKiloEvent(
      kiloEvent('permission.replied', { sessionID: KILO_SESSION, requestID: 'p1' })
    );

    expect(h.client(routeSpec()).permissionAnswers.map(answer => answer.permissionId)).toEqual([
      'p1',
    ]);
    expect(h.client(routeSpec()).questionAnswers).toEqual([]);
    expect(h.client(routeSpec()).questionRejections).toEqual([]);
    expect(eventFrames(h.frames).filter(event => event.type === 'question.asked')).toHaveLength(1);

    await h.manager.answer(SESSION_ID, { action: 'answer', questionId: 'q1', answers: [['yes']] });
  });

  it.each(['skillShell', 'sandboxEscalation'])(
    'keeps CLI-enforced %s human approvals interactive for web sessions',
    async flag => {
      const h = createHarness();
      const spec = routeSpec({ createdOnPlatform: 'cloud-agent-web' });
      h.registerRoute(spec);
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      h.manager.observeKiloEvent(
        kiloEvent('permission.asked', {
          sessionID: KILO_SESSION,
          id: 'p1',
          metadata: { [flag]: true },
        })
      );
      await settle();
      expect(h.client(spec).permissionAnswers).toEqual([]);
      expect(eventFrames(h.frames).filter(event => event.type === 'permission.asked')).toHaveLength(
        1
      );
    }
  );

  it.each(
    ['slack', 'github', 'security-agent', 'webhook', 'scheduled', undefined].flatMap(origin =>
      ['skillShell', 'sandboxEscalation'].map(flag => [origin, flag] as const)
    )
  )(
    'rejects CLI-enforced human approvals for unattended %s sessions (%s)',
    async (createdOnPlatform, flag) => {
      const h = createHarness();
      const spec = routeSpec({ createdOnPlatform });
      h.registerRoute(spec);
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      h.manager.observeKiloEvent(
        kiloEvent('permission.asked', {
          sessionID: KILO_SESSION,
          id: 'p1',
          metadata: { [flag]: true },
        })
      );
      h.manager.observeKiloEvent(
        kiloEvent('permission.asked', { sessionID: KILO_SESSION, id: 'p2' })
      );
      await settle();
      expect(h.client(spec).permissionAnswers).toEqual([
        {
          permissionId: 'p1',
          response: 'reject',
          message: expect.stringContaining(
            `${createdOnPlatform ?? 'unattended'} non-interactive mode`
          ),
          directory: DIRECTORY,
        },
        { permissionId: 'p2', response: 'always', message: undefined, directory: DIRECTORY },
      ]);
      expect(eventFrames(h.frames).filter(event => event.type === 'permission.asked')).toEqual([]);
      h.manager.observeKiloEvent(
        kiloEvent('permission.replied', { sessionID: KILO_SESSION, requestID: 'p1' })
      );
      h.manager.observeKiloEvent(
        kiloEvent('permission.replied', { sessionID: KILO_SESSION, requestID: 'p2' })
      );
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      expect(eventFrames(h.frames).filter(event => event.type === 'permission.replied')).toEqual(
        []
      );
      expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed' }]);
    }
  );

  it('surfaces a failed auto-approval instead of hiding the pending permission', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.client(routeSpec()).setPermissionImpl(async () => {
      throw new Error('reply unavailable');
    });
    h.manager.observeKiloEvent(
      kiloEvent('permission.asked', { sessionID: KILO_SESSION, id: 'p1' })
    );
    await settle();
    expect(eventFrames(h.frames).filter(event => event.type === 'permission.asked')).toHaveLength(
      1
    );

    expect(h.client(routeSpec()).permissionAnswers).toHaveLength(2);
    h.client(routeSpec()).setPermissionImpl(async () => true);
    await h.manager.answer(SESSION_ID, {
      action: 'permission',
      permissionId: 'p1',
      response: 'reject',
    });

    expect(h.logs.some(log => log.includes('automatic permission reply failed'))).toBe(true);
  });

  it('does not publish a stale permission after release while its reply was in flight', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    let rejectReply: ((error: Error) => void) | undefined;
    h.client(routeSpec()).setPermissionImpl(
      () =>
        new Promise((_resolve, reject) => {
          rejectReply = reject;
        })
    );
    h.manager.observeKiloEvent(
      kiloEvent('permission.asked', { sessionID: KILO_SESSION, id: 'p1' })
    );
    h.manager.release(SESSION_ID);
    rejectReply?.(new Error('reply unavailable'));
    await settle();
    expect(eventFrames(h.frames).filter(event => event.type === 'permission.asked')).toEqual([]);
  });

  it.each(
    ['code-review', 'security-remediation'].flatMap(origin =>
      [KILO_SESSION, 'ses_child'].map(id => [origin, id])
    )
  )(
    'rejects %s permissions from %s without approving or forwarding them',
    async (createdOnPlatform, kiloSessionId) => {
      const h = createHarness();
      const spec = routeSpec({ createdOnPlatform });
      h.registerRoute(spec);
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      h.manager.observeKiloEvent(
        kiloEvent('session.created', { info: { id: 'ses_child', parentID: KILO_SESSION } })
      );
      h.manager.observeKiloEvent(
        kiloEvent('permission.asked', {
          sessionID: kiloSessionId,
          id: 'p1',
          permission: 'edit',
          metadata: { skillShell: true },
        })
      );
      await settle();
      expect(h.client(spec).permissionAnswers).toMatchObject([
        {
          permissionId: 'p1',
          response: 'reject',
          directory: DIRECTORY,
          message: expect.stringContaining(`${createdOnPlatform} non-interactive mode`),
        },
      ]);
      expect(eventFrames(h.frames).filter(event => event.type === 'permission.asked')).toEqual([]);
    }
  );

  it.each([
    ['code-review', {}],
    ['security-remediation', {}],
    ...['slack', 'github', 'security-agent', 'webhook', 'scheduled', undefined].flatMap(origin =>
      ['skillShell', 'sandboxEscalation'].map(flag => [origin, { [flag]: true }] as const)
    ),
  ] as const)(
    'continues a %s turn when a later automatic rejection is already resolved (%j)',
    async (createdOnPlatform, metadata) => {
      const h = createHarness();
      const spec = routeSpec({ createdOnPlatform });
      h.registerRoute(spec);
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      let attempts = 0;
      h.client(spec).setPermissionImpl(async () => {
        attempts += 1;
        return attempts === 1;
      });
      for (const id of ['p1', 'p2']) {
        h.manager.observeKiloEvent(
          kiloEvent('permission.asked', { sessionID: KILO_SESSION, id, metadata })
        );
        await settle();
      }

      expect(h.client(spec).permissionAnswers).toMatchObject([
        { permissionId: 'p1', response: 'reject' },
        { permissionId: 'p2', response: 'reject' },
      ]);
      expect(attempts).toBe(2);
      expect(h.client(spec).aborts).toEqual([]);
      expect(outcomeFrames(h.frames)).toEqual([]);
      expect(eventFrames(h.frames).filter(event => event.type === 'permission.asked')).toEqual([]);
      expect(h.logs).toContain(
        `turn: automatic permission already resolved origin=${createdOnPlatform} sessionId=${SESSION_ID} permissionId=p2`
      );

      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed' }]);
      expect(h.client(spec).aborts).toEqual([]);
    }
  );

  it.each([
    ['code-review', {}, 'Code-review permission rejection failed'],
    ['security-remediation', {}, 'Security-remediation permission rejection failed'],
    ['webhook', { skillShell: true }, 'Webhook permission rejection failed'],
  ] as const)(
    'fails closed if a %s permission cannot be rejected',
    async (createdOnPlatform, metadata, reason) => {
      const h = createHarness();
      const spec = routeSpec({ createdOnPlatform });
      h.registerRoute(spec);
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      h.client(spec).setPermissionImpl(async () => {
        throw new Error('reply unavailable');
      });
      h.manager.observeKiloEvent(
        kiloEvent('permission.asked', { sessionID: KILO_SESSION, id: 'p1', metadata })
      );
      await settle();
      expect(h.client(spec).permissionAnswers).toHaveLength(2);
      expect(h.client(spec).aborts).toEqual([KILO_SESSION]);
      expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'failed', reason }]);
      expect(eventFrames(h.frames).filter(event => event.type === 'permission.asked')).toEqual([]);
    }
  );
});

describe('GitHub review publication recovery', () => {
  const reviewSpec = () =>
    routeSpec({
      createdOnPlatform: 'code-review',
      runtimeIsolation: 'per-session',
      githubReviewTarget: {
        repo: 'acme/widgets',
        pullRequestNumber: 42,
        appType: 'standard',
        botUserId: '123',
      },
    });
  // Kilo reports the assistant message before its parts.
  const assistantMessage = (sessionID = KILO_SESSION) =>
    kiloEvent('message.updated', {
      info: { sessionID, id: 'msg_assistant', role: 'assistant' },
    });
  const publicationPart = (state: Record<string, unknown>, sessionID = KILO_SESSION) =>
    kiloEvent('message.part.updated', {
      sessionID,
      part: {
        id: 'prt_publication',
        messageID: 'msg_assistant',
        sessionID,
        type: 'tool',
        callID: 'call_publication',
        tool: 'code_review_publish_review_summary',
        state,
      },
    });
  const publish = (
    manager: { observeKiloEvent(event: KiloFeedEvent): void },
    output: string,
    sessionID = KILO_SESSION
  ) => {
    manager.observeKiloEvent(assistantMessage(sessionID));
    manager.observeKiloEvent(publicationPart({ status: 'completed', output }, sessionID));
  };
  const publicationResults = (frames: ControlPlaneWrapperFrame[]) =>
    eventFrames(frames)
      .filter(event => event.type === CONTROL_PLANE_REVIEW_PUBLICATION_RESULT_EVENT)
      .map(event => event.properties);

  it.each(['success', 'reject', 'timeout'] as const)(
    'keeps the recovery HTTP boundary through its native close: %s',
    async result => {
      const h = createHarness();
      const spec = reviewSpec();
      h.registerRoute(spec);
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      const submission = Promise.withResolvers<void>();
      h.client(spec).setPromptImpl(() => submission.promise);
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      expect(h.client(spec).drains).toHaveLength(1);
      expect(h.timeouts.some(timer => timer.ms === 15_000 && !timer.cancelled)).toBe(true);
      expect(outcomeFrames(h.frames)).toEqual([]);
      if (result === 'success') submission.resolve();
      if (result === 'reject') submission.reject(new Error('recovery rejected'));
      if (result === 'timeout') h.fireTimeout(15_000);
      await settle();
      expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm1' }]);
      expect(h.client(spec).prompts).toHaveLength(2);
      expect(h.client(spec).aborts).toHaveLength(result === 'success' ? 0 : 1);
      expect(h.client(spec).drains).toHaveLength(result === 'success' ? 2 : 3);
    }
  );

  it('skips an abandoned recovery abort after newer admission and preserves its eligible close', async () => {
    const h = createHarness();
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    const submission = Promise.withResolvers<void>();
    h.client(spec).setPromptImpl(opts =>
      opts.messageId === 'm2' ? Promise.resolve() : submission.promise
    );
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    h.fireTimeout(15_000);
    await settle();
    expect(h.client(spec).aborts).toEqual([]);
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm2' }]);
    submission.resolve();
  });

  it('accepts intake during cleanup but holds dispatch through abort and matching cleanup marker', async () => {
    const h = createHarness();
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.client(spec).setPromptImpl(() => new Promise(() => {}));
    const abort = Promise.withResolvers<boolean>();
    h.client(spec).setAbortImpl(() => abort.promise);
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    h.fireTimeout(15_000);
    await settle();
    h.client(spec).setPromptImpl(async () => {});
    h.client(spec).setAutomaticDrainMarker(false);
    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    expect(h.client(spec).prompts).toHaveLength(2);
    abort.resolve(true);
    await settle();
    expect(h.client(spec).prompts).toHaveLength(2);
    h.manager.observeKiloEvent(
      kiloEvent('session.error', {
        sessionID: KILO_SESSION,
        error: { name: 'MessageAbortedError' },
      })
    );
    h.manager.observeKiloEvent(
      kiloEvent('session.turn.close', { sessionID: KILO_SESSION, reason: 'interrupted' })
    );
    h.manager.observeKiloEvent(kiloEvent('session.drain.interrupted', { sessionID: KILO_SESSION }));
    h.manager.observeKiloEvent(
      kiloEvent(
        'session.drained',
        { sessionID: KILO_SESSION, token: h.client(spec).drains.at(-1)?.token },
        runtimeKey(spec)
      )
    );
    await settle();
    expect(outcomeFrames(h.frames)).toEqual([]);
    expect(
      h
        .client(spec)
        .prompts.map(prompt => prompt.messageId)
        .at(-1)
    ).toBe('m2');
    h.client(spec).setAutomaticDrainMarker(true);
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm2' }]);
  });

  it.each(['false', 'hang', 'confirmation', 'feed gap', 'restart'] as const)(
    'bounds unsuccessful publication cleanup: %s',
    async failure => {
      const h = createHarness();
      const spec = reviewSpec();
      h.registerRoute(spec);
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      h.client(spec).setPromptImpl(() => new Promise(() => {}));
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      h.client(spec).setAbortImpl(async () =>
        failure === 'false'
          ? false
          : failure === 'hang' || failure === 'restart'
            ? new Promise(() => {})
            : true
      );
      h.client(spec).setDrainImpl(() => new Promise(() => {}));
      h.fireTimeout(15_000);
      await settle();
      if (failure === 'feed gap') {
        h.manager.onFeedInterrupted('rt', runtimeKey(spec));
        h.setExecutionTree(KILO_SESSION, undefined);
        h.manager.refreshActivity(runtimeKey(spec));
      }
      if (failure === 'hang') h.fireTimeout(10_000);
      if (failure === 'confirmation' || failure === 'feed gap') {
        for (let attempt = 0; attempt < 3; attempt++) {
          h.fireTimeout(10_000);
          await settle();
          if (attempt < 2) {
            h.fireTimeout((attempt + 1) * 1_000);
            await settle();
          }
        }
      }
      if (failure === 'restart') {
        h.retireClient(spec);
        h.manager.onRuntimeRestart({ directory: DIRECTORY, key: runtimeKey(spec), reason: 'exit' });
      }
      await settle();
      expect(outcomeFrames(h.frames)).toMatchObject([
        failure === 'restart'
          ? { status: 'completed' }
          : { status: 'failed', reason: 'completion_unconfirmed' },
      ]);
      expect(h.timeouts.every(timer => timer.cancelled)).toBe(true);
      expect(h.manager.hasPendingWork()).toBe(false);
    }
  );

  it('recovers a missing publication once before finalization, keeping the admitted message identity', async () => {
    const h = createHarness();
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toEqual([]);
    expect(h.client(spec).prompts).toHaveLength(2);
    expect(h.client(spec).prompts[1].prompt).toContain('code_review_publish_review_summary');
    expect(h.client(spec).prompts[1].messageId).toMatch(/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    expect(h.client(spec).prompts[1].model).toEqual(h.client(spec).prompts[0].model);
    publish(h.manager, '{"verified":true,"commentId":99}');
    h.manager.observeKiloEvent(
      kiloEvent('session.status', {
        sessionID: KILO_SESSION,
        status: { type: 'idle' },
        gateResult: 'pass',
      })
    );
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'completed', lastMessageId: 'm1', gateResult: 'pass' },
    ]);
    expect(h.client(spec).prompts).toHaveLength(2);
  });

  it('does not recover an already verified publication', async () => {
    const h = createHarness();
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    publish(h.manager, '{"verified":true,"commentId":99}');
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(h.client(spec).prompts).toHaveLength(1);
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed' }]);
  });

  it('reports a verified publication once without its comment id', async () => {
    const h = createHarness();
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    publish(h.manager, '{"verified":true,"commentId":99}');
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(publicationResults(h.frames)).toEqual([{ signal: 'verified', recovery: 'sealed' }]);
    expect(JSON.stringify(publicationResults(h.frames))).not.toContain('99');
  });

  it('reports prompted then sealed when the publish tool was never called', async () => {
    const h = createHarness();
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(h.client(spec).prompts).toHaveLength(2);
    expect(publicationResults(h.frames)).toEqual([
      { signal: 'absent', recovery: 'prompted' },
      { signal: 'absent', recovery: 'sealed' },
    ]);
  });

  it('reports a terminal publish tool error by its code only', async () => {
    const h = createHarness();
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(assistantMessage());
    h.manager.observeKiloEvent(
      publicationPart({ status: 'error', error: 'rate_limited: provider detail' })
    );
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(publicationResults(h.frames)).toEqual([
      { signal: 'error', errorCode: 'rate_limited', recovery: 'sealed' },
    ]);
    expect(JSON.stringify(publicationResults(h.frames))).not.toContain('provider detail');
  });

  it('reports an unknown tool error as unverified and prompts once', async () => {
    const h = createHarness();
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(assistantMessage());
    h.manager.observeKiloEvent(
      publicationPart({ status: 'error', error: 'transport closed unexpectedly' })
    );
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(publicationResults(h.frames)).toEqual([
      { signal: 'error', errorCode: 'unverified', recovery: 'prompted' },
    ]);
    expect(JSON.stringify(publicationResults(h.frames))).not.toContain(
      'transport closed unexpectedly'
    );
  });

  it('reports a completed call without a usable result as unverified, not absent', async () => {
    const h = createHarness();
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(assistantMessage());
    h.manager.observeKiloEvent(
      publicationPart({ status: 'completed', output: '{"verified":false}' })
    );
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(publicationResults(h.frames)).toEqual([
      { signal: 'error', errorCode: 'unverified', recovery: 'prompted' },
    ]);
  });

  it('reports an observed call without a terminal result as unverified, not absent', async () => {
    const h = createHarness();
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(assistantMessage());
    h.manager.observeKiloEvent(publicationPart({ status: 'running' }));
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(publicationResults(h.frames)).toEqual([
      { signal: 'error', errorCode: 'unverified', recovery: 'prompted' },
    ]);
  });

  it('reports an interrupted observation as unverified when no result is known', async () => {
    const h = createHarness({ nativeDrain: false });
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.onFeedInterrupted('rt', runtimeKey(spec));
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(publicationResults(h.frames)).toEqual([
      { signal: 'error', errorCode: 'unverified', recovery: 'prompted' },
    ]);
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(publicationResults(h.frames)).toEqual([
      { signal: 'error', errorCode: 'unverified', recovery: 'prompted' },
      { signal: 'error', errorCode: 'unverified', recovery: 'sealed' },
    ]);
  });

  it('reports a final sealed result when the recovery turn fails', async () => {
    const h = createHarness();
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(publicationResults(h.frames)).toEqual([{ signal: 'absent', recovery: 'prompted' }]);

    const errored = kilo2MessageActivity(
      KILO_SESSION,
      kilo2MessageSchema.parse({
        id: 'msg_failed',
        type: 'assistant',
        time: { created: 1, completed: 2 },
        error: { type: 'provider.unknown', message: 'Request failed' },
      })
    );
    if (!errored) throw new Error('Expected assistant activity');
    h.manager.observeActivity({
      activity: { type: 'message', message: errored },
      nativeRuntimeId: 'rt',
      runtimeKey: runtimeKey(spec),
    });
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'failed' }]);
    expect(publicationResults(h.frames)).toEqual([
      { signal: 'absent', recovery: 'prompted' },
      { signal: 'absent', recovery: 'sealed' },
    ]);
  });

  it('reports a final sealed result when a v1 recovery turn fails', async () => {
    const h = createHarness({ nativeDrain: false });
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(publicationResults(h.frames)).toEqual([{ signal: 'absent', recovery: 'prompted' }]);

    h.manager.observeKiloEvent(
      kiloEvent('message.updated', {
        info: {
          sessionID: KILO_SESSION,
          id: 'msg_failed',
          role: 'assistant',
          error: {
            name: 'APIError',
            data: { statusCode: 503, message: 'Assistant service is unavailable' },
          },
        },
      })
    );
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'failed' }]);
    expect(publicationResults(h.frames)).toEqual([
      { signal: 'absent', recovery: 'prompted' },
      { signal: 'absent', recovery: 'sealed' },
    ]);
  });

  it('keeps a verified signal when the turn settles as failed before recovery', async () => {
    const h = createHarness();
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    publish(h.manager, '{"verified":true,"commentId":99}');
    const errored = kilo2MessageActivity(
      KILO_SESSION,
      kilo2MessageSchema.parse({
        id: 'msg_failed',
        type: 'assistant',
        time: { created: 3, completed: 4 },
        error: { type: 'provider.unknown', message: 'Request failed' },
      })
    );
    if (!errored) throw new Error('Expected assistant activity');
    h.manager.observeActivity({
      activity: { type: 'message', message: errored },
      nativeRuntimeId: 'rt',
      runtimeKey: runtimeKey(spec),
    });
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'failed' }]);
    expect(publicationResults(h.frames)).toEqual([{ signal: 'verified', recovery: 'sealed' }]);
  });

  it.each([
    [
      { type: 'provider.quota', message: 'Request failed', status: 402 },
      'insufficient_credits',
      undefined,
    ],
    [
      { type: 'provider.quota', message: 'Request failed', status: 402.5 },
      'insufficient_credits',
      undefined,
    ],
    [{ type: 'provider.rate-limit', message: 'Request failed' }, 'rate_limited', undefined],
    [
      { type: 'provider.future-error', message: 'Request failed' },
      'unknown',
      'provider.future-error',
    ],
  ] as const)(
    'reports Kilo v2 assistant error %j as %s when the root closes completed',
    async (error, assistantReason, assistantUnknownSubtype) => {
      const h = createHarness();
      const spec = reviewSpec();
      h.registerRoute(spec);
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();

      const message = kilo2MessageActivity(
        KILO_SESSION,
        kilo2MessageSchema.parse({
          id: 'msg_assistant',
          type: 'assistant',
          time: { created: 1, completed: 2 },
          error,
        })
      );
      if (!message) throw new Error('Expected assistant activity');
      h.manager.observeActivity({
        activity: { type: 'message', message },
        nativeRuntimeId: 'rt',
        runtimeKey: runtimeKey(spec),
      });
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();

      const frames = outcomeFrames(h.frames);
      expect(frames).toMatchObject([
        {
          status: 'failed',
          assistantReason,
          lastMessageId: 'm1',
          ...(assistantUnknownSubtype === undefined ? {} : { assistantUnknownSubtype }),
        },
      ]);
      if (assistantUnknownSubtype === undefined)
        expect(frames[0]).not.toHaveProperty('assistantUnknownSubtype');
      expect(h.client(spec).prompts).toHaveLength(1);
    }
  );

  it('reports the native subtype when a turn closes with an unclassified Kilo error', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(
      kiloEvent('session.turn.close', {
        sessionID: KILO_SESSION,
        reason: 'error',
        error: nativeTurnError({ type: 'tool.input-incomplete', message: 'Request failed' }),
      })
    );
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([
      {
        status: 'failed',
        assistantReason: 'unknown',
        assistantUnknownSubtype: 'tool.input-incomplete',
        lastMessageId: 'm1',
      },
    ]);
  });

  it.each(['none', 'older message update', 'older text delta'] as const)(
    'completes after assistant recovery with late activity: %s',
    async lateActivity => {
      const h = createHarness();
      const spec = reviewSpec();
      h.registerRoute(spec);
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();

      const errored = kilo2MessageActivity(
        KILO_SESSION,
        kilo2MessageSchema.parse({
          id: 'msg_failed',
          type: 'assistant',
          time: { created: 1, completed: 2 },
          error: { type: 'provider.unknown', message: 'Request failed', status: 200 },
        })
      );
      const recovered = kilo2MessageActivity(
        KILO_SESSION,
        kilo2MessageSchema.parse({
          id: 'msg_recovered',
          type: 'assistant',
          time: { created: 3, completed: 4 },
        })
      );
      if (!errored || !recovered) throw new Error('Expected assistant activity');
      h.manager.observeActivity({
        activity: { type: 'message', message: errored },
        nativeRuntimeId: 'rt',
        runtimeKey: runtimeKey(spec),
      });
      h.manager.observeActivity({
        activity: { type: 'message', message: recovered },
        nativeRuntimeId: 'rt',
        runtimeKey: runtimeKey(spec),
      });
      h.manager.observeActivity({
        activity: {
          type: 'part',
          part: {
            sessionId: KILO_SESSION,
            messageId: 'msg_recovered',
            id: 'prt_publication',
            kind: 'tool',
            tool: {
              callId: 'call_publication',
              name: 'code_review_publish_review_summary',
              status: 'completed',
              interactive: false,
              output: '{"verified":true,"commentId":99}',
            },
          },
        },
        nativeRuntimeId: 'rt',
        runtimeKey: runtimeKey(spec),
      });
      if (lateActivity === 'older message update') {
        h.manager.observeActivity({
          activity: {
            type: 'message',
            message: { ...errored, time: { created: 1, completed: 5 } },
          },
          nativeRuntimeId: 'rt',
          runtimeKey: runtimeKey(spec),
        });
        h.manager.observeActivity({
          activity: {
            type: 'part',
            part: {
              sessionId: KILO_SESSION,
              messageId: errored.id,
              id: 'prt_failed_publication',
              kind: 'tool',
              tool: {
                callId: 'call_failed_publication',
                name: 'code_review_publish_review_summary',
                status: 'error',
                interactive: false,
                error: 'unverified: publication not confirmed',
              },
            },
          },
          nativeRuntimeId: 'rt',
          runtimeKey: runtimeKey(spec),
        });
      }
      if (lateActivity === 'older text delta') {
        h.manager.observeActivity({
          activity: {
            type: 'delta',
            sessionId: KILO_SESSION,
            messageId: errored.id,
            partId: 'prt_failed_text',
            text: 'The model reached its output limit. No actionable output was produced.',
          },
          nativeRuntimeId: 'rt',
          runtimeKey: runtimeKey(spec),
        });
      }
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();

      expect(h.client(spec).prompts).toHaveLength(1);
      expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm1' }]);
    }
  );

  it('still fails when the terminal assistant message carries the only error', async () => {
    const h = createHarness();
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();

    const errored = kilo2MessageActivity(
      KILO_SESSION,
      kilo2MessageSchema.parse({
        id: 'msg_failed',
        type: 'assistant',
        time: { created: 1, completed: 2 },
        error: { type: 'provider.unknown', message: 'Request failed' },
      })
    );
    if (!errored) throw new Error('Expected assistant activity');
    h.manager.observeActivity({
      activity: { type: 'message', message: errored },
      nativeRuntimeId: 'rt',
      runtimeKey: runtimeKey(spec),
    });
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();

    expect(h.client(spec).prompts).toHaveLength(1);
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'failed', assistantReason: 'provider_unavailable', lastMessageId: 'm1' },
    ]);
  });

  it('keeps v1 finalization completing after an older completion-only error update', async () => {
    const h = createHarness({ nativeDrain: false });
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    const errored = {
      sessionID: KILO_SESSION,
      id: 'msg_failed',
      role: 'assistant',
      error: {
        name: 'APIError',
        data: { statusCode: 503, message: 'Assistant service is unavailable' },
      },
    };
    h.manager.observeKiloEvent(
      kiloEvent('message.updated', { info: { ...errored, time: { created: 1 } } })
    );
    h.manager.observeKiloEvent(
      kiloEvent('message.updated', {
        info: {
          sessionID: KILO_SESSION,
          id: 'msg_assistant',
          role: 'assistant',
          time: { created: 2 },
        },
      })
    );
    h.manager.observeKiloEvent(
      publicationPart({ status: 'completed', output: '{"verified":true,"commentId":99}' })
    );
    h.manager.observeKiloEvent(
      kiloEvent('message.updated', { info: { ...errored, time: { completed: 3 } } })
    );
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(h.client(spec).prompts).toHaveLength(1);
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm1' }]);
  });

  it('keeps the output-limit failure when the same message is re-reported without an error', async () => {
    const h = createHarness({ nativeDrain: false });
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(assistantMessage());
    h.manager.observeKiloEvent(
      kiloEvent('message.part.delta', {
        sessionID: KILO_SESSION,
        messageID: 'msg_assistant',
        partID: 'text1',
        delta: 'The model reached its output limit. No actionable output was produced.',
      })
    );
    h.manager.observeKiloEvent(assistantMessage());
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(h.client(spec).prompts).toHaveLength(1);
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'failed', assistantReason: 'output_limit' },
    ]);
  });

  it('settles recovery only after native proof when its close precedes reconciliation', async () => {
    const h = createHarness();
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(h.client(spec).prompts).toHaveLength(2);
    const http = Promise.withResolvers<boolean>();
    h.client(spec).setDrainImpl(() => http.promise);
    h.setState(KILO_SESSION, runningState);
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toEqual([]);
    h.setState(KILO_SESSION, undefined);
    h.manager.refreshActivity(runtimeKey(spec));
    await settle();
    expect(outcomeFrames(h.frames)).toEqual([]);
    http.resolve(true);
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed' }]);
    expect(h.client(spec).prompts).toHaveLength(2);
  });

  it('does not fail the original review on assistant-aborted events from an abandoned recovery', async () => {
    const h = createHarness();
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.client(spec).setPromptImpl(() => new Promise(() => {}));
    h.client(spec).setAbortImpl(async () => {
      h.manager.observeKiloEvent(
        kiloEvent('message.updated', {
          info: {
            sessionID: KILO_SESSION,
            id: 'recovery1',
            role: 'assistant',
            error: { name: 'MessageAbortedError' },
          },
        })
      );
      h.manager.observeKiloEvent(
        kiloEvent('session.error', {
          sessionID: KILO_SESSION,
          error: { name: 'MessageAbortedError' },
        })
      );
      h.manager.observeKiloEvent(
        kiloEvent('session.turn.close', { sessionID: KILO_SESSION, reason: 'interrupted' })
      );
      return true;
    });
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    h.timeouts.find(timeout => timeout.ms === 15_000 && !timeout.cancelled)?.handler();
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed' }]);
  });

  it.each(['locked', 'rate_limited', 'scan_limit', 'forbidden', 'misconfigured'])(
    'does not reprompt after terminal publisher error %s',
    async code => {
      const h = createHarness();
      const spec = reviewSpec();
      h.registerRoute(spec);
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      h.manager.observeKiloEvent(assistantMessage());
      h.manager.observeKiloEvent(
        publicationPart({ status: 'error', error: `${code}: publication unavailable` })
      );
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      expect(h.client(spec).prompts).toHaveLength(1);
      expect(outcomeFrames(h.frames)).toHaveLength(1);
    }
  );

  it('seals after one unverified recovery rather than looping', async () => {
    const h = createHarness();
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    publish(h.manager, '{"verified":false}');
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    publish(h.manager, '{"verified":false}');
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(h.client(spec).prompts).toHaveLength(2);
    expect(outcomeFrames(h.frames)).toHaveLength(1);
  });

  it('does not mistake a descendant publication for a verified root review', async () => {
    const h = createHarness();
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(
      kiloEvent('session.created', { info: { id: 'ses_child', parentID: KILO_SESSION } })
    );
    publish(h.manager, '{"verified":true,"commentId":99}', 'ses_child');
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(h.client(spec).prompts).toHaveLength(2);
    h.manager.abort(SESSION_ID);
  });

  it('never recovers a turn that reached its output limit with no actionable output', async () => {
    const h = createHarness();
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(assistantMessage());
    h.manager.observeKiloEvent(
      kiloEvent('message.part.delta', {
        sessionID: KILO_SESSION,
        messageID: 'msg_assistant',
        partID: 'text1',
        delta: 'The model reached its output limit. ',
      })
    );
    h.manager.observeKiloEvent(
      kiloEvent('message.part.delta', {
        sessionID: KILO_SESSION,
        messageID: 'msg_assistant',
        partID: 'text1',
        delta: 'No actionable output was produced.',
      })
    );
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(h.client(spec).prompts).toHaveLength(1);
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'failed', assistantReason: 'output_limit' },
    ]);
  });

  it('does not treat user-quoted output-limit notices as assistant failures', async () => {
    const h = createHarness();
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(
      kiloEvent('message.updated', { info: { sessionID: KILO_SESSION, id: 'user1', role: 'user' } })
    );
    h.manager.observeKiloEvent(
      kiloEvent('message.part.updated', {
        sessionID: KILO_SESSION,
        part: {
          id: 'text1',
          messageID: 'user1',
          type: 'text',
          text: 'The model reached its output limit. No actionable output was produced.',
        },
      })
    );
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(h.client(spec).prompts).toHaveLength(2);
    expect(outcomeFrames(h.frames)).toEqual([]);
    h.manager.abort(SESSION_ID);
  });

  it('does not recover or publish after a root assistant error', async () => {
    const h = createHarness();
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(
      kiloEvent('message.updated', {
        info: {
          sessionID: KILO_SESSION,
          id: 'assistant1',
          role: 'assistant',
          error: { name: 'MessageOutputLengthError' },
        },
      })
    );
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(h.client(spec).prompts).toHaveLength(1);
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'failed', assistantReason: 'output_limit' },
    ]);
  });

  it('cancels an outstanding recovery submission when the route is released', async () => {
    const h = createHarness();
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.client(spec).setPromptImpl(() => new Promise(() => {}));
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    const recovery = h.client(spec).prompts[1];
    h.manager.release(SESSION_ID);
    expect(recovery.signal?.aborted).toBe(true);
    expect(
      h.timeouts.filter(timeout => timeout.ms === 15_000).every(timeout => timeout.cancelled)
    ).toBe(true);
    expect(outcomeFrames(h.frames)).toEqual([]);
  });

  it('bounds recovery submission at 15 seconds and releases the admitted turn', async () => {
    const h = createHarness();
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.client(spec).setPromptImpl(() => new Promise(() => {}));
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    const deadline = h.timeouts.find(timeout => timeout.ms === 15_000 && !timeout.cancelled);
    expect(deadline).toBeDefined();
    deadline?.handler();
    await settle();
    expect(h.client(spec).aborts).toEqual([KILO_SESSION]);
    expect(outcomeFrames(h.frames)).toHaveLength(1);
  });
});

describe('GitLab review publication recovery', () => {
  function recoveryWarnings(frames: ControlPlaneWrapperFrame[]) {
    return eventFrames(frames).filter(
      event => event.properties.gitLabReviewRecoveryWarning !== undefined
    );
  }
  const gitlabReviewSpec = () =>
    routeSpec({
      createdOnPlatform: 'code-review',
      runtimeIsolation: 'per-session',
      reviewPublicationTarget: {
        platform: 'gitlab',
        projectPath: 'acme/widgets',
        mergeRequestIid: 7,
      },
    });
  const glabPost = (command: string, exit: number, key: string) => ({
    activity: {
      type: 'part' as const,
      part: {
        sessionId: KILO_SESSION,
        messageId: 'msg_assistant',
        id: 'prt_glab',
        kind: 'tool' as const,
        tool: {
          callId: 'call_glab',
          name: 'bash',
          status: 'completed' as const,
          interactive: false,
          command,
          exit,
        },
      },
    },
    nativeRuntimeId: 'rt',
    runtimeKey: key,
  });
  const assistantActivity = (key: string) => ({
    activity: {
      type: 'message' as const,
      message: { sessionId: KILO_SESSION, id: 'msg_assistant', role: 'assistant' as const },
    },
    nativeRuntimeId: 'rt',
    runtimeKey: key,
  });
  /** A true assistant turn: the message, then the text parts the harness streams. */
  const replayAssistantText = (key: string, texts: string[]) => [
    assistantActivity(key),
    ...texts.map((text, index) => ({
      activity: {
        type: 'part' as const,
        part: {
          sessionId: KILO_SESSION,
          messageId: 'msg_assistant',
          id: `prt_text_${index}`,
          kind: 'text' as const,
          text,
        },
      },
      nativeRuntimeId: 'rt',
      runtimeKey: key,
    })),
  ];

  it('sends one GitLab nudge with no GitHub wording, then seals on the next close', async () => {
    const h = createHarness();
    const spec = gitlabReviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toEqual([]);
    expect(h.client(spec).prompts).toHaveLength(2);
    const nudge = h.client(spec).prompts[1];
    expect(nudge.prompt).toContain('The turn ended before the review finished');
    expect(nudge.prompt).not.toContain('code_review_publish_review_summary');
    expect(nudge.messageId).toMatch(/^msg_/);
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm1' }]);
    expect(h.client(spec).prompts).toHaveLength(2);
    expect(recoveryWarnings(h.frames)).toEqual([
      {
        type: 'error',
        properties: {
          error: 'Review summary was not verified as published',
          fatal: false,
          gitLabReviewRecoveryWarning: 'unverified',
          reviewPublicationRecoveryProvider: 'gitlab',
        },
      },
    ]);
    expect(
      eventFrames(h.frames).filter(
        event => event.type === CONTROL_PLANE_REVIEW_PUBLICATION_RESULT_EVENT
      )
    ).toEqual([]);
  });

  it('suppresses the nudge on the canonical prompt here-doc post after a text-only turn', async () => {
    const h = createHarness();
    const spec = gitlabReviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    for (const activity of replayAssistantText(runtimeKey(spec), [
      'Publishing the review summary.',
    ]))
      h.manager.observeActivity(activity);
    const post = [
      'glab api --method POST "projects/acme%2Fwidgets/merge_requests/7/notes" \\',
      '  -H "Content-Type: application/json" --input - << \'EOF\'',
      '{"body":"<!-- kilo-review -->\\n## Code Review Summary"}',
      'EOF',
    ].join('\n');
    h.manager.observeActivity(glabPost(post, 0, runtimeKey(spec)));
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(h.client(spec).prompts).toHaveLength(1);
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed' }]);
  });

  it('does not nudge a failed GitLab turn whose text-only output reports no actionable output', async () => {
    const h = createHarness();
    const spec = gitlabReviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    for (const activity of replayAssistantText(runtimeKey(spec), [
      'The model reached its output limit. No actionable output was produced.',
    ]))
      h.manager.observeActivity(activity);
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(h.client(spec).prompts).toHaveLength(1);
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'failed', lastMessageId: 'm1' }]);
  });

  it('keeps the nudge when the glab post targets another merge request', async () => {
    const h = createHarness();
    const spec = gitlabReviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeActivity(assistantActivity(runtimeKey(spec)));
    h.manager.observeActivity(
      glabPost(
        'glab api --method POST projects/acme/widgets/merge_requests/8/notes --input /tmp/n.json',
        0,
        runtimeKey(spec)
      )
    );
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(h.client(spec).prompts).toHaveLength(2);
  });

  it.each(['reject', 'timeout'] as const)(
    'does not retry a failed GitLab recovery: %s',
    async result => {
      const h = createHarness();
      const spec = gitlabReviewSpec();
      h.registerRoute(spec);
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      const submission = Promise.withResolvers<void>();
      h.client(spec).setPromptImpl(opts =>
        opts.messageId === 'm1' ? Promise.resolve() : submission.promise
      );
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      expect(h.client(spec).prompts).toHaveLength(2);
      if (result === 'reject') submission.reject(new Error('provider response fixture'));
      else h.fireTimeout(15_000);
      await settle();
      expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm1' }]);
      expect(h.client(spec).prompts).toHaveLength(2);
      expect(recoveryWarnings(h.frames)).toEqual([
        {
          type: 'error',
          properties: {
            error:
              result === 'reject'
                ? 'Review publication recovery submission failed'
                : 'Review publication recovery submission timed out',
            fatal: false,
            gitLabReviewRecoveryWarning:
              result === 'reject' ? 'submission_rejected' : 'submission_timeout',
            reviewPublicationRecoveryProvider: 'gitlab',
          },
        },
      ]);
    }
  );
});

describe('Bitbucket review publication recovery', () => {
  const SCRATCH = '/tmp/bb-00000000-0000-4000-8000-000000000001/input.json';
  const bitbucketReviewSpec = () =>
    routeSpec({
      createdOnPlatform: 'code-review',
      runtimeIsolation: 'per-session',
      env: {
        KILO_BITBUCKET_REVIEW_TARGET: JSON.stringify({
          pullRequestId: 42,
          expectedHeadSha: 'a'.repeat(40),
        }),
      },
    });
  const SUMMARY_RESPONSE = JSON.stringify({
    id: 501,
    content: { raw: '## Code Review Summary\n\n**Status:** No Issues Found' },
    user: { kind: 'workspace_access_token' },
  });
  const INLINE_RESPONSE = JSON.stringify({
    id: 502,
    content: { raw: '**WARNING:** Changed line' },
    inline: { path: 'src/widget.ts', to: 42 },
    user: { kind: 'workspace_access_token' },
  });
  const bitbucketPost = (command: string, exit: number, key: string, output?: string) => ({
    activity: {
      type: 'part' as const,
      part: {
        sessionId: KILO_SESSION,
        messageId: 'msg_assistant',
        id: 'prt_bb',
        kind: 'tool' as const,
        tool: {
          callId: 'call_bb',
          name: 'bash',
          status: 'completed' as const,
          interactive: false,
          command,
          exit,
          ...(output === undefined ? {} : { output }),
        },
      },
    },
    nativeRuntimeId: 'rt',
    runtimeKey: key,
  });

  const bitbucketWarnings = (frames: ControlPlaneWrapperFrame[]) =>
    eventFrames(frames).filter(
      event => event.properties.reviewPublicationRecoveryProvider === 'bitbucket'
    );
  const recoveryFailedWarning = {
    type: 'error',
    properties: {
      error: 'Review publication recovery failed',
      fatal: false,
      gitLabReviewRecoveryWarning: 'recovery_failed',
      reviewPublicationRecoveryProvider: 'bitbucket',
      reviewPublicationSummaryWrite: 'not_attempted',
    },
  };

  it('sends one Bitbucket summary nudge, then seals on the next close', async () => {
    const h = createHarness();
    const spec = bitbucketReviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toEqual([]);
    expect(h.client(spec).prompts).toHaveLength(2);
    const nudge = h.client(spec).prompts[1];
    expect(nudge.prompt).toContain('The turn ended before the review summary was published');
    expect(nudge.prompt).toContain('run the instructed summary command exactly once');
    expect(nudge.prompt).not.toContain('code_review_publish_review_summary');
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm1' }]);
    expect(h.client(spec).prompts).toHaveLength(2);
    expect(
      eventFrames(h.frames).filter(
        event =>
          event.properties.gitLabReviewRecoveryWarning !== undefined &&
          event.properties.reviewPublicationRecoveryProvider === 'bitbucket'
      )
    ).toEqual([
      {
        type: 'error',
        properties: {
          error: 'Review summary was not verified as published',
          fatal: false,
          gitLabReviewRecoveryWarning: 'unverified',
          reviewPublicationRecoveryProvider: 'bitbucket',
          reviewPublicationSummaryWrite: 'not_attempted',
        },
      },
    ]);
  });

  it('records a summary write that exited non-zero in the seal warning', async () => {
    const h = createHarness();
    const spec = bitbucketReviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeActivity({
      activity: {
        type: 'message',
        message: { sessionId: KILO_SESSION, id: 'msg_assistant', role: 'assistant' },
      },
      nativeRuntimeId: 'rt',
      runtimeKey: runtimeKey(spec),
    });
    h.manager.observeActivity(
      bitbucketPost(
        `bb comments create 42 --input - < ${SCRATCH}`,
        1,
        runtimeKey(spec),
        `provider-body-secret\nbb: diffstat_file_limit_exceeded\n`
      )
    );
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(h.client(spec).prompts).toHaveLength(2);
    expect(
      eventFrames(h.frames).filter(
        event =>
          event.properties.gitLabReviewRecoveryWarning !== undefined &&
          event.properties.reviewPublicationRecoveryProvider === 'bitbucket'
      )
    ).toEqual([
      {
        type: 'error',
        properties: {
          error: 'Review summary was not verified as published',
          fatal: false,
          gitLabReviewRecoveryWarning: 'unverified',
          reviewPublicationRecoveryProvider: 'bitbucket',
          reviewPublicationSummaryWrite: 'attempted_exit_nonzero',
          reviewPublicationSummaryWriteErrorClass: 'diffstat_limit',
        },
      },
    ]);
    expect(JSON.stringify(h.frames)).not.toContain('provider-body-secret');
    expect(JSON.stringify(h.frames)).not.toContain('bb:');
  });

  it('records a zero-exit write the classifier did not credit', async () => {
    const h = createHarness();
    const spec = bitbucketReviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeActivity({
      activity: {
        type: 'message',
        message: { sessionId: KILO_SESSION, id: 'msg_assistant', role: 'assistant' },
      },
      nativeRuntimeId: 'rt',
      runtimeKey: runtimeKey(spec),
    });
    h.manager.observeActivity(
      bitbucketPost(
        `bb comments create 42 --input - < ${SCRATCH}`,
        0,
        runtimeKey(spec),
        INLINE_RESPONSE
      )
    );
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(h.client(spec).prompts).toHaveLength(2);
    expect(
      eventFrames(h.frames).filter(
        event =>
          event.properties.gitLabReviewRecoveryWarning !== undefined &&
          event.properties.reviewPublicationRecoveryProvider === 'bitbucket'
      )
    ).toEqual([
      {
        type: 'error',
        properties: {
          error: 'Review summary was not verified as published',
          fatal: false,
          gitLabReviewRecoveryWarning: 'unverified',
          reviewPublicationRecoveryProvider: 'bitbucket',
          reviewPublicationSummaryWrite: 'attempted_exit_zero',
        },
      },
    ]);
  });

  it('records the stop signal when the recovery turn fails after a non-zero write', async () => {
    const h = createHarness();
    const spec = bitbucketReviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(h.client(spec).prompts).toHaveLength(2);
    h.manager.observeActivity({
      activity: {
        type: 'message',
        message: { sessionId: KILO_SESSION, id: 'msg_assistant', role: 'assistant' },
      },
      nativeRuntimeId: 'rt',
      runtimeKey: runtimeKey(spec),
    });
    h.manager.observeActivity(
      bitbucketPost(
        `bb comments create 42 --input - < ${SCRATCH}`,
        1,
        runtimeKey(spec),
        SUMMARY_RESPONSE
      )
    );
    // The recovery turn fails after the failed write, so the review stays completed.
    h.manager.observeKiloEvent(
      kiloEvent('session.turn.close', {
        sessionID: KILO_SESSION,
        reason: 'error',
        error: {
          name: 'APIError',
          data: { statusCode: 503, message: 'Assistant service is unavailable' },
        },
      })
    );
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed' }]);
    expect(bitbucketWarnings(h.frames)).toEqual([
      {
        type: 'error',
        properties: {
          error: 'Review publication recovery failed',
          fatal: false,
          gitLabReviewRecoveryWarning: 'recovery_failed',
          reviewPublicationRecoveryProvider: 'bitbucket',
          reviewPublicationSummaryWrite: 'attempted_exit_nonzero',
          reviewPublicationSummaryWriteErrorClass: 'unknown',
        },
      },
    ]);
  });

  it('suppresses the nudge on a completed summary create and update', async () => {
    for (const command of [
      `bb comments create 42 --input - < ${SCRATCH}`,
      `bb comments update 42 99 --input - < ${SCRATCH}`,
    ]) {
      const h = createHarness();
      const spec = bitbucketReviewSpec();
      h.registerRoute(spec);
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      h.manager.observeActivity({
        activity: {
          type: 'message',
          message: { sessionId: KILO_SESSION, id: 'msg_assistant', role: 'assistant' },
        },
        nativeRuntimeId: 'rt',
        runtimeKey: runtimeKey(spec),
      });
      h.manager.observeActivity(bitbucketPost(command, 0, runtimeKey(spec), SUMMARY_RESPONSE));
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      expect(h.client(spec).prompts).toHaveLength(1);
      expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed' }]);
    }
  });

  it('keeps the nudge when the create response is an inline finding', async () => {
    const h = createHarness();
    const spec = bitbucketReviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeActivity({
      activity: {
        type: 'message',
        message: { sessionId: KILO_SESSION, id: 'msg_assistant', role: 'assistant' },
      },
      nativeRuntimeId: 'rt',
      runtimeKey: runtimeKey(spec),
    });
    h.manager.observeActivity(
      bitbucketPost(
        `bb comments create 42 --input - < ${SCRATCH}`,
        0,
        runtimeKey(spec),
        INLINE_RESPONSE
      )
    );
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(h.client(spec).prompts).toHaveLength(2);
  });

  it('fails the review when its own turn reports an assistant error', async () => {
    for (const nativeDrain of [true, false]) {
      const h = createHarness({ nativeDrain });
      const spec = bitbucketReviewSpec();
      h.registerRoute(spec);
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      h.manager.observeKiloEvent(
        kiloEvent('message.updated', {
          info: {
            sessionID: KILO_SESSION,
            id: 'msg_failed',
            role: 'assistant',
            error: {
              name: 'APIError',
              data: { statusCode: 503, message: 'Assistant service is unavailable' },
            },
          },
        })
      );
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      expect(h.client(spec).prompts).toHaveLength(1);
      expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'failed' }]);
    }
  });

  it.each([true, false])(
    'keeps the completed review when the recovery turn reports an assistant error (nativeDrain=%s)',
    async nativeDrain => {
      const h = createHarness({ nativeDrain });
      const spec = bitbucketReviewSpec();
      h.registerRoute(spec);
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      expect(h.client(spec).prompts).toHaveLength(2);
      h.manager.observeKiloEvent(
        kiloEvent('message.updated', {
          info: {
            sessionID: KILO_SESSION,
            id: 'msg_recovery',
            role: 'assistant',
            error: {
              name: 'APIError',
              data: { statusCode: 503, message: 'Assistant service is unavailable' },
            },
          },
        })
      );
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed' }]);
      expect(bitbucketWarnings(h.frames)).toEqual([recoveryFailedWarning]);
    }
  );

  it.each([true, false])(
    'keeps the completed review when the recovery turn reports a native error (nativeDrain=%s)',
    async nativeDrain => {
      const h = createHarness({ nativeDrain });
      const spec = bitbucketReviewSpec();
      h.registerRoute(spec);
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      expect(h.client(spec).prompts).toHaveLength(2);
      const error = {
        name: 'APIError',
        data: { statusCode: 503, message: 'Assistant service is unavailable' },
      };
      // Kilo v2 settles a native failure on the turn close; v1 emits a session error.
      h.manager.observeKiloEvent(
        nativeDrain
          ? kiloEvent('session.turn.close', {
              sessionID: KILO_SESSION,
              reason: 'error',
              error,
            })
          : kiloEvent('session.error', { sessionID: KILO_SESSION, error })
      );
      await settle();
      expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed' }]);
      expect(bitbucketWarnings(h.frames)).toEqual([recoveryFailedWarning]);
    }
  );

  it('keeps the completed review when the recovery prompt hits a native deadline', async () => {
    const h = createHarness();
    const spec = bitbucketReviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(h.client(spec).prompts).toHaveLength(2);
    h.manager.onNativeDeadline(
      runningState,
      'no_progress',
      undefined,
      runtimeKey(spec),
      Promise.resolve(true)
    );
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed' }]);
    expect(bitbucketWarnings(h.frames)).toEqual([recoveryFailedWarning]);
  });

  it('fails the review when its own turn hits a native deadline before recovery', async () => {
    const h = createHarness();
    const spec = bitbucketReviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.onNativeDeadline(
      runningState,
      'no_progress',
      undefined,
      runtimeKey(spec),
      Promise.resolve(true)
    );
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'failed', reason: 'no_progress' }]);
    expect(bitbucketWarnings(h.frames)).toEqual([]);
  });

  it('keeps the completed review when the recovery completion drain fails', async () => {
    const h = createHarness();
    const spec = bitbucketReviewSpec();
    h.registerRoute(spec);
    const client = h.client(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(client.prompts).toHaveLength(2);
    client.setAutomaticDrainMarker(false);
    client.setDrainImpl(() => new Promise(() => undefined));
    h.setExecutionTree(KILO_SESSION, []);
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    h.fireTimeout(SESSION_TIMERS.noProgressMs);
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed' }]);
    expect(client.aborts).toContain(KILO_SESSION);
    expect(bitbucketWarnings(h.frames)).toEqual([recoveryFailedWarning]);
  });

  it('fails the review when its own completion drain fails before recovery', async () => {
    const h = createHarness();
    const spec = bitbucketReviewSpec();
    h.registerRoute(spec);
    const client = h.client(spec);
    client.setAutomaticDrainMarker(false);
    client.setDrainImpl(() => new Promise(() => undefined));
    h.setExecutionTree(KILO_SESSION, []);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    h.fireTimeout(SESSION_TIMERS.noProgressMs);
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'failed', reason: 'completion_quiet_drain' },
    ]);
    expect(client.prompts).toHaveLength(1);
    expect(bitbucketWarnings(h.frames)).toEqual([]);
  });

  it('fails a follow-up prompt accepted after the recovery prompt', async () => {
    const h = createHarness();
    const spec = bitbucketReviewSpec();
    h.registerRoute(spec);
    const client = h.client(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(client.prompts).toHaveLength(2);
    // The recovery turn closes but its completion drain never confirms, so the
    // live turn is spent while a later prompt is accepted.
    client.setAutomaticDrainMarker(false);
    client.setDrainImpl(() => new Promise(() => undefined));
    h.setExecutionTree(KILO_SESSION, []);
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    // Kilo v2 settles a native failure on the turn close.
    h.manager.observeKiloEvent(
      kiloEvent('session.turn.close', {
        sessionID: KILO_SESSION,
        reason: 'error',
        error: {
          name: 'APIError',
          data: { statusCode: 503, message: 'Assistant service is unavailable' },
        },
      })
    );
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'failed', lastMessageId: 'm2' }]);
    expect(bitbucketWarnings(h.frames)).toEqual([]);
  });

  it('keeps the nudge when the summary write targets another pull request', async () => {
    const h = createHarness();
    const spec = bitbucketReviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeActivity({
      activity: {
        type: 'message',
        message: { sessionId: KILO_SESSION, id: 'msg_assistant', role: 'assistant' },
      },
      nativeRuntimeId: 'rt',
      runtimeKey: runtimeKey(spec),
    });
    h.manager.observeActivity(
      bitbucketPost(
        `bb comments create 43 --input - < ${SCRATCH}`,
        0,
        runtimeKey(spec),
        SUMMARY_RESPONSE
      )
    );
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(h.client(spec).prompts).toHaveLength(2);
  });
});

describe('non-interactive review questions', () => {
  it('ignores cancellation aftershocks before a newer review has native execution evidence', async () => {
    const h = createHarness();
    const spec = routeSpec({ createdOnPlatform: 'code-review' });
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.abort(SESSION_ID);
    h.setFlags(spec, { suspected: true });
    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    h.manager.observeKiloEvent(
      kiloEvent('message.updated', {
        info: {
          sessionID: KILO_SESSION,
          id: 'old-assistant',
          role: 'assistant',
          error: { name: 'MessageAbortedError' },
        },
      })
    );
    h.setFlags(spec, { suspected: false });
    h.manager.tick();
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'cancelled', lastMessageId: 'm1' },
      { status: 'completed', lastMessageId: 'm2' },
    ]);
  });

  it.each([KILO_SESSION, 'ses_child'])(
    'rejects questions from %s instead of pausing or forwarding them',
    async kiloSessionId => {
      const h = createHarness();
      const spec = routeSpec({ createdOnPlatform: 'code-review' });
      h.registerRoute(spec);
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      h.manager.observeKiloEvent(
        kiloEvent('session.created', { info: { id: 'ses_child', parentID: KILO_SESSION } })
      );
      h.manager.observeKiloEvent(
        kiloEvent('question.asked', { sessionID: kiloSessionId, id: 'q1' })
      );
      h.manager.observeKiloEvent(
        kiloEvent('session.status', { sessionID: kiloSessionId, status: { type: 'question' } })
      );
      await settle();
      expect(h.client(spec).questionRejections).toEqual([
        { questionId: 'q1', directory: DIRECTORY },
      ]);
      expect(
        eventFrames(h.frames).filter(
          event =>
            event.type === 'question.asked' ||
            (event.type === 'session.status' &&
              (event.properties.status as { type: string }).type === 'question')
        )
      ).toEqual([]);
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed' }]);
    }
  );

  it('retries transient rejection failures, then fails closed instead of leaving a review waiting', async () => {
    const h = createHarness();
    const spec = routeSpec({ createdOnPlatform: 'code-review' });
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.client(spec).setRejectQuestionImpl(async () => false);
    h.manager.observeKiloEvent(kiloEvent('question.asked', { sessionID: KILO_SESSION, id: 'q1' }));
    await settle();
    expect(h.client(spec).questionRejections).toHaveLength(2);
    expect(h.client(spec).aborts).toEqual([KILO_SESSION]);
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'failed', reason: 'Code-review question rejection failed' },
    ]);
  });

  it('does not fail a newer turn when an older question rejection finishes late', async () => {
    const h = createHarness();
    const spec = routeSpec({ createdOnPlatform: 'code-review' });
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    let failReply = () => {};
    const reply = new Promise<boolean>(resolve => {
      failReply = () => resolve(false);
    });
    h.client(spec).setRejectQuestionImpl(() => reply);
    h.manager.observeKiloEvent(kiloEvent('question.asked', { sessionID: KILO_SESSION, id: 'q1' }));
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    failReply();
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm1' }]);
    expect(h.client(spec).aborts).toEqual([]);
    expect(h.manager.activeTurnCount()).toBe(1);
    h.manager.abort(SESSION_ID);
  });
});

describe('turn answers', () => {
  it('accepts only an owned native question for Factory and suppresses concurrent duplicate delivery', async () => {
    const h = createHarness();
    const spec = routeSpec();
    h.registerRoute(spec);
    const client = h.client(spec);
    const pending = Promise.withResolvers<Awaited<ReturnType<WrapperKiloClient['getQuestions']>>>();
    const getQuestions = mock(() => pending.promise);
    client.client.reads.getQuestions = getQuestions;
    await h.manager.answer(
      SESSION_ID,
      { action: 'permission', permissionId: 'q1', response: 'once' },
      true
    );
    const first = h.manager.answer(SESSION_ID, { action: 'reject', questionId: 'q1' }, true);
    await h.manager.answer(SESSION_ID, { action: 'reject', questionId: 'q1' }, true);
    pending.resolve([
      { id: 'q1', sessionID: KILO_SESSION, questions: [] },
      { id: 'q_other', sessionID: 'another-kilo-session', questions: [] },
    ]);
    await first;
    expect(getQuestions).toHaveBeenCalledTimes(1);
    await h.manager.answer(SESSION_ID, { action: 'reject', questionId: 'q_other' }, true);
    expect(client.questionRejections).toEqual([{ questionId: 'q1', directory: DIRECTORY }]);
    expect(client.permissionAnswers).toEqual([]);
  });

  it('delivers a question answer to the Kilo client for the route directory', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    await h.manager.answer(SESSION_ID, {
      action: 'answer',
      questionId: 'q1',
      answers: [['yes']],
    });
    expect(h.client(routeSpec()).questionAnswers).toEqual([
      { questionId: 'q1', answers: [['yes']], directory: DIRECTORY },
    ]);
  });

  it('delivers a question rejection and a permission reply', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    await h.manager.answer(SESSION_ID, { action: 'reject', questionId: 'q2' });
    await h.manager.answer(SESSION_ID, {
      action: 'permission',
      permissionId: 'p1',
      response: 'always',
      message: 'ok',
    });
    expect(h.client(routeSpec()).questionRejections).toEqual([
      { questionId: 'q2', directory: DIRECTORY },
    ]);
    expect(h.client(routeSpec()).permissionAnswers).toEqual([
      {
        permissionId: 'p1',
        response: 'always',
        message: 'ok',
        interactive: true,
        directory: DIRECTORY,
      },
    ]);
  });

  it.each(['once', 'always', 'reject'] as const)(
    'marks a human %s permission reply interactive',
    async response => {
      const h = createHarness();
      const spec = routeSpec();
      h.registerRoute(spec);
      await h.manager.answer(SESSION_ID, {
        action: 'permission',
        permissionId: 'human-required',
        response,
      });
      expect(h.client(spec).permissionAnswers).toEqual([
        {
          permissionId: 'human-required',
          response,
          message: undefined,
          interactive: true,
          directory: DIRECTORY,
        },
      ]);
    }
  );

  it('ignores an answer for an unknown route', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    await h.manager.answer('workspace_other', {
      action: 'answer',
      questionId: 'q1',
      answers: [['yes']],
    });
    expect(h.client(routeSpec()).questionAnswers).toEqual([]);
  });
});

describe('turn route identity', () => {
  it('parks prompts during a branch rewrite, then completes only after drain', async () => {
    const rewriting = Promise.withResolvers<void>();
    const drained = Promise.withResolvers<boolean>();
    const h = createHarness();
    const spec = routeSpec();
    h.registerRoute(spec);
    const client = h.client(spec);
    client.setDrainImpl(() => drained.promise);
    const rewrite = runDirectoryRewrite(DIRECTORY, () => rewriting.promise);
    try {
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      h.manager.resumeDirectory(DIRECTORY);
      await settle();
      expect(client.prompts).toEqual([]);
      expect(h.manager.hasActiveTurnInDirectory(DIRECTORY)).toBe(true);

      rewriting.resolve();
      await rewrite;
      h.manager.resumeDirectory(DIRECTORY);
      await settle();
      expect(client.prompts.map(call => call.messageId)).toEqual(['m1']);
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      expect(client.drains).toHaveLength(1);
      expect(outcomeFrames(h.frames)).toEqual([]);
      expect(h.manager.hasActiveTurnInDirectory(DIRECTORY)).toBe(true);

      drained.resolve(true);
      await settle();
      expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm1' }]);
      expect(h.manager.hasActiveTurnInDirectory(DIRECTORY)).toBe(false);
    } finally {
      rewriting.resolve();
      drained.resolve(true);
      await rewrite;
      h.manager.shutdown();
    }
  });

  it('keeps legacy runtime keys and shares negotiated directory runtimes', () => {
    expect(runtimeKey(routeSpec())).toBe(DIRECTORY);
    expect(runtimeKey({ ...routeSpec(), runtimeIsolation: 'per-session' })).toBe(
      routeSpec().sessionId
    );
  });

  it('completes an active turn on its own runtime after the route moves to another key', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.registerRoute(routeSpec({ runtimeIsolation: 'per-session' }));
    h.manager.observeKiloEvent({ ...completedKiloTurn(), runtimeKey: DIRECTORY });
    await settle();
    expect(h.client(routeSpec()).drains).toHaveLength(1);
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm1' }]);
  });

  it('settles a live turn instead of dispatching it to a replaced native session', async () => {
    const h = createHarness();
    const first = routeSpec({ runtimeIsolation: 'per-session' });
    h.registerRoute(first);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    const client = h.client(first);
    expect(client.prompts.map(call => call.sessionId)).toEqual([KILO_SESSION]);

    // The Cloud session moves to another native session mid-turn, so the live turn
    // settles and the next prompt uses the registration that is current.
    h.registerRoute({ ...first, kiloSessionId: 'ses_replaced' });
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'failed', reason: 'agent_restarted' },
    ]);

    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    expect(client.prompts.map(call => call.messageId)).toEqual(['m1', 'm2']);
    expect(client.prompts.at(-1)?.sessionId).toBe('ses_replaced');
  });

  it('settles a live turn instead of dispatching it to a replaced checkout', async () => {
    const h = createHarness();
    const first = routeSpec();
    h.registerRoute(first);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    const replaced = { ...first, directory: '/workspace/moved' };
    h.registerRoute(replaced);
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'failed', reason: 'agent_restarted' },
    ]);

    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    // The turn that was live stays on its own checkout and takes nothing new; the
    // next prompt is dispatched through the registration that is current.
    expect(h.client(first).prompts.map(call => call.messageId)).toEqual(['m1']);
    expect(h.client(replaced).prompts.map(call => call.messageId)).toEqual(['m2']);
  });

  it('settles a live turn when the review target it would publish to changes', async () => {
    const h = createHarness();
    const first = routeSpec({
      createdOnPlatform: 'code-review',
      githubReviewTarget: {
        repo: 'acme/widgets',
        pullRequestNumber: 42,
        appType: 'standard',
        botUserId: '123',
      },
    });
    h.registerRoute(first);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    const target = first.githubReviewTarget;
    if (target === undefined) throw new Error('Missing review target');
    h.registerRoute({ ...first, githubReviewTarget: { ...target, pullRequestNumber: 43 } });
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'failed', reason: 'agent_restarted' },
    ]);
  });

  it('keeps a live turn through a re-registration of the same binding', async () => {
    const h = createHarness();
    const first = routeSpec();
    h.registerRoute(first);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.registerRoute({ ...first, attemptId: 'attempt-2' });
    await settle();
    expect(outcomeFrames(h.frames)).toHaveLength(0);
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm1' }]);
  });

  it('applies the current route policy to a replaced native session after a binding change', async () => {
    const h = createHarness();
    const first = routeSpec({ createdOnPlatform: 'code-review' });
    h.registerRoute(first);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.registerRoute({ ...first, kiloSessionId: 'ses_replaced', createdOnPlatform: 'web' });
    await settle();
    h.frames.length = 0;
    h.manager.observeKiloEvent(
      kiloEvent('question.asked', { sessionID: 'ses_replaced', id: 'q1', questions: [] })
    );
    await settle();
    // Each route applies its own policy to the session it serves, so this question
    // reaches the person.
    expect(h.client(first).questionRejections).toHaveLength(0);
    expect(eventFrames(h.frames).filter(event => event.type === 'question.asked')).toHaveLength(1);
  });

  it('aborts auto-commit preparation without starting condense when the client retires during branch observation', async () => {
    const read = Promise.withResolvers<string>();
    let commits = 0;
    let condenseSignal: AbortSignal | undefined;
    const h = createHarness({
      readCurrentBranch: async () => read.promise,
      runAutoCommit: async options => {
        if (options.beforeCommit !== undefined && !(await options.beforeCommit(options.signal)))
          return { success: true, skipped: true };
        commits++;
        return { success: true };
      },
      runCondense: async options => {
        condenseSignal = options.signal;
        return { success: true, wasAborted: false };
      },
    });
    const spec = routeSpec();
    h.registerRoute(spec);
    h.manager.submit(
      SESSION_ID,
      promptPayload('m1', { finalization: { autoCommit: true, condenseOnComplete: true } })
    );
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(condenseSignal).toBeUndefined();
    h.retireClient(spec);
    read.resolve('feature/retired');
    await settle();
    expect(commits).toBe(0);
    expect(condenseSignal).toBeUndefined();
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'completed', lastMessageId: 'm1', branch: 'feature/retired' },
    ]);
  });

  it('stops a running finalization step when the binding moves', async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const h = createHarness({
      runAutoCommit: async options => {
        started.resolve();
        const finished = Promise.withResolvers<void>();
        options.signal?.addEventListener('abort', () => {
          aborted.resolve();
          finished.resolve();
        });
        void release.promise.then(finished.resolve);
        await finished.promise;
        return { success: true } as never;
      },
    });
    const first = routeSpec();
    h.registerRoute(first);
    h.manager.submit(SESSION_ID, {
      ...promptPayload('m1'),
      finalization: { autoCommit: true },
    });
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await started.promise;

    // The Cloud session moves to another native session while its finalization
    // is still running.
    h.registerRoute({ ...first, kiloSessionId: 'ses_replaced' });
    await aborted.promise;
    await settle();

    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'failed', reason: 'agent_restarted' },
    ]);
    release.resolve();
    await settle();
    // The turn's prompts stay with the registration they were accepted on.
    expect(h.client(first).prompts.map(call => call.messageId)).toEqual(['m1']);
  });
});

describe('native session outcome transitions', () => {
  it('projects a completed outcome once, matching the socket frame', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(
      kiloEvent('message.part.updated', {
        part: { sessionID: KILO_SESSION, messageID: 'assistant-1', type: 'text' },
      })
    );
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();

    expect(h.nativeDiagnostics.filter(entry => entry.fields.phase === 'session_outcome')).toEqual([
      {
        event: 'wrapper.lifecycle',
        fields: { phase: 'session_outcome', status: 'completed', sessionId: SESSION_ID },
      },
    ]);
    expect(outcomeFrames(h.frames)[0]).toMatchObject({ status: 'completed' });
  });

  it('projects a cancelled outcome once and leaves the socket frame unchanged', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.abort(SESSION_ID);
    await settle();

    expect(h.nativeDiagnostics.filter(entry => entry.fields.phase === 'session_outcome')).toEqual([
      {
        event: 'wrapper.lifecycle',
        fields: { phase: 'session_outcome', status: 'cancelled', sessionId: SESSION_ID },
      },
    ]);
    expect(outcomeFrames(h.frames)[0]).toMatchObject({ status: 'cancelled' });
  });

  it.each([
    ['hang', undefined, 'agent_unresponsive', 'Kilo was not responding and was restarted'],
    ['hang', 'activity_capacity', 'agent_restarted', 'the agent restarted'],
    ['hang', 'activity_observation', 'agent_restarted', 'the agent restarted'],
    ['exit', undefined, 'agent_restarted', 'the agent restarted'],
  ] as const)(
    'reports a %s (%s) restart of native work without a Cloud turn as %s',
    async (reason, trigger, expected, text) => {
      const h = createHarness();
      h.registerRoute(routeSpec());
      h.manager.onRuntimeRestart({
        directory: DIRECTORY,
        reason,
        ...(trigger === undefined ? {} : { trigger }),
        key: runtimeKey(routeSpec()),
        interruptedExecutions: [
          { sessionId: KILO_SESSION, directory: DIRECTORY, nativeRuntimeId: 'rt', execution: 1 },
        ],
      });
      await settle();
      const error = eventFrames(h.frames).find(event => event.type === 'session.error');
      expect(error?.properties).toMatchObject({ sessionID: KILO_SESSION, reason: expected });
      expect(String(error?.properties.error)).toContain(text);
    }
  );

  it.each(['execution_limit', 'no_progress'] as const)(
    'auto-commits after confirmed %s cancellation without delaying or changing the failure',
    async reason => {
      const stopped = Promise.withResolvers<boolean>();
      const committed = Promise.withResolvers<{ success: boolean }>();
      const calls: Parameters<NonNullable<TurnManagerDeps['runAutoCommit']>>[0][] = [];
      let condenses = 0;
      const h = createHarness({
        runAutoCommit: async input => {
          calls.push(input);
          return committed.promise;
        },
        runCondense: async () => {
          condenses++;
          return { success: true, wasAborted: false };
        },
      });
      const spec = routeSpec();
      h.registerRoute(spec);
      h.manager.submit(
        SESSION_ID,
        promptPayload('m1', { finalization: { autoCommit: true, condenseOnComplete: true } })
      );
      await settle();
      h.manager.onNativeDeadline(
        runningState,
        reason,
        undefined,
        runtimeKey(spec),
        stopped.promise
      );
      expect(outcomeFrames(h.frames)).toMatchObject([
        { status: 'failed', reason, lastMessageId: 'm1' },
      ]);
      expect(h.manager.hasPendingWork()).toBe(true);
      expect(h.manager.canRestartRuntime(runtimeKey(spec))).toBe(false);
      await settle();
      expect(calls).toHaveLength(0);
      stopped.resolve(true);
      await settle();
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ workspacePath: DIRECTORY, userMessageId: 'm1' });
      expect(h.manager.hasPendingWork()).toBe(true);

      h.manager.registerRoute(spec);
      h.manager.submit(SESSION_ID, promptPayload('m2'));
      await settle();
      h.advance(120_001);
      h.manager.tick();
      await settle();
      expect(h.client(spec).prompts).toHaveLength(1);
      expect(outcomeFrames(h.frames)).toHaveLength(1);

      committed.resolve({ success: true });
      await settle();
      expect(h.client(spec).prompts).toHaveLength(2);
      expect(condenses).toBe(0);
      expect(outcomeFrames(h.frames)).toHaveLength(1);
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      expect(outcomeFrames(h.frames)).toMatchObject([
        { status: 'failed', reason, lastMessageId: 'm1' },
        { status: 'completed', lastMessageId: 'm2' },
      ]);
      expect(h.manager.hasPendingWork()).toBe(false);
      h.manager.shutdown();
    }
  );

  it.each(['unconfirmed', 'running-root', 'disabled'] as const)(
    'skips interruption auto-commit when %s',
    async condition => {
      let commits = 0;
      const h = createHarness({
        runAutoCommit: async () => {
          commits++;
          return { success: true };
        },
      });
      const spec = routeSpec();
      h.registerRoute(spec);
      h.manager.submit(
        SESSION_ID,
        promptPayload('m1', { finalization: { autoCommit: condition !== 'disabled' } })
      );
      await settle();
      if (condition === 'running-root') h.setState(KILO_SESSION, runningState);
      h.manager.onNativeDeadline(
        runningState,
        'execution_limit',
        undefined,
        runtimeKey(spec),
        Promise.resolve(condition !== 'unconfirmed')
      );
      await settle();
      expect(commits).toBe(0);
      expect(h.manager.hasPendingWork()).toBe(false);
      expect(outcomeFrames(h.frames)).toMatchObject([
        { status: 'failed', reason: 'execution_limit', lastMessageId: 'm1' },
      ]);
      if (condition !== 'disabled') {
        expect(eventFrames(h.frames)).toContainEqual(
          expect.objectContaining({
            type: 'error',
            properties: expect.objectContaining({ fatal: false }),
          })
        );
      }
      h.manager.shutdown();
    }
  );

  it.each(['stop', 'release', 'shutdown', 'timeout', 'worktree-deletion'] as const)(
    'cancels interruption auto-commit on %s even without a current turn',
    async action => {
      let signal: AbortSignal | undefined;
      const h = createHarness({
        runAutoCommit: async input => {
          signal = input.signal;
          return new Promise(resolve => {
            input.signal?.addEventListener(
              'abort',
              () => resolve({ success: false, error: 'aborted' }),
              {
                once: true,
              }
            );
          });
        },
      });
      const spec = routeSpec();
      h.registerRoute(spec);
      h.manager.submit(SESSION_ID, promptPayload('m1', { finalization: { autoCommit: true } }));
      await settle();
      h.manager.onNativeDeadline(
        runningState,
        'execution_limit',
        undefined,
        runtimeKey(spec),
        Promise.resolve(true)
      );
      await settle();
      expect(signal).toBeDefined();
      if (action === 'stop') h.manager.abort(SESSION_ID);
      if (action === 'release') h.manager.release(SESSION_ID);
      if (action === 'shutdown') h.manager.shutdown();
      if (action === 'timeout') {
        h.timeouts
          .find(timer => !timer.cancelled && timer.ms === DEFAULT_CONDENSE_TIMEOUT_MS)
          ?.handler();
      }
      if (action === 'worktree-deletion') await h.manager.cancelInterruptedFinalizations(DIRECTORY);
      await settle();
      expect(signal?.aborted).toBe(true);
      expect(h.manager.hasPendingWork()).toBe(false);
      expect(outcomeFrames(h.frames)).toHaveLength(1);
      h.manager.shutdown();
    }
  );

  it('bounds cleanup while waiting for cancellation and never commits after a late confirmation', async () => {
    const stopped = Promise.withResolvers<boolean>();
    let commits = 0;
    const h = createHarness({
      runAutoCommit: async () => {
        commits++;
        return { success: true };
      },
    });
    const spec = routeSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1', { finalization: { autoCommit: true } }));
    await settle();
    h.manager.onNativeDeadline(
      runningState,
      'execution_limit',
      undefined,
      runtimeKey(spec),
      stopped.promise
    );
    h.timeouts
      .find(timer => !timer.cancelled && timer.ms === DEFAULT_CONDENSE_TIMEOUT_MS)
      ?.handler();
    await settle();
    expect(h.manager.hasPendingWork()).toBe(false);
    stopped.resolve(true);
    await settle();
    expect(commits).toBe(0);
    expect(outcomeFrames(h.frames)).toHaveLength(1);
    h.manager.shutdown();
  });

  it('projects a no_progress failure with the parsed outcomeReason', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.onNativeDeadline(
      { sessionId: KILO_SESSION, directory: DIRECTORY, nativeRuntimeId: 'rt', execution: 1 },
      'no_progress',
      undefined,
      runtimeKey(routeSpec()),
      Promise.resolve(true)
    );
    await settle();

    const native = h.nativeDiagnostics.find(entry => entry.fields.phase === 'session_outcome');
    expect(native?.fields.status).toBe('failed');
    expect(native?.fields.outcomeReason).toBe('no_progress');
  });

  it('fails a no-progress stall in a model retry loop as the assistant failure Kilo was retrying', async () => {
    let commits = 0;
    const h = createHarness({
      runAutoCommit: async () => {
        commits++;
        return { success: true };
      },
    });
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1', { finalization: { autoCommit: true } }));
    await settle();
    h.manager.onNativeDeadline(
      { sessionId: KILO_SESSION, directory: DIRECTORY, nativeRuntimeId: 'rt', execution: 1 },
      'no_progress',
      {
        message:
          '[BYOK] Your API key has hit its rate limit. Please try again later or check your rate limit settings with your API provider.',
      },
      runtimeKey(routeSpec()),
      Promise.resolve(true)
    );
    await settle();

    expect(outcomeFrames(h.frames).at(-1)).toMatchObject({
      status: 'failed',
      reason: 'Assistant request was rate limited',
      assistantReason: 'rate_limited',
      providerOwnership: 'byok',
    });
    const native = h.nativeDiagnostics.find(entry => entry.fields.phase === 'session_outcome');
    expect(native?.fields.status).toBe('failed');
    expect(native?.fields).not.toHaveProperty('outcomeReason');
    expect(JSON.stringify(native?.fields)).not.toContain('API key');
    expect(commits).toBe(1);
  });

  it('fails a retry stall with unrecognized retry text as a provider failure, never unknown', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.onNativeDeadline(
      { sessionId: KILO_SESSION, directory: DIRECTORY, nativeRuntimeId: 'rt', execution: 1 },
      'no_progress',
      { message: 'Provider returned error' },
      runtimeKey(routeSpec()),
      Promise.resolve(true)
    );
    await settle();

    expect(outcomeFrames(h.frames).at(-1)).toMatchObject({
      status: 'failed',
      reason: 'Assistant service is unavailable',
      assistantReason: 'provider_unavailable',
    });
  });

  it('names the retry cause when an unrouted execution stalls in a model retry loop', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    await settle();
    h.manager.onNativeDeadline(
      { sessionId: KILO_SESSION, directory: DIRECTORY, nativeRuntimeId: 'rt', execution: 1 },
      'no_progress',
      { message: 'Too Many Requests' },
      runtimeKey(routeSpec()),
      Promise.resolve(true)
    );
    await settle();

    const error = eventFrames(h.frames).find(event => event.type === 'session.error');
    expect(error?.properties).toMatchObject({ sessionID: KILO_SESSION, reason: 'no_progress' });
    expect(String(error?.properties.error)).toBe(
      'Execution stopped while the model request kept retrying: Assistant request was rate limited. You can continue in this chat.'
    );
  });

  it('never copies a Kilo assistant safeMessage into outcomeReason', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(
      kiloEvent('session.error', {
        sessionID: KILO_SESSION,
        error: { name: 'ProviderAuthError', message: 'bad key' },
      })
    );
    await settle();

    const native = h.nativeDiagnostics.find(entry => entry.fields.phase === 'session_outcome');
    expect(native?.fields.status).toBe('failed');
    expect(native?.fields).not.toHaveProperty('outcomeReason');
    expect(JSON.stringify(native?.fields)).not.toContain('bad key');
  });

  it('activeTurnCount excludes a turn waiting on the user', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    expect(h.manager.activeTurnCount()).toBe(0);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    expect(h.manager.activeTurnCount()).toBe(1);
    expect(h.manager.activeTurnCount() > 0).toBe(true);

    h.setState(KILO_SESSION, {
      sessionId: KILO_SESSION,
      directory: DIRECTORY,
      nativeRuntimeId: 'rt',
      execution: 1,
      startedAt: 0,
      progressed: false,
      activity: 'waiting',
    });
    h.manager.observeKiloEvent(kiloEvent('question.asked', { sessionID: KILO_SESSION, id: 'q1' }));
    expect(h.manager.activeTurnCount()).toBe(0);
    expect(h.manager.activeTurnCount() > 0).toBe(false);

    h.manager.observeKiloEvent(
      kiloEvent('question.replied', { sessionID: KILO_SESSION, requestID: 'q1' })
    );
    h.setState(KILO_SESSION, undefined);
    expect(h.manager.activeTurnCount()).toBe(1);
  });
});

describe('completion ownership and transport bounds', () => {
  it.each(['late cancellation', 'confirmed retry', 'unconfirmed retry'] as const)(
    'handles %s after quiet-drain expiry',
    async scenario => {
      const stopped = Promise.withResolvers<boolean>();
      const h = createHarness();
      const spec = routeSpec();
      h.registerRoute(spec);
      const client = h.client(spec);
      client.setAbortImpl(() => stopped.promise);
      client.setAutomaticDrainMarker(false);
      client.setDrainImpl(() => new Promise(() => undefined));
      h.setExecutionTree(KILO_SESSION, []);
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      h.fireTimeout(SESSION_TIMERS.noProgressMs);
      await settle();
      expect(outcomeFrames(h.frames)).toMatchObject([
        { status: 'failed', reason: 'completion_quiet_drain', lastMessageId: 'm1' },
      ]);

      if (scenario === 'late cancellation') {
        h.manager.observeKiloEvent(
          kiloEvent('session.error', {
            sessionID: KILO_SESSION,
            error: { name: 'MessageAbortedError' },
          })
        );
        expect(eventFrames(h.frames).filter(event => event.type === 'session.error')).toEqual([]);
        stopped.resolve(true);
      } else {
        h.manager.submit(SESSION_ID, promptPayload('m2'));
        await settle();
        expect(client.prompts).toHaveLength(1);
        stopped.resolve(scenario === 'confirmed retry');
        await settle();
        if (scenario === 'confirmed retry') {
          expect(client.prompts).toHaveLength(2);
        } else {
          expect(client.prompts).toHaveLength(1);
          expect(outcomeFrames(h.frames)).toMatchObject([
            { status: 'failed', reason: 'completion_quiet_drain', lastMessageId: 'm1' },
            { status: 'failed', reason: 'prompt_failed', lastMessageId: 'm2' },
          ]);
          expect(eventFrames(h.frames)).toContainEqual(
            expect.objectContaining({
              type: 'error',
              properties: expect.objectContaining({
                fatal: false,
                error: 'Agent cancellation was not confirmed',
              }),
            })
          );
        }
      }
      h.manager.shutdown();
    }
  );

  it.each(['http', 'marker'] as const)(
    'bounds %s-only confirmation with exactly three paired attempts',
    async half => {
      const h = createHarness();
      h.registerRoute(routeSpec());
      const client = h.client(routeSpec());
      client.setAutomaticDrainMarker(false);
      if (half !== 'http') client.setDrainImpl(() => new Promise(() => {}));
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      const tokens: string[] = [];
      for (let attempt = 0; attempt < 3; attempt++) {
        const token = client.drains.at(-1)?.token;
        expect(typeof token).toBe('string');
        tokens.push(token!);
        if (half === 'marker')
          h.manager.observeKiloEvent(
            kiloEvent('session.drained', { sessionID: KILO_SESSION, token })
          );
        expect(h.manager.hasPendingWork()).toBe(true);
        h.fireTimeout(10_000);
        await settle();
        expect(client.drains.at(-1)?.signal?.aborted).toBe(true);
        if (attempt < 2) {
          expect(outcomeFrames(h.frames)).toEqual([]);
          expect(h.manager.hasPendingWork()).toBe(true);
          h.fireTimeout((attempt + 1) * 1_000);
          await settle();
        }
      }
      expect(new Set(tokens).size).toBe(3);
      expect(client.drains).toHaveLength(3);
      expect(client.aborts).toEqual([]);
      expect(outcomeFrames(h.frames)).toMatchObject([
        { status: 'failed', reason: 'completion_unconfirmed' },
      ]);
      expect(h.manager.hasPendingWork()).toBe(false);
    }
  );

  it('does not time out native background work from an empty foreground snapshot', async () => {
    const http = Promise.withResolvers<boolean>();
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.client(routeSpec()).setAutomaticDrainMarker(false);
    h.client(routeSpec()).setDrainImpl(() => http.promise);
    h.setExecutionTree(KILO_SESSION, []);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    for (const executions of [[], [1], undefined]) {
      h.setExecutionTree(KILO_SESSION, executions);
      h.manager.refreshActivity(DIRECTORY);
      expect(h.manager.hasPendingWork()).toBe(executions?.length === 0);
      expect(h.timeouts.filter(timer => timer.ms === 10_000 && !timer.cancelled)).toEqual([]);
    }
    const scans = h.liveTreeScans();
    const presenceChecks = h.liveTreePresenceChecks();
    for (let index = 0; index < 50; index += 1) h.manager.refreshActivity(DIRECTORY);
    expect(h.liveTreeScans()).toBe(scans);
    expect(h.liveTreePresenceChecks()).toBeGreaterThanOrEqual(presenceChecks + 50);
    http.resolve(true);
    await settle();
    const next = h.timeouts.find(timer => timer.ms === 10_000 && !timer.cancelled);
    expect(next).toBeDefined();
    h.setExecutionTree(KILO_SESSION, [1]);
    h.manager.refreshActivity(DIRECTORY);
    expect(next?.cancelled).toBe(false);
    expect(h.timeouts.filter(timer => timer.ms === 10_000 && !timer.cancelled)).toEqual([next!]);
    h.manager.abort(SESSION_ID);
    expect(next?.cancelled).toBe(true);
  });

  it.each(['idle', 'unconfirmed', 'busy', 'not ready', 'disabled'] as const)(
    'interrupts a quiet drain and guards auto-commit when %s',
    async condition => {
      const stopped = Promise.withResolvers<boolean>();
      const calls: string[] = [];
      const h = createHarness({
        runAutoCommit: async () => {
          calls.push('auto-commit');
          return { success: true };
        },
      });
      h.registerRoute(routeSpec());
      const client = h.client(routeSpec());
      client.setAbortImpl(() => {
        calls.push('interrupt');
        return stopped.promise;
      });
      client.setAutomaticDrainMarker(false);
      client.setDrainImpl(() => new Promise(() => undefined));
      h.manager.submit(
        SESSION_ID,
        promptPayload('m1', { finalization: { autoCommit: condition !== 'disabled' } })
      );
      await settle();
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      const quietTimers = () =>
        h.timeouts.filter(timer => timer.ms === SESSION_TIMERS.noProgressMs && !timer.cancelled);

      // Foreground work pauses the bound; it restarts once the tree is quiet again.
      h.setExecutionTree(KILO_SESSION, [1]);
      h.manager.refreshActivity(DIRECTORY);
      expect(quietTimers()).toEqual([]);
      h.setExecutionTree(KILO_SESSION, []);
      h.manager.refreshActivity(DIRECTORY);
      expect(quietTimers()).toHaveLength(1);
      h.manager.refreshActivity(DIRECTORY);
      expect(quietTimers()).toHaveLength(1);
      expect(h.manager.hasPendingWork()).toBe(true);
      expect(outcomeFrames(h.frames)).toEqual([]);

      h.fireTimeout(SESSION_TIMERS.noProgressMs);
      await settle();
      expect(client.drains).toHaveLength(1);
      expect(client.drains[0]?.signal?.aborted).toBe(true);
      expect(client.aborts).toEqual([KILO_SESSION]);
      expect(calls).toEqual(['interrupt']);
      expect(outcomeFrames(h.frames)).toMatchObject([
        { status: 'failed', reason: 'completion_quiet_drain', lastMessageId: 'm1' },
      ]);

      if (condition === 'busy') h.setState(KILO_SESSION, runningState);
      if (condition === 'not ready') h.setFlags(routeSpec(), { suspected: true });
      stopped.resolve(condition !== 'unconfirmed');
      await settle();
      expect(calls).toEqual(condition === 'idle' ? ['interrupt', 'auto-commit'] : ['interrupt']);
      const warnings = eventFrames(h.frames).flatMap(event =>
        event.type === 'error' && event.properties.fatal === false ? [event.properties.error] : []
      );
      if (condition === 'unconfirmed')
        expect(warnings).toContain('Auto-commit skipped: agent cancellation was not confirmed');
      if (condition === 'busy' || condition === 'not ready')
        expect(warnings).toContain('Auto-commit skipped: agent is not idle and available');
      expect(outcomeFrames(h.frames)).toHaveLength(1);
      expect(h.manager.hasPendingWork()).toBe(false);
    }
  );

  it.each(['http', 'marker'] as const)(
    'keeps the %s half deadline through a feed gap',
    async half => {
      const h = createHarness();
      h.registerRoute(routeSpec());
      const client = h.client(routeSpec());
      const http = Promise.withResolvers<boolean>();
      client.setAutomaticDrainMarker(false);
      client.setDrainImpl(() => http.promise);
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      if (half === 'http') http.resolve(true);
      else
        h.manager.observeKiloEvent(
          kiloEvent('session.drained', {
            sessionID: KILO_SESSION,
            token: client.drains[0].token,
          })
        );
      await settle();
      const deadline = h.timeouts.find(timer => timer.ms === 10_000 && !timer.cancelled);
      expect(deadline).toBeDefined();
      h.manager.onFeedInterrupted('rt', DIRECTORY);
      h.setExecutionTree(KILO_SESSION, undefined);
      h.manager.refreshActivity(DIRECTORY);
      expect(deadline?.cancelled).toBe(false);
      h.fireTimeout(10_000);
      await settle();
      expect(client.drains[0].signal?.aborted).toBe(true);
      expect(outcomeFrames(h.frames)).toEqual([]);
      h.fireTimeout(1_000);
      await settle();
      expect(client.drains).toHaveLength(2);
      h.manager.abort(SESSION_ID);
      http.resolve(true);
    }
  );

  it('rejects stale tokens, other sessions and other process identities', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    const client = h.client(routeSpec());
    client.setAutomaticDrainMarker(false);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    const old = client.drains[0].token;
    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    const token = client.drains[1].token;
    for (const event of [
      kiloEvent('session.drained', { sessionID: KILO_SESSION, token: old }),
      kiloEvent('session.drained', { sessionID: 'ses_other', token }),
      {
        ...kiloEvent('session.drained', { sessionID: KILO_SESSION, token }),
        nativeRuntimeId: 'retired',
      },
      {
        ...kiloEvent('session.drained', { sessionID: KILO_SESSION, token }, 'other-runtime'),
        nativeRuntimeId: 'other-process',
      },
    ])
      h.manager.observeKiloEvent(event);
    await settle();
    expect(outcomeFrames(h.frames)).toEqual([]);
    h.manager.observeKiloEvent(kiloEvent('session.drained', { sessionID: KILO_SESSION, token }));
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm2' }]);
  });

  it.each(['http', 'marker', 'backoff', 'finalization'] as const)(
    'cancels %s ownership on Stop without affecting a successor',
    async stage => {
      const oldHttp = Promise.withResolvers<boolean>();
      const optional = Promise.withResolvers<{ success: boolean }>();
      const h = createHarness({ runAutoCommit: () => optional.promise });
      h.registerRoute(routeSpec());
      const client = h.client(routeSpec());
      if (stage === 'http') client.setDrainImpl(() => oldHttp.promise);
      if (stage === 'marker') client.setAutomaticDrainMarker(false);
      if (stage === 'backoff')
        client.setDrainImpl(async () => {
          throw new DrainSessionError('transient', 'retry');
        });
      h.manager.submit(
        SESSION_ID,
        promptPayload('m1', { finalization: { autoCommit: stage === 'finalization' } })
      );
      await settle();
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      const token = client.drains.at(-1)?.token;
      h.manager.abort(SESSION_ID);
      client.setDrainImpl(async () => true);
      client.setAutomaticDrainMarker(true);
      h.manager.submit(SESSION_ID, promptPayload('m2'));
      await settle();
      oldHttp.resolve(true);
      optional.resolve({ success: true });
      h.manager.observeKiloEvent(kiloEvent('session.drained', { sessionID: KILO_SESSION, token }));
      await settle();
      expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'cancelled', lastMessageId: 'm1' }]);
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      expect(outcomeFrames(h.frames)).toMatchObject([
        { status: 'cancelled', lastMessageId: 'm1' },
        { status: 'completed', lastMessageId: 'm2' },
      ]);
      expect(h.timeouts.every(timer => timer.cancelled)).toBe(true);
    }
  );

  it.each(['release', 'shutdown', 'deadline'] as const)(
    'disposes a pending marker on %s',
    async action => {
      const h = createHarness();
      h.registerRoute(routeSpec());
      h.client(routeSpec()).setAutomaticDrainMarker(false);
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      const token = h.client(routeSpec()).drains[0].token;
      if (action === 'release') {
        expect(h.manager.routeSpec(SESSION_ID)).toEqual(routeSpec());
        h.manager.release(SESSION_ID);
        expect(h.manager.routeSpec(SESSION_ID)).toBeUndefined();
        expect(h.manager.hasActiveTurnInDirectory(DIRECTORY)).toBe(false);
      }
      if (action === 'shutdown') h.manager.shutdown();
      if (action === 'deadline')
        h.manager.onNativeDeadline(
          runningState,
          'no_progress',
          undefined,
          DIRECTORY,
          Promise.resolve(true)
        );
      h.manager.observeKiloEvent(kiloEvent('session.drained', { sessionID: KILO_SESSION, token }));
      await settle();
      expect(outcomeFrames(h.frames)).toHaveLength(action === 'deadline' ? 1 : 0);
      expect(outcomeFrames(h.frames).some(outcome => outcome.status === 'completed')).toBe(false);
      expect(h.timeouts.every(timer => timer.cancelled)).toBe(true);
      expect(h.manager.hasPendingWork()).toBe(false);
    }
  );

  it.each(['success', 'reject', 'timeout'] as const)(
    'settles held prompt HTTP after its eligible close: %s',
    async result => {
      const delivery = Promise.withResolvers<void>();
      const h = createHarness();
      h.registerRoute(routeSpec());
      const client = h.client(routeSpec());
      client.setPromptImpl(() => delivery.promise);
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      h.setState(KILO_SESSION, runningState);
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      h.advance(200_000);
      h.manager.tick();
      expect(outcomeFrames(h.frames)).toEqual([]);
      h.setState(KILO_SESSION, undefined);
      h.manager.refreshActivity(DIRECTORY);
      expect(h.manager.hasPendingWork()).toBe(true);
      expect(client.drains).toEqual([]);
      h.advance(119_999);
      h.manager.observeKiloEvent(completedKiloTurn());
      h.manager.tick();
      expect(outcomeFrames(h.frames)).toEqual([]);
      if (result === 'success') delivery.resolve();
      else if (result === 'reject') delivery.reject(new Error('delivery failed'));
      else {
        h.advance(1);
        h.manager.tick();
      }
      await settle();
      expect(outcomeFrames(h.frames)).toMatchObject([
        result === 'success'
          ? { status: 'completed' }
          : { status: 'failed', reason: 'prompt_failed' },
      ]);
    }
  );

  it.each(['live', 'memory'] as const)(
    'restarts the held post-close HTTP allowance after %s pauses',
    async pause => {
      const delivery = Promise.withResolvers<void>();
      const h = createHarness();
      const spec = routeSpec();
      h.registerRoute(spec);
      h.client(spec).setPromptImpl(() => delivery.promise);
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      h.setState(KILO_SESSION, runningState);
      h.manager.observeKiloEvent(completedKiloTurn());
      h.setState(KILO_SESSION, undefined);
      h.manager.refreshActivity(DIRECTORY);
      h.manager.tick();
      h.advance(119_000);
      if (pause === 'live') h.setState(KILO_SESSION, runningState);
      else
        h.manager.onRuntimeMemoryHold({ key: runtimeKey(spec), directory: DIRECTORY, held: true });
      h.manager.tick();
      h.advance(240_000);
      h.manager.tick();
      expect(outcomeFrames(h.frames)).toEqual([]);
      if (pause === 'live') h.setState(KILO_SESSION, undefined);
      else
        h.manager.onRuntimeMemoryHold({ key: runtimeKey(spec), directory: DIRECTORY, held: false });
      h.manager.tick();
      h.advance(119_999);
      h.manager.tick();
      expect(outcomeFrames(h.frames)).toEqual([]);
      expect(h.client(spec).drains).toEqual([]);
      h.advance(1);
      h.manager.tick();
      await settle();
      expect(outcomeFrames(h.frames)).toMatchObject([
        { status: 'failed', reason: 'prompt_failed' },
      ]);
      delivery.resolve();
    }
  );

  it.each(['timeout', 'native-error'] as const)(
    'preserves newer dispatched work during condense %s',
    async mode => {
      const http = Promise.withResolvers<boolean>();
      const condense = Promise.withResolvers<{ success: boolean; wasAborted: boolean }>();
      const h = createHarness({ runCondense: () => condense.promise });
      const spec = routeSpec();
      h.registerRoute(spec);
      const client = h.client(spec);
      client.setDrainImpl(() => http.promise);
      h.manager.submit(
        SESSION_ID,
        promptPayload('m1', { finalization: { condenseOnComplete: true } })
      );
      await settle();
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      h.advance(600_000);
      expect(h.timeouts.filter(timer => !timer.cancelled)).toEqual([]);
      expect(outcomeFrames(h.frames)).toEqual([]);
      http.resolve(true);
      await settle();
      h.manager.submit(SESSION_ID, promptPayload('m2'));
      await settle();
      expect(client.prompts.map(call => call.messageId)).toEqual(['m1', 'm2']);
      if (mode === 'timeout') {
        h.fireTimeout(180_000);
        await settle();
        expect(outcomeFrames(h.frames)).toEqual([]);
        expect(eventFrames(h.frames)).toContainEqual({
          type: 'error',
          properties: { error: 'finalization timed out', fatal: false },
        });
        expect(client.aborts).toEqual([]);
        condense.resolve({ success: true, wasAborted: false });
        h.manager.observeKiloEvent(completedKiloTurn());
        await settle();
        expect(outcomeFrames(h.frames)).toMatchObject([
          { status: 'completed', lastMessageId: 'm2' },
        ]);
      } else {
        h.manager.observeKiloEvent(
          kiloEvent('session.error', {
            sessionID: KILO_SESSION,
            error: { message: 'new work failed' },
          })
        );
        condense.resolve({ success: false, wasAborted: false });
        await settle();
        expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'failed', lastMessageId: 'm2' }]);
      }
    }
  );

  it('does not start condense before branch acceptance and suppresses its aborted warning', async () => {
    const read = Promise.withResolvers<string>();
    let condenseSignal: AbortSignal | undefined;
    const h = createHarness({
      readCurrentBranch: async () => read.promise,
      runCondense: async options => {
        condenseSignal = options.signal;
        await new Promise<void>(resolve => {
          if (options.signal?.aborted) {
            resolve();
            return;
          }
          options.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return { success: false, wasAborted: false, error: 'Condense aborted' };
      },
    });
    h.registerRoute(routeSpec());
    h.manager.submit(
      SESSION_ID,
      promptPayload('m1', { finalization: { condenseOnComplete: true } })
    );
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(condenseSignal).toBeUndefined();

    read.resolve('feature/ready');
    await settle();
    expect(condenseSignal).toBeDefined();
    expect(condenseSignal?.aborted).toBe(false);

    h.fireTimeout(DEFAULT_CONDENSE_TIMEOUT_MS);
    await settle();

    const errors = eventFrames(h.frames)
      .filter(event => event.type === 'error')
      .map(event => event.properties?.error);
    expect(errors).toEqual(['finalization timed out']);
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'completed', lastMessageId: 'm1', branch: 'feature/ready' },
    ]);
  });

  it('runs optional steps together and finalizes a follow-up after old auto-commit settles', async () => {
    const commit = Promise.withResolvers<{ success: boolean }>();
    const order: string[] = [];
    const h = createHarness({
      runAutoCommit: () => {
        order.push('commit');
        return order.length === 1 ? commit.promise : Promise.resolve({ success: true });
      },
      runCondense: async () => {
        order.push('condense');
        return { success: true, wasAborted: false };
      },
    });
    h.registerRoute(routeSpec());
    h.manager.submit(
      SESSION_ID,
      promptPayload('m1', { finalization: { autoCommit: true, condenseOnComplete: true } })
    );
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(order).toEqual(['commit', 'condense']);
    commit.resolve({ success: true });
    await settle();
    expect(order).toEqual(['commit', 'condense', 'commit', 'condense']);
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm2' }]);
  });

  it('keeps a condense error warning-only while newer attachments remain undispatched', async () => {
    const attachment = Promise.withResolvers<{ prompt: string }>();
    const condense = Promise.withResolvers<{ success: boolean; wasAborted: boolean }>();
    let materializations = 0;
    const h = createHarness({
      materializeAttachments: async () =>
        ++materializations === 1 ? { prompt: 'first' } : attachment.promise,
      runCondense: () => condense.promise,
    });
    h.registerRoute(routeSpec());
    h.manager.submit(
      SESSION_ID,
      promptPayload('m1', { finalization: { condenseOnComplete: true } })
    );
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();
    h.manager.observeKiloEvent(
      kiloEvent('session.error', {
        sessionID: KILO_SESSION,
        error: { message: 'condense failure' },
      })
    );
    condense.resolve({ success: false, wasAborted: false });
    await settle();
    expect(outcomeFrames(h.frames)).toEqual([]);
    attachment.resolve({ prompt: 'second' });
    await settle();
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm2' }]);
  });
});

describe('native delivery evidence', () => {
  it('expires an acknowledged prompt that Kilo never observed', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.setDispatchObservation(false);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    expect(h.client(routeSpec()).prompts).toHaveLength(1);
    expect(h.manager.hasPendingWork()).toBe(true);
    h.advance(120_000 - 1);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toEqual([]);
    h.advance(1);
    h.manager.tick();
    expect(outcomeFrames(h.frames)).toMatchObject([
      { status: 'failed', reason: 'prompt_failed', lastMessageId: 'm1' },
    ]);
    expect(h.manager.hasPendingWork()).toBe(false);
  });
});

describe('native feed gaps', () => {
  const executionState = (execution: number) => ({
    sessionId: KILO_SESSION,
    directory: DIRECTORY,
    nativeRuntimeId: 'rt',
    execution,
    startedAt: 0,
    progressed: false,
    activity: 'running' as const,
  });

  it('lets the restart decide a gap that a crash reported first', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.setExecutionTree(KILO_SESSION, [1]);
    h.setState(KILO_SESSION, executionState(1));
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.onFeedInterrupted('rt', DIRECTORY);
    expect(outcomeFrames(h.frames)).toEqual([]);
    h.setExecutionTree(KILO_SESSION, undefined);
    h.setState(KILO_SESSION, undefined);
    h.manager.onRuntimeRestart({ directory: DIRECTORY, reason: 'exit', key: DIRECTORY });
    await settle();
    expect(h.client(routeSpec()).prompts.map(call => call.messageId)).toEqual(['m1', 'm1']);
    expect(outcomeFrames(h.frames)).toEqual([]);
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm1' }]);
  });

  it.each([
    ['still live', [5], { status: 'completed', lastMessageId: 'm1' }],
    ['ended', [], { status: 'failed', reason: 'completion_unconfirmed', lastMessageId: 'm1' }],
  ] as const)(
    'holds proof until the reconcile and decides an idle root whose background child is %s',
    async (_, after, outcome) => {
      const h = createHarness();
      h.registerRoute(routeSpec());
      const client = h.client(routeSpec());
      const http = Promise.withResolvers<boolean>();
      client.setDrainImpl(() => http.promise);
      h.setExecutionTree(KILO_SESSION, [1, 5]);
      h.setState(KILO_SESSION, executionState(1));
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      h.setState(KILO_SESSION, undefined);
      h.setExecutionTree(KILO_SESSION, [5]);
      h.manager.observeKiloEvent(completedKiloTurn());
      await settle();
      expect(client.drains).toHaveLength(1);
      h.manager.onFeedInterrupted('rt', DIRECTORY);
      h.setExecutionTree(KILO_SESSION, undefined);
      // Both halves arrive on the new feed before its reconcile.
      http.resolve(true);
      await settle();
      h.manager.refreshActivity(DIRECTORY);
      expect(outcomeFrames(h.frames)).toEqual([]);
      expect(h.timeouts.filter(timer => timer.ms === 10_000 && !timer.cancelled)).toHaveLength(1);
      h.setExecutionTree(KILO_SESSION, [...after]);
      h.manager.refreshActivity(DIRECTORY);
      await settle();
      expect(outcomeFrames(h.frames)).toMatchObject([outcome]);
      expect(client.drains).toHaveLength(1);
    }
  );

  it('keeps a root execution that continues across the gap', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.setExecutionTree(KILO_SESSION, [1]);
    h.setState(KILO_SESSION, executionState(1));
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.onFeedInterrupted('rt', DIRECTORY);
    h.setExecutionTree(KILO_SESSION, undefined);
    h.manager.refreshActivity(DIRECTORY);
    h.setExecutionTree(KILO_SESSION, [1]);
    h.manager.refreshActivity(DIRECTORY);
    expect(outcomeFrames(h.frames)).toEqual([]);
    h.setState(KILO_SESSION, undefined);
    h.setExecutionTree(KILO_SESSION, []);
    h.manager.observeKiloEvent(completedKiloTurn());
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'completed', lastMessageId: 'm1' }]);
  });

  it.each([
    ['a replacement execution', [2], 2],
    ['no execution', [], undefined],
  ] as const)(
    'fails dispatched work as no_outcome when the reconcile shows %s for the root',
    async (_, after, root) => {
      const h = createHarness();
      h.registerRoute(routeSpec());
      h.setExecutionTree(KILO_SESSION, [1]);
      h.setState(KILO_SESSION, executionState(1));
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      h.manager.onFeedInterrupted('rt', DIRECTORY);
      h.setExecutionTree(KILO_SESSION, undefined);
      h.manager.refreshActivity(DIRECTORY);
      expect(outcomeFrames(h.frames)).toEqual([]);
      h.setState(KILO_SESSION, root === undefined ? undefined : executionState(root));
      h.setExecutionTree(KILO_SESSION, [...after]);
      h.manager.refreshActivity(DIRECTORY);
      expect(outcomeFrames(h.frames)).toMatchObject([
        { status: 'failed', reason: 'no_outcome', lastMessageId: 'm1' },
      ]);
      expect(
        eventFrames(h.frames).some(
          event =>
            event.type === 'error' &&
            String(event.properties.error).includes('history is incomplete')
        )
      ).toBe(true);
    }
  );

  it('fails an unknown baseline after the reconcile', async () => {
    const h = createHarness();
    h.registerRoute(routeSpec());
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.onFeedInterrupted('rt', DIRECTORY);
    expect(outcomeFrames(h.frames)).toEqual([]);
    h.setExecutionTree(KILO_SESSION, [1]);
    h.setState(KILO_SESSION, executionState(1));
    h.manager.refreshActivity(DIRECTORY);
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'failed', reason: 'no_outcome' }]);
  });
});

describe('native failure frames through the event feed', () => {
  const ACCOUNT_QUOTA_MESSAGE = 'The usage limit for this account is reached. Try again later';
  const GATEWAY_REFUSAL_BODY = JSON.stringify({
    error: 'Rate limit exceeded',
    error_type: 'rate_limit_exceeded',
    account_quota: true,
  });
  const SHARED_PROVIDER_QUOTA_BODY = JSON.stringify({
    error: { type: 'insufficient_quota', code: 'insufficient_quota' },
  });

  /**
   * Drives one `session.execution.failed` frame through the real event feed and
   * the turn manager. The native error is the only input: nothing here names the
   * expected outcome reason.
   */
  async function outcomeForNativeFailure(error: Record<string, unknown>) {
    const h = createHarness();
    const received = Promise.withResolvers<void>();
    const native = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === '/api/event')
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode(
                    `data: ${JSON.stringify({
                      id: 'evt_failed',
                      type: 'session.execution.failed',
                      created: 3,
                      data: { sessionID: KILO_SESSION, error },
                      location: { directory: DIRECTORY },
                    })}\n\n`
                  )
                );
                controller.close();
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } }
          );
        if (path.endsWith('/message')) return Response.json({ data: [], cursor: { next: null } });
        return Response.json({
          data: {
            id: KILO_SESSION,
            location: { directory: DIRECTORY },
            time: { created: 1, updated: 3 },
          },
        });
      },
    });
    const feed = createKilo2EventFeed({
      source: {
        server: { url: native.url.origin },
        directory: DIRECTORY,
        nativeRuntimeId: 'rt',
      },
      signal: AbortSignal.timeout(5000),
      onEvent(event) {
        h.manager.observeKiloEvent(event);
        if (event.type === 'session.turn.close') received.resolve();
      },
      onFailure() {},
    });
    try {
      h.registerRoute(routeSpec());
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();
      await feed.open();
      await Promise.race([
        received.promise,
        Bun.sleep(2000).then(() => {
          throw new Error('native close event was not emitted');
        }),
      ]);
      return outcomeFrames(h.frames);
    } finally {
      feed.close();
      await native.stop(true);
    }
  }

  it.each([
    [
      'the gateway account allowance body',
      GATEWAY_REFUSAL_BODY,
      'account_quota_exceeded',
      ACCOUNT_QUOTA_MESSAGE,
    ],
    [
      'the shared-provider quota body',
      SHARED_PROVIDER_QUOTA_BODY,
      'account_quota_exceeded',
      ACCOUNT_QUOTA_MESSAGE,
    ],
    ['no quota evidence', undefined, 'rate_limited', 'Assistant request was rate limited'],
  ] as const)(
    'settles a native rate-limit failure with %s',
    async (_label, body, assistantReason, reason) => {
      const outcomes = await outcomeForNativeFailure({
        type: 'provider.rate-limit',
        message: 'Rate limited',
        status: 429,
        ...(body === undefined ? {} : { response: { body } }),
      });

      expect(outcomes).toMatchObject([
        { status: 'failed', assistantReason, reason, lastMessageId: 'm1' },
      ]);
    }
  );
});

describe('Code Review startup catalog recovery', () => {
  const reviewSpec = () =>
    routeSpec({
      createdOnPlatform: 'code-review',
      githubReviewTarget: {
        repo: 'acme/widgets',
        pullRequestNumber: 42,
        appType: 'standard',
        botUserId: '123',
      },
    });

  it.each([
    {
      placement: 'directory-keyed explicit allocation',
      extra: {},
    },
    {
      placement: 'per-session dedicated placement',
      extra: { runtimeIsolation: 'per-session' as const },
    },
  ])(
    'restarts once, rechecks the catalog and submits the same prompt once: $placement',
    async ({ extra }) => {
      const h = createHarness({
        catalogCheck: async (_input, { call }) =>
          call === 1
            ? { state: 'transient_failure', kind: 'http', status: 500 }
            : { state: 'ready' },
      });
      h.setExecutionTree(KILO_SESSION, []);
      const spec = routeSpec({
        createdOnPlatform: 'code-review',
        githubReviewTarget: {
          repo: 'acme/widgets',
          pullRequestNumber: 42,
          appType: 'standard',
          botUserId: '123',
        },
        ...extra,
      });
      h.registerRoute(spec);
      const previous = h.client(spec);
      h.manager.submit(SESSION_ID, promptPayload('m1'));
      await settle();

      expect(h.catalogRestarts).toEqual([{ key: runtimeKey(spec) }]);
      expect(h.catalogChecks).toHaveLength(2);
      const current = h.client(spec);
      expect(current).not.toBe(previous);
      expect(previous.prompts).toHaveLength(0);
      expect(current.prompts).toHaveLength(1);
      expect(current.prompts[0]).toMatchObject({ sessionId: KILO_SESSION, messageId: 'm1' });
      expect(h.logs).toContainEqual(expect.stringContaining('catalog recovery recovered'));
      expect(h.diagnostics).toContainEqual({
        event: 'wrapper.lifecycle',
        fields: {
          phase: 'catalog_recovery',
          catalogFailureKind: 'http',
          catalogFailureStatus: 500,
          catalogRecoveryOutcome: 'recovered',
          sessionId: SESSION_ID,
          kiloSessionId: KILO_SESSION,
        },
      });
    }
  );

  it('keeps one restart and one dispatch for a persistent transient failure', async () => {
    const h = createHarness({
      catalogCheck: async () => ({ state: 'transient_failure', kind: 'network' }),
    });
    h.setExecutionTree(KILO_SESSION, []);
    const spec = reviewSpec();
    h.registerRoute(spec);
    const previous = h.client(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();

    expect(h.catalogRestarts).toHaveLength(1);
    expect(h.catalogChecks).toHaveLength(2);
    expect(previous.prompts).toHaveLength(0);
    expect(h.client(spec).prompts).toHaveLength(1);
    expect(h.logs).toContainEqual(expect.stringContaining('catalog recovery unresolved'));
    expect(h.diagnostics).toContainEqual({
      event: 'wrapper.lifecycle',
      fields: {
        phase: 'catalog_recovery',
        catalogFailureKind: 'network',
        catalogRecoveryOutcome: 'unresolved',
        sessionId: SESSION_ID,
        kiloSessionId: KILO_SESSION,
      },
    });
  });

  it('retains the old path for a non-transient catalog result', async () => {
    const h = createHarness({
      catalogCheck: async () => ({ state: 'unavailable' }),
    });
    h.setExecutionTree(KILO_SESSION, []);
    const spec = reviewSpec();
    h.registerRoute(spec);
    const previous = h.client(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();

    expect(h.catalogRestarts).toEqual([]);
    expect(h.catalogChecks).toHaveLength(1);
    expect(h.client(spec)).toBe(previous);
    expect(previous.prompts).toHaveLength(1);
  });

  it('does not probe or restart a review runtime shared with another route', async () => {
    const h = createHarness({
      catalogCheck: async () => ({ state: 'transient_failure', kind: 'http', status: 500 }),
    });
    h.setExecutionTree(KILO_SESSION, []);
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.registerRoute(
      routeSpec({
        sessionId: 'workspace_sibling',
        kiloSessionId: 'ses_sibling',
      })
    );
    const previous = h.client(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();

    expect(h.catalogChecks).toEqual([]);
    expect(h.catalogRestarts).toEqual([]);
    expect(h.client(spec)).toBe(previous);
    expect(previous.prompts).toHaveLength(1);
  });

  it('does not probe or restart while a native execution is live', async () => {
    const h = createHarness({
      catalogCheck: async () => ({ state: 'transient_failure', kind: 'network' }),
    });
    h.setState(KILO_SESSION, runningState);
    h.setExecutionTree(KILO_SESSION, [1]);
    const spec = reviewSpec();
    h.registerRoute(spec);
    const previous = h.client(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();

    expect(h.catalogChecks).toEqual([]);
    expect(h.catalogRestarts).toEqual([]);
    expect(previous.prompts).toHaveLength(1);
  });

  it('does not restart for a later prompt after the review prompt was dispatched', async () => {
    const h = createHarness({ catalogCheck: async () => ({ state: 'ready' }) });
    h.setExecutionTree(KILO_SESSION, []);
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();

    expect(h.catalogChecks).toHaveLength(1);
    expect(h.catalogRestarts).toEqual([]);
    expect(h.client(spec).prompts.map(prompt => prompt.messageId)).toEqual(['m1', 'm2']);
  });

  it('keeps the existing path when the runtime refuses the idle restart', async () => {
    const h = createHarness({
      catalogCheck: async () => ({ state: 'transient_failure', kind: 'http', status: 500 }),
      catalogRestart: async () => false,
    });
    h.setExecutionTree(KILO_SESSION, []);
    const spec = reviewSpec();
    h.registerRoute(spec);
    const previous = h.client(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();

    expect(h.catalogRestarts).toHaveLength(1);
    expect(h.client(spec)).toBe(previous);
    expect(previous.prompts).toHaveLength(1);
    expect(h.logs).toContainEqual(expect.stringContaining('catalog recovery not restarted'));
    expect(h.diagnostics).toContainEqual({
      event: 'wrapper.lifecycle',
      fields: {
        phase: 'catalog_recovery',
        catalogFailureKind: 'http',
        catalogFailureStatus: 500,
        catalogRecoveryOutcome: 'restart_failed',
        sessionId: SESSION_ID,
        kiloSessionId: KILO_SESSION,
      },
    });
  });

  it('preserves cancellation during the restart without dispatching a prompt', async () => {
    const restart = Promise.withResolvers<boolean>();
    const h = createHarness({
      catalogCheck: async () => ({ state: 'transient_failure', kind: 'network' }),
      catalogRestart: async () => restart.promise,
    });
    h.setExecutionTree(KILO_SESSION, []);
    const spec = reviewSpec();
    h.registerRoute(spec);
    const previous = h.client(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    expect(h.catalogRestarts).toHaveLength(1);
    expect(previous.prompts).toHaveLength(0);

    h.manager.abort(SESSION_ID);
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'cancelled' }]);
    expect(h.diagnostics).toContainEqual({
      event: 'wrapper.lifecycle',
      fields: {
        phase: 'catalog_recovery',
        catalogFailureKind: 'network',
        catalogRecoveryOutcome: 'cancelled',
        sessionId: SESSION_ID,
        kiloSessionId: KILO_SESSION,
      },
    });
    restart.resolve(true);
    await settle();
    expect(previous.prompts).toHaveLength(0);
    expect(h.client(spec).prompts).toHaveLength(0);
  });

  it('preserves cancellation during the post-restart catalog recheck', async () => {
    const verify = Promise.withResolvers<ModelCatalogCheck>();
    const h = createHarness({
      catalogCheck: async (_input, { call }) =>
        call === 1 ? { state: 'transient_failure', kind: 'http', status: 500 } : verify.promise,
    });
    h.setExecutionTree(KILO_SESSION, []);
    const spec = reviewSpec();
    h.registerRoute(spec);
    const previous = h.client(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    expect(h.catalogChecks).toHaveLength(2);

    h.manager.abort(SESSION_ID);
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'cancelled' }]);
    verify.resolve({ state: 'ready' });
    await settle();
    expect(h.diagnostics).toContainEqual({
      event: 'wrapper.lifecycle',
      fields: {
        phase: 'catalog_recovery',
        catalogFailureKind: 'http',
        catalogFailureStatus: 500,
        catalogRecoveryOutcome: 'cancelled',
        sessionId: SESSION_ID,
        kiloSessionId: KILO_SESSION,
      },
    });
    expect(previous.prompts).toHaveLength(0);
    expect(h.client(spec).prompts).toHaveLength(0);
  });

  it('records a delivery timeout during restart separately from cancellation', async () => {
    const restart = Promise.withResolvers<boolean>();
    const h = createHarness({
      catalogCheck: async () => ({ state: 'transient_failure', kind: 'network' }),
      catalogRestart: async () => restart.promise,
    });
    h.setExecutionTree(KILO_SESSION, []);
    const spec = reviewSpec();
    h.registerRoute(spec);
    const previous = h.client(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    expect(h.catalogRestarts).toHaveLength(1);

    h.advance(120_000);
    h.manager.tick();
    await settle();
    expect(outcomeFrames(h.frames)).toMatchObject([{ status: 'failed', reason: 'prompt_failed' }]);
    expect(h.diagnostics).toContainEqual({
      event: 'wrapper.lifecycle',
      fields: {
        phase: 'catalog_recovery',
        catalogFailureKind: 'network',
        catalogRecoveryOutcome: 'delivery_failed',
        sessionId: SESSION_ID,
        kiloSessionId: KILO_SESSION,
      },
    });
    restart.resolve(true);
    await settle();
    expect(previous.prompts).toHaveLength(0);
    expect(h.client(spec).prompts).toHaveLength(0);
  });

  it('preserves the initial-turn fence across a same-binding re-registration', async () => {
    const h = createHarness({ catalogCheck: async () => ({ state: 'ready' }) });
    h.setExecutionTree(KILO_SESSION, []);
    const spec = reviewSpec();
    h.registerRoute(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    h.registerRoute({ ...spec, attemptId: 'attempt-2' });
    h.manager.submit(SESSION_ID, promptPayload('m2'));
    await settle();

    expect(h.catalogChecks).toHaveLength(1);
    expect(h.catalogRestarts).toEqual([]);
    expect(h.client(spec).prompts.map(prompt => prompt.messageId)).toEqual(['m1', 'm2']);
  });

  it('keeps recovery eligibility through a same-binding re-registration during the probe', async () => {
    const probe = Promise.withResolvers<ModelCatalogCheck>();
    const h = createHarness({
      catalogCheck: async (_input, { call }) => (call === 1 ? probe.promise : { state: 'ready' }),
    });
    h.setExecutionTree(KILO_SESSION, []);
    const spec = reviewSpec();
    h.registerRoute(spec);
    const previous = h.client(spec);
    h.manager.submit(SESSION_ID, promptPayload('m1'));
    await settle();
    expect(h.catalogChecks).toHaveLength(1);

    h.registerRoute({ ...spec, attemptId: 'attempt-2' });
    probe.resolve({ state: 'transient_failure', kind: 'network' });
    await settle();

    expect(h.catalogRestarts).toHaveLength(1);
    expect(h.catalogChecks).toHaveLength(2);
    expect(previous.prompts).toHaveLength(0);
    expect(h.client(spec).prompts).toHaveLength(1);
  });

  it('recovers after a delayed catalog status transition and submits once', async () => {
    let modelReads = 0;
    let statusReads = 0;
    let promptPosts = 0;
    let useReadyCatalog = false;
    const stub = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === '/api/model') {
          modelReads += 1;
          return Response.json({
            data: useReadyCatalog ? [{ providerID: 'kilo', id: 'test/model' }] : [],
          });
        }
        if (url.pathname === '/api/rpc/kilocode.gateway/catalog.status') {
          statusReads += 1;
          if (!useReadyCatalog && statusReads === 1)
            return Response.json({ type: 'rpc.unavailable' }, { status: 400 });
          return Response.json({
            output: { failure: useReadyCatalog ? null : { kind: 'http', status: 500 } },
          });
        }
        if (url.pathname.endsWith('/prompt')) promptPosts += 1;
        return new Response(null, { status: 204 });
      },
    });
    const makeHarness = () =>
      createKilo2Harness({
        server: { url: stub.url.toString(), authorization: 'Basic test' },
        directory: DIRECTORY,
        lifecycle: createKilo2Lifecycle(),
        wait: async () => {},
      });
    let harness = makeHarness();
    let restarts = 0;
    const spec = routeSpec({ createdOnPlatform: 'code-review' });
    const runtime: TurnKiloRuntime = {
      nativeRuntimeId: 'rt',
      directory: DIRECTORY,
      env: {},
      get client() {
        return harness;
      },
      ensure: async () => harness,
      isSuspected: () => false,
      isRestarting: () => false,
      isUnavailable: () => false,
      isRetiredClient: () => false,
      sessionState: () => undefined,
      hasLiveTreeExecutions: () => false,
      liveTreeExecutions: () => [],
      refreshActivity: async () => undefined,
      restartIdleCatalog: async canRestart => {
        if (!canRestart()) return false;
        restarts += 1;
        useReadyCatalog = true;
        harness = makeHarness();
        return true;
      },
    };
    const frames: ControlPlaneWrapperFrame[] = [];
    const manager = createTurnManager({
      timers: { wrapper: SESSION_TIMERS } as never,
      emit: frame => frames.push(frame),
      runtimes: { get: key => (key === runtimeKey(spec) ? runtime : undefined) },
      materializeAttachments: (async (input: { prompt?: string; parts?: unknown[] }) =>
        input) as never,
      runCondense: async () => ({ success: true, wasAborted: false }) as never,
      runAutoCommit: async () => ({ success: true }) as never,
    });
    try {
      manager.registerRoute(spec);
      manager.submit(SESSION_ID, promptPayload('m1'));
      const deadline = Date.now() + 5_000;
      while ((restarts === 0 || promptPosts === 0) && Date.now() < deadline) await Bun.sleep(10);
      await settle();

      expect(restarts).toBe(1);
      expect(statusReads).toBe(2);
      expect(modelReads).toBe(3);
      expect(promptPosts).toBe(1);
    } finally {
      await stub.stop(true);
    }
  });
});
