import type { SessionEnvironmentReference } from '../../src/environment-build/reference.js';
import {
  abortAllDurableObjects,
  env,
  evictAllDurableObjects,
  reset,
  runInDurableObject,
} from 'cloudflare:test';
import { Hono } from 'hono';
import type { HonoContext } from '../../src/hono-context.js';
import type { Env } from '../../src/types.js';
import { registerStartupFailureRoute } from '../../src/sandbox-control/startup-failure.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../../src/logger.js';
import type { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import type {
  ControlPlaneSessionRegistration,
  SandboxSessionV2,
} from '../../src/control-plane/session/session-do.js';
import { sessionDoName } from '../../src/session-identity.js';
import { ProviderStoppedError } from '../../src/sandbox-control/provider.js';
import { ProviderLifecycleError } from '../../src/sandbox-control/provider-failure.js';
import type {
  ProviderAdapter,
  ProviderLaunchOptions,
  ProviderLaunchResult,
  ProviderStartupCommand,
} from '../../src/sandbox-control/provider.js';
import type {
  SnapshotCaptureResult,
  WorkspaceSnapshotCaptureRequest,
} from '../../src/sandbox-control/snapshots.js';
import {
  readWorkspaceSnapshot,
  readWorkspaceSnapshotRaw,
  readWorkspaceSnapshotAllocation,
  writeWorkspaceSnapshotAllocation,
  WORKSPACE_SNAPSHOT_IDLE_MS,
  selectWorkspaceSnapshot,
} from '../../src/control-plane/sandbox/workspace-snapshot.js';
import {
  createFakeCredentialBroker,
  FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN,
  fakeRuntimeProxyOrigin,
  installFakeSandboxEnv,
} from './helpers/fake-credentials.js';
import { installFakeRuntimeProxyPeer } from './helpers/fake-session-peer.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import { seedRegistration } from './helpers/seed-registration.js';
import { readRoute, writeRoute } from '../../src/control-plane/sandbox/routes.js';
import { RUNTIME_AUTHORIZATION_KEY } from '../../src/session/runtime-authorization-persistence.js';
import { cloudWakeups } from '../../src/control-plane/session/sqlite-schema.js';
import { eq } from 'drizzle-orm';
import { workspaceDiskSnapshots } from '../../src/control-plane/sandbox/sqlite-schema.js';
import { DEADLINE_MS } from '../../src/sandbox-control/deadlines.js';
import { CONTROL_PLANE_TIMERS } from '../../src/shared/control-plane-timers.js';
import {
  CLOUD_WAKEUP_MIN_SLEEP_MS,
  cloudWakeupReplySchema,
  type CloudWakeupCommand,
} from '../../src/shared/cloud-wakeup.js';
import { waitFor } from './wait-for.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import {
  SandboxStatusSnapshotSchema,
  type SandboxStatusSnapshot,
} from '../../src/shared/sandbox-status.js';
import {
  sandboxDb,
  seedAllocation,
  restart,
  watchBackground,
  rearm,
  failSocketWrites,
  setEnv,
} from './helpers/sandbox-control.js';
import { installFakeProvider, setTimers } from './helpers/sandbox-seams.js';

const sandboxes = (env as unknown as { SANDBOX_CONTROL: DurableObjectNamespace<SandboxControlV2> })
  .SANDBOX_CONTROL;
const sessions = (env as unknown as { SANDBOX_SESSION: DurableObjectNamespace<SandboxSessionV2> })
  .SANDBOX_SESSION;
const USER = 'snapshot-user';
const KILO = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
const WAKEUP_ORG = '00000000-0000-4000-8000-000000000009';
const OTHER_ORG = '00000000-0000-4000-8000-000000000010';
const stored = (): SnapshotCaptureResult => ({
  status: 'stored',
  snapshotId: 'session-snapshot',
  baseImage: 'image:1',
  capturedAt: Date.now(),
  durationMs: 1,
});
const prompt = (messageId: string) => ({
  messageId,
  turn: { type: 'prompt' as const, prompt: 'hello' },
  agent: { mode: 'code', model: 'test/model' },
});

type WakeupChat = {
  session: DurableObjectStub<SandboxSessionV2>;
  registration: ControlPlaneSessionRegistration;
};

async function authorizeWakeups({ session, registration }: WakeupChat) {
  const { spec, credentials, sandboxId } = registration;
  const issued = Date.now();
  await runInDurableObject(session, async (instance, ctx) => {
    instance['metadata'] = parseSessionMetadata({
      metadataSchemaVersion: 2,
      identity: { sessionId: spec.sessionId, userId: USER, orgId: credentials.orgId },
      auth: {
        kiloSessionId: spec.kiloSessionId,
        kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN,
      },
      agent: { mode: 'code', model: 'test/model' },
      workspace: { sandboxId, sandboxKind: 'isolated', sandboxProvider: 'cloudflare-containers' },
      lifecycle: { version: 1, timestamp: issued },
    });
    await ctx.storage.put(RUNTIME_AUTHORIZATION_KEY, {
      version: 1,
      id: crypto.randomUUID(),
      resourceKind: 'cloud-agent-next',
      resourceId: spec.sessionId,
      userId: USER,
      authorizationUserId: USER,
      organizationId: credentials.orgId,
      issuedAt: new Date(issued).toISOString(),
      delegationExpiresAt: new Date(issued + 3_600_000).toISOString(),
      state: 'active',
      bindings: { userPepperDigest: 'null', authorizationPepperDigest: 'null' },
      source: { admissionSource: 'user' },
    });
  });
}

async function requestWakeupReply(
  wrapper: FakeWrapper,
  chat: WakeupChat,
  command: CloudWakeupCommand
) {
  const { sessionId, kiloSessionId } = chat.registration.spec;
  const requestId = crypto.randomUUID();
  wrapper.send({ type: 'wakeup.request', requestId, sessionId, kiloSessionId, command });
  const frame = await wrapper.nextSkipping([
    'session.abort',
    'session.prompt',
    'worktree.snapshot',
    'worktree.summary',
    'wakeup.end',
  ]);
  expect(frame).toMatchObject({ type: 'wakeup.result', requestId });
  if (frame?.type !== 'wakeup.result') throw new Error('Missing wakeup reply');
  return cloudWakeupReplySchema.parse(frame.result);
}

async function requestWakeup(wrapper: FakeWrapper, chat: WakeupChat, command: CloudWakeupCommand) {
  const result = await requestWakeupReply(wrapper, chat, command);
  if (!result.ok) throw new Error(result.error);
  return result.wakeup;
}

function scheduleWakeup(wrapper: FakeWrapper, chat: WakeupChat, callId: string, delay: string) {
  return requestWakeup(wrapper, chat, { action: 'schedule', callId, delay, prompt: 'wake up' });
}

