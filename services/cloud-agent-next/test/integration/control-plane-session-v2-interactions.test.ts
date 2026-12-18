import { installFakeRuntimeProxyPeer } from './helpers/fake-session-peer.js';
import { env, reset, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { logger } from '../../src/logger.js';
import { generateSandboxId } from '../../src/sandbox-id.js';
import { sessionDoName } from '../../src/session-identity.js';
import { createMessageId, MESSAGE_ID_PATTERN } from '../../src/session/message-id.js';
import { QUEUED_MESSAGE_LIMIT } from '../../src/control-plane/session/messages.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import {
  CONTROL_PLANE_PROTOCOL_VERSION,
  controlPlaneAdmitAnswerPayloadSchema,
  type ControlPlaneAnswerReply,
  type ControlPlanePromptPayload,
} from '../../src/shared/control-plane-protocol.js';
import type { ControlPlaneWrapperFrame } from '../../src/shared/control-plane-protocol.js';
import type {
  ProviderAdapter,
  ProviderCreateIntent,
  StopResult,
} from '../../src/sandbox-control/provider.js';
import {
  FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN,
  createFakeCredentialBroker,
  FAKE_SANDBOX_CONTAINERS_NAMESPACE,
  installFakeSandboxEnv,
} from './helpers/fake-credentials.js';
import { FakeSandboxPeer } from './helpers/fake-sandbox-peer.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import { waitFor } from './wait-for.js';
import { installFakeProvider } from './helpers/sandbox-seams.js';

type SandboxControlNamespace = DurableObjectNamespace<SandboxControlV2>;
type SessionNamespace = DurableObjectNamespace<SandboxSessionV2>;
const sandboxes = (env as unknown as { SANDBOX_CONTROL: SandboxControlNamespace }).SANDBOX_CONTROL;
const sessions = (env as unknown as { SANDBOX_SESSION: SessionNamespace }).SANDBOX_SESSION;

const NATIVE_KILO_TOKEN = FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN;
const USER_ID = 'user_123';
const ORG_ID = 'org_123';

function newSessionId(): string {
  return `workspace_${crypto.randomUUID()}`;
}

