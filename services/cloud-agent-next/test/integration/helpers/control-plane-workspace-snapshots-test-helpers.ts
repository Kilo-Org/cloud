import type { SessionEnvironmentReference } from '../../../src/environment-build/reference.js';
import { env, runInDurableObject } from 'cloudflare:test';
import { expect } from 'vitest';
import type { SandboxControlV2 } from '../../../src/control-plane/sandbox/sandbox-do.js';
import type {
  ControlPlaneSessionRegistration,
  SandboxSessionV2,
} from '../../../src/control-plane/session/session-do.js';
import { sessionDoName } from '../../../src/session-identity.js';
import type {
  ProviderAdapter,
  ProviderLaunchOptions,
  ProviderLaunchResult,
  ProviderStartupCommand,
} from '../../../src/sandbox-control/provider.js';
import type {
  SnapshotCaptureResult,
  WorkspaceSnapshotCaptureRequest,
} from '../../../src/sandbox-control/snapshots.js';
import {
  readWorkspaceSnapshot,
  readWorkspaceSnapshotAllocation,
  writeWorkspaceSnapshotAllocation,
  WORKSPACE_SNAPSHOT_IDLE_MS,
} from '../../../src/control-plane/sandbox/workspace-snapshot.js';
import {
  createFakeCredentialBroker,
  FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN,
  installFakeSandboxEnv,
} from './fake-credentials.js';
import { installFakeRuntimeProxyPeer } from './fake-session-peer.js';
import { FakeWrapper } from './fake-wrapper.js';
import { seedRegistration } from './seed-registration.js';
import { RUNTIME_AUTHORIZATION_KEY } from '../../../src/session/runtime-authorization-persistence.js';
import {
  cloudWakeupReplySchema,
  type CloudWakeupCommand,
} from '../../../src/shared/cloud-wakeup.js';
import { waitFor } from '../wait-for.js';
import { parseSessionMetadata } from '../../../src/persistence/session-metadata.js';
import {
  SandboxStatusSnapshotSchema,
  type SandboxStatusSnapshot,
} from '../../../src/shared/sandbox-status.js';
import { sandboxDb, seedAllocation, watchBackground } from './sandbox-control.js';
import { installFakeProvider } from './sandbox-seams.js';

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
      const parsed: unknown = JSON.parse(String(event.data));
      expect(typeof parsed === 'object' && parsed !== null).toBe(true);
      if (typeof parsed !== 'object' || parsed === null) return;
      const envelope = parsed as Record<string, unknown>;
      expect(envelope['streamEventType']).toBe('cloud.sandbox.status');
      snapshots.push(SandboxStatusSnapshotSchema.parse(envelope['data']));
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
export {
  USER,
  KILO,
  WAKEUP_ORG,
  OTHER_ORG,
  stored,
  prompt,
  authorizeWakeups,
  requestWakeupReply,
  requestWakeup,
  scheduleWakeup,
  setup,
};