async function setup(
  options: {
    capability?: boolean;
    legacyHello?: boolean;
    directory?: string;
    shared?: boolean;
    origin?: string;
    startCommands?: string[];
    standalone?: boolean;
    confirmRestore?: boolean;
    reconcileLaunch?: ProviderAdapter['reconcileLaunch'];
    retainedWorkspace?: ProviderAdapter['retainedWorkspace'];
    cloudWakeups?: boolean;
    cloudWakeupState?: boolean;
    wakeupRollout?: { orgIds?: string; personal?: boolean };
  } = {}
) {
  const workspaceId = `worktree_${crypto.randomUUID()}` as const;
  const sessionId = `workspace_${crypto.randomUUID()}`;
  const sandboxId = `sbx-${crypto.randomUUID().replaceAll('-', '')}${'a'.repeat(16)}`;
  const sandbox = sandboxes.getByName(sandboxId);
  const session = sessions.getByName(sessionDoName(USER, sessionId));
  const nativeIdentities = new Map([[sessionId, KILO]]);
  const wakeupOrgIds = options.wakeupRollout
    ? options.wakeupRollout.orgIds
    : options.cloudWakeups
      ? WAKEUP_ORG
      : '';
  const launchEnvs: Record<string, string>[] = [];
  const launchCommands: ProviderStartupCommand[] = [];
  const launchOptions: Array<ProviderLaunchOptions | undefined> = [];
  const captures: string[] = [];
  const stoppedRefs: string[] = [];
  const controls = {
    imageLookups: 0,
    beforeCreate: async (): Promise<void> => {},
    currentImage: async (): Promise<string> => 'image:1',
    capture: async (_binding: WorkspaceSnapshotCaptureRequest): Promise<SnapshotCaptureResult> =>
      stored(),
    validateWrapperAdmission: async (_ref: string): Promise<void> => {},
    launch: async (launch?: ProviderLaunchOptions): Promise<ProviderLaunchResult> => ({
      startSource: launch?.snapshot ? 'repository' : 'image',
      ...(options.confirmRestore && launch?.snapshot?.kind === 'workspace'
        ? { awaitingSnapshotConfirmation: true }
        : {}),
    }),
  };
  const adapter: ProviderAdapter = {
    retainedWorkspace: options.retainedWorkspace,
    async ensureBillingAdmission() {},
    async create(intent) {
      await controls.beforeCreate();
      return { providerRef: `mem_${intent.intentId}` };
    },
    async launch(_ref, startup, options) {
      launchEnvs.push(startup.env);
      launchCommands.push(startup.command);
      launchOptions.push(options);
      return controls.launch(options);
    },
    async observe() {
      return { status: 'active' };
    },
    reconcileLaunch: options.reconcileLaunch,
    validateWrapperAdmission: ref => controls.validateWrapperAdmission(ref),
    async stop(ref) {
      if (ref !== null) stoppedRefs.push(ref);
      return 'terminal';
    },
    async ensureLeaseAtLeast() {},
    async logs() {
      return '';
    },
    environmentSnapshots: {
      provider: 'cloudflare-containers',
      phase: options.confirmRestore ? 'create' : 'launch',
    },
    workspaceSnapshots: {
      provider: 'cloudflare-containers',
      ...(options.confirmRestore ? { confirmation: 'hello' } : {}),
      compatibleBase: async () => {
        controls.imageLookups += 1;
        return { currentBaseImage: await controls.currentImage() };
      },
      async capture(_ref, binding) {
        captures.push(binding.captureId);
        return controls.capture(binding);
      },
    },
  };
  let sandboxInstance: { instance: SandboxControlV2; state: DurableObjectState } | undefined;
  async function installAdapter() {
    await runInDurableObject(sandbox, async (instance, state) => {
      sandboxInstance = { instance, state };
      await instance.getAllocationState();
      installFakeSandboxEnv(instance, createFakeCredentialBroker(), {
        CLOUD_WAKEUP_ORG_IDS: wakeupOrgIds,
        SANDBOX_CONTAINERS: { idFromName: (name: string) => ({ toString: () => `oc_${name}` }) },
      });
      installFakeRuntimeProxyPeer(instance, async (owner, id) => ({
        userId: owner,
        kiloSessionId: nativeIdentities.get(id) ?? KILO,
      }));
      installFakeProvider(instance, adapter);
    });
  }
  await installAdapter();
  const registration = {
    sandboxId,
    spec: {
      sessionId,
      kiloSessionId: KILO,
      directory: options.directory ?? '/workspace/app',
      attemptId: 'requested',
      ...(options.startCommands === undefined ? {} : { startCommands: options.startCommands }),
    },
    credentials: {
      userId: USER,
      createdOnPlatform: options.origin ?? 'cloud-agent-web',
      ...(options.wakeupRollout?.personal ? {} : { orgId: WAKEUP_ORG }),
      kiloSessionId: KILO,
      kiloToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN,
      scopeId: options.standalone ? sessionId : workspaceId,
      ...(options.standalone ? {} : { workspaceId }),
    },
    sandboxSelection: {
      provider: 'cloudflare-containers' as const,
      sandboxKind: options.shared ? ('shared' as const) : ('isolated-standard' as const),
    },
  };
  await seedRegistration(session, registration);
  await runInDurableObject(session, instance => {
    instance.env.CLOUD_WAKEUP_ORG_IDS = wakeupOrgIds;
  });
  const wrappers: FakeWrapper[] = [];
  async function connect(index = 0) {
    await waitFor(() => expect(launchEnvs.length).toBeGreaterThan(index));
    const launch = launchEnvs[index];
    const wrapper = await FakeWrapper.connect({
      sandboxId,
      credential: launch.SANDBOX_CONTROL_CREDENTIAL,
      ...(options.cloudWakeups ? { cloudWakeups: true, runtimeHarness: 'kilo2' } : {}),
      ...(options.cloudWakeupState ? { cloudWakeupState: true } : {}),
    });
    wrappers.push(wrapper);
    expect(
      await wrapper.hello({
        wrapperId: `wrapper-${index}`,
        allocationId: launch.CONTROL_PLANE_ALLOCATION_ID,
        workspaceSnapshots: options.capability !== false,
        snapshotRestoreConfirmed:
          options.confirmRestore && launchOptions[index]?.snapshot?.kind === 'workspace',
        sessionSnapshots: options.legacyHello,
      })
    ).toMatchObject({ type: 'welcome' });
    const frame = await wrapper.nextSkipping(['worktree.snapshot', 'worktree.summary']);
    expect(frame?.type === 'session.prepare' || frame?.type === 'session.attach').toBe(true);
    return { wrapper, frame };
  }
  async function messageState(messageId: string, expected: string) {
    await waitFor(async () => {
      const state = await session.getSession();
      expect(
        state.type === 'found' &&
          state.messages.find(message => message.messageId === messageId)?.state
      ).toBe(expected);
    });
  }
  async function idle(wrapper: FakeWrapper, age = WORKSPACE_SNAPSHOT_IDLE_MS + 1) {
    await runInDurableObject(sandbox, async (instance, ctx) => {
      const state = await instance.getAllocationState();
      seedAllocation(ctx, { ...state, lastFrameAt: 0 });
    });
    wrapper.heartbeat(false);
    await waitFor(async () => {
      expect((await sandbox.getAllocationState()).lastFrameAt).toBeGreaterThan(0);
    });
    await runInDurableObject(sandbox, async (instance, ctx) => {
      const state = await instance.getAllocationState();
      seedAllocation(ctx, { ...state, lastActivityAt: Date.now() - age });
      const disk = readWorkspaceSnapshotAllocation(sandboxDb(ctx));
      if (disk)
        writeWorkspaceSnapshotAllocation(sandboxDb(ctx), {
          ...disk,
          lastMutationAt: Date.now() - age,
        });
    });
  }
  async function start() {
    await session.send(prompt('m1'));
    const { wrapper } = await connect();
    wrapper.send({ type: 'session.ready', sessionId });
    await messageState('m1', 'accepted');
    wrapper.send({ type: 'session.outcome', sessionId, status: 'completed', lastMessageId: 'm1' });
    await messageState('m1', 'completed');
    return wrapper;
  }
  async function snapshot() {
    return runInDurableObject(
      sandbox,
      (_instance, ctx) => readWorkspaceSnapshot(sandboxDb(ctx), workspaceId) ?? undefined
    );
  }
  async function expectRestoreFailure(retry = false) {
    const descriptor = await snapshot();
    if (descriptor === undefined) throw new Error('Missing checkpoint');
    const retryDetail = retry ? ' Send a message to retry.' : '';
    const detail = `Could not restore the workspace snapshot.${retryDetail} Start fresh discards changes since ${new Date(descriptor.capturedAt).toISOString()}.`;
    await waitFor(async () => {
      const attempts = await session.getPreparationAttempts();
      expect(attempts.flatMap(attempt => attempt.steps.map(step => step.latestDetail))).toContain(
        detail
      );
    });
  }
  /**
   * Delivers the alarm as the runtime does, with no alarm stored while it runs, and with `settle`
   * waits for the capture or stop it started.
   */
  const alarm = async (settle = true) => {
    await runInDurableObject(sandbox, async (instance, state) => {
      const background = watchBackground(state);
      try {
        await state.storage.deleteAlarm();
        await instance.alarm();
        if (settle) await background.settled();
      } finally {
        background.stop();
      }
    });
  };
  /** The next create leaves only `ms` of its create window for the first launch attempt. */
  function shortenNextCreateWindow(ms: number) {
    controls.beforeCreate = async () => {
      controls.beforeCreate = async () => {};
      if (sandboxInstance === undefined) throw new Error('Missing sandbox instance');
      const state = await sandboxInstance.instance.getAllocationState();
      seedAllocation(sandboxInstance.state, { ...state, createDeadlineAt: Date.now() + ms });
    };
  }
  /** Stops the sandbox as an idle alarm tick does, and waits until it is stopped. */
  async function cold() {
    await runInDurableObject(sandbox, async (instance, ctx) => {
      const state = await instance.getAllocationState();
      seedAllocation(ctx, { ...state, lastActivityAt: 1 });
    });
    await alarm(false);
    await waitFor(async () => expect((await sandbox.getAllocationState()).kind).toBe('stopped'));
  }
  async function checkpoint() {
    const wrapper = await start();
    await idle(wrapper);
    await alarm();
    expect(await snapshot()).toMatchObject({ snapshotId: 'session-snapshot', workspaceId });
    return wrapper;
  }
  async function registerSibling(environment?: SessionEnvironmentReference) {
    const id = `workspace_${crypto.randomUUID()}`;
    const kiloSessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
    nativeIdentities.set(id, kiloSessionId);
    const sibling = sessions.getByName(sessionDoName(USER, id));
    const siblingRegistration = {
      ...registration,
      ...(environment ? { environment } : {}),
      spec: { ...registration.spec, sessionId: id, kiloSessionId },
      credentials: { ...registration.credentials, kiloSessionId },
    };
    await seedRegistration(sibling, siblingRegistration);
    return { id, session: sibling, registration: siblingRegistration };
  }
  async function attachSibling(wrapper: FakeWrapper) {
    const sibling = await registerSibling();
    await sibling.session.send(prompt('sibling-message'));
    const frame = await wrapper.nextSkipping([
      'worktree.snapshot',
      'worktree.summary',
      'session.prompt',
      'session.credentials',
    ]);
    expect(frame && 'spec' in frame && frame.spec.sessionId).toBe(sibling.id);
    wrapper.send({ type: 'session.ready', sessionId: sibling.id });
    await waitFor(async () => {
      const current = await sibling.session.getSession();
      expect(current.type === 'found' && current.messages[0]?.state).toBe('accepted');
    });
    wrapper.send({
      type: 'session.outcome',
      sessionId: sibling.id,
      status: 'completed',
      lastMessageId: 'sibling-message',
    });
    await waitFor(async () => {
      const current = await sibling.session.getSession();
      expect(current.type === 'found' && current.messages[0]?.state).toBe('completed');
    });
    return { ...sibling, frame };
  }
  async function statusStream(target = session, id = sessionId) {
    await runInDurableObject(target, instance => {
      instance['metadata'] = parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: { sessionId: id, userId: USER, orgId: registration.credentials.orgId },
        auth: { kiloSessionId: KILO, kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN },
        agent: { mode: 'code', model: 'test/model' },
        workspace: { sandboxId, sandboxKind: 'isolated-standard' },
        lifecycle: { version: 1, timestamp: 1 },
      });
    });
    const response = await target.fetch(
      new Request('https://session.internal/stream?sandboxStatus=true', {
        headers: { Upgrade: 'websocket' },
      })
    );
    expect(response.status).toBe(101);
    const socket = response.webSocket;
    if (socket === null) throw new Error('Missing status socket');
    const snapshots: SandboxStatusSnapshot[] = [];
    socket.addEventListener('message', event => {
      const envelope = JSON.parse(String(event.data));
      expect(envelope.streamEventType).toBe('cloud.sandbox.status');
      snapshots.push(SandboxStatusSnapshotSchema.parse(envelope.data));
    });
    socket.accept();
    await waitFor(() => expect(snapshots.length).toBeGreaterThan(0));
    return {
      snapshots,
      close: () =>
        new Promise<void>(resolve => {
          socket.addEventListener('close', () => resolve(), { once: true });
          socket.close();
        }),
    };
  }
  return {
    sandbox,
    sandboxId,
    workspaceId,
    session,
    sessionId,
    registration,
    controls,
    captures,
    stoppedRefs,
    launchOptions,
    launchEnvs,
    launchCommands,
    wrappers,
    adapter,
    installAdapter,
    connect,
    start,
    idle,
    snapshot,
    expectRestoreFailure,
    shortenNextCreateWindow,
    cold,
    checkpoint,
    registerSibling,
    attachSibling,
    messageState,
    alarm,
    statusStream,
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await evictAllDurableObjects();
  await reset();
});