function kiloSessionId(): string {
  // `containedKiloSessionIdSchema` requires exactly 26 alphanumerics.
  return `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
}

function messageId(): string {
  // `MessageIdSchema`: `msg_` + 12 lowercase hex + 14 base62.
  const hex = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
  const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 14);
  return `msg_${hex}${suffix}`;
}

function metadata(input: {
  sessionId: string;
  kiloSessionId: string;
  sandboxId: string;
  workspacePath?: string;
  worktreeId?: string;
}) {
  return parseSessionMetadata({
    metadataSchemaVersion: 2,
    identity: {
      sessionId: input.sessionId,
      userId: USER_ID,
      orgId: ORG_ID,
      createdOnPlatform: 'cloud-agent-web',
    },
    auth: { kiloSessionId: input.kiloSessionId, kilocodeToken: NATIVE_KILO_TOKEN },
    agent: { mode: 'code', model: 'test/model' },
    repository: { type: 'git', url: 'https://github.com/acme/widgets.git', platform: 'github' },
    workspace: {
      branchName: 'kilo/test-branch',
      sandboxId: input.sandboxId,
      sandboxProvider: 'cloudflare-containers',
      ...(input.worktreeId === undefined ? {} : { worktreeId: input.worktreeId }),
      ...(input.workspacePath === undefined ? {} : { workspacePath: input.workspacePath }),
    },
    lifecycle: { version: 1, timestamp: 1 },
  });
}

function promptPayload(messageId: string, prompt = 'hello'): ControlPlanePromptPayload {
  return {
    messageId,
    turn: { type: 'prompt', prompt },
    agent: { mode: 'code', model: 'test/model' },
  };
}

type FakeProvider = { adapter: ProviderAdapter; launchEnvs: Record<string, string>[] };

function createFakeProvider(): FakeProvider {
  const provider = {
    adapter: null as unknown as ProviderAdapter,
    launchEnvs: [] as Record<string, string>[],
  };
  provider.adapter = {
    async ensureBillingAdmission() {},
    async create(intent: ProviderCreateIntent) {
      return { providerRef: `mem_${intent.intentId}` };
    },
    async launch(_ref, { env: launchEnv }) {
      provider.launchEnvs.push({ ...launchEnv });
      return { startSource: 'image' as const };
    },
    async observe(ref) {
      return { status: 'active', ...(ref === null ? {} : { providerRef: ref }) };
    },
    async stop() {
      return 'terminal' as StopResult;
    },
    async ensureLeaseAtLeast() {},
    async logs() {
      return '';
    },
  };
  return provider;
}

async function installSandbox(
  sandboxId: string,
  provider: ProviderAdapter
): Promise<DurableObjectStub<SandboxControlV2>> {
  const sandboxStub = sandboxes.getByName(sandboxId);
  const broker = createFakeCredentialBroker();
  await runInDurableObject(sandboxStub, async instance => {
    await instance.getAllocationState();
    installFakeSandboxEnv(instance, broker, {
      SANDBOX_CONTAINERS: FAKE_SANDBOX_CONTAINERS_NAMESPACE,
      WORKER_URL: 'https://control.test',
      KILOCODE_BACKEND_BASE_URL: 'https://control.test',
      KILO_OPENROUTER_BASE: 'https://control.test',
      KILO_SESSION_INGEST_URL: 'https://control.test',
    });
    installFakeRuntimeProxyPeer(instance);
    installFakeProvider(instance, provider);
  });
  return sandboxStub;
}

type PromptFrame = Extract<ControlPlaneWrapperFrame, { type: 'session.prompt' }>;
type AbortFrame = Extract<ControlPlaneWrapperFrame, { type: 'session.abort' }>;
type AnswerFrame = Extract<ControlPlaneWrapperFrame, { type: 'session.answer' }>;

type Recording = {
  prepares: string[];
  prompts: PromptFrame[];
  aborts: AbortFrame[];
  answers: AnswerFrame[];
};

/**
 * Consume wrapper frames for the life of the test, answering every
 * `session.prepare` with `session.ready`. That is the whole wrapper side the
 * Stop, answer and delivery paths need; prompts, aborts and answers are
 * recorded for assertions.
 */
function startWrapperPump(wrapper: FakeWrapper, recording: Recording): () => void {
  let stopped = false;
  void (async () => {
    while (!stopped) {
      const frame = await wrapper.next(250);
      if (frame === null) continue;
      try {
        switch (frame.type) {
          case 'session.prepare':
            recording.prepares.push(frame.spec.sessionId);
            wrapper.send({ type: 'session.ready', sessionId: frame.spec.sessionId });
            break;
          case 'session.prompt':
            recording.prompts.push(frame);
            break;
          case 'session.abort':
            recording.aborts.push(frame);
            break;
          case 'session.answer':
            recording.answers.push(frame);
            break;
          default:
            break;
        }
      } catch {
        // The socket closed while the test tore down; nothing left to answer.
      }
    }
  })();
  return () => {
    stopped = true;
  };
}

/** Two sessions on one native isolated sandbox sharing the same worktree. */
async function setupSiblingPair(): Promise<{
  sandboxStub: DurableObjectStub<SandboxControlV2>;
  sessionA: string;
  sessionB: string;
  stubA: DurableObjectStub<SandboxSessionV2>;
  stubB: DurableObjectStub<SandboxSessionV2>;
  messageA: string;
  messageB: string;
  recording: Recording;
  stopPump: () => void;
}> {
  const sessionA = newSessionId();
  const sessionB = newSessionId();
  const worktreeId = `worktree_${crypto.randomUUID()}`;
  const workspacePath = '/workspace/worktrees/shared';
  const sandboxId = await generateSandboxId(sessionA, {
    sandboxAllocation: 'cloudflare-containers-standard-3',
  });
  const provider = createFakeProvider();
  const sandboxStub = await installSandbox(sandboxId, provider.adapter);

  const stubA = sessions.getByName(sessionDoName(USER_ID, sessionA));
  const messageA = messageId();
  await stubA.createSessionWithInitialAdmission({
    metadata: metadata({
      sessionId: sessionA,
      kiloSessionId: kiloSessionId(),
      sandboxId,
      worktreeId,
      workspacePath,
    }),
    message: promptPayload(messageA, 'first'),
    sandboxSelection: { provider: 'cloudflare-containers' },
  });

  const stubB = sessions.getByName(sessionDoName(USER_ID, sessionB));
  await stubB.registerSessionFromMetadata({
    metadata: metadata({
      sessionId: sessionB,
      kiloSessionId: kiloSessionId(),
      sandboxId,
      worktreeId,
      workspacePath,
    }),
    sandboxSelection: { provider: 'cloudflare-containers' },
  });
  const messageB = messageId();
  await stubB.send(promptPayload(messageB, 'second'));

  await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
  const launchEnv = provider.launchEnvs[0];
  if (!launchEnv?.SANDBOX_CONTROL_CREDENTIAL || !launchEnv.CONTROL_PLANE_ALLOCATION_ID) {
    throw new Error('launch environment is missing identity');
  }
  const wrapper = await FakeWrapper.connect({
    sandboxId,
    credential: launchEnv.SANDBOX_CONTROL_CREDENTIAL,
  });
  const welcome = await wrapper.hello({
    wrapperId: 'wr_sibling',
    allocationId: launchEnv.CONTROL_PLANE_ALLOCATION_ID,
  });
  expect(welcome).toEqual({ type: 'welcome', protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION });

  const recording: Recording = { prepares: [], prompts: [], aborts: [], answers: [] };
  const stopPump = startWrapperPump(wrapper, recording);

  // Both routes prepare on connect; the pump answers ready, and each Session DO
  // then delivers its queued prompt.
  await waitFor(async () => {
    expect(await messageStatus(stubA, messageA)).toBe('running');
    expect(await messageStatus(stubB, messageB)).toBe('running');
  });

  return { sandboxStub, sessionA, sessionB, stubA, stubB, messageA, messageB, recording, stopPump };
}

async function messageStatus(
  stub: DurableObjectStub<SandboxSessionV2>,
  messageId: string
): Promise<string | null> {
  const result = await stub.getMessageResult(messageId);
  return result.type === 'found' ? result.result.status : null;
}

/** Every primitive value of a logged field object, including nested values. */
function primitiveValues(value: unknown): unknown[] {
  if (value === null || typeof value !== 'object') return [value];
  if (Array.isArray(value)) return value.flatMap(primitiveValues);
  return Object.values(value as Record<string, unknown>).flatMap(primitiveValues);
}

/** A registered session with a recording sandbox peer and no prompt. */
async function registerOnlySession(): Promise<{
  sessionId: string;
  stub: DurableObjectStub<SandboxSessionV2>;
  peer: FakeSandboxPeer;
}> {
  const sessionId = newSessionId();
  const sandboxId = await generateSandboxId(sessionId);
  const stub = sessions.getByName(sessionId);
  const peer = new FakeSandboxPeer();
  await runInDurableObject(stub, instance => {
    instance.sandboxPeerFor = () => peer;
  });
  await stub.registerSessionFromMetadata({
    metadata: metadata({ sessionId, kiloSessionId: kiloSessionId(), sandboxId }),
    sandboxSelection: { provider: 'cloudflare-containers' },
  });
  return { sessionId, stub, peer };
}

afterEach(async () => {
  await reset();
});

describe('SandboxSessionV2 Stop, answers and permissions', () => {
  it('retains an autonomous deadline error for replay without changing an earlier completed message', async () => {
    const pair = await setupSiblingPair();
    try {
      await pair.stubA.onOutcome({
        sessionId: pair.sessionA,
        status: 'completed',
        lastMessageId: pair.messageA,
      });
      const before = await pair.stubA.getSession();
      const error = {
        type: 'session.error',
        properties: {
          sessionID: kiloSessionId(),
          reason: 'no_progress',
          error: 'Execution stopped because it made no progress. You can continue in this chat.',
        },
      };
      await pair.stubA.onEvents({ events: [error] });
      const after = await pair.stubA.getSession();
      expect(before.type).toBe('found');
      expect(after.type).toBe('found');
      if (before.type !== 'found' || after.type !== 'found') throw new Error('Session disappeared');
      expect(after.messages).toEqual(before.messages);
      expect(after.latestEventId).toBeGreaterThan(before.latestEventId);
      const rows = await runInDurableObject(pair.stubA, (_instance, state) =>
        state.storage.sql
          .exec<{ payload: string; execution_id: string }>(
            "SELECT payload, execution_id FROM events WHERE stream_event_type = 'kilocode' AND json_extract(payload, '$.type') = 'session.error'"
          )
          .toArray()
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].execution_id).toBe('');
      expect(JSON.parse(rows[0].payload)).toMatchObject(error);
      expect(await messageStatus(pair.stubA, pair.messageA)).toBe('completed');
      expect(await messageStatus(pair.stubB, pair.messageB)).toBe('running');
    } finally {
      pair.stopPump();
    }
  });
  it('stops one session without affecting a sibling route on the same sandbox', async () => {
    const pair = await setupSiblingPair();
    try {
      await pair.stubA.stop();
      await waitFor(() => expect(pair.recording.aborts).toHaveLength(1));
      expect(pair.recording.aborts[0]).toMatchObject({
        type: 'session.abort',
        sessionId: pair.sessionA,
      });
      // The sibling route and its accepted message are untouched.
      expect(pair.recording.aborts.some(frame => frame.sessionId === pair.sessionB)).toBe(false);
      expect(await messageStatus(pair.stubB, pair.messageB)).toBe('running');
      await expect(pair.sandboxStub.status({ sessionId: pair.sessionB })).resolves.toMatchObject({
        sessionId: pair.sessionB,
        view: { state: 'ready' },
      });

      // And the sibling stays usable: a new message is delivered on its route.
      const followUp = messageId();
      await pair.stubB.send(promptPayload(followUp, 'still working'));
      await waitFor(() =>
        expect(pair.recording.prompts.some(frame => frame.payload.messageId === followUp)).toBe(
          true
        )
      );
    } finally {
      pair.stopPump();
    }
  });

  it('forwards a live answer under this session, ignoring the caller session id', async () => {
    const pair = await setupSiblingPair();
    try {
      await pair.stubA.onEvents({
        events: [{ type: 'question.asked', properties: { id: 'q_1' } }],
      });
      // The reply names the sibling B, but the RPC runs on A: the frame the
      // wrapper receives must carry A, so a wrong id cannot reach B's route.
      await expect(
        pair.stubA.answer({
          sessionId: pair.sessionB,
          reply: { action: 'answer', questionId: 'q_1', answers: [['yes']] },
        })
      ).resolves.toBe('sent');
      await waitFor(() => expect(pair.recording.answers).toHaveLength(1));
      expect(pair.recording.answers[0]).toMatchObject({
        type: 'session.answer',
        sessionId: pair.sessionA,
        reply: { action: 'answer', questionId: 'q_1', answers: [['yes']] },
      });
      expect(pair.recording.answers.some(frame => frame.sessionId === pair.sessionB)).toBe(false);
    } finally {
      pair.stopPump();
    }
  });

  it('refuses unknown, wrong-kind and sibling interaction ids while both sessions have accepted turns', async () => {
    const pair = await setupSiblingPair();
    try {
      await pair.stubA.onEvents({
        events: [
          { type: 'question.asked', properties: { id: 'q_1' } },
          { type: 'permission.asked', properties: { id: 'p_1' } },
        ],
      });
      await pair.stubB.onEvents({
        events: [
          { type: 'question.asked', properties: { id: 'q_sibling' } },
          { type: 'permission.asked', properties: { id: 'p_sibling' } },
        ],
      });
      const before = await pair.stubA.getSession();
      const replies: ControlPlaneAnswerReply[] = [
        { action: 'answer', questionId: 'q_unknown', answers: [['yes']] },
        { action: 'reject', questionId: 'q_unknown' },
        { action: 'permission', permissionId: 'p_unknown', response: 'once' },
        { action: 'answer', questionId: 'q_sibling', answers: [['yes']] },
        { action: 'permission', permissionId: 'p_sibling', response: 'always' },
        { action: 'answer', questionId: 'p_1', answers: [['yes']] },
        { action: 'permission', permissionId: 'q_1', response: 'once' },
      ];
      for (const reply of replies) {
        await expect(pair.stubA.answer({ sessionId: pair.sessionB, reply })).resolves.toBe(
          'not_connected'
        );
      }
      for (const reply of [
        { action: 'answer', questionId: 'q_1', answers: [['yes']] },
        { action: 'permission', permissionId: 'p_1', response: 'once' },
      ] satisfies ControlPlaneAnswerReply[]) {
        await expect(pair.stubB.answer({ sessionId: pair.sessionA, reply })).resolves.toBe(
          'not_connected'
        );
      }
      expect(pair.recording.answers).toEqual([]);
      const after = await pair.stubA.getSession();
      expect(before.type).toBe('found');
      expect(after.type).toBe('found');
      if (before.type !== 'found' || after.type !== 'found') throw new Error('Session disappeared');
      expect(after.messages).toEqual(before.messages);
      await expect(pair.stubA.getPendingInteractions()).resolves.toEqual({
        questions: [{ id: 'q_1' }],
        permissions: [{ id: 'p_1' }],
      });
      await expect(pair.stubB.getPendingInteractions()).resolves.toEqual({
        questions: [{ id: 'q_sibling' }],
        permissions: [{ id: 'p_sibling' }],
      });
    } finally {
      pair.stopPump();
    }
  });

  it.each([
    { action: 'answer', questionId: 'q_1', answers: [['yes']] },
    { action: 'reject', questionId: 'q_1' },
    { action: 'permission', permissionId: 'p_1', response: 'once' },
    { action: 'permission', permissionId: 'p_1', response: 'always' },
    { action: 'permission', permissionId: 'p_1', response: 'reject' },
  ] satisfies ControlPlaneAnswerReply[])(
    'durably resolves a delivered live $action reply once and refuses retries after settlement: $response',
    async reply => {
      const { sessionId, stub, peer } = await registerOnlySession();
      peer.prepareView = peer.view('ready');
      const initialMessageId = messageId();
      await stub.send(promptPayload(initialMessageId));
      expect(await messageStatus(stub, initialMessageId)).toBe('running');
      const permission = reply.action === 'permission';
      await stub.onEvents({
        events: [
          {
            type: permission ? 'permission.asked' : 'question.asked',
            properties: { id: permission ? reply.permissionId : reply.questionId },
          },
        ],
      });
      const payload = { sessionId, reply };
      expect(await Promise.all([stub.answer(payload), stub.answer(payload)])).toEqual([
        'sent',
        'not_connected',
      ]);
      expect(peer.answerCalls).toEqual([payload]);
      await expect(stub.getPendingInteractions()).resolves.toEqual({
        questions: [],
        permissions: [],
      });
      const persisted = await runInDurableObject(stub, (_instance, state) =>
        state.storage.get('session_pending_interactions')
      );
      expect(persisted).toEqual({ revision: 2, questions: [], permissions: [] });

      await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: initialMessageId });
      const before = await stub.getSession();
      await expect(stub.answer(payload)).resolves.toBe('not_connected');
      const after = await stub.getSession();
      expect(before.type).toBe('found');
      expect(after.type).toBe('found');
      if (before.type !== 'found' || after.type !== 'found') throw new Error('Session disappeared');
      expect(after.messages).toEqual(before.messages);
      expect(peer.deliverCalls).toHaveLength(1);
      expect(peer.answerCalls).toEqual([payload]);
    }
  );

  it.each([
    { type: 'question.asked', reply: { action: 'reject', questionId: 'request-1' } },
    {
      type: 'permission.asked',
      reply: { action: 'permission', permissionId: 'request-1', response: 'reject' },
    },
  ])('rejects $type without pausing an unattended message', async ({ type, reply }) => {
    const { sessionId, stub, peer } = await registerOnlySession();
    peer.prepareView = peer.view('ready');
    const id = messageId();
    await stub.send({ ...promptPayload(id), unattendedMode: 'fail' });
    expect(await messageStatus(stub, id)).toBe('running');

    await stub.onEvents({ events: [{ type, properties: { id: 'request-1' } }] });

    expect(peer.answerCalls).toEqual([{ sessionId, reply }]);
    expect(await stub.getPendingInteractions()).toEqual({ questions: [], permissions: [] });
  });

  it('interrupts the running message and keeps a queued message', async () => {
    const { sessionId, stub, peer } = await registerOnlySession();
    peer.prepareView = peer.view('ready');
    const running = messageId();
    const waiting = messageId();
    await stub.send(promptPayload(running));
    expect(await messageStatus(stub, running)).toBe('running');
    peer.deliverResult = 'not_ready';
    await stub.send(promptPayload(waiting));
    expect(await messageStatus(stub, waiting)).toBe('queued');

    await expect(stub.interrupt()).resolves.toEqual({ interrupted: true });

    expect(await messageStatus(stub, running)).toBe('interrupted');
    expect(await messageStatus(stub, waiting)).toBe('queued');
    expect(peer.abortCalls).toEqual([sessionId]);
  });

  it('retains a live pending interaction when delivery fails, then resolves only the successful retry', async () => {
    const { sessionId, stub, peer } = await registerOnlySession();
    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload(messageId()));
    await stub.onEvents({
      events: [{ type: 'permission.asked', properties: { id: 'p_1' } }],
    });
    const payload = {
      sessionId,
      reply: { action: 'permission', permissionId: 'p_1', response: 'once' },
    } as const;
    const answer = peer.answer.bind(peer);
    await runInDurableObject(stub, () => {
      Object.assign(peer, { answer: async () => 'not_connected' });
    });
    // The interaction still waits, so the refusal is retryable rather than
    // terminal for this reply.
    await expect(stub.answer(payload)).resolves.toBe('retry');
    await runInDurableObject(stub, () => {
      Object.assign(peer, {
        answer: async () => {
          throw new Error('answer transport failed');
        },
      });
    });
    await expect(stub.answer(payload)).resolves.toBe('retry');
    expect(
      await runInDurableObject(stub, (_instance, state) =>
        state.storage.get('session_pending_interactions')
      )
    ).toEqual({ revision: 1, questions: [], permissions: [{ id: 'p_1' }] });
    await runInDurableObject(stub, () => {
      peer.answer = answer;
    });
    await expect(stub.answer(payload)).resolves.toBe('sent');
    await expect(stub.answer(payload)).resolves.toBe('not_connected');
    expect(peer.answerCalls).toEqual([payload]);
    expect(
      await runInDurableObject(stub, (_instance, state) =>
        state.storage.get('session_pending_interactions')
      )
    ).toEqual({ revision: 2, questions: [], permissions: [] });
  });

  it('distinguishes a missing session from a registered session without the pending interaction', async () => {
    const { sessionId, stub } = await registerOnlySession();
    const payload = {
      sessionId,
      reply: { action: 'answer' as const, questionId: 'q_1', answers: [['yes']] },
    };
    const missing = sessions.getByName(sessionDoName(USER_ID, newSessionId()));
    await expect(missing.answer(payload)).resolves.toBe('session_not_found');
    await expect(stub.answer(payload)).resolves.toBe('not_connected');
    await expect(stub.deleteSession()).resolves.toBe('deleted');
    await expect(stub.answer(payload)).resolves.toBe('session_not_found');
  });

  it('does not admit an answer queued behind a delete', async () => {
    const { sessionId, stub } = await registerOnlySession();
    const payload = {
      sessionId,
      reply: { action: 'answer' as const, questionId: 'q_1', answers: [['yes']] },
    };
    const result = await runInDurableObject(stub, async instance => {
      const deleted = instance.deleteSession();
      const answered = instance.answer(payload);
      await deleted;
      return answered;
    });
    expect(result).toBe('session_not_found');
    await expect(stub.getSession()).resolves.toEqual({ type: 'session-not-found' });
  });

  it('refuses replies to interactions already resolved by runtime events while a turn is accepted', async () => {
    const { sessionId, stub, peer } = await registerOnlySession();
    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload(messageId()));
    await stub.onEvents({
      events: [
        { type: 'question.asked', properties: { id: 'q_1' } },
        { type: 'permission.asked', properties: { id: 'p_1' } },
        { type: 'question.replied', properties: { requestID: 'q_1' } },
        { type: 'permission.replied', properties: { requestID: 'p_1' } },
      ],
    });
    await expect(
      stub.answer({ sessionId, reply: { action: 'answer', questionId: 'q_1', answers: [['yes']] } })
    ).resolves.toBe('not_connected');
    await expect(
      stub.answer({
        sessionId,
        reply: { action: 'permission', permissionId: 'p_1', response: 'once' },
      })
    ).resolves.toBe('not_connected');
    expect(peer.answerCalls).toEqual([]);
    expect(peer.deliverCalls).toHaveLength(1);
  });

  it('admits a settled answer as a time-sortable new message', async () => {
    const pair = await setupSiblingPair();
    try {
      await pair.stubA.stop();
      await waitFor(() => expect(pair.recording.aborts).toHaveLength(1));
      expect(await messageStatus(pair.stubA, pair.messageA)).toBe('interrupted');

      const startedAt = Date.now();
      await pair.stubA.onEvents({
        events: [{ type: 'question.asked', properties: { id: 'q_1' } }],
      });

      const promptsBefore = pair.recording.prompts.length;
      const continuation = await pair.stubA.answer({
        sessionId: pair.sessionA,
        reply: { action: 'answer', questionId: 'q_1', answers: [['Option A']] },
      });
      // The answer call only builds the new turn: the caller runs the balance
      // and model preflight, then admits exactly this intent.
      expect(continuation).toMatchObject({ result: 'continuation' });
      if (typeof continuation === 'string') throw new Error('expected a continuation');
      await expect(
        pair.stubA.admitAnswerContinuation({
          sessionId: pair.sessionA,
          reply: { action: 'answer', questionId: 'q_1', answers: [['Option A']] },
          intent: continuation.intent,
        })
      ).resolves.toBe('sent');

      // The answer is queued as a fresh message and delivered on the warm route.
      await waitFor(() => expect(pair.recording.prompts.length).toBeGreaterThan(promptsBefore));
      const delivered = pair.recording.prompts
        .slice(promptsBefore)
        .find(
          frame => frame.payload.turn.type === 'prompt' && frame.payload.turn.prompt === 'Option A'
        );
      expect(delivered).toBeDefined();

      // The id is time-derived (canonical pattern, prefix between the ids the
      // canonical generator makes around this moment), so it sorts with the
      // transcript rather than by random suffix.
      if (delivered === undefined) throw new Error('answer prompt was not delivered');
      const answerId = delivered.payload.messageId;
      expect(MESSAGE_ID_PATTERN.test(answerId)).toBe(true);
      const answerPrefix = answerId.slice(4, 16);
      expect(answerPrefix >= createMessageId(startedAt).slice(4, 16)).toBe(true);
      expect(answerPrefix <= createMessageId(Date.now()).slice(4, 16)).toBe(true);

      const snapshot = await pair.stubA.getSession();
      expect(snapshot.type).toBe('found');
      if (snapshot.type === 'found') {
        expect(snapshot.messages).toHaveLength(2);
        expect(snapshot.messages.find(m => m.messageId === pair.messageA)?.state).toBe('cancelled');
        expect(snapshot.messages.find(m => m.messageId === answerId)?.state).toBe('accepted');
      }
      // The answered question left the pending set.
      await expect(pair.stubA.getPendingInteractions()).resolves.toEqual({
        questions: [],
        permissions: [],
      });
    } finally {
      pair.stopPump();
    }
  });

  it('refuses a settled answer whose id is unknown, repeated or already answered', async () => {
    // No sandbox route goes ready, so an admitted answer stays queued and the
    // turn stays settled for every attempt below.
    const { sessionId, stub } = await registerOnlySession();
    await stub.send(promptPayload(messageId(), 'start'));
    const before = await stub.getSession();
    const beforeCount = before.type === 'found' ? before.messages.length : -1;

    // Unknown id: nothing is pending.
    await expect(
      stub.answer({
        sessionId,
        reply: { action: 'answer', questionId: 'q_unknown', answers: [['x']] },
      })
    ).resolves.toBe('not_connected');
    await expect(
      stub.answer({
        sessionId,
        reply: { action: 'permission', permissionId: 'p_unknown', response: 'once' },
      })
    ).resolves.toBe('not_connected');

    // Ask, answer once (admitted), then repeat with the resolved id.
    await stub.onEvents({ events: [{ type: 'question.asked', properties: { id: 'q_1' } }] });
    const continuation = await stub.answer({
      sessionId,
      reply: { action: 'answer', questionId: 'q_1', answers: [['yes']] },
    });
    if (typeof continuation === 'string') throw new Error('expected a continuation');
    await expect(
      stub.admitAnswerContinuation({
        sessionId,
        reply: { action: 'answer', questionId: 'q_1', answers: [['yes']] },
        intent: continuation.intent,
      })
    ).resolves.toBe('sent');
    await expect(
      stub.answer({
        sessionId,
        reply: { action: 'answer', questionId: 'q_1', answers: [['yes']] },
      })
    ).resolves.toBe('not_connected');

    const after = await stub.getSession();
    const afterCount = after.type === 'found' ? after.messages.length : -1;
    expect(afterCount).toBe(beforeCount + 1);
    await expect(stub.getPendingInteractions()).resolves.toEqual({
      questions: [],
      permissions: [],
    });
  });

  it('reports a settled answer that carries no text as its own non-terminal refusal', async () => {
    const { sessionId, stub } = await registerOnlySession();
    await stub.send(promptPayload(messageId(), 'start'));
    await stub.onEvents({ events: [{ type: 'question.asked', properties: { id: 'q_1' } }] });
    const before = await stub.getSession();
    if (before.type !== 'found') throw new Error('session disappeared');

    // An empty selection has no text to send, so it queues nothing. The
    // interaction keeps waiting instead of reading as gone.
    await expect(
      stub.answer({ sessionId, reply: { action: 'answer', questionId: 'q_1', answers: [[]] } })
    ).resolves.toBe('invalid');
    await expect(stub.getPendingInteractions()).resolves.toMatchObject({
      questions: [{ id: 'q_1' }],
    });
    const after = await stub.getSession();
    if (after.type !== 'found') throw new Error('session disappeared');
    expect(after.messages).toEqual(before.messages);

    // A real reply for the same interaction becomes the continuation.
    const reply = { action: 'answer' as const, questionId: 'q_1', answers: [['Option A']] };
    const continuation = await stub.answer({ sessionId, reply });
    if (typeof continuation === 'string') throw new Error('expected a continuation');
    await expect(
      stub.admitAnswerContinuation({ sessionId, reply, intent: continuation.intent })
    ).resolves.toBe('sent');
    await expect(stub.getPendingInteractions()).resolves.toEqual({
      questions: [],
      permissions: [],
    });
  });

  it('refuses a settled answer for capacity before it reaches the payer preflight', async () => {
    // No sandbox route goes ready, so every prompt stays queued and fills the bound.
    const { sessionId, stub } = await registerOnlySession();
    for (let index = 0; index < QUEUED_MESSAGE_LIMIT; index += 1) {
      await stub.send(promptPayload(messageId(), `start ${index}`));
    }
    await stub.onEvents({ events: [{ type: 'question.asked', properties: { id: 'q_1' } }] });

    await expect(
      stub.answer({
        sessionId,
        reply: { action: 'answer', questionId: 'q_1', answers: [['yes']] },
      })
    ).resolves.toEqual({ result: 'queue-full' });
    // The interaction stays answerable once the queue drains.
    await expect(stub.getPendingInteractions()).resolves.toMatchObject({
      questions: [{ id: 'q_1' }],
    });
  });

  it('refuses the preflighted continuation when the queue filled after the preflight', async () => {
    const { sessionId, stub } = await registerOnlySession();
    await stub.send(promptPayload(messageId(), 'start'));
    await stub.onEvents({ events: [{ type: 'question.asked', properties: { id: 'q_1' } }] });
    const reply = { action: 'answer' as const, questionId: 'q_1', answers: [['yes']] };
    const continuation = await stub.answer({ sessionId, reply });
    if (typeof continuation === 'string') throw new Error('expected a continuation');

    // The queue fills after the preflight, so admission refuses the turn.
    for (let index = 0; index < QUEUED_MESSAGE_LIMIT - 1; index += 1) {
      await stub.send(promptPayload(messageId(), `later ${index}`));
    }
    await expect(
      stub.admitAnswerContinuation({ sessionId, reply, intent: continuation.intent })
    ).resolves.toBe('queue-full');
    await expect(stub.getPendingInteractions()).resolves.toMatchObject({
      questions: [{ id: 'q_1' }],
    });
    const snapshot = await stub.getSession();
    if (snapshot.type !== 'found') throw new Error('session disappeared');
    expect(
      snapshot.messages.some(message => message.messageId === continuation.intent.messageId)
    ).toBe(false);
  });

  it('reports retry when the session moved on after the preflight', async () => {
    const { sessionId, stub } = await registerOnlySession();
    await stub.send(promptPayload(messageId(), 'start'));
    await stub.onEvents({ events: [{ type: 'question.asked', properties: { id: 'q_1' } }] });
    const reply = { action: 'answer' as const, questionId: 'q_1', answers: [['yes']] };
    const continuation = await stub.answer({ sessionId, reply });
    if (typeof continuation === 'string') throw new Error('expected a continuation');
    expect(continuation.intent.agent.model).toBe('test/model');

    // Another tab queues a prompt with a different model between the answer and
    // the admit, so the continuation this session produces is no longer the one
    // that was preflighted.
    await stub.send({
      messageId: messageId(),
      turn: { type: 'prompt', prompt: 'start elsewhere' },
      agent: { mode: 'code', model: 'other/model' },
    });
    const beforeAdmit = await stub.getSession();
    if (beforeAdmit.type !== 'found') throw new Error('session disappeared');

    await expect(
      stub.admitAnswerContinuation({ sessionId, reply, intent: continuation.intent })
    ).resolves.toBe('retry');
    // Retryable, not terminal: the interaction is still answerable and nothing
    // was written for the preflighted id.
    await expect(stub.getPendingInteractions()).resolves.toMatchObject({
      questions: [{ id: 'q_1' }],
    });
    const afterAdmit = await stub.getSession();
    if (afterAdmit.type !== 'found') throw new Error('session disappeared');
    expect(afterAdmit.messages).toEqual(beforeAdmit.messages);
    expect(
      afterAdmit.messages.some(message => message.messageId === continuation.intent.messageId)
    ).toBe(false);
  });

  it('admits the retried reply once the caller preflights it again', async () => {
    const { sessionId, stub } = await registerOnlySession();
    await stub.send(promptPayload(messageId(), 'start'));
    await stub.onEvents({ events: [{ type: 'question.asked', properties: { id: 'q_1' } }] });
    const reply = { action: 'answer' as const, questionId: 'q_1', answers: [['yes']] };
    const continuation = await stub.answer({ sessionId, reply });
    if (typeof continuation === 'string') throw new Error('expected a continuation');

    await stub.send({
      messageId: messageId(),
      turn: { type: 'prompt', prompt: 'start elsewhere' },
      agent: { mode: 'code', model: 'other/model' },
    });
    await expect(
      stub.admitAnswerContinuation({ sessionId, reply, intent: continuation.intent })
    ).resolves.toBe('retry');

    // The retry path is the client's own: `answer` rebuilds the intent from the
    // session's current last turn, so the new intent carries that turn's model.
    const retried = await stub.answer({ sessionId, reply });
    if (typeof retried === 'string') throw new Error('expected a continuation');
    expect(retried.intent.messageId).not.toBe(continuation.intent.messageId);
    expect(retried.intent.agent.model).toBe('other/model');
    await expect(
      stub.admitAnswerContinuation({ sessionId, reply, intent: retried.intent })
    ).resolves.toBe('sent');
    await expect(stub.getPendingInteractions()).resolves.toEqual({
      questions: [],
      permissions: [],
    });
    const snapshot = await stub.getSession();
    if (snapshot.type !== 'found') throw new Error('session disappeared');
    expect(
      snapshot.messages.filter(message => message.messageId === retried.intent.messageId)
    ).toHaveLength(1);
    expect(
      snapshot.messages.some(message => message.messageId === continuation.intent.messageId)
    ).toBe(false);
  });

  it('reports retry when a live turn did not take the reply and nothing resolved it', async () => {
    const { sessionId, stub, peer } = await registerOnlySession();
    await stub.send(promptPayload(messageId(), 'start'));
    await stub.onEvents({ events: [{ type: 'question.asked', properties: { id: 'q_1' } }] });
    const reply = { action: 'answer' as const, questionId: 'q_1', answers: [['yes']] };
    const continuation = await stub.answer({ sessionId, reply });
    if (typeof continuation === 'string') throw new Error('expected a continuation');

    // The queued turn becomes live, then the peer refuses the handoff.
    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload(messageId(), 'second'));
    const answer = peer.answer.bind(peer);
    await runInDurableObject(stub, () => {
      Object.assign(peer, { answer: async () => 'not_connected' });
    });
    // Each failed forward leaves one warn that names the interaction and the
    // cause, so a reply the route keeps refusing is visible. The reply text
    // never reaches a logged field.
    const captured = await runInDurableObject(stub, async instance => {
      const withFields = vi.spyOn(logger, 'withFields').mockReturnValue(logger);
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        await expect(
          instance.admitAnswerContinuation({ sessionId, reply, intent: continuation.intent })
        ).resolves.toBe('retry');
        // A peer that throws is a different cause and stays retryable too.
        Object.assign(peer, {
          answer: async () => {
            throw new Error('answer transport failed');
          },
        });
        await expect(
          instance.admitAnswerContinuation({ sessionId, reply, intent: continuation.intent })
        ).resolves.toBe('retry');
        return {
          fields: withFields.mock.calls.map(call => call[0] as Record<string, unknown>),
          warns: warn.mock.calls.length,
        };
      } finally {
        withFields.mockRestore();
        warn.mockRestore();
      }
    });
    const forwards = captured.fields.filter(fields => fields.forwardReason !== undefined);
    expect(forwards).toContainEqual(
      expect.objectContaining({
        sessionId,
        interaction: 'questions:q_1',
        forwardReason: 'refused',
      })
    );
    expect(forwards).toContainEqual(
      expect.objectContaining({
        sessionId,
        interaction: 'questions:q_1',
        forwardReason: 'rpc_failed',
        errorName: 'Error',
      })
    );
    expect(captured.warns).toBeGreaterThanOrEqual(2);
    // The reply text never reaches a logged value, at any depth.
    const loggedValues = captured.fields
      .flatMap(fields => primitiveValues(fields))
      .filter((value): value is string => typeof value === 'string');
    expect(loggedValues).not.toContain('yes');
    expect(loggedValues.some(value => value.includes('yes'))).toBe(false);
    // The interaction is still pending, so the same reply stays admissible.
    await expect(stub.getPendingInteractions()).resolves.toMatchObject({
      questions: [{ id: 'q_1' }],
    });
    const snapshot = await stub.getSession();
    if (snapshot.type !== 'found') throw new Error('session disappeared');
    expect(
      snapshot.messages.some(message => message.messageId === continuation.intent.messageId)
    ).toBe(false);

    // A live turn that does take the reply resolves the interaction.
    await runInDurableObject(stub, () => {
      peer.answer = answer;
    });
    await expect(
      stub.admitAnswerContinuation({ sessionId, reply, intent: continuation.intent })
    ).resolves.toBe('sent');
    await expect(stub.getPendingInteractions()).resolves.toEqual({
      questions: [],
      permissions: [],
    });
  });

  it('keeps a settled answer pending until its preflighted intent is admitted', async () => {
    const { sessionId, stub } = await registerOnlySession();
    await stub.send(promptPayload(messageId(), 'start'));
    await stub.onEvents({ events: [{ type: 'question.asked', properties: { id: 'q_1' } }] });

    const reply = { action: 'answer' as const, questionId: 'q_1', answers: [['yes']] };
    const continuation = await stub.answer({ sessionId, reply });
    if (typeof continuation === 'string') throw new Error('expected a continuation');

    // Building the continuation admits nothing and resolves nothing: the caller
    // may still refuse it in the preflight.
    await expect(stub.getPendingInteractions()).resolves.toMatchObject({
      questions: [{ id: 'q_1' }],
    });
    const afterAnswer = await stub.getSession();
    if (afterAnswer.type !== 'found') throw new Error('session disappeared');
    expect(
      afterAnswer.messages.some(message => message.messageId === continuation.intent.messageId)
    ).toBe(false);

    await expect(
      stub.admitAnswerContinuation({ sessionId, reply, intent: continuation.intent })
    ).resolves.toBe('sent');
    await expect(stub.getPendingInteractions()).resolves.toEqual({
      questions: [],
      permissions: [],
    });
  });

  it('refuses an admit whose intent the session no longer produces', async () => {
    const { sessionId, stub } = await registerOnlySession();
    await stub.send(promptPayload(messageId(), 'start'));
    await stub.onEvents({ events: [{ type: 'question.asked', properties: { id: 'q_1' } }] });
    const reply = { action: 'answer' as const, questionId: 'q_1', answers: [['yes']] };
    const continuation = await stub.answer({ sessionId, reply });
    if (typeof continuation === 'string') throw new Error('expected a continuation');

    // A different answer for the same turn is not the intent that was preflighted.
    await expect(
      stub.admitAnswerContinuation({
        sessionId,
        reply: { action: 'answer', questionId: 'q_1', answers: [['no']] },
        intent: continuation.intent,
      })
    ).resolves.toBe('not_connected');
    await expect(stub.getPendingInteractions()).resolves.toMatchObject({
      questions: [{ id: 'q_1' }],
    });

    // The preflighted intent is admitted once; a replay resolves nothing twice.
    await expect(
      stub.admitAnswerContinuation({ sessionId, reply, intent: continuation.intent })
    ).resolves.toBe('sent');
    await expect(
      stub.admitAnswerContinuation({ sessionId, reply, intent: continuation.intent })
    ).resolves.toBe('sent');
    const snapshot = await stub.getSession();
    if (snapshot.type !== 'found') throw new Error('session disappeared');
    expect(
      snapshot.messages.filter(message => message.messageId === continuation.intent.messageId)
    ).toHaveLength(1);
  });

  it('forwards a settled continuation to the live turn that took it over', async () => {
    const { sessionId, stub, peer } = await registerOnlySession();
    await stub.send(promptPayload(messageId(), 'start'));
    await stub.onEvents({ events: [{ type: 'question.asked', properties: { id: 'q_1' } }] });
    const reply = { action: 'answer' as const, questionId: 'q_1', answers: [['yes']] };
    const continuation = await stub.answer({ sessionId, reply });
    if (typeof continuation === 'string') throw new Error('expected a continuation');

    // The route goes ready and the queued turn becomes the live one.
    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload(messageId(), 'second'));
    await expect(
      stub.admitAnswerContinuation({ sessionId, reply, intent: continuation.intent })
    ).resolves.toBe('sent');
    // The live turn received the reply, and no continuation was queued.
    expect(peer.answerCalls).toEqual([{ sessionId, reply }]);
    const snapshot = await stub.getSession();
    if (snapshot.type !== 'found') throw new Error('session disappeared');
    expect(
      snapshot.messages.some(message => message.messageId === continuation.intent.messageId)
    ).toBe(false);
  });

  it('refuses a continuation that carries a model or text the session does not produce', async () => {
    const { sessionId, stub } = await registerOnlySession();
    await stub.send(promptPayload(messageId(), 'start'));
    await stub.onEvents({ events: [{ type: 'question.asked', properties: { id: 'q_1' } }] });
    const reply = { action: 'answer' as const, questionId: 'q_1', answers: [['yes']] };
    const continuation = await stub.answer({ sessionId, reply });
    if (typeof continuation === 'string') throw new Error('expected a continuation');

    // A model the session does not produce is still refused, but the reply
    // itself agrees with the intent it sent, so the refusal is retryable.
    await expect(
      stub.admitAnswerContinuation({
        sessionId,
        reply,
        intent: {
          ...continuation.intent,
          agent: { ...continuation.intent.agent, model: 'unvalidated/model' },
        },
      })
    ).resolves.toBe('retry');
    // The turn text also comes from the session.
    await expect(
      stub.admitAnswerContinuation({
        sessionId,
        reply,
        intent: {
          ...continuation.intent,
          turn: { type: 'prompt', prompt: 'something else' },
        },
      })
    ).resolves.toBe('not_connected');
    const snapshot = await stub.getSession();
    if (snapshot.type !== 'found') throw new Error('session disappeared');
    expect(
      snapshot.messages.some(message => message.messageId === continuation.intent.messageId)
    ).toBe(false);
  });

  it('admits the preflighted continuation once and refuses a replay for another interaction', async () => {
    const { sessionId, stub } = await registerOnlySession();
    await stub.send(promptPayload(messageId(), 'start'));
    await stub.onEvents({
      events: [
        { type: 'question.asked', properties: { id: 'q_1' } },
        { type: 'question.asked', properties: { id: 'q_2' } },
      ],
    });
    const reply = { action: 'answer' as const, questionId: 'q_1', answers: [['yes']] };
    const continuation = await stub.answer({ sessionId, reply });
    if (typeof continuation === 'string') throw new Error('expected a continuation');

    // The stored model is the only one a continuation can carry. The reply
    // agrees with its intent, so the session is what disagreed: retryable.
    await expect(
      stub.admitAnswerContinuation({
        sessionId,
        reply,
        intent: {
          ...continuation.intent,
          agent: { ...continuation.intent.agent, model: 'unvalidated/model' },
        },
      })
    ).resolves.toBe('retry');

    // A server-owned field the builder never emits has no place on the wire.
    // Checked on the schema itself: the throwing RPC would surface as an
    // unhandled rejection in this runtime rather than as a test failure.
    const withContext = { ...continuation.intent, context: 'injected' };
    expect(
      controlPlaneAdmitAnswerPayloadSchema.safeParse({
        sessionId,
        reply,
        intent: withContext,
      }).success
    ).toBe(false);

    // The preflighted intent is admitted once; a repeat changes nothing more.
    await expect(
      stub.admitAnswerContinuation({ sessionId, reply, intent: continuation.intent })
    ).resolves.toBe('sent');

    // A replay that names the second, still-pending question is refused: its
    // rendered text matches the first reply, but it is a different interaction.
    await expect(
      stub.admitAnswerContinuation({
        sessionId,
        reply: { action: 'answer', questionId: 'q_2', answers: [['yes']] },
        intent: continuation.intent,
      })
    ).resolves.toBe('not_connected');
    await expect(stub.getPendingInteractions()).resolves.toMatchObject({
      questions: [{ id: 'q_2' }],
    });
    await expect(
      stub.admitAnswerContinuation({ sessionId, reply, intent: continuation.intent })
    ).resolves.toBe('sent');
    const snapshot = await stub.getSession();
    if (snapshot.type !== 'found') throw new Error('session disappeared');
    expect(
      snapshot.messages.filter(message => message.messageId === continuation.intent.messageId)
    ).toHaveLength(1);
  });

  it('carries the chat callback context into the admitted continuation', async () => {
    const sessionId = newSessionId();
    const worktreeId = `worktree_${crypto.randomUUID()}`;
    const stub = sessions.getByName(sessionDoName(USER_ID, sessionId));
    const peer = new FakeSandboxPeer();
    await runInDurableObject(stub, instance => {
      instance.sandboxPeerFor = () => peer;
    });
    await stub.registerSessionFromMetadata({
      metadata: parseSessionMetadata({
        ...metadata({
          sessionId,
          kiloSessionId: kiloSessionId(),
          sandboxId: await generateSandboxId(sessionId),
          worktreeId,
        }),
        allowSubagentSessions: true,
      }),
      sandboxSelection: { provider: 'cloudflare-containers' },
    });
    await stub.send(promptPayload(messageId(), 'start'));
    await stub.onEvents({ events: [{ type: 'question.asked', properties: { id: 'q_1' } }] });
    const reply = { action: 'answer' as const, questionId: 'q_1', answers: [['yes']] };
    const continuation = await stub.answer({ sessionId, reply });
    if (typeof continuation === 'string') throw new Error('expected a continuation');
    await expect(
      stub.admitAnswerContinuation({ sessionId, reply, intent: continuation.intent })
    ).resolves.toBe('sent');

    // The stored turn carries the callback target a subagent needs, exactly as a
    // sent prompt does.
    const stored = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ intent: string }>(
          `SELECT intent FROM control_plane_messages WHERE message_id = '${continuation.intent.messageId}'`
        )
        .toArray()
    );
    const intent = JSON.parse(stored[0]?.intent ?? '{}') as { context?: unknown };
    expect(typeof intent.context).toBe('string');
    expect(intent.context).toContain(`session-id="${sessionId}"`);
  });

  it('projects questions and permissions and resolves each through getPendingInteractions', async () => {
    const { stub } = await registerOnlySession();
    await stub.onEvents({
      events: [
        { type: 'question.asked', properties: { id: 'q_1' } },
        { type: 'permission.asked', properties: { id: 'p_1' } },
      ],
    });
    await expect(stub.getPendingInteractions()).resolves.toMatchObject({
      questions: [{ id: 'q_1' }],
      permissions: [{ id: 'p_1' }],
    });

    await stub.onEvents({
      events: [
        { type: 'question.replied', properties: { requestID: 'q_1' } },
        { type: 'permission.replied', properties: { requestID: 'p_1' } },
      ],
    });
    await expect(stub.getPendingInteractions()).resolves.toEqual({
      questions: [],
      permissions: [],
    });
  });

  it('uses the metadata model when the settled turn is a model-less command', async () => {
    const { sessionId, stub } = await registerOnlySession();
    const commandId = messageId();
    await stub.send({
      messageId: commandId,
      turn: { type: 'command', command: 'init', arguments: '' },
      agent: { mode: 'code' },
    });
    await stub.onEvents({
      events: [{ type: 'question.asked', properties: { id: 'q_1' } }],
    });
    const continuation = await stub.answer({
      sessionId,
      reply: { action: 'answer', questionId: 'q_1', answers: [['go']] },
    });
    if (typeof continuation === 'string') throw new Error('expected a continuation');
    // The command carries no model, so the continuation takes the metadata model.
    expect(continuation.intent.agent.model).toBe('test/model');
    await expect(
      stub.admitAnswerContinuation({
        sessionId,
        reply: { action: 'answer', questionId: 'q_1', answers: [['go']] },
        intent: continuation.intent,
      })
    ).resolves.toBe('sent');

    const snapshot = await stub.getSession();
    expect(snapshot.type).toBe('found');
    if (snapshot.type === 'found') {
      expect(snapshot.messages).toHaveLength(2);
      expect(snapshot.messages.map(message => message.messageId)).toContain(commandId);
    }
  });
});