describe('idle workspace disk checkpoint', () => {
  it('uses one retained workspace allocation for two sibling turns despite an older checkpoint', async () => {
    const available = vi.fn(async () => false);
    const test = await setup({
      retainedWorkspace: {
        available,
        target: async () => ({
          generation: 'synthetic-generation',
          allocationId: 'eeeeeeee-ffff-4000-8111-222222222222',
          retained: true,
        }),
        destroy: async () => 'destroyed',
      },
    });
    const first = await test.checkpoint();
    const sibling = await test.attachSibling(first);
    const checkpoint = await test.snapshot();
    const previous = await test.sandbox.getAllocationState();
    await test.cold();

    available.mockClear();
    available.mockResolvedValue(true);
    await Promise.all([
      test.session.send(prompt('wake-first')),
      sibling.session.send(prompt('wake-sibling')),
    ]);
    const { wrapper, frame } = await test.connect(1);
    const second = await wrapper.nextSkipping(['worktree.snapshot', 'worktree.summary']);
    expect(
      [frame, second].map(item => item && 'spec' in item && item.spec.sessionId).sort()
    ).toEqual([test.sessionId, sibling.id].sort());

    wrapper.send({ type: 'session.ready', sessionId: test.sessionId });
    wrapper.send({ type: 'session.ready', sessionId: sibling.id });
    await test.messageState('wake-first', 'accepted');
    await waitFor(async () => {
      const state = await sibling.session.getSession();
      expect(
        state.type === 'found' &&
          state.messages.find(message => message.messageId === 'wake-sibling')?.state
      ).toBe('accepted');
    });
    expect(available).toHaveBeenCalledTimes(1);
    expect(test.launchEnvs).toHaveLength(2);
    expect(test.launchOptions[1]?.snapshot).toBeUndefined();
    expect(test.controls.imageLookups).toBe(0);
    expect(await test.snapshot()).toEqual(checkpoint);
    expect((await test.sandbox.getAllocationState()).allocationId).not.toBe(previous.allocationId);
    test.wrappers.forEach(current => current.close());
  });

  it('restores a retained workspace from the last allocation that prepared it', async () => {
    const test = await setup({
      retainedWorkspace: {
        available: async () => true,
        target: async () => ({
          generation: 'synthetic-generation',
          allocationId: 'eeeeeeee-ffff-4000-8111-222222222222',
          retained: true,
        }),
        destroy: async () => 'destroyed',
      },
    });
    const goIdle = async (wrapper: FakeWrapper) => {
      wrapper.heartbeat(false);
      await waitFor(async () => {
        const disk = await runInDurableObject(test.sandbox, (_instance, ctx) =>
          readWorkspaceSnapshotAllocation(sandboxDb(ctx))
        );
        expect(disk?.idleConnectionId).toBeTruthy();
      });
    };
    const allocationId = async () => (await test.sandbox.getAllocationState()).allocationId;
    const restoreSource = (frame: Awaited<ReturnType<typeof test.connect>>['frame']) =>
      frame && 'spec' in frame ? frame.spec.workspaceSnapshot?.sourceAllocationId : undefined;

    const first = await test.start();
    const prepared = await allocationId();
    await goIdle(first);
    await test.cold();

    // This allocation connects but fails before the wrapper restamps the workspace.
    await test.session.send(prompt('m2'));
    const second = await test.connect(1);
    expect(restoreSource(second.frame)).toBe(prepared);
    second.wrapper.send({
      type: 'session.failed',
      sessionId: test.sessionId,
      reason: 'agent_unavailable',
    });
    await waitFor(async () => {
      const route = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readRoute(sandboxDb(ctx), test.sessionId)
      );
      expect(route?.state).toBe('failed');
    });
    await test.messageState('m2', 'failed');
    await goIdle(second.wrapper);
    await test.cold();

    await test.session.send(prompt('m3'));
    const third = await test.connect(2);
    expect(restoreSource(third.frame)).toBe(prepared);
    third.wrapper.send({ type: 'session.ready', sessionId: test.sessionId });
    await test.messageState('m3', 'accepted');
    third.wrapper.send({
      type: 'session.outcome',
      sessionId: test.sessionId,
      status: 'completed',
      lastMessageId: 'm3',
    });
    await test.messageState('m3', 'completed');
    const reprepared = await allocationId();
    await goIdle(third.wrapper);
    await test.cold();

    await test.session.send(prompt('m4'));
    const fourth = await test.connect(3);
    expect(restoreSource(fourth.frame)).toBe(reprepared);
    test.wrappers.forEach(current => current.close());
  });

  it('offers Start fresh for a rejected retained workspace and starts the next allocation cold', async () => {
    let retained = true;
    const destroyed: string[] = [];
    const test = await setup({
      retainedWorkspace: {
        available: async () => retained,
        target: async () =>
          retained
            ? {
                generation: 'synthetic-generation',
                allocationId: 'eeeeeeee-ffff-4000-8111-222222222222',
                retained: true,
              }
            : undefined,
        destroy: async disk => {
          destroyed.push(disk.generation);
          retained = false;
          return 'destroyed';
        },
      },
    });
    const disk = () =>
      runInDurableObject(test.sandbox, (_instance, ctx) =>
        readWorkspaceSnapshotAllocation(sandboxDb(ctx))
      );
    const deletion = () =>
      runInDurableObject(test.sandbox, instance => instance['owners'].teardown.retained());

    const first = await test.start();
    const prepared = (await test.sandbox.getAllocationState()).allocationId;
    first.heartbeat(false);
    await waitFor(async () => expect((await disk())?.idleConnectionId).toBeTruthy());
    await test.cold();

    // The wrapper rejects the retained disk: its stamp does not prove the source.
    await test.session.send(prompt('m2'));
    const second = await test.connect(1);
    expect(
      second.frame && 'spec' in second.frame && second.frame.spec.workspaceSnapshot
    ).toMatchObject({ sourceAllocationId: prepared });
    second.wrapper.send({
      type: 'session.failed',
      sessionId: test.sessionId,
      reason: 'workspace_setup_failed',
      step: 'restore',
    });
    await waitFor(async () => {
      const route = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readRoute(sandboxDb(ctx), test.sessionId)
      );
      expect(route).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    });
    await test.messageState('m2', 'failed');
    expect(await test.snapshot()).toBeUndefined();
    expect(await test.sandbox.getWorkspaceSnapshotRecovery({ sessionId: test.sessionId })).toEqual({
      capturedAt: null,
    });

    expect(await test.sandbox.removeWorkspaceSnapshot({ sessionId: test.sessionId })).toEqual({
      success: true,
    });
    // The stop can finish the deletion before this read, so accept a scheduled or a done deletion.
    expect((await deletion())?.generation ?? destroyed[0]).toBe('synthetic-generation');
    const discarded = await disk();
    expect(discarded?.restore).toBeUndefined();
    expect(discarded?.prepared).toBeUndefined();
    expect(discarded?.recovery).toBeUndefined();
    expect(
      await test.sandbox.getWorkspaceSnapshotRecovery({ sessionId: test.sessionId })
    ).toBeNull();
    await waitFor(async () =>
      expect((await test.sandbox.getAllocationState()).kind).toBe('stopped')
    );
    await test.alarm(false);
    await waitFor(async () => {
      expect(destroyed).toEqual(['synthetic-generation']);
      expect(await deletion()).toBeUndefined();
    });

    await test.session.send(prompt('m3'));
    const third = await test.connect(2);
    expect(third.frame && 'spec' in third.frame && third.frame.spec.workspaceSnapshot).toBeFalsy();
    expect(test.launchOptions[2]?.snapshot).toBeUndefined();
    expect((await disk())?.restore).toBeUndefined();
    test.wrappers.forEach(current => current.close());
  });

  it('publishes accepted capture time and retains it during workspace activity without chat events', async () => {
    const test = await setup();
    const wrapper = await test.start();
    const sibling = await test.attachSibling(wrapper);
    const first = await test.statusStream();
    const second = await test.statusStream(sibling.session, sibling.id);
    const unrelated = await test.registerSibling();
    await seedRegistration(unrelated.session, {
      ...unrelated.registration,
      credentials: { ...unrelated.registration.credentials, orgId: 'other-org' },
    });
    const isolated = await test.statusStream(unrelated.session, unrelated.id);
    expect(first.snapshots.at(-1)?.workspaceSnapshot).toBeUndefined();
    const capturedAt = Date.parse('2026-10-24T21:32:19Z');
    test.controls.capture = async () => ({ ...stored(), capturedAt });
    const before = await test.session.getSession();
    await test.idle(wrapper);
    // Going idle records the idle connection and publishes nothing yet.
    await waitFor(async () => {
      const disk = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readWorkspaceSnapshotAllocation(sandboxDb(ctx))
      );
      expect(disk?.idleConnectionId).toBeTruthy();
    });
    const isolatedBeforeAlarm = isolated.snapshots.length;
    await test.alarm();
    await waitFor(() => {
      expect(first.snapshots.at(-1)?.workspaceSnapshot).toEqual({ capturedAt });
      expect(second.snapshots.at(-1)?.workspaceSnapshot).toEqual({ capturedAt });
      expect(isolated.snapshots.length).toBe(isolatedBeforeAlarm + 1);
    });
    expect(isolated.snapshots.slice(isolatedBeforeAlarm)).toHaveLength(1);
    expect(
      isolated.snapshots
        .slice(isolatedBeforeAlarm)
        .every(snapshot => snapshot.workspaceSnapshot === undefined)
    ).toBe(true);
    expect((await test.session.getSandboxStatus()).workspaceSnapshot).toEqual({ capturedAt });
    const after = await test.session.getSession();
    expect(after.type === 'found' && after.latestEventId).toBe(
      before.type === 'found' && before.latestEventId
    );
    const lateSibling = await test.registerSibling();
    const initial = await test.statusStream(lateSibling.session, lateSibling.id);
    expect(initial.snapshots[0].workspaceSnapshot).toEqual({ capturedAt });
    expect(await test.snapshot()).toMatchObject({ capturedAt });
    expect(test.captures).toHaveLength(1);
    const activityBeforeMutation = (await test.sandbox.getAllocationState()).lastActivityAt;
    wrapper.send({ type: 'heartbeat', active: false, workspaceBusy: true, degraded: false });
    await waitFor(async () => {
      const disk = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readWorkspaceSnapshotAllocation(sandboxDb(ctx))
      );
      expect(disk?.idleConnectionId).toBeUndefined();
    });
    expect(first.snapshots.at(-1)?.workspaceSnapshot).toEqual({ capturedAt });
    expect(second.snapshots.at(-1)?.workspaceSnapshot).toEqual({ capturedAt });
    expect(initial.snapshots.at(-1)?.workspaceSnapshot).toEqual({ capturedAt });
    expect(await test.snapshot()).toMatchObject({ capturedAt });
    expect((await test.sandbox.getAllocationState()).lastActivityAt).toBe(activityBeforeMutation);
    expect(test.captures).toHaveLength(1);
    await Promise.all([first, second, isolated, initial].map(stream => stream.close()));
    test.wrappers.forEach(wrapper => wrapper.close());
    await abortAllDurableObjects();
  });

  it.each([
    {
      options: { capability: false },
      event: 'workspace_snapshot_schedule',
      reason: 'not_capable',
      capable: false,
    },
    {
      options: {},
      event: 'workspace_snapshot_schedule',
      reason: 'scheduled',
      capable: true,
    },
  ])('reports the actual $reason gate and negotiated capability', async scenario => {
    const test = await setup(scenario.options);
    const fields = vi.spyOn(logger, 'withFields');
    const wrapper = await test.start();
    await test.idle(wrapper, 0);
    await runInDurableObject(test.sandbox, rearm);
    expect(fields.mock.calls.map(call => call[0])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          diagnosticEvent: 'workspace_snapshot_capability',
          sandboxId: test.registration.sandboxId,
          advertised: scenario.capable,
          accepted: scenario.capable,
        }),
        expect.objectContaining({
          diagnosticEvent: scenario.event,
          sandboxId: test.registration.sandboxId,
          reason: scenario.reason,
        }),
      ])
    );
    const scheduleLogs = () =>
      fields.mock.calls.filter(([entry]) => entry.diagnosticEvent === 'workspace_snapshot_schedule')
        .length;
    const count = scheduleLogs();
    await runInDurableObject(test.sandbox, async instance => {
      await rearm(instance);
      await rearm(instance);
    });
    expect(scheduleLogs()).toBe(count);
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it.each(['cloud-agent-web', 'desktop', 'agent-manager'])(
    'captures %s after the one-minute idle delay, once per idle period',
    async origin => {
      const test = await setup({ origin });
      const wrapper = await test.start();
      await test.idle(wrapper, WORKSPACE_SNAPSHOT_IDLE_MS - 10_000);
      await test.alarm();
      expect(test.captures).toHaveLength(0);
      await test.idle(wrapper);
      await test.alarm();
      expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
      await test.alarm();
      expect(test.captures).toHaveLength(1);
      test.wrappers.forEach(wrapper => wrapper.close());
    }
  );

  it.each([
    { capability: false },
    { capability: false, legacyHello: true },
    { standalone: true },
    { shared: true },
    { origin: 'code-review' },
    { origin: 'scheduled' },
  ])('excludes unsupported allocation %j', async options => {
    const test = await setup(options);
    const wrapper = await test.start();
    await test.idle(wrapper);
    await test.alarm();
    expect(test.captures).toHaveLength(0);
    expect(await test.snapshot()).toBeUndefined();
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('activity fences the old checkpoint without discarding it and restarts the delay', async () => {
    const test = await setup();
    const wrapper = await test.checkpoint();
    wrapper.heartbeat(true);
    await waitFor(async () => {
      expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
      const disk = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readWorkspaceSnapshotAllocation(sandboxDb(ctx))
      );
      expect(disk?.invalidationGeneration).toBeGreaterThan(0);
    });
    wrapper.heartbeat(false);
    await test.alarm();
    expect(test.captures).toHaveLength(1);
    await test.idle(wrapper);
    await test.alarm();
    expect(test.captures).toHaveLength(2);
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it.each(['heartbeat', 'message', 'connection', 'allocation'] as const)(
    'fences a late capture after %s changes without blocking delivery',
    async change => {
      const test = await setup();
      const wrapper = await test.start();
      const held = Promise.withResolvers<SnapshotCaptureResult>();
      test.controls.capture = () => held.promise;
      await test.idle(wrapper);
      const alarm = test.alarm(false);
      await waitFor(() => expect(test.captures).toHaveLength(1));
      if (change === 'heartbeat') {
        wrapper.heartbeat(true);
        await waitFor(async () => {
          const disk = await runInDurableObject(test.sandbox, (_instance, ctx) =>
            readWorkspaceSnapshotAllocation(sandboxDb(ctx))
          );
          expect(disk?.idleConnectionId).toBeUndefined();
        });
      } else if (change === 'message') {
        await test.session.send(prompt('m2'));
        await test.messageState('m2', 'accepted');
      } else if (change === 'connection') {
        const launch = test.launchEnvs[0];
        const next = await FakeWrapper.connect({
          sandboxId: test.registration.sandboxId,
          credential: launch.SANDBOX_CONTROL_CREDENTIAL,
        });
        test.wrappers.push(next);
        await next.hello({
          wrapperId: 'replacement',
          allocationId: launch.CONTROL_PLANE_ALLOCATION_ID,
          workspaceSnapshots: true,
        });
      } else await test.cold();
      held.resolve(stored());
      await alarm;
      await test.alarm();
      expect(await test.snapshot()).toBeUndefined();
      test.wrappers.forEach(wrapper => wrapper.close());
    }
  );

  it('a new warm message fences an existing checkpoint but retains it', async () => {
    const test = await setup();
    await test.checkpoint();
    await test.session.send(prompt('m2'));
    await test.messageState('m2', 'accepted');
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    const disk = await runInDurableObject(test.sandbox, (_instance, ctx) =>
      readWorkspaceSnapshotAllocation(sandboxDb(ctx))
    );
    expect(disk?.invalidationGeneration).toBeGreaterThan(0);
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('keeps the workspace snapshot when its last session is released', async () => {
    const test = await setup();
    await test.checkpoint();
    await test.sandbox.release({ sessionId: test.sessionId });
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('fences the checkpoint before a prompt write', async () => {
    const test = await setup();
    await test.checkpoint();
    await runInDurableObject(test.sandbox, async (instance, ctx) => {
      const restore = failSocketWrites(ctx);
      try {
        expect(
          await instance.deliver({ sessionId: test.sessionId, messages: [prompt('m2')] })
        ).toBe('not_ready');
      } finally {
        restore();
      }
    });
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    const disk = await runInDurableObject(test.sandbox, (_instance, ctx) =>
      readWorkspaceSnapshotAllocation(sandboxDb(ctx))
    );
    expect(disk?.invalidationGeneration).toBeGreaterThan(0);
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('fences Stop without renewing compute, while an answer resumes activity', async () => {
    const test = await setup();
    await test.checkpoint();
    const lastActivityAt = (await test.sandbox.getAllocationState()).lastActivityAt;
    await test.sandbox.abort({ sessionId: test.sessionId });
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    expect((await test.sandbox.getAllocationState()).lastActivityAt).toBe(lastActivityAt);
    const mutationAt = await runInDurableObject(
      test.sandbox,
      (_instance, ctx) => readWorkspaceSnapshotAllocation(sandboxDb(ctx))?.lastMutationAt
    );
    expect(mutationAt).toBeGreaterThan(lastActivityAt ?? 0);
    await test.sandbox.answer({
      sessionId: test.sessionId,
      reply: { action: 'answer', questionId: 'q-resume', answers: [['yes']] },
    });
    expect((await test.sandbox.getAllocationState()).lastActivityAt).toBeGreaterThan(
      lastActivityAt ?? 0
    );
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('does not consume an idle period while its route is preparing', async () => {
    const test = await setup();
    const wrapper = await test.start();
    await test.idle(wrapper);
    await runInDurableObject(test.sandbox, async (_instance, doState) => {
      const route = await readRoute(sandboxDb(doState), test.sessionId);
      if (!route) throw new Error('Missing route');
      writeRoute(sandboxDb(doState), {
        ...route,
        state: 'preparing',
        attemptDeadlineAt: Date.now() + 60_000,
      });
    });
    await test.alarm();
    expect(
      await runInDurableObject(test.sandbox, (_instance, doState) => doState.storage.getAlarm())
    ).toBeGreaterThan(Date.now());
    expect(test.captures).toHaveLength(0);
    await runInDurableObject(test.sandbox, async (_instance, ctx) => {
      const route = await readRoute(sandboxDb(ctx), test.sessionId);
      if (!route) throw new Error('Missing route');
      writeRoute(sandboxDb(ctx), { ...route, state: 'ready' });
    });
    await test.alarm();
    expect(test.captures).toHaveLength(1);
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('does not republish an in-flight capture after Stop and another idle heartbeat', async () => {
    const test = await setup();
    const wrapper = await test.start();
    const held = Promise.withResolvers<SnapshotCaptureResult>();
    test.controls.capture = () => held.promise;
    await test.idle(wrapper);
    await test.alarm(false);
    await waitFor(() => expect(test.captures).toHaveLength(1));
    try {
      await test.session.stop();
      expect(
        await wrapper.nextSkipping(['worktree.snapshot', 'worktree.summary', 'session.prompt'])
      ).toMatchObject({ type: 'session.abort' });
      wrapper.heartbeat(false);
      await waitFor(async () => {
        const disk = await runInDurableObject(test.sandbox, (_instance, ctx) =>
          readWorkspaceSnapshotAllocation(sandboxDb(ctx))
        );
        expect(disk?.idleConnectionId).toBeTruthy();
      });
    } finally {
      held.resolve(stored());
    }
    await test.alarm();
    expect(await test.snapshot()).toBeUndefined();
    expect(test.captures).toHaveLength(1);
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('captures siblings together and captures again after one sibling leaves', async () => {
    const test = await setup();
    const wrapper = await test.start();
    const sibling = await test.attachSibling(wrapper);
    await test.idle(wrapper);
    await test.alarm();
    expect(test.captures).toHaveLength(1);
    expect(await test.snapshot()).toMatchObject({ workspaceId: test.workspaceId });
    const activityBeforeRelease = (await test.sandbox.getAllocationState()).lastActivityAt;
    await test.sandbox.release({ sessionId: sibling.id });
    expect((await test.sandbox.getAllocationState()).lastActivityAt).toBe(activityBeforeRelease);
    expect(await test.snapshot()).toMatchObject({ workspaceId: test.workspaceId });
    await test.idle(wrapper);
    await test.alarm();
    expect(test.captures).toHaveLength(2);
    expect(await test.snapshot()).toMatchObject({ workspaceId: test.workspaceId });
    const surviving = await runInDurableObject(test.sandbox, (_instance, ctx) =>
      readRoute(sandboxDb(ctx), test.sessionId)
    );
    expect(surviving?.grant?.members.map(member => member.sessionId)).toEqual([test.sessionId]);
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('lets a new sibling restore the workspace and attaches later siblings with provenance', async () => {
    const test = await setup();
    const capturedAt = Date.now() - 60_000;
    test.controls.capture = async () => ({
      ...stored(),
      capturedAt,
    });
    await test.checkpoint();
    const sourceAllocationId = (await test.sandbox.getAllocationState()).allocationId;
    await test.cold();
    const sibling = await test.registerSibling();
    await sibling.session.send(prompt('new-chat'));
    const { wrapper, frame } = await test.connect(1);
    expect(test.launchOptions[1]?.snapshot?.snapshotId).toBe('session-snapshot');
    await waitFor(async () => {
      const attempts = await sibling.session.getPreparationAttempts();
      expect(attempts.flatMap(attempt => attempt.steps)).toContainEqual(
        expect.objectContaining({
          latestDetail: 'Using workspace snapshot',
          snapshotCapturedAt: capturedAt,
        })
      );
    });
    expect(frame && 'spec' in frame && frame.spec.workspaceSnapshot).toMatchObject({
      workspaceId: test.workspaceId,
      sourceAllocationId,
    });
    wrapper.send({ type: 'session.ready', sessionId: sibling.id });
    await waitFor(async () => {
      const route = await sibling.session.getSession();
      expect(route.type === 'found' && route.messages[0]?.state).toBe('accepted');
    });
    const later = await test.attachSibling(wrapper);
    expect(
      later.frame && 'spec' in later.frame && later.frame.spec.workspaceSnapshot
    ).toMatchObject({ workspaceId: test.workspaceId, sourceAllocationId });
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('restores the workspace without readmitting a deleted sibling native identity', async () => {
    const test = await setup({ confirmRestore: true });
    const original = await test.start();
    const sibling = await test.attachSibling(original);
    const directory = test.registration.spec.directory;
    const originProof = await fakeRuntimeProxyOrigin(test.sandboxId);
    const deletedMember = {
      ownerId: USER,
      sessionId: sibling.id,
      kiloSessionId: sibling.registration.spec.kiloSessionId,
      directory,
      originProof,
    };
    const survivingMember = {
      ownerId: USER,
      sessionId: test.sessionId,
      kiloSessionId: KILO,
      directory,
      originProof,
    };
    const priorFence = await test.sandbox.getRuntimeCredentialProxyFence(deletedMember);
    expect(priorFence?.allocationId).toBe(test.launchEnvs[0].CONTROL_PLANE_ALLOCATION_ID);

    await test.idle(original);
    await test.alarm();
    const checkpoint = await test.snapshot();
    expect(checkpoint?.sourceAllocationId).toBe(priorFence?.allocationId);
    await sibling.session.deleteSession();
    expect(await sibling.session.getSession()).toEqual({ type: 'session-not-found' });
    expect(await test.snapshot()).toEqual(checkpoint);
    await test.cold();

    await test.session.send(prompt('resume-survivor'));
    const { wrapper, frame } = await test.connect(1);
    expect(test.launchOptions[1]?.snapshot?.snapshotId).toBe(checkpoint?.snapshotId);
    expect(frame && 'spec' in frame && frame.spec.workspaceSnapshot).toMatchObject({
      workspaceId: test.workspaceId,
      sourceAllocationId: checkpoint?.sourceAllocationId,
    });
    wrapper.send({ type: 'session.ready', sessionId: test.sessionId });
    await test.messageState('resume-survivor', 'accepted');

    const survivingFence = await test.sandbox.getRuntimeCredentialProxyFence(survivingMember);
    expect(survivingFence?.allocationId).toBe(test.launchEnvs[1].CONTROL_PLANE_ALLOCATION_ID);
    expect(survivingFence?.allocationId).not.toBe(priorFence?.allocationId);
    expect(await test.sandbox.getRuntimeCredentialProxyFence(deletedMember)).toBeNull();
    expect(
      await test.sandbox.getRuntimeCredentialProxyFence({
        ...survivingMember,
        kiloSessionId: deletedMember.kiloSessionId,
      })
    ).toBeNull();
    test.wrappers.forEach(current => current.close());
  });

  it('removes the checkpoint and cancels a pending capture on workspace deletion', async () => {
    const test = await setup();
    const wrapper = await test.checkpoint();
    await test.sandbox.abort({ sessionId: test.sessionId });
    const capture = Promise.withResolvers<WorkspaceSnapshotCaptureRequest>();
    const held = Promise.withResolvers<SnapshotCaptureResult>();
    test.controls.capture = binding => {
      capture.resolve(binding);
      return held.promise;
    };
    await test.idle(wrapper);
    await test.alarm(false);
    await waitFor(() => expect(test.captures).toHaveLength(2));
    const binding = await capture.promise;

    try {
      const reservedCaptureId = await runInDurableObject(
        test.sandbox,
        (_instance, ctx) => readWorkspaceSnapshotAllocation(sandboxDb(ctx))?.captureId
      );
      expect(reservedCaptureId).toBe(binding.captureId);
      expect(
        await test.sandbox.deleteWorktreeResources({
          worktreeId: test.workspaceId,
          kiloUserId: USER,
          organizationId: test.registration.credentials.orgId,
          location: { sandboxId: test.sandboxId, provider: 'cloudflare-containers' },
          sessionIds: [KILO],
        })
      ).toMatchObject({ deleted: true });
      expect(binding.signal.aborted).toBe(true);
      expect(await test.snapshot()).toBeUndefined();
    } finally {
      held.resolve({ ...stored(), snapshotId: 'late-upload' });
    }
    await test.alarm();
    expect(await test.snapshot()).toBeUndefined();
    test.wrappers.forEach(current => current.close());
  });

  it.each(['answer', 'terminal', 'preparation', 'membership'] as const)(
    'fences a held capture before %s without another heartbeat',
    async mutation => {
      const test = await setup();
      const wrapper = await test.start();
      const held = Promise.withResolvers<SnapshotCaptureResult>();
      test.controls.capture = () => held.promise;
      await test.idle(wrapper);
      await test.alarm(false);
      await waitFor(() => expect(test.captures).toHaveLength(1));
      if (mutation === 'answer') {
        await test.sandbox.answer({
          sessionId: test.sessionId,
          reply: { action: 'answer', questionId: 'q-1', answers: [['yes']] },
        });
      } else if (mutation === 'terminal') {
        const generationBefore = await runInDurableObject(
          test.sandbox,
          (_instance, ctx) =>
            readWorkspaceSnapshotAllocation(sandboxDb(ctx))?.invalidationGeneration ?? 0
        );
        const request = test.sandbox.terminal({
          session: {
            sessionId: test.sessionId,
            kiloSessionId: KILO,
            directory: test.registration.spec.directory,
          },
          operation: 'create',
          payload: { operationId: crypto.randomUUID() },
        });
        const frame = await wrapper.nextSkipping([
          'worktree.snapshot',
          'worktree.summary',
          'session.prompt',
        ]);
        expect(frame?.type).toBe('terminal.create');
        if (frame?.type !== 'terminal.create') throw new Error('Missing terminal frame');
        wrapper.send({ type: 'terminal.result', requestId: frame.requestId, ok: true, result: {} });
        await request;
        const generationAfter = await runInDurableObject(
          test.sandbox,
          (_instance, ctx) =>
            readWorkspaceSnapshotAllocation(sandboxDb(ctx))?.invalidationGeneration ?? 0
        );
        expect(generationAfter - generationBefore).toBe(1);
      } else if (mutation === 'preparation') {
        await test.sandbox.prepare({
          spec: test.registration.spec,
          credentials: test.registration.credentials,
          sandboxSelection: test.registration.sandboxSelection,
        });
      } else {
        await test.sandbox.release({ sessionId: test.sessionId });
      }
      held.resolve(stored());
      await test.alarm();
      expect(await test.snapshot()).toBeUndefined();
      test.wrappers.forEach(wrapper => wrapper.close());
    }
  );

  it('blocks capture for a terminal without extending the original idle shutdown deadline', async () => {
    const test = await setup();
    const wrapper = await test.start();
    await test.idle(wrapper);
    wrapper.send({ type: 'heartbeat', active: false, degraded: false, workspaceBusy: true });
    await waitFor(async () => {
      const disk = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readWorkspaceSnapshotAllocation(sandboxDb(ctx))
      );
      expect(disk?.idleConnectionId).toBeUndefined();
    });
    await test.alarm();
    expect(test.captures).toHaveLength(0);
    await runInDurableObject(test.sandbox, async (instance, ctx) => {
      const state = await instance.getAllocationState();
      const { inactivityTimeoutMs } = await instance.getStatusSnapshot();
      if (inactivityTimeoutMs === null) throw new Error('Missing inactivity timeout');
      seedAllocation(ctx, { ...state, lastActivityAt: Date.now() - inactivityTimeoutMs - 1 });
    });
    wrapper.send({ type: 'heartbeat', active: false, degraded: false, workspaceBusy: true });
    await waitFor(async () =>
      expect((await test.sandbox.getAllocationState()).kind).toBe('stopped')
    );
    expect(test.captures).toHaveLength(0);
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it.each([
    { name: 'listed organization', orgIds: ` ${OTHER_ORG} , ${WAKEUP_ORG} `, enabled: true },
    { name: 'unlisted organization', orgIds: OTHER_ORG, enabled: false },
    { name: 'personal chat', orgIds: WAKEUP_ORG, personal: true, enabled: false },
    { name: 'unset list', enabled: false },
    { name: 'empty list', orgIds: '  ', enabled: false },
    { name: 'invalid entry', orgIds: `${WAKEUP_ORG},not-a-uuid`, enabled: false },
    { name: 'wildcard', orgIds: '*', enabled: false },
  ])('gates wakeup setup and admission for $name', async ({ enabled, ...wakeupRollout }) => {
    const test = await setup({ cloudWakeups: true, wakeupRollout });
    try {
      await test.session.send(prompt('m1'));
      const { wrapper, frame } = await test.connect();
      if (!frame || !('spec' in frame)) throw new Error('Missing route spec');
      expect(frame.spec.cloudWakeup).toBe(enabled ? 'snapshot' : undefined);
      if (!enabled)
        expect(frame.spec.permission).toMatchObject({
          schedule_wakeup: 'deny',
          cancel_wakeup: 'deny',
        });
      wrapper.send({ type: 'session.ready', sessionId: test.sessionId });
      await test.messageState('m1', 'accepted');
      await authorizeWakeups(test);
      const command = {
        action: 'schedule',
        callId: 'rollout',
        delay: '2m',
        prompt: 'wake up',
      } as const;
      const result = await requestWakeupReply(wrapper, test, command);
      if (enabled) {
        expect(result).toMatchObject({ ok: true, wakeup: { state: 'pending' } });
        expect(await test.session.getWakeup()).toMatchObject({ state: 'pending' });
      } else {
        expect(result).toEqual({
          ok: false,
          error: 'Cloud wakeups are unavailable for this chat.',
        });
        expect(
          await test.session.changeWakeup(command, {
            sandboxId: test.sandboxId,
            kiloSessionId: KILO,
            directory: test.registration.spec.directory,
            capability: 'snapshot',
          })
        ).toEqual({ ok: false, error: 'Cloud wakeups are not enabled for this chat.' });
        expect(await test.session.getWakeup()).toBeNull();
      }
    } finally {
      test.wrappers.forEach(candidate => candidate.close());
    }
  });

  it('projects canonical wakeup state only to wrappers that advertised the capability', async () => {
    const test = await setup({ cloudWakeups: true, cloudWakeupState: true });
    try {
      await authorizeWakeups(test);
      const scheduled = await test.session.changeWakeup(
        {
          action: 'schedule',
          callId: 'canonical-pending',
          delay: '20s',
          prompt: 'private wakeup prompt',
        },
        {
          sandboxId: test.sandboxId,
          kiloSessionId: KILO,
          directory: test.registration.spec.directory,
          capability: 'snapshot',
        }
      );
      if (!scheduled.ok) throw new Error(scheduled.error);
      await test.session.send(prompt('m1'));
      const { wrapper, frame } = await test.connect();
      if (!frame || !('spec' in frame)) throw new Error('Missing route spec');
      expect(frame.spec.cloudWakeupState).toEqual({
        id: scheduled.wakeup.id,
        state: 'pending',
      });
      expect(JSON.stringify(frame.spec.cloudWakeupState)).not.toContain('private wakeup prompt');
      wrapper.send({ type: 'session.ready', sessionId: test.sessionId });
      await test.messageState('m1', 'accepted');
    } finally {
      test.wrappers.forEach(candidate => candidate.close());
    }
  });

  it('projects canonical ended wakeup state but omits it for legacy wrappers', async () => {
    const capable = await setup({ cloudWakeups: true, cloudWakeupState: true });
    try {
      await authorizeWakeups(capable);
      const scheduled = await capable.session.changeWakeup(
        {
          action: 'schedule',
          callId: 'canonical-ended',
          delay: '20s',
          prompt: 'wake up',
        },
        {
          sandboxId: capable.sandboxId,
          kiloSessionId: KILO,
          directory: capable.registration.spec.directory,
          capability: 'snapshot',
        }
      );
      if (!scheduled.ok) throw new Error(scheduled.error);
      await runInDurableObject(capable.session, instance => {
        expect(instance['wakeups'].cancel(scheduled.wakeup.id)).toMatchObject({
          ok: true,
          wakeup: { state: 'cancelled' },
        });
      });
      await capable.session.send(prompt('m1'));
      const { wrapper, frame } = await capable.connect();
      if (!frame || !('spec' in frame)) throw new Error('Missing route spec');
      expect(frame.spec.cloudWakeupState).toEqual({
        id: scheduled.wakeup.id,
        state: 'cancelled',
      });
      wrapper.send({ type: 'session.ready', sessionId: capable.sessionId });
      await capable.messageState('m1', 'accepted');

      const legacy = await setup({ cloudWakeups: true });
      try {
        await authorizeWakeups(legacy);
        const legacyWakeup = await legacy.session.changeWakeup(
          {
            action: 'schedule',
            callId: 'legacy-pending',
            delay: '20s',
            prompt: 'wake up',
          },
          {
            sandboxId: legacy.sandboxId,
            kiloSessionId: KILO,
            directory: legacy.registration.spec.directory,
            capability: 'snapshot',
          }
        );
        if (!legacyWakeup.ok) throw new Error(legacyWakeup.error);
        await legacy.session.send(prompt('m1'));
        const connected = await legacy.connect();
        if (!connected.frame || !('spec' in connected.frame)) throw new Error('Missing route spec');
        expect(connected.frame.spec.cloudWakeupState).toBeUndefined();
        connected.wrapper.send({ type: 'session.ready', sessionId: legacy.sessionId });
        await legacy.messageState('m1', 'accepted');
      } finally {
        legacy.wrappers.forEach(candidate => candidate.close());
      }
    } finally {
      capable.wrappers.forEach(candidate => candidate.close());
    }
  });

  it('omits canonical wakeup state when wakeup eligibility is denied', async () => {
    const test = await setup({ cloudWakeups: true, cloudWakeupState: true });
    try {
      await authorizeWakeups(test);
      const scheduled = await test.session.changeWakeup(
        {
          action: 'schedule',
          callId: 'denied-canonical',
          delay: '20s',
          prompt: 'wake up',
        },
        {
          sandboxId: test.sandboxId,
          kiloSessionId: KILO,
          directory: test.registration.spec.directory,
          capability: 'snapshot',
        }
      );
      if (!scheduled.ok) throw new Error(scheduled.error);
      await runInDurableObject(test.sandbox, instance => {
        setEnv(instance, { CLOUD_WAKEUP_ORG_IDS: '' });
      });
      await test.session.send(prompt('m1'));
      const { wrapper, frame } = await test.connect();
      if (!frame || !('spec' in frame)) throw new Error('Missing route spec');
      expect(frame.spec.cloudWakeup).toBeUndefined();
      expect(frame.spec.cloudWakeupState).toBeUndefined();
      wrapper.send({ type: 'session.ready', sessionId: test.sessionId });
      await test.messageState('m1', 'accepted');
    } finally {
      test.wrappers.forEach(candidate => candidate.close());
    }
  });

  it('ignores a pending wakeup after its organization is removed', async () => {
    const test = await setup({ cloudWakeups: true });
    const wrapper = await test.start();
    try {
      await authorizeWakeups(test);
      const wakeup = await scheduleWakeup(wrapper, test, 'before-disable', '20m');
      await runInDurableObject(test.sandbox, instance => {
        setEnv(instance, { CLOUD_WAKEUP_ORG_IDS: '' });
        setTimers(instance, {
          workspaceSnapshotIdleMs: 2 * CONTROL_PLANE_TIMERS.sandbox.unattendedIdleMs,
        });
      });
      await test.idle(wrapper, CONTROL_PLANE_TIMERS.sandbox.unattendedIdleMs + 1_000);
      await test.alarm();
      expect(test.captures).toHaveLength(0);
      expect((await test.sandbox.getAllocationState()).kind).toBe('connected');

      await runInDurableObject(test.session, async (instance, ctx) => {
        instance.env.CLOUD_WAKEUP_ORG_IDS = '';
        sandboxDb(ctx)
          .update(cloudWakeups)
          .set({ nextAttemptAt: Date.now() - 1 })
          .where(eq(cloudWakeups.id, wakeup.id))
          .run();
        await instance.alarm();
      });
      expect(await test.session.getWakeup()).toBeNull();
      const state = await test.session.getSession();
      expect(state.type === 'found' && state.messages.map(message => message.messageId)).toEqual([
        'm1',
      ]);
      await runInDurableObject(test.session, instance => {
        instance.env.CLOUD_WAKEUP_ORG_IDS = WAKEUP_ORG;
      });
      expect(await test.session.getWakeup()).toMatchObject({ id: wakeup.id, state: 'cancelled' });
    } finally {
      test.wrappers.forEach(candidate => candidate.close());
    }
  });

  it.each([
    { autoCommit: true, condenseOnComplete: false },
    { autoCommit: false, condenseOnComplete: true },
  ])(
    'keeps a wakeup through a follow-up and admits its replacement once (%j)',
    async finalization => {
      const test = await setup({ cloudWakeups: true });
      const wrapper = await test.start();
      await authorizeWakeups(test);
      const received = vi.fn();
      wrapper.onFrame(received);
      const scheduled = await scheduleWakeup(wrapper, test, 'first', '20s');
      const sibling = await test.attachSibling(wrapper);
      await sibling.session.stop();
      await test.session.send({ ...prompt('follow-up'), finalization });
      await test.messageState('follow-up', 'accepted');
      expect(received).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'session.prompt',
          sessionId: test.sessionId,
          payload: expect.objectContaining({
            messageId: 'follow-up',
            wakeup: { instruction: expect.stringContaining(scheduled.id) },
          }),
        })
      );
      expect(await test.session.getWakeup()).toMatchObject({
        id: scheduled.id,
        state: 'pending',
      });
      await test.session.changeWakeup({ action: 'cancel', id: scheduled.id });
      expect(await test.session.getWakeup()).toMatchObject({
        id: scheduled.id,
        state: 'cancelled',
      });
      const next = await scheduleWakeup(wrapper, test, 'second', '20s');
      await runInDurableObject(test.session, async (instance, ctx) => {
        sandboxDb(ctx)
          .update(cloudWakeups)
          .set({ nextAttemptAt: Date.now() - 1 })
          .where(eq(cloudWakeups.id, next.id))
          .run();
        await instance.alarm();
        await instance.alarm();
      });
      expect(await test.session.getWakeup()).toMatchObject({ id: next.id, state: 'fired' });
      await waitFor(() =>
        expect(received).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'session.prompt',
            sessionId: test.sessionId,
            payload: expect.objectContaining({
              turn: { type: 'prompt', prompt: 'wake up' },
              wakeup: { firing: true, instruction: null },
              finalization,
            }),
          })
        )
      );
      const state = await test.session.getSession();
      if (state.type !== 'found') throw new Error('session missing');
      expect(state.messages).toHaveLength(3);
      test.wrappers.forEach(candidate => candidate.close());
    }
  );

  it.each(['stored', 'failed', 'too-close'] as const)(
    'only stops before the normal idle deadline after a fresh wakeup capture (%s)',
    async outcome => {
      const test = await setup({ cloudWakeups: true });
      const wrapper = await test.start();
      await test.attachSibling(wrapper);
      await authorizeWakeups(test);
      await runInDurableObject(test.sandbox, instance => {
        setTimers(instance, {
          workspaceSnapshotIdleMs: 2 * CONTROL_PLANE_TIMERS.sandbox.unattendedIdleMs,
        });
      });
      const wakeup = await scheduleWakeup(
        wrapper,
        test,
        'capture',
        outcome === 'too-close' ? '10m' : '20m'
      );
      expect(wakeup.mode).toBe('sleep');
      if (outcome === 'too-close')
        await waitFor(() =>
          expect(wakeup.dueAt - Date.now()).toBeLessThan(CLOUD_WAKEUP_MIN_SLEEP_MS)
        );
      if (outcome === 'failed')
        test.controls.capture = async () => ({ status: 'failed', reason: 'snapshot_failed' });
      await test.idle(wrapper, CONTROL_PLANE_TIMERS.sandbox.unattendedIdleMs + 1_000);
      await test.alarm();
      expect(test.captures).toHaveLength(outcome === 'too-close' ? 0 : 1);
      if (outcome === 'stored') {
        await waitFor(async () =>
          expect((await test.sandbox.getAllocationState()).kind).toBe('stopped')
        );
        expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
      } else {
        expect((await test.sandbox.getAllocationState()).kind).toBe('connected');
        expect(await test.snapshot()).toBeUndefined();
      }
      test.wrappers.forEach(candidate => candidate.close());
    }
  );

  it('holds an idle workspace for a short wakeup until it is cancelled', async () => {
    const test = await setup({ cloudWakeups: true });
    const wrapper = await test.start();
    try {
      const sibling = await test.attachSibling(wrapper);
      await authorizeWakeups(test);
      await authorizeWakeups(sibling);
      await runInDurableObject(test.sandbox, instance => {
        setTimers(instance, {
          workspaceSnapshotIdleMs: 2 * CONTROL_PLANE_TIMERS.sandbox.unattendedIdleMs,
        });
      });
      const long = await scheduleWakeup(wrapper, sibling, 'long', '20m');
      const short = await scheduleWakeup(wrapper, test, 'short', '2m');
      expect(long.mode).toBe('sleep');
      expect(short.mode).toBe('stay-awake');
      await test.idle(wrapper, CONTROL_PLANE_TIMERS.sandbox.unattendedIdleMs + 1_000);
      await test.alarm();
      expect(test.captures).toHaveLength(0);
      expect((await test.sandbox.getAllocationState()).kind).toBe('connected');

      const received = vi.fn();
      wrapper.onFrame(received);
      expect(await requestWakeup(wrapper, test, { action: 'cancel', id: short.id })).toMatchObject({
        state: 'cancelled',
      });
      await waitFor(() =>
        expect(received).toHaveBeenCalledWith({
          type: 'wakeup.end',
          sessionId: test.sessionId,
          id: short.id,
        })
      );
      expect(await sibling.session.getWakeup()).toMatchObject({ id: long.id, state: 'pending' });
      await test.alarm();
      await waitFor(async () =>
        expect((await test.sandbox.getAllocationState()).kind).toBe('stopped')
      );
      expect(test.captures).toHaveLength(1);
      expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    } finally {
      test.wrappers.forEach(candidate => candidate.close());
    }
  });

  it('does not capture while a sibling remains active', async () => {
    const test = await setup();
    const wrapper = await test.start();
    await test.attachSibling(wrapper);
    await test.idle(wrapper);
    wrapper.heartbeat(true);
    await waitFor(async () =>
      expect((await test.sandbox.getAllocationState()).lastActivityAt).toBeGreaterThan(
        Date.now() - 10_000
      )
    );
    await test.alarm();
    expect(test.captures).toHaveLength(0);
    await test.idle(wrapper);
    await test.alarm();
    expect(test.captures).toHaveLength(1);
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it.each([{ standalone: true }])(
    'starts without image lookup when private snapshots are ineligible: %j',
    async options => {
      const test = await setup(options);
      test.controls.currentImage = () => new Promise(() => undefined);
      await test.start();
      expect(test.controls.imageLookups).toBe(0);
      test.wrappers.forEach(wrapper => wrapper.close());
    }
  );

  it('fails a tail start when the current image lookup cannot resolve and keeps the queued turn', async () => {
    const test = await setup();
    const fields = vi.spyOn(logger, 'withFields');
    await test.checkpoint();
    await test.cold();
    test.controls.currentImage = () => new Promise(() => undefined);
    await test.session.send(prompt('m2'));
    await waitFor(async () => {
      const route = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readRoute(sandboxDb(ctx), test.sessionId)
      );
      expect(route).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    });
    expect(test.launchEnvs).toHaveLength(1);
    await test.expectRestoreFailure(true);
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    expect(fields.mock.calls.map(call => call[0])).toContainEqual(
      expect.objectContaining({
        diagnosticEvent: 'workspace_snapshot_launch',
        reason: 'image_unavailable',
      })
    );
    const state = await test.session.getSession();
    expect(
      state.type === 'found' && state.messages.some(message => message.messageId === 'm2')
    ).toBe(true);
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('restores a tail captured from an earlier base image with the current image identity', async () => {
    const test = await setup();
    await test.checkpoint();
    await test.cold();
    await runInDurableObject(test.sandbox, (_instance, ctx) => {
      const descriptor = readWorkspaceSnapshot(sandboxDb(ctx), test.workspaceId);
      sandboxDb(ctx)
        .update(workspaceDiskSnapshots)
        .set({ data: { ...descriptor, baseImage: 'old-image:0' } })
        .run();
    });
    await test.session.send(prompt('m2'));
    const { wrapper } = await test.connect(1);
    expect(test.launchOptions[1]?.snapshot).toMatchObject({
      kind: 'workspace',
      provider: 'cloudflare-containers',
      snapshotId: 'session-snapshot',
      currentBaseImage: 'image:1',
    });
    wrapper.send({ type: 'session.ready', sessionId: test.sessionId });
    await test.messageState('m2', 'accepted');
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('retires standalone metadata without stopping an unrelated live allocation', async () => {
    const test = await setup();
    await test.start();
    const state = await test.sandbox.getAllocationState();
    await runInDurableObject(test.sandbox, async (instance, ctx) => {
      ctx.storage.kv.put('session_disk_snapshot:v1', { snapshotId: 'old-private' });
      ctx.storage.kv.put('session_disk_allocation:v1', { allocationId: 'old' });
      const reinstall = (fresh: SandboxControlV2) => installFakeProvider(fresh, test.adapter);
      const fresh = await restart(instance, ctx, reinstall);
      expect(ctx.storage.kv.get('session_disk_snapshot:v1')).toBeUndefined();
      expect(ctx.storage.kv.get('session_disk_allocation:v1')).toBeUndefined();
      await restart(fresh, ctx, reinstall);
    });
    expect((await test.sandbox.getAllocationState()).allocationId).toBe(state.allocationId);
    expect((await test.sandbox.getAllocationState()).kind).toBe('connected');
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('captures registered workspaces outside the old /workspace/app directory', async () => {
    const test = await setup({
      directory: '/workspace/snapshot-org/snapshot-user/worktrees/registered',
    });
    await test.checkpoint();
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('waits for actual repository launch confirmation before preparing an early hello', async () => {
    const test = await setup();
    await test.checkpoint();
    await test.cold();
    const held = Promise.withResolvers<ProviderLaunchResult>();
    test.controls.launch = () => held.promise;
    await test.session.send(prompt('m2'));
    await waitFor(() => expect(test.launchEnvs).toHaveLength(2));
    const launch = test.launchEnvs[1];
    const wrapper = await FakeWrapper.connect({
      sandboxId: test.registration.sandboxId,
      credential: launch.SANDBOX_CONTROL_CREDENTIAL,
    });
    test.wrappers.push(wrapper);
    expect(
      await wrapper.hello({
        wrapperId: 'early',
        allocationId: launch.CONTROL_PLANE_ALLOCATION_ID,
        workspaceSnapshots: true,
      })
    ).toMatchObject({ type: 'welcome' });
    expect(await wrapper.nextSkipping(['worktree.snapshot', 'worktree.summary'], 30)).toBeNull();
    held.resolve({ startSource: 'repository' });
    const frame = await wrapper.nextSkipping(['worktree.snapshot', 'worktree.summary']);
    expect(frame?.type).toBe('session.prepare');
    expect(Boolean(frame && 'spec' in frame && frame.spec.workspaceSnapshot)).toBe(true);
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('fails and stops an early hello when the snapshot start fails permanently', async () => {
    const test = await setup();
    await test.checkpoint();
    await test.cold();
    const held = Promise.withResolvers<ProviderLaunchResult>();
    test.controls.launch = () => held.promise;
    await test.session.send(prompt('m2'));
    await waitFor(() => expect(test.launchEnvs).toHaveLength(2));
    const launch = test.launchEnvs[1];
    const wrapper = await FakeWrapper.connect({
      sandboxId: test.registration.sandboxId,
      credential: launch.SANDBOX_CONTROL_CREDENTIAL,
    });
    test.wrappers.push(wrapper);
    await wrapper.hello({
      wrapperId: 'early',
      allocationId: launch.CONTROL_PLANE_ALLOCATION_ID,
      workspaceSnapshots: true,
    });
    held.resolve({
      startSource: 'repository',
      snapshotFailed: true,
      snapshotFailureReason: 'expired',
    });
    await waitFor(async () => {
      const route = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readRoute(sandboxDb(ctx), test.sessionId)
      );
      expect(route).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    });
    expect(test.launchEnvs).toHaveLength(2);
    expect((await test.sandbox.getAllocationState()).kind).not.toBe('connected');
    expect(
      await test.sandbox.getWorkspaceSnapshotRecovery({ sessionId: test.sessionId })
    ).toMatchObject({ capturedAt: expect.any(Number) });
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('waits for actual image launch confirmation before preparing an early hello', async () => {
    const test = await setup();
    const held = Promise.withResolvers<ProviderLaunchResult>();
    test.controls.launch = () => held.promise;
    await test.session.send(prompt('m1'));
    await waitFor(() => expect(test.launchEnvs).toHaveLength(1));
    const launch = test.launchEnvs[0];
    const wrapper = await FakeWrapper.connect({
      sandboxId: test.registration.sandboxId,
      credential: launch.SANDBOX_CONTROL_CREDENTIAL,
    });
    test.wrappers.push(wrapper);
    expect(
      await wrapper.hello({
        wrapperId: 'early',
        allocationId: launch.CONTROL_PLANE_ALLOCATION_ID,
        workspaceSnapshots: true,
      })
    ).toMatchObject({ type: 'welcome' });
    expect(await wrapper.nextSkipping(['worktree.snapshot', 'worktree.summary'], 30)).toBeNull();
    held.resolve({ startSource: 'image' });
    const frame = await wrapper.nextSkipping(['worktree.snapshot', 'worktree.summary']);
    expect(frame?.type).toBe('session.prepare');
    expect(Boolean(frame && 'spec' in frame && frame.spec.workspaceSnapshot)).toBe(false);
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('restores the same cold session and passes only confirmed provenance', async () => {
    const test = await setup();
    const fields = vi.spyOn(logger, 'withFields');
    await test.checkpoint();
    const sourceAllocationId = (await test.sandbox.getAllocationState()).allocationId;
    await test.cold();
    await test.session.send(prompt('m2'));
    const { wrapper, frame } = await test.connect(1);
    expect(test.launchOptions[1]?.snapshot).toMatchObject({
      kind: 'workspace',
      provider: 'cloudflare-containers',
      snapshotId: 'session-snapshot',
      currentBaseImage: 'image:1',
    });
    expect(frame && 'spec' in frame && frame.spec.workspaceSnapshot).toEqual({
      sourceAllocationId,
      workspaceId: test.workspaceId,
      directory: test.registration.spec.directory,
    });
    const restoredAllocationId = (await test.sandbox.getAllocationState()).allocationId;
    wrapper.send({
      type: 'session.restore_attempt',
      sessionId: test.sessionId,
      attempt: 1,
      durationMs: 54,
      downloadMs: 20,
      importMs: 30,
      outcome: 'restored',
      willRetry: false,
    });
    wrapper.send({ type: 'session.ready', sessionId: test.sessionId });
    await test.messageState('m2', 'accepted');
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    expect(fields.mock.calls.map(call => call[0])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          diagnosticEvent: 'workspace_snapshot_launch',
          reason: 'tracking_initialized',
          sessionId: test.sessionId,
        }),
        expect.objectContaining({
          diagnosticEvent: 'workspace_snapshot_captured',
          sessionId: test.sessionId,
        }),
        expect.objectContaining({
          diagnosticEvent: 'workspace_snapshot_selection',
          reason: 'selected',
          sessionId: test.sessionId,
          sourceAllocationId,
        }),
        expect.objectContaining({
          diagnosticEvent: 'workspace_snapshot_launch',
          reason: 'selected',
          sessionId: test.sessionId,
        }),
        expect.objectContaining({
          diagnosticEvent: 'workspace_snapshot_restore',
          reason: 'confirmed',
          workspaceId: test.workspaceId,
          sourceAllocationId,
        }),
        expect.objectContaining({
          diagnosticEvent: 'snapshot_restore_attempt_finished',
          stage: 'wrapper_restore',
          snapshotKind: 'session',
          sessionId: test.sessionId,
          allocationId: restoredAllocationId,
          attemptId: expect.any(String),
          durationMs: 54,
          downloadMs: 20,
          importMs: 30,
          outcome: 'restored',
          willRetry: false,
        }),
        expect.objectContaining({
          diagnosticEvent: 'workspace_snapshot_fenced',
          reason: 'prompt',
          sessionId: test.sessionId,
        }),
      ])
    );
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('keeps the tail and queued message through DO eviction, bootstrap failure and fresh allocation', async () => {
    const test = await setup({ confirmRestore: true });
    await test.checkpoint();
    const tail = await test.snapshot();
    await test.cold();
    await test.session.send(prompt('m2'));
    await waitFor(async () => {
      expect(test.launchEnvs).toHaveLength(2);
      expect((await test.sandbox.getAllocationState()).kind).toBe('starting');
    });
    const launched = test.launchEnvs[1];
    const allocationId = launched.CONTROL_PLANE_ALLOCATION_ID;
    const artifact = test.launchOptions[1]?.snapshot;
    const app = new Hono<HonoContext>();
    registerStartupFailureRoute(app);
    const report = () =>
      app.request(
        `/sandbox-control/${test.sandboxId}/startup-failure`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${launched.SANDBOX_CONTROL_CREDENTIAL}` },
          body: JSON.stringify({ allocationId, code: 'workspace_restore_unavailable' }),
        },
        env as unknown as Env
      );
    await evictAllDurableObjects();
    await test.installAdapter();
    const pending = await runInDurableObject(test.sandbox, (_instance, ctx) =>
      readWorkspaceSnapshotAllocation(sandboxDb(ctx))
    );
    expect(pending?.restore).toMatchObject({ confirmed: false, attempt: 1, selected: tail });
    expect((await report()).status).toBe(204);
    await waitFor(() => expect(test.launchEnvs).toHaveLength(3));
    expect(test.stoppedRefs).toContain(`mem_${allocationId}`);
    expect(test.launchEnvs[2].CONTROL_PLANE_ALLOCATION_ID).not.toBe(allocationId);
    expect(test.launchEnvs[2].SANDBOX_CONTROL_CREDENTIAL).not.toBe(
      launched.SANDBOX_CONTROL_CREDENTIAL
    );
    expect(test.launchOptions[2]?.snapshot).toEqual(artifact);
    expect((await report()).status).toBe(409);
    const { wrapper, frame } = await test.connect(2);
    expect(frame && 'spec' in frame && frame.spec.workspaceSnapshot).toMatchObject({
      sourceAllocationId: tail?.sourceAllocationId,
    });
    wrapper.send({ type: 'session.ready', sessionId: test.sessionId });
    await test.messageState('m2', 'accepted');
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it.each([
    { options: {}, hello: {}, missing: 'workspace snapshots' },
    {
      options: { confirmRestore: true },
      hello: { workspaceSnapshots: true },
      missing: 'the restore confirmation',
    },
  ])('rejects a restoring wrapper whose hello lacks $missing', async ({ options, hello }) => {
    const test = await setup(options);
    await test.checkpoint();
    await test.cold();
    await test.session.send(prompt('m2'));
    await waitFor(() => expect(test.launchEnvs).toHaveLength(2));
    const launched = test.launchEnvs[1];
    const wrapper = await FakeWrapper.connect({
      sandboxId: test.sandboxId,
      credential: launched.SANDBOX_CONTROL_CREDENTIAL,
    });
    test.wrappers.push(wrapper);
    try {
      expect(
        await wrapper.hello({
          wrapperId: 'unconfirmed-wrapper',
          allocationId: launched.CONTROL_PLANE_ALLOCATION_ID,
          ...hello,
        })
      ).toEqual({ type: 'shutdown', reason: 'hello_rejected' });
      expect(await wrapper.waitForClose()).toBe(1008);
      expect((await test.sandbox.getAllocationState()).kind).not.toBe('connected');
      // The restore cannot go on without that wrapper, so the disk records why it failed.
      await waitFor(async () => {
        const disk = await runInDurableObject(test.sandbox, (_instance, ctx) =>
          readWorkspaceSnapshotAllocation(sandboxDb(ctx))
        );
        expect(disk?.recovery).toMatchObject({
          allocationId: launched.CONTROL_PLANE_ALLOCATION_ID,
          reason: 'unsupported',
        });
      });
    } finally {
      test.wrappers.forEach(wrapper => wrapper.close());
    }
  });

  it('retries an unconfirmed restore when provider admission finds that the first task stopped', async () => {
    const test = await setup({ confirmRestore: true });
    await test.checkpoint();
    await test.cold();
    await test.session.send(prompt('m2'));
    await waitFor(async () => {
      expect(test.launchEnvs).toHaveLength(2);
      expect((await test.sandbox.getAllocationState()).kind).toBe('starting');
    });
    const first = test.launchEnvs[1];
    const firstId = first.CONTROL_PLANE_ALLOCATION_ID;
    test.controls.validateWrapperAdmission = async ref => {
      if (ref === `mem_${firstId}`) throw new ProviderStoppedError();
    };
    const stale = await FakeWrapper.connect({
      sandboxId: test.sandboxId,
      credential: first.SANDBOX_CONTROL_CREDENTIAL,
    });
    test.wrappers.push(stale);
    try {
      expect(
        await stale.hello({
          wrapperId: 'stopped-wrapper',
          allocationId: firstId,
          workspaceSnapshots: true,
          snapshotRestoreConfirmed: true,
        })
      ).toBeNull();
      expect(await stale.waitForClose()).toBe(1008);
      await waitFor(() => expect(test.launchEnvs).toHaveLength(3));
      expect(test.stoppedRefs).toContain(`mem_${firstId}`);
      expect(test.launchEnvs[2].CONTROL_PLANE_ALLOCATION_ID).not.toBe(firstId);
      expect(test.launchEnvs[2].SANDBOX_CONTROL_CREDENTIAL).not.toBe(
        first.SANDBOX_CONTROL_CREDENTIAL
      );
      expect(test.launchOptions[2]?.snapshot).toEqual(test.launchOptions[1]?.snapshot);
      const { wrapper } = await test.connect(2);
      wrapper.send({ type: 'session.ready', sessionId: test.sessionId });
      await test.messageState('m2', 'accepted');
    } finally {
      test.wrappers.forEach(wrapper => wrapper.close());
    }
  });

  it('retries workspace restore preflight on the same intent before submission', async () => {
    const test = await setup({ confirmRestore: true });
    await test.checkpoint();
    await test.cold();
    const stopped = [...test.stoppedRefs];
    const original = test.controls.launch;
    test.controls.launch = async () => {
      test.controls.launch = original;
      return {
        startSource: 'repository',
        snapshotFailed: true,
        snapshotFailureReason: 'transient',
        snapshotPreflightFailed: true,
      };
    };
    await test.session.send(prompt('m2'));
    await waitFor(() => expect(test.launchEnvs).toHaveLength(3));
    expect(test.launchEnvs[2]).toEqual(test.launchEnvs[1]);
    expect(test.launchOptions[2]?.snapshot).toEqual(test.launchOptions[1]?.snapshot);
    expect(test.stoppedRefs).toEqual(stopped);
    const { wrapper } = await test.connect(2);
    wrapper.send({ type: 'session.ready', sessionId: test.sessionId });
    await test.messageState('m2', 'accepted');
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it.each(['launch', 'reconciliation'] as const)(
    'preserves a permanent provider error during workspace restore %s',
    async stage => {
      const failure = new ProviderLifecycleError('byoc_aws_forbidden');
      let rejectReconciliation = false;
      const test = await setup({
        confirmRestore: true,
        reconcileLaunch: async () => {
          if (rejectReconciliation) throw failure;
          return { startSource: 'repository' };
        },
      });
      await test.checkpoint();
      const tail = await test.snapshot();
      await test.cold();
      if (stage === 'launch') {
        test.controls.launch = async () => {
          throw failure;
        };
      }
      await test.session.send(prompt('m2'));
      if (stage === 'reconciliation') {
        await waitFor(async () => {
          expect((await test.sandbox.getAllocationState()).kind).toBe('starting');
        });
        rejectReconciliation = true;
        await test.alarm();
      }
      await waitFor(async () => {
        const route = await runInDurableObject(test.sandbox, (_instance, ctx) =>
          readRoute(sandboxDb(ctx), test.sessionId)
        );
        expect(route).toMatchObject({ state: 'failed', reason: 'byoc_aws_forbidden' });
        expect((await test.sandbox.getAllocationState()).kind).toBe('stopped');
      });
      expect(test.launchEnvs).toHaveLength(2);
      expect(test.stoppedRefs).toContain(`mem_${test.launchEnvs[1].CONTROL_PLANE_ALLOCATION_ID}`);
      expect(await test.snapshot()).toEqual(tail);
    }
  );

  it('restores a tail without sending any command fields', async () => {
    const test = await setup({ startCommands: ['serve'] });
    await test.checkpoint();
    await test.cold();
    await test.session.send(prompt('m2'));
    const { frame } = await test.connect(1);
    if (!frame || !('spec' in frame)) throw new Error('Missing prepare frame');
    expect(frame.spec.workspaceSnapshot).toMatchObject({ workspaceId: test.workspaceId });
    expect(frame.spec).not.toHaveProperty('startCommands');
    expect(frame.spec).not.toHaveProperty('setupCommands');
    expect(frame.spec).not.toHaveProperty('environmentSetupCommandCount');
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('gives an environment-less session disk restore the repository startup budget', async () => {
    const test = await setup();
    await test.checkpoint();
    await test.cold();
    const held = Promise.withResolvers<ProviderLaunchResult>();
    test.controls.launch = () => held.promise;
    await test.session.send(prompt('m2'));
    await waitFor(() => expect(test.launchOptions).toHaveLength(2));
    const state = await test.sandbox.getAllocationState();
    const budget = (state.createDeadlineAt ?? 0) - Date.now();
    held.resolve({ startSource: 'repository' });
    await test.connect(1);
    expect(budget).toBeGreaterThan(DEADLINE_MS.repositoryStartup - 10_000);
    expect(budget).toBeLessThanOrEqual(DEADLINE_MS.repositoryStartup);
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it.each([
    { key: 'workspaceId', reason: 'ownership_mismatch' },
    { key: 'directory', reason: 'ownership_mismatch' },
    { key: 'sandboxId', reason: 'ownership_mismatch' },
    { key: 'userId', reason: 'ownership_mismatch' },
    { key: 'orgId', reason: 'ownership_mismatch' },
    { key: 'runtimeIdentity', reason: 'runtime_mismatch' },
  ] as const)(
    'fails a checkpoint with mismatched %s without restoring or deleting it',
    async ({ key, reason }) => {
      const test = await setup();
      const fields = vi.spyOn(logger, 'withFields');
      await test.checkpoint();
      await test.cold();
      await runInDurableObject(test.sandbox, (_instance, ctx) => {
        const snapshot = readWorkspaceSnapshot(sandboxDb(ctx), test.workspaceId);
        sandboxDb(ctx)
          .update(workspaceDiskSnapshots)
          .set({
            data: {
              ...snapshot,
              [key]: key === 'workspaceId' ? `worktree_${crypto.randomUUID()}` : 'foreign',
            },
          })
          .run();
      });
      await test.session.send(prompt('m2'));
      await waitFor(async () => {
        const route = await runInDurableObject(test.sandbox, (_instance, ctx) =>
          readRoute(sandboxDb(ctx), test.sessionId)
        );
        expect(route).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
      });
      expect(test.launchEnvs).toHaveLength(1);
      expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
      expect(fields.mock.calls.map(call => call[0])).toContainEqual(
        expect.objectContaining({
          diagnosticEvent: 'workspace_snapshot_launch',
          reason,
          sessionId: test.sessionId,
        })
      );
      const recovery = await test.sandbox.getWorkspaceSnapshotRecovery({
        sessionId: test.sessionId,
      });
      expect(recovery).toEqual({
        capturedAt: reason === 'ownership_mismatch' ? null : expect.any(Number),
      });
      await test.sandbox.removeWorkspaceSnapshot({ sessionId: test.sessionId });
      expect(await test.snapshot()).toBeUndefined();
      test.wrappers.forEach(wrapper => wrapper.close());
    }
  );

  it('offers Start fresh for an unreadable checkpoint and removes it', async () => {
    const test = await setup();
    await test.checkpoint();
    await test.cold();
    await runInDurableObject(test.sandbox, (_instance, ctx) => {
      sandboxDb(ctx)
        .update(workspaceDiskSnapshots)
        .set({ data: { unreadable: true } })
        .run();
    });
    await test.session.send(prompt('m2'));
    await waitFor(async () => {
      const route = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readRoute(sandboxDb(ctx), test.sessionId)
      );
      expect(route).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    });
    expect(test.launchEnvs).toHaveLength(1);
    expect(await test.sandbox.getWorkspaceSnapshotRecovery({ sessionId: test.sessionId })).toEqual({
      capturedAt: null,
    });
    await test.sandbox.removeWorkspaceSnapshot({ sessionId: test.sessionId });
    expect(
      await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readWorkspaceSnapshotRaw(sandboxDb(ctx), test.workspaceId)
      )
    ).toBeUndefined();
    expect(
      await test.sandbox.getWorkspaceSnapshotRecovery({ sessionId: test.sessionId })
    ).toBeNull();
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('restores a workspace checkpoint on day 29 without renewing its age', async () => {
    const test = await setup({ confirmRestore: true });
    await test.checkpoint();
    await test.cold();
    const capturedAt = Date.now() - 29 * 24 * 60 * 60 * 1_000;
    await runInDurableObject(test.sandbox, (_instance, ctx) => {
      const snapshot = readWorkspaceSnapshot(sandboxDb(ctx), test.workspaceId);
      if (!snapshot) throw new Error('Missing checkpoint');
      sandboxDb(ctx)
        .update(workspaceDiskSnapshots)
        .set({ data: { ...snapshot, capturedAt } })
        .run();
    });
    await test.session.send(prompt('m2'));
    const { wrapper, frame } = await test.connect(1);
    expect(frame && 'spec' in frame && frame.spec.workspaceSnapshot).toMatchObject({
      workspaceId: test.workspaceId,
    });
    wrapper.send({ type: 'session.ready', sessionId: test.sessionId });
    await test.messageState('m2', 'accepted');
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot', capturedAt });
    test.wrappers.forEach(connection => connection.close());
  });

  it('fails an expired checkpoint after 30 days without restoring or deleting it', async () => {
    const test = await setup();
    const fields = vi.spyOn(logger, 'withFields');
    await test.checkpoint();
    await test.cold();
    await runInDurableObject(test.sandbox, (_instance, ctx) => {
      const snapshot = readWorkspaceSnapshot(sandboxDb(ctx), test.workspaceId);
      sandboxDb(ctx)
        .update(workspaceDiskSnapshots)
        .set({ data: { ...snapshot, capturedAt: Date.now() - 31 * 24 * 60 * 60 * 1_000 } })
        .run();
    });
    await test.session.send(prompt('m2'));
    await waitFor(async () => {
      const route = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readRoute(sandboxDb(ctx), test.sessionId)
      );
      expect(route).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    });
    expect(test.launchEnvs).toHaveLength(1);
    await test.expectRestoreFailure();
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    expect(fields.mock.calls.map(call => call[0])).toContainEqual(
      expect.objectContaining({
        diagnosticEvent: 'workspace_snapshot_launch',
        reason: 'expired',
        sessionId: test.sessionId,
      })
    );
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it.each([
    {
      capturedMode: 'downloaded',
      selectedMode: 'downloaded',
      capturedImage: 'runtime-free',
      selectedImage: 'runtime-free',
      restores: true,
    },
    {
      capturedMode: 'downloaded',
      selectedMode: 'downloaded',
      capturedImage: 'all-in-one',
      selectedImage: 'all-in-one',
      restores: true,
    },
    {
      capturedMode: 'preinstalled',
      selectedMode: 'preinstalled',
      capturedImage: 'all-in-one',
      selectedImage: 'all-in-one',
      restores: true,
    },
    {
      capturedMode: 'downloaded',
      selectedMode: 'preinstalled',
      capturedImage: 'all-in-one',
      selectedImage: 'all-in-one',
      restores: false,
    },
    {
      capturedMode: 'preinstalled',
      selectedMode: 'downloaded',
      capturedImage: 'all-in-one',
      selectedImage: 'all-in-one',
      restores: false,
    },
    {
      capturedMode: 'downloaded',
      selectedMode: 'downloaded',
      capturedImage: 'runtime-free',
      selectedImage: 'all-in-one',
      restores: false,
    },
    {
      capturedMode: 'downloaded',
      selectedMode: 'downloaded',
      capturedImage: 'all-in-one',
      selectedImage: 'runtime-free',
      restores: false,
    },
  ])(
    'checks startup mode and image but not the runtime release: %j',
    async ({ capturedMode, selectedMode, capturedImage, selectedImage, restores }) => {
      const test = await setup();
      await test.checkpoint();
      const selected = await runInDurableObject(test.sandbox, (_instance, ctx) => {
        const disk = readWorkspaceSnapshotAllocation(sandboxDb(ctx));
        if (disk === undefined) throw new Error('Missing snapshot allocation');
        const snapshot = readWorkspaceSnapshot(sandboxDb(ctx), test.workspaceId);
        sandboxDb(ctx)
          .update(workspaceDiskSnapshots)
          .set({
            data: {
              ...snapshot,
              runtimeIdentity: JSON.stringify({
                mode: capturedMode,
                image: capturedImage,
                descriptor: 'old-release',
              }),
            },
          })
          .run();
        return selectWorkspaceSnapshot(
          sandboxDb(ctx),
          disk.owner,
          JSON.stringify({ mode: selectedMode, image: selectedImage, descriptor: 'new-release' }),
          'cloudflare-containers'
        );
      });
      expect(selected?.snapshotId).toBe(restores ? 'session-snapshot' : undefined);
      test.wrappers.forEach(wrapper => wrapper.close());
    }
  );

  it('retries the same snapshot artifact on a transient provider failure, then fails without an image', async () => {
    const test = await setup();
    const fields = vi.spyOn(logger, 'withFields');
    await test.checkpoint();
    await test.cold();
    test.controls.launch = async () => ({
      startSource: 'repository',
      snapshotFailed: true,
      snapshotFailureReason: 'transient',
    });
    await test.session.send(prompt('m2'));
    await waitFor(async () => {
      const route = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readRoute(sandboxDb(ctx), test.sessionId)
      );
      expect(route).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    });
    expect(test.launchEnvs).toHaveLength(3);
    await test.expectRestoreFailure(true);
    for (const options of test.launchOptions.slice(1)) {
      expect(options?.snapshot?.snapshotId).toBe('session-snapshot');
    }
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    expect(fields.mock.calls.map(call => call[0])).toContainEqual(
      expect.objectContaining({
        diagnosticEvent: 'route_failed',
        subtype: 'workspace_snapshot_start_failed',
      })
    );
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  /** The first snapshot attempt never reports; the second returns `retry`. */
  function hangFirstSnapshotAttempt(retry: ProviderLaunchResult) {
    let snapshotAttempts = 0;
    return async (options?: ProviderLaunchOptions): Promise<ProviderLaunchResult> => {
      if (options?.snapshot === undefined) return { startSource: 'image' };
      snapshotAttempts += 1;
      if (snapshotAttempts === 1) return new Promise<never>(() => {});
      return retry;
    };
  }

  it('gives the snapshot retry its own bound after the first attempt used the whole window', async () => {
    const test = await setup();
    await test.checkpoint();
    await test.cold();
    test.shortenNextCreateWindow(3_000);
    test.controls.launch = hangFirstSnapshotAttempt({ startSource: 'repository' });
    await test.session.send(prompt('m2'));
    const { wrapper, frame } = await test.connect(2);
    expect(frame && 'spec' in frame && frame.spec.workspaceSnapshot).toMatchObject({
      workspaceId: test.workspaceId,
    });
    const [first, retry] = test.launchOptions.slice(1);
    const firstDeadline = first?.deadlineAt;
    const retryDeadline = retry?.deadlineAt;
    if (firstDeadline === undefined || retryDeadline === undefined)
      throw new Error('Missing launch deadlines');
    expect(retry?.snapshot?.snapshotId).toBe('session-snapshot');
    expect(retryDeadline).toBeGreaterThanOrEqual(firstDeadline + DEADLINE_MS.repositoryStartup);
    expect((await test.sandbox.getAllocationState()).createDeadlineAt).toBe(retryDeadline);
    expect(test.launchCommands[2]?.argv.join('\n')).toContain(
      String(retryDeadline + CONTROL_PLANE_TIMERS.sandbox.wrapperFirstConnectMs)
    );
    await waitFor(async () => {
      const attempts = await test.session.getPreparationAttempts();
      expect(attempts.flatMap(attempt => attempt.steps.map(step => step.latestDetail))).toContain(
        'Retrying the snapshot start'
      );
    });
    wrapper.send({ type: 'session.ready', sessionId: test.sessionId });
    await test.messageState('m2', 'accepted');
    test.wrappers.forEach(socket => socket.close());
  });

  it('fails without a third attempt when the retry after a timed-out attempt also fails', async () => {
    const test = await setup();
    await test.checkpoint();
    await test.cold();
    test.shortenNextCreateWindow(3_000);
    test.controls.launch = hangFirstSnapshotAttempt({
      startSource: 'repository',
      snapshotFailed: true,
      snapshotFailureReason: 'transient',
    });
    await test.session.send(prompt('m2'));
    await waitFor(async () => {
      const route = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readRoute(sandboxDb(ctx), test.sessionId)
      );
      expect(route).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    });
    expect(test.launchEnvs).toHaveLength(3);
    await test.expectRestoreFailure(true);
    test.wrappers.forEach(socket => socket.close());
  });

  it('keeps re-arming in the future while a create attempt owns an expired deadline', async () => {
    const test = await setup();
    await test.cold();
    // A snapshot launch that times out and then retries its stop keeps the
    // create attempt in flight for minutes after its deadline. The allocation
    // stays `creating` and not connected, and every alarm-path re-arm used to
    // land on that expired deadline, so the alarm fired again at once.
    // The next create waits in the provider, so the attempt stays in flight.
    let releaseCreate: () => void = () => {};
    let creating = false;
    const createHeld = new Promise<void>(resolve => {
      releaseCreate = resolve;
    });
    test.controls.beforeCreate = async () => {
      creating = true;
      await createHeld;
    };
    try {
      await test.session.send(prompt('m2'));
      await waitFor(() => expect(creating).toBe(true));
      await runInDurableObject(test.sandbox, async (instance, ctx) => {
        const state = await instance.getAllocationState();
        expect(state.kind).toBe('creating');
        seedAllocation(ctx, {
          ...state,
          createDeadlineAt: Date.now() - 60_000,
          providerRef: 'mem_expired-deadline',
        });
        // Without the attempt's billing admission deadline, only the expired create deadline
        // is due.
        ctx.storage.kv.delete('native_billing_admission_deadline');
      });
      for (let cycle = 0; cycle < 3; cycle += 1) {
        // The alarm helper waits for the capture, whose re-arm runs last.
        await test.alarm();
        const armed = await runInDurableObject(test.sandbox, (_instance, ctx) =>
          ctx.storage.getAlarm()
        );
        if (armed === null) throw new Error('the alarm was left unset');
        expect(armed).toBeGreaterThanOrEqual(
          Date.now() + CONTROL_PLANE_TIMERS.sandbox.providerCreateMs - 1_000
        );
        expect((await test.sandbox.getAllocationState()).kind).toBe('creating');
      }
    } finally {
      releaseCreate();
    }
  });

  it.each([
    {
      name: 'expired',
      launch: {
        startSource: 'repository' as const,
        snapshotFailed: true as const,
        snapshotFailureReason: 'expired' as const,
      },
    },
    {
      name: 'missing',
      launch: {
        startSource: 'repository' as const,
        snapshotFailed: true as const,
        snapshotFailureReason: 'missing' as const,
      },
    },
    {
      name: 'image mismatch',
      launch: {
        startSource: 'repository' as const,
        snapshotFailed: true as const,
        snapshotFailureReason: 'image_mismatch' as const,
      },
    },
    {
      name: 'provenance',
      launch: {
        startSource: 'repository' as const,
        snapshotFailed: true as const,
        snapshotFailureReason: 'provenance' as const,
      },
    },
    {
      name: 'provider ignored the snapshot',
      launch: { startSource: 'image' as const },
    },
  ])('fails a permanent snapshot start ($name) without an image relaunch', async ({ launch }) => {
    const test = await setup();
    await test.checkpoint();
    await test.cold();
    test.controls.launch = async () => launch;
    await test.session.send(prompt('m2'));
    await waitFor(async () => {
      const route = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readRoute(sandboxDb(ctx), test.sessionId)
      );
      expect(route).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    });
    expect(test.launchEnvs).toHaveLength(2);
    await test.expectRestoreFailure();
    expect(test.launchOptions[1]?.snapshot?.snapshotId).toBe('session-snapshot');
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('does not repeatedly retry a failed capture during the same idle period', async () => {
    const test = await setup();
    const wrapper = await test.start();
    test.controls.capture = async () => {
      throw new Error('capture unavailable');
    };
    await test.idle(wrapper);
    await test.alarm();
    await test.alarm();
    expect(test.captures).toHaveLength(1);
    expect(await test.snapshot()).toBeUndefined();
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('retains a tail after a wrapper preparation failure and removes it on Start fresh', async () => {
    const test = await setup();
    const fields = vi.spyOn(logger, 'withFields');
    await test.checkpoint();
    const capturedAt = (await test.snapshot())?.capturedAt;
    if (capturedAt === undefined) throw new Error('Missing checkpoint');
    await test.cold();
    await test.session.send(prompt('m2'));
    const { wrapper, frame } = await test.connect(1);
    expect(frame && 'spec' in frame && frame.spec.workspaceSnapshot).toMatchObject({
      workspaceId: test.workspaceId,
    });
    expect(
      await test.sandbox.getWorkspaceSnapshotRecovery({ sessionId: test.sessionId })
    ).toBeNull();
    wrapper.send({
      type: 'session.failed',
      sessionId: test.sessionId,
      reason: 'workspace_setup_failed',
      step: 'restore',
    });
    await waitFor(async () => {
      const route = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readRoute(sandboxDb(ctx), test.sessionId)
      );
      expect(route).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    });
    expect(fields.mock.calls.map(call => call[0])).toContainEqual(
      expect.objectContaining({
        diagnosticEvent: 'route_failed',
        subtype: 'workspace_snapshot_start_failed',
      })
    );
    // No image relaunch and no descriptor deletion.
    await test.expectRestoreFailure();
    expect(test.launchEnvs).toHaveLength(2);
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    expect(await test.sandbox.getWorkspaceSnapshotRecovery({ sessionId: test.sessionId })).toEqual({
      capturedAt,
    });
    expect((await test.sandbox.getAllocationState()).kind).toBe('connected');

    expect(await test.sandbox.removeWorkspaceSnapshot({ sessionId: test.sessionId })).toEqual({
      success: true,
    });
    expect(await test.snapshot()).toBeUndefined();
    // The sandbox that failed the restore is not adopted by the next start.
    expect(['stopping', 'stopped']).toContain((await test.sandbox.getAllocationState()).kind);
    const disk = await runInDurableObject(test.sandbox, (_instance, ctx) =>
      readWorkspaceSnapshotAllocation(sandboxDb(ctx))
    );
    expect(disk?.invalidationGeneration).toBeGreaterThan(0);
    expect(
      await test.sandbox.getWorkspaceSnapshotRecovery({ sessionId: test.sessionId })
    ).toBeNull();
    // Idempotent explicit action.
    expect(await test.sandbox.removeWorkspaceSnapshot({ sessionId: test.sessionId })).toEqual({
      success: true,
    });
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('writes restoration recovery for one preparation attempt', async () => {
    const test = await setup();
    await test.checkpoint();
    const capturedAt = (await test.snapshot())?.capturedAt;
    if (capturedAt === undefined) throw new Error('Missing checkpoint');
    await test.cold();
    await test.session.send(prompt('m2'));
    const { wrapper } = await test.connect(1);
    const launch = test.launchEnvs[1];
    if (launch === undefined) throw new Error('Missing restore launch');
    // Another connection of the same allocation supersedes this wrapper's.
    await runInDurableObject(test.sandbox, async (instance, ctx) => {
      const state = await instance.getAllocationState();
      expect(state.allocationId).toBe(launch.CONTROL_PLANE_ALLOCATION_ID);
      seedAllocation(ctx, { ...state, connectionId: crypto.randomUUID() });
    });

    const fields = vi.spyOn(logger, 'withFields');
    wrapper.send({
      type: 'session.failed',
      sessionId: test.sessionId,
      reason: 'workspace_setup_failed',
      step: 'restore',
    });
    await waitFor(() =>
      expect(
        fields.mock.calls.filter(
          call =>
            call[0].sessionId === test.sessionId &&
            call[0].reason === 'workspace_setup_failed' &&
            call[0].step === 'restore'
        )
      ).toHaveLength(1)
    );
    expect(
      await runInDurableObject(
        test.sandbox,
        (_instance, ctx) => readWorkspaceSnapshotAllocation(sandboxDb(ctx))?.recovery
      )
    ).toBeUndefined();
    expect(
      await test.sandbox.getWorkspaceSnapshotRecovery({ sessionId: test.sessionId })
    ).toBeNull();
    expect(
      await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readRoute(sandboxDb(ctx), test.sessionId)
      )
    ).toMatchObject({ state: 'preparing' });

    const replacement = await FakeWrapper.connect({
      sandboxId: test.sandboxId,
      credential: launch.SANDBOX_CONTROL_CREDENTIAL,
    });
    test.wrappers.push(replacement);
    expect(
      await replacement.hello({
        wrapperId: 'wrapper-replacement',
        allocationId: launch.CONTROL_PLANE_ALLOCATION_ID,
        workspaceSnapshots: true,
      })
    ).toMatchObject({ type: 'welcome' });
    replacement.send({
      type: 'session.failed',
      sessionId: test.sessionId,
      reason: 'workspace_setup_failed',
      step: 'restore',
    });
    await waitFor(async () => {
      expect(
        await test.sandbox.getWorkspaceSnapshotRecovery({ sessionId: test.sessionId })
      ).toEqual({ capturedAt });
    });
    await waitFor(async () => {
      const route = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readRoute(sandboxDb(ctx), test.sessionId)
      );
      expect(route).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    });
    expect(test.launchEnvs).toHaveLength(2);
    test.wrappers.forEach(item => item.close());
  });

  it('withdraws Start fresh after a newer capture, so removal keeps it', async () => {
    const test = await setup();
    const wrapper = await test.checkpoint();
    await runInDurableObject(test.sandbox, (_instance, ctx) => {
      const disk = readWorkspaceSnapshotAllocation(sandboxDb(ctx));
      if (disk === undefined) throw new Error('Missing snapshot allocation');
      writeWorkspaceSnapshotAllocation(sandboxDb(ctx), {
        ...disk,
        recovery: { allocationId: disk.allocationId, reason: 'expired', failedAt: Date.now() },
      });
    });
    wrapper.heartbeat(true);
    await waitFor(async () => {
      const disk = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readWorkspaceSnapshotAllocation(sandboxDb(ctx))
      );
      expect(disk?.invalidationGeneration).toBeGreaterThan(0);
    });
    wrapper.heartbeat(false);
    await test.idle(wrapper);
    await test.alarm();
    expect(test.captures).toHaveLength(2);
    await test.sandbox.removeWorkspaceSnapshot({ sessionId: test.sessionId });
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    expect((await test.sandbox.getAllocationState()).kind).toBe('connected');
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('does not read or remove another workspace through an unknown session', async () => {
    const test = await setup();
    await test.checkpoint();
    const unknownSessionId = `workspace_${crypto.randomUUID()}`;
    expect(
      await test.sandbox.getWorkspaceSnapshotRecovery({ sessionId: unknownSessionId })
    ).toBeNull();
    expect(await test.sandbox.removeWorkspaceSnapshot({ sessionId: unknownSessionId })).toEqual({
      success: true,
    });
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    test.wrappers.forEach(wrapper => wrapper.close());
  });
});
