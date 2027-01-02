import { env, evictAllDurableObjects, reset, runInDurableObject } from 'cloudflare:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import {
  RuntimeAuthorizationExpiredError,
  RuntimeAuthorizationRevokedError,
  sealRuntimeAuthorization,
  type RuntimeAuthorization,
} from '@kilocode/worker-utils/runtime-authorization';
import type { EgressMode } from '@kilocode/worker-utils/egress-allowlist';
import type { CloudAgentQueueReport } from '@kilocode/worker-utils/cloud-agent-queue-report';
import { UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MintRequest } from '@kilocode/sts-contracts';
import {
  RUNTIME_DELEGATION_KEY,
  runtimeDelegationReservationSchema,
} from '../../src/uts/runtime-delegation.js';
import type { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import { readProviderPinJson } from '../../src/control-plane/sandbox/allocation-store.js';
import { routes as sandboxRoutes } from '../../src/control-plane/sandbox/sqlite-schema.js';
import type {
  ControlPlaneSessionRegistration,
  SandboxSessionV2,
} from '../../src/control-plane/session/session-do.js';
import { controlPlaneMessages, events } from '../../src/control-plane/session/sqlite-schema.js';
import { generateSandboxId } from '../../src/sandbox-id.js';
import { BOT_SESSION_ID } from '../../src/bot-work-grant.js';
import { sessionDoName } from '../../src/session-identity.js';
import { shouldCaptureCloudAgentException } from '../../src/sentry.js';
import {
  parseSessionMetadata,
  type SessionMetadata,
} from '../../src/persistence/session-metadata.js';
import { getWorktreeWorkspacePath } from '../../src/workspace.js';
import { withStackedWorkspaceInstruction } from '../../src/session/stacked-workspace-instruction.js';
import { createWithInitialAdmissionReplay } from '../../src/session/initial-admission-rpc.js';
import { preflightAndQueuePromptMessage } from '../../src/session/queue-message.js';
import type { Env } from '../../src/types.js';
import { readReportAnchor } from '../../src/sandbox-session/report-outbox.js';
import type { ControlPlanePromptPayload } from '../../src/shared/control-plane-protocol.js';
import type {
  PublishCloudAgentSessionStatusParams,
  RecordCloudAgentSessionHarnessParams,
} from '@kilocode/session-ingest-contracts';
import { FakeSandboxPeer } from './helpers/fake-sandbox-peer.js';
import { createFakeProvider } from './helpers/fake-provider.js';
import { installSandbox } from './helpers/sandbox-fixture.js';
import { waitFor } from './wait-for.js';
import { router } from '../../src/router/auth.js';
import { createSessionManagementHandlers } from '../../src/router/handlers/session-management.js';

const stopTestAccess = vi.hoisted(() => new Map<string, string>());
vi.mock(import('../../src/session-access.js'), async importOriginal => {
  const actual = await importOriginal();
  return {
    ...actual,
    requireCurrentSessionAccess: async request => {
      const session = stopTestAccess.get(request.cloudAgentSessionId);
      return request.kiloUserId === USER_ID && session
        ? { kiloSessionId: session, organizationId: ORG_ID }
        : actual.requireCurrentSessionAccess(request);
    },
  };
});

type SessionNamespace = DurableObjectNamespace<SandboxSessionV2>;
const sessions = (env as unknown as { SANDBOX_SESSION: SessionNamespace }).SANDBOX_SESSION;

const USER_ID = 'user_123';
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const BYOC = { organizationId: ORG_ID, credentialId: '22222222-2222-4222-8222-222222222222' };
let sequence = 0;

function b64url(value: string): string {
  return btoa(value).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

/** A Kilo token that decodes to `runtimeAuthorization` (modern authorization). */
function runtimeAuthorizedKiloToken(exp?: number, authorizationId = 'ra_1'): string {
  const header = b64url(JSON.stringify({ alg: 'none', typ: 'JWT' }));
  // The combined audience the test Worker's default issuer mode reuses.
  const aud = ['kilo-api', 'kilo-gateway', 'session-ingest'];
  const payload = b64url(
    JSON.stringify({ runtimeAuthorization: { id: authorizationId }, aud, exp })
  );
  return `${header}.${payload}.sig`;
}

function newSessionId(): string {
  sequence += 1;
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

function authorizationFor(sessionId: string, id = crypto.randomUUID()): RuntimeAuthorization {
  const now = Date.now();
  return {
    version: 1,
    id,
    resourceKind: 'cloud-agent-next',
    resourceId: sessionId,
    userId: USER_ID,
    authorizationUserId: USER_ID,
    organizationId: ORG_ID,
    issuedAt: new Date(now).toISOString(),
    delegationExpiresAt: new Date(now + 60 * 60_000).toISOString(),
    state: 'active',
    bindings: { userPepperDigest: 'null', authorizationPepperDigest: 'null' },
    source: { admissionSource: 'user' },
  };
}

function sealFor(sessionId: string, secret: string, id?: string): Promise<string> {
  return sealRuntimeAuthorization(authorizationFor(sessionId, id), secret);
}

function metadata(input: {
  sessionId: string;
  kiloSessionId: string;
  sandboxId: string;
  sandboxProvider?: 'cloudflare' | 'aws-ec2' | 'cloudflare-containers';
  kiloToken?: string;
  repository?: Record<string, string>;
  worktreeId?: string;
  workspacePath?: string;
  egressMode?: EgressMode;
  egressAllowlist?: string[];
  egressAudit?: boolean;
}) {
  return parseSessionMetadata({
    metadataSchemaVersion: 2,
    identity: {
      sessionId: input.sessionId,
      userId: USER_ID,
      orgId: ORG_ID,
      createdOnPlatform: 'cloud-agent-web',
    },
    auth: {
      kiloSessionId: input.kiloSessionId,
      kilocodeToken: input.kiloToken ?? runtimeAuthorizedKiloToken(),
    },
    agent: { mode: 'code', model: 'test/model' },
    repository: input.repository ?? {
      type: 'github',
      repo: 'acme/widgets',
      upstreamBranch: 'main',
    },
    workspace: {
      branchName: 'kilo/test-branch',
      sandboxId: input.sandboxId,
      sandboxProvider: input.sandboxProvider ?? 'cloudflare-containers',
      ...(input.sandboxProvider === 'aws-ec2'
        ? { sandboxProviderBinding: { kind: 'aws-ec2', source: { kind: 'byoc', ...BYOC } } }
        : {}),
      ...(input.egressMode === undefined ? {} : { egressMode: input.egressMode }),
      ...(input.egressAllowlist === undefined ? {} : { egressAllowlist: input.egressAllowlist }),
      ...(input.egressAudit === undefined ? {} : { egressAudit: input.egressAudit }),
      ...(input.worktreeId ? { worktreeId: input.worktreeId } : {}),
      ...(input.workspacePath ? { workspacePath: input.workspacePath } : {}),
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

async function readSandboxRouteRow(
  sandboxStub: DurableObjectStub<SandboxControlV2>,
  sessionId: string
): Promise<{ spec: Record<string, unknown>; state: string }> {
  return runInDurableObject(sandboxStub, async (_instance, state) => {
    const db = drizzle(state.storage, { logger: false });
    const rows = await db.select().from(sandboxRoutes);
    const row = rows.find(candidate => candidate.session_id === sessionId);
    if (!row) throw new Error(`No sandbox route for ${sessionId}`);
    return { spec: JSON.parse(row.spec) as Record<string, unknown>, state: row.state };
  });
}

async function readRegistration(stub: DurableObjectStub<SandboxSessionV2>): Promise<
  | {
      sandboxId: string;
      spec: Record<string, unknown>;
      sandboxSelection?: {
        provider: string;
        allocationName?: string;
        egressMode?: EgressMode;
        egressAllowlist?: string[];
        egressAudit?: boolean;
      };
    }
  | undefined
> {
  return runInDurableObject(stub, (_instance, state) => state.storage.get('control_plane_session'));
}

async function readStoredRegistration(
  stub: DurableObjectStub<SandboxSessionV2>
): Promise<ControlPlaneSessionRegistration | undefined> {
  return runInDurableObject(stub, (_instance, state) =>
    state.storage.get<ControlPlaneSessionRegistration>('control_plane_session')
  );
}

const GENERATED_TITLE_AI_CALLS_KEY = 'test:generated-title:ai-calls';
const GENERATED_TITLE_PERSISTS_KEY = 'test:generated-title:persists';
const LIST_STATUS_PUBLISHES_KEY = 'test:list-status:publishes';
const HARNESS_RECORDS_KEY = 'test:runtime-harness:records';

type GeneratedTitleAiInput = {
  messages?: unknown;
  max_tokens?: number;
  temperature?: number;
};

type GeneratedTitleAiCall = { model: string; input: GeneratedTitleAiInput };

type GeneratedTitlePersist = {
  sessionId: string;
  kiloUserId: string;
  cloudAgentSessionId: string;
  title: string;
};

async function installGeneratedTitleFakes(
  stub: DurableObjectStub<SandboxSessionV2>,
  options: { aiRejects?: boolean; ingestRejects?: boolean } = {}
): Promise<void> {
  await runInDurableObject(stub, async (instance, state) => {
    await state.storage.put(GENERATED_TITLE_AI_CALLS_KEY, []);
    await state.storage.put(GENERATED_TITLE_PERSISTS_KEY, []);
    await state.storage.put(LIST_STATUS_PUBLISHES_KEY, []);
    const AI = {
      async run(model: string, input: GeneratedTitleAiInput) {
        const calls =
          (await state.storage.get<GeneratedTitleAiCall[]>(GENERATED_TITLE_AI_CALLS_KEY)) ?? [];
        calls.push({ model, input });
        await state.storage.put(GENERATED_TITLE_AI_CALLS_KEY, calls);
        if (options.aiRejects === true) throw new Error('inference rejected');
        return { response: 'Generated title' };
      },
    };
    const SESSION_INGEST = {
      async publishCloudAgentSessionStatus(update: PublishCloudAgentSessionStatusParams) {
        const updates =
          (await state.storage.get<PublishCloudAgentSessionStatusParams[]>(
            LIST_STATUS_PUBLISHES_KEY
          )) ?? [];
        await state.storage.put(LIST_STATUS_PUBLISHES_KEY, [...updates, update]);
      },
      async canGenerateTitleForCloudAgent() {
        return true;
      },
      async setGeneratedTitleForCloudAgent(params: GeneratedTitlePersist) {
        const persists =
          (await state.storage.get<GeneratedTitlePersist[]>(GENERATED_TITLE_PERSISTS_KEY)) ?? [];
        persists.push(params);
        await state.storage.put(GENERATED_TITLE_PERSISTS_KEY, persists);
        if (options.ingestRejects === true) throw new Error('persistence rejected');
        return { applied: true };
      },
    };
    Object.assign(instance.env, { AI, SESSION_INGEST });
  });
}

async function readGeneratedTitleAiCalls(
  stub: DurableObjectStub<SandboxSessionV2>
): Promise<GeneratedTitleAiCall[]> {
  return runInDurableObject(
    stub,
    async (_instance, state) =>
      (await state.storage.get<GeneratedTitleAiCall[]>(GENERATED_TITLE_AI_CALLS_KEY)) ?? []
  );
}

async function readGeneratedTitlePersists(
  stub: DurableObjectStub<SandboxSessionV2>
): Promise<GeneratedTitlePersist[]> {
  return runInDurableObject(
    stub,
    async (_instance, state) =>
      (await state.storage.get<GeneratedTitlePersist[]>(GENERATED_TITLE_PERSISTS_KEY)) ?? []
  );
}

type GeneratedTitleSession = {
  peer: FakeSandboxPeer;
  stub: DurableObjectStub<SandboxSessionV2>;
  sessionId: string;
  kiloId: string;
  sessionMetadata: SessionMetadata;
  sandboxSelection: { provider: 'cloudflare-containers' };
};

async function setupGeneratedTitleSession(
  options: { aiRejects?: boolean; ingestRejects?: boolean } = {}
): Promise<GeneratedTitleSession> {
  const sessionId = newSessionId();
  const kiloId = kiloSessionId();
  const sandboxId = await generateSandboxId(sessionId);
  const stub = sessions.getByName(sessionId);
  const peer = new FakeSandboxPeer();
  await runInDurableObject(stub, instance => {
    instance.sandboxPeerFor = () => peer;
  });
  await installGeneratedTitleFakes(stub, options);
  return {
    peer,
    stub,
    sessionId,
    kiloId,
    sessionMetadata: metadata({ sessionId, kiloSessionId: kiloId, sandboxId }),
    sandboxSelection: { provider: 'cloudflare-containers' },
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describe('UTS runtime reservation', () => {
  async function fixture() {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const kiloId = kiloSessionId();
    const initial = metadata({ sessionId, sandboxId, kiloSessionId: kiloId });
    const input = {
      metadata: { ...initial, auth: { kiloSessionId: kiloId } },
      sandboxSelection: { provider: 'cloudflare-containers' as const },
    };
    const stub = sessions.getByName(sessionId);
    const minted = (request: MintRequest) => ({
      status: 'ok' as const,
      tokens: request.tokens.map(({ audience, scope }) => ({
        status: 'issued' as const,
        audience,
        scope,
        token: 'fixture.service.token',
        jti: crypto.randomUUID(),
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      })),
    });
    const mint = vi.fn(async (request: MintRequest) => minted(request));
    await runInDurableObject(stub, instance => {
      Object.assign(instance.env, {
        ENVIRONMENT: 'development',
        WORKER_URL: 'https://control.test',
        STS: { mintTokens: mint },
      });
    });
    const delegationId = crypto.randomUUID();
    const reply = (includeDelegationId = true) =>
      Response.json({
        access_token: 'fixture.inference.token',
        token_type: 'Bearer',
        expires_in: 300,
        issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
        scope: 'kilo-gateway:inference',
        ...(includeDelegationId ? { delegation_id: delegationId } : {}),
      });
    return { stub, input, mint, reply, delegationId };
  }

  it.each(['pre-send', '429', 'lost-response'] as const)(
    'retries only definite non-issuance: %s',
    async failure => {
      const { stub, input, mint, reply } = await fixture();
      const exchange = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => reply());
      if (failure === 'pre-send') mint.mockRejectedValueOnce(new Error('fixture STS failure'));
      else if (failure === '429')
        exchange.mockImplementationOnce(async () => new Response(null, { status: 429 }));
      else exchange.mockRejectedValueOnce(new Error('fixture lost issuer reply'));
      await runInDurableObject(stub, async (instance, state) => {
        const register = () =>
          instance.registerSessionFromMetadata(input, undefined, 'fixture.parent.bearer');
        await expect(register()).rejects.toThrow();
        const reservation = runtimeDelegationReservationSchema.parse(
          await state.storage.get(RUNTIME_DELEGATION_KEY)
        );
        if (failure === 'lost-response') {
          await expect(register()).rejects.toThrow('exchange outcome unavailable');
          expect(exchange).toHaveBeenCalledOnce();
          return;
        }
        if (failure === 'pre-send') {
          expect(exchange).not.toHaveBeenCalled();
          // Replace the fixture binding to model STS recovery after its caller-side cooldown.
          Object.assign(instance.env, { STS: { mintTokens: mint } });
        }
        await expect(register()).resolves.toEqual({ success: true });
        expect(await state.storage.get(RUNTIME_DELEGATION_KEY)).toMatchObject({
          deadlineSeconds: reservation.deadlineSeconds,
        });
      });
    }
  );

  it('retries revocation of the same handle after final commit and first revoke both fail', async () => {
    const { stub, input, reply, delegationId } = await fixture();
    const issuer = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async () => reply())
      .mockImplementationOnce(async () => new Response(null, { status: 503 }))
      .mockImplementationOnce(async () => new Response(null, { status: 204 }));
    await runInDurableObject(stub, async (instance, state) => {
      const store = state.storage;
      const nativePut = store.put;
      const put = vi.spyOn(store, 'put').mockImplementation((...args) => {
        if (typeof args[0] === 'object' && RUNTIME_DELEGATION_KEY in args[0]) {
          return Promise.reject(new Error('fixture final custody write failure'));
        }
        return Reflect.apply(nativePut, store, args);
      });
      try {
        await expect(
          instance.registerSessionFromMetadata(input, undefined, 'fixture.parent.bearer')
        ).rejects.toThrow('revocation unavailable');
      } finally {
        put.mockRestore();
      }
    });
    await expect(stub.getMetadata()).resolves.toBeNull();
    await expect(
      stub.registerSessionFromMetadata(input, undefined, 'fixture.parent.bearer')
    ).resolves.toMatchObject({ success: false });
    expect(issuer).toHaveBeenCalledTimes(3);
    const body = issuer.mock.calls[2]?.[1]?.body;
    if (typeof body !== 'string') throw new Error('expected a delegation revoke request');
    expect(JSON.parse(body)).toEqual({
      delegation_id: delegationId,
    });
  });

  it('single-flights a cache miss and refuses both waiters when custody is revoked', async () => {
    const { stub, input, reply } = await fixture();
    const fence = {
      plane: 'control' as const,
      allocationId: 'fixture-allocation',
      providerInstanceId: 'fixture-provider',
      wrapperInstanceId: 'fixture-wrapper',
      connectionId: 'fixture-connection',
    };
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const issuer = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async () => reply())
      .mockImplementation(async () => {
        entered.resolve();
        await release.promise;
        return reply(false);
      });
    await stub.registerSessionFromMetadata(input, undefined, 'fixture.parent.bearer');
    const joined = Promise.withResolvers<void>();
    await runInDurableObject(stub, async (instance, state) => {
      let waiters = 0;
      const resolveToken: unknown = Reflect.get(instance, 'readUtsInferenceToken');
      if (typeof resolveToken !== 'function') throw new Error('expected the real token resolver');
      Object.assign(instance, {
        sandboxPeerFor: () => ({ getRuntimeCredentialProxyFence: async () => fence }),
        readUtsInferenceToken: (...args: unknown[]) => {
          const result = Reflect.apply(resolveToken, instance, args);
          if (++waiters === 2) joined.resolve();
          return result;
        },
      });
      const handle = await instance.issueRuntimeCredentialProxyGrant(fence);
      if (typeof handle !== 'string') throw new Error('expected a proxy handle');
      const request = () =>
        instance.resolveRuntimeCredentialProxyGrant(handle, undefined, 'kilo-gateway', true);
      const first = request();
      await entered.promise;
      const second = request();
      await joined.promise;
      const custody = await state.storage.get<Record<string, unknown>>(RUNTIME_DELEGATION_KEY);
      await state.storage.put(RUNTIME_DELEGATION_KEY, { ...custody, revoked: true });
      release.resolve();
      await expect(Promise.all([first, second])).resolves.toEqual([null, null]);
    });
    expect(issuer).toHaveBeenCalledTimes(2);
  });
});

describe('SandboxSessionV2 worker RPC surface', () => {
  it.each(['before commit', 'after message persistence', 'after admission commit', 'after commit'])(
    'replays grouped initial admission after an RPC fault %s',
    async faultPhase => {
      const { stub, peer, sessionId, kiloId, sessionMetadata, sandboxSelection } =
        await setupGeneratedTitleSession();
      peer.prepareView = peer.view('ready');
      const firstMessageId = messageId();
      const input = {
        metadata: sessionMetadata,
        sandboxSelection,
        message: promptPayload(firstMessageId),
      };
      const queuedEvents = () =>
        runInDurableObject(stub, (_instance, state) =>
          drizzle(state.storage)
            .select({
              entity: events.entity_id,
              cursor: events.mutation_cursor,
              timestamp: events.timestamp,
            })
            .from(events)
            .where(eq(events.stream_event_type, 'cloud.message.queued'))
            .all()
        );
      const resetError = new Error('Durable Object reset because its code was updated.');
      const storedMessageIds = (storage: DurableObjectStorage) =>
        drizzle(storage)
          .select({ id: controlPlaneMessages.message_id })
          .from(controlPlaneMessages)
          .all()
          .map(row => row.id);
      const readStoredMessageIds = () =>
        runInDurableObject(stub, (_instance, state) => storedMessageIds(state.storage));
      let interruptedMessageIds: string[] | undefined;
      const reports: CloudAgentQueueReport[] = [];
      if (faultPhase === 'after admission commit') {
        await runInDurableObject(stub, (_instance, state) => {
          const transaction = state.storage.transaction.bind(state.storage);
          const intercept = vi
            .spyOn(state.storage, 'transaction')
            .mockImplementation(async callback => {
              const result = await transaction(callback);
              if (typeof result === 'object' && result !== null && 'queuedEvents' in result) {
                intercept.mockRestore();
                throw new Error('Interrupted after admission commit');
              }
              return result;
            });
        });
      }
      if (faultPhase === 'after message persistence') {
        await runInDurableObject(stub, (instance, state) => {
          const queries = instance['eventQueries'];
          const upsert = queries.upsert;
          const intercept = vi.spyOn(queries, 'upsert').mockImplementation(event => {
            if (event.streamEventType !== 'cloud.message.queued') return upsert(event);
            intercept.mockRestore();
            interruptedMessageIds = storedMessageIds(state.storage);
            expect(readReportAnchor(state.storage)).toMatchObject({
              kiloSessionId: kiloId,
              initialMessageId: firstMessageId,
              createdAt: event.timestamp,
            });
            throw new Error('Interrupted before queue event write');
          });
        });
      }
      let committedEvents: Awaited<ReturnType<typeof queuedEvents>> | undefined;
      const getStub = vi
        .fn<Parameters<typeof createWithInitialAdmissionReplay>[0]>(() =>
          sessions.getByName(sessionId)
        )
        .mockImplementationOnce(() => {
          const firstStub = sessions.getByName(sessionId);
          return {
            createSessionWithInitialAdmission: async firstInput => {
              if (
                faultPhase === 'after message persistence' ||
                faultPhase === 'after admission commit'
              ) {
                const failure = await runInDurableObject(firstStub, async instance => {
                  try {
                    await instance.createSessionWithInitialAdmission(firstInput);
                  } catch (error) {
                    return error instanceof Error ? error.message : undefined;
                  }
                });
                if (faultPhase === 'after message persistence') {
                  expect(failure).toBe('Interrupted before queue event write');
                  expect(interruptedMessageIds).toEqual([firstMessageId]);
                  expect(await readStoredMessageIds()).toEqual([]);
                  expect(await queuedEvents()).toEqual([]);
                  await expect(
                    runInDurableObject(firstStub, (_instance, state) =>
                      readReportAnchor(state.storage)
                    )
                  ).resolves.toBeUndefined();
                } else {
                  expect(failure).toBe('Interrupted after admission commit');
                  expect(await readStoredMessageIds()).toEqual([firstMessageId]);
                  committedEvents = await queuedEvents();
                  expect(committedEvents).toHaveLength(1);
                  expect(peer.deliverCalls).toHaveLength(0);
                  await evictAllDurableObjects();
                  await installGeneratedTitleFakes(stub);
                  await runInDurableObject(stub, instance => {
                    instance.sandboxPeerFor = () => peer;
                    instance.env.CLOUD_AGENT_REPORT_QUEUE = {
                      async send(report: CloudAgentQueueReport) {
                        reports.push(report);
                      },
                    } as typeof instance.env.CLOUD_AGENT_REPORT_QUEUE;
                  });
                }
              }
              if (faultPhase === 'after commit') {
                const result = await firstStub.createSessionWithInitialAdmission(firstInput);
                expect(result).toMatchObject({
                  success: true,
                  messageId: firstMessageId,
                  compatibilityDelivery: 'sent',
                });
                committedEvents = await queuedEvents();
              }
              throw resetError;
            },
          };
        });

      await expect(createWithInitialAdmissionReplay(getStub, input)).resolves.toEqual({
        success: true,
        outcome: 'queued',
        messageId: firstMessageId,
        compatibilityDelivery: 'sent',
      });
      expect(getStub).toHaveBeenCalledTimes(2);
      expect(await readStoredMessageIds()).toEqual([firstMessageId]);
      await expect(stub.getSession()).resolves.toMatchObject({
        type: 'found',
        messages: [{ messageId: firstMessageId, state: 'accepted' }],
      });
      expect(peer.deliverCalls).toHaveLength(1);
      expect(peer.deliverCalls[0]?.messages.map(message => message.messageId)).toEqual([
        firstMessageId,
      ]);
      const storedEvents = await queuedEvents();
      expect(storedEvents).toEqual([
        {
          entity: `cloud-message/queued/${firstMessageId}`,
          cursor: expect.any(Number),
          timestamp: expect.any(Number),
        },
      ]);
      if (committedEvents !== undefined) expect(storedEvents).toEqual(committedEvents);
      if (faultPhase === 'after admission commit') {
        const originalEvent = committedEvents?.[0];
        if (originalEvent === undefined) throw new Error('Missing committed queue event');
        await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: firstMessageId });
        expect(reports).toHaveLength(1);
        expect(reports[0]?.session).toMatchObject({
          kiloSessionId: kiloId,
          initialMessageId: firstMessageId,
          reportingCreatedAt: new Date(originalEvent.timestamp).toISOString(),
        });
      }
    }
  );

  it('acknowledges a send whose reply a reset lost after the queue commit, without admitting it twice', async () => {
    const sessionId = newSessionId();
    const kiloId = kiloSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    // The worker addresses the DO by owner and session id.
    const stub = sessions.getByName(sessionDoName(USER_ID, sessionId));
    const peer = new FakeSandboxPeer();
    await runInDurableObject(stub, instance => {
      instance.sandboxPeerFor = () => peer;
    });
    await installGeneratedTitleFakes(stub);
    const sessionMetadata = metadata({ sessionId, kiloSessionId: kiloId, sandboxId });
    peer.prepareView = peer.view('ready');
    const initialMessageId = messageId();
    await expect(
      stub.createSessionWithInitialAdmission({
        metadata: sessionMetadata,
        sandboxSelection: { provider: 'cloudflare-containers' },
        message: promptPayload(initialMessageId),
      })
    ).resolves.toMatchObject({ success: true, messageId: initialMessageId });
    expect(peer.deliverCalls.flatMap(call => call.messages.map(m => m.messageId))).toEqual([
      initialMessageId,
    ]);

    const followUpId = messageId();
    const resetError = new Error('Durable Object reset because its code was updated.');
    const readAdmission = (target: DurableObjectStub<SandboxSessionV2>) =>
      runInDurableObject(target, (_instance, state) => ({
        messageIds: drizzle(state.storage)
          .select({ id: controlPlaneMessages.message_id })
          .from(controlPlaneMessages)
          .all()
          .map(row => row.id)
          .filter(id => id === followUpId),
        queuedEvents: drizzle(state.storage)
          .select({ entity: events.entity_id })
          .from(events)
          .where(eq(events.stream_event_type, 'cloud.message.queued'))
          .all()
          .filter(row => row.entity === `cloud-message/queued/${followUpId}`),
      }));
    let sends = 0;
    let committed: Awaited<ReturnType<typeof readAdmission>> | undefined;
    // The worker only reads metadata and sends on this path. The first send
    // runs the real admission, then loses its reply to the platform reset.
    const stubWithLostReply = (target: DurableObjectStub<SandboxSessionV2>) =>
      ({
        getMetadata: () => target.getMetadata(),
        send: async (intent: ControlPlanePromptPayload) => {
          sends += 1;
          if (sends > 1) return target.send(intent);
          await runInDurableObject(target, instance => instance.send(intent));
          committed = await readAdmission(target);
          throw resetError;
        },
      }) as unknown as DurableObjectStub<SandboxSessionV2>;
    const faultEnv = {
      ...env,
      SANDBOX_SESSION: {
        idFromName: (name: string) => sessions.idFromName(name),
        idFromString: (id: string) => sessions.idFromString(id),
        newUniqueId: (options?: Parameters<SessionNamespace['newUniqueId']>[0]) =>
          sessions.newUniqueId(options),
        jurisdiction: (jurisdiction: Parameters<SessionNamespace['jurisdiction']>[0]) =>
          sessions.jurisdiction(jurisdiction),
        get: (
          id: Parameters<SessionNamespace['get']>[0],
          options?: Parameters<SessionNamespace['get']>[1]
        ) => stubWithLostReply(sessions.get(id, options)),
        getByName: (name: string, options?: Parameters<SessionNamespace['getByName']>[1]) =>
          stubWithLostReply(sessions.getByName(name, options)),
      },
    } as unknown as Env;

    await expect(
      preflightAndQueuePromptMessage(
        {
          cloudAgentSessionId: sessionId,
          turn: { type: 'prompt', id: followUpId, prompt: 'follow up' },
          agent: { mode: 'code', model: 'test/model' },
        },
        { env: faultEnv, userId: USER_ID, botModelAuthorized: true },
        'send'
      )
    ).resolves.toMatchObject({
      cloudAgentSessionId: sessionId,
      messageId: followUpId,
      status: 'started',
      delivery: 'queued',
    });

    expect(sends).toBe(2);
    expect(committed).toEqual({
      messageIds: [followUpId],
      queuedEvents: [{ entity: `cloud-message/queued/${followUpId}` }],
    });
    // The replay found the committed admission and changed nothing.
    await expect(readAdmission(stub)).resolves.toEqual(committed);
    expect(peer.deliverCalls.flatMap(call => call.messages.map(m => m.messageId))).toEqual([
      initialMessageId,
      followUpId,
    ]);
  });

  it('publishes background status for preparation, input waits, answers, completion, and failure without a chat socket', async () => {
    const { stub, peer, sessionId, kiloId, sessionMetadata, sandboxSelection } =
      await setupGeneratedTitleSession();
    const readPublished = () =>
      runInDurableObject(
        stub,
        async (_instance, state) =>
          (await state.storage.get<PublishCloudAgentSessionStatusParams[]>(
            LIST_STATUS_PUBLISHES_KEY
          )) ?? []
      );
    const expectStatus = (status: string) =>
      waitFor(async () => {
        expect((await readPublished()).at(-1)).toMatchObject({
          sessionId: kiloId,
          cloudAgentSessionId: sessionId,
          kiloUserId: USER_ID,
          status,
        });
      });
    const firstMessage = messageId();
    await stub.createSessionWithInitialAdmission({
      metadata: sessionMetadata,
      sandboxSelection,
      message: promptPayload(firstMessage),
    });
    await expectStatus('busy');
    peer.prepareView = peer.view('ready');
    await stub.onRoute(peer.view('ready'));
    await stub.onEvents({
      events: [
        { type: 'session.status', properties: { sessionID: kiloId, status: { type: 'busy' } } },
      ],
    });
    await stub.onEvents({
      events: [
        {
          type: 'question.asked',
          properties: { id: 'question-1', sessionID: kiloId, questions: [] },
        },
      ],
    });
    await expectStatus('question');
    await stub.answer({
      sessionId,
      reply: { action: 'answer', questionId: 'question-1', answers: [['continue']] },
    });
    await expectStatus('busy');
    await stub.onEvents({
      events: [{ type: 'permission.asked', properties: { id: 'permission-1', sessionID: kiloId } }],
    });
    await expectStatus('permission');
    await stub.onEvents({
      events: [
        {
          type: 'permission.replied',
          properties: { requestID: 'permission-1', sessionID: kiloId },
        },
      ],
    });
    await expectStatus('busy');
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: firstMessage });
    await expectStatus('idle');
    const secondMessage = messageId();
    await stub.send(promptPayload(secondMessage));
    await expectStatus('busy');
    await stub.onOutcome({
      sessionId,
      status: 'failed',
      reason: 'no_progress',
      lastMessageId: secondMessage,
    });
    await expectStatus('failed');
    await stub.send(promptPayload(messageId()));
    await expectStatus('busy');
    await stub.stop();
    await expectStatus('idle');
    const updates = await readPublished();
    expect(updates[0]?.status).toBe('busy');
    expect(
      updates.every(
        (update, index) => index === 0 || update.transitionId > updates[index - 1].transitionId
      )
    ).toBe(true);
  });

  it('publishes Kilo v2 transcript activity and native renames with the list status', async () => {
    const { stub, peer, sessionId, kiloId, sessionMetadata, sandboxSelection } =
      await setupGeneratedTitleSession();
    const readTransitionId = () =>
      runInDurableObject(
        stub,
        (_instance, state) =>
          state.storage.kv.get<{ update: { transitionId: string } }>('session_list_status')?.update
            .transitionId
      );
    const source = (title?: string, id = kiloId) => ({
      version: 'v2',
      session: {
        id,
        location: { directory: '/workspace/app' },
        ...(title === undefined ? {} : { title }),
        time: { created: 1, updated: 2 },
      },
    });
    const firstMessage = messageId();
    await stub.createSessionWithInitialAdmission({
      metadata: sessionMetadata,
      sandboxSelection,
      message: promptPayload(firstMessage),
    });
    peer.prepareView = peer.view('ready');
    await stub.onRoute(peer.view('ready'));
    const answeredFrom = Date.now();
    await stub.onEvents({
      events: [
        {
          type: 'conversation.source',
          properties: {
            sessionID: kiloId,
            source: source('New session - 2026-01-01T00:00:00.000Z'),
          },
        },
        {
          type: 'conversation.message.updated',
          properties: {
            sessionID: kiloId,
            source: source(),
            message: {
              id: 'msg_v2_answer',
              type: 'assistant',
              time: { created: 1 },
              content: [{ type: 'text', text: 'Writing response' }],
            },
          },
        },
        {
          type: 'conversation.source',
          properties: { sessionID: kiloId, source: source('Renamed by the agent') },
        },
      ],
    });
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: firstMessage });
    await waitFor(async () => {
      const published = await runInDurableObject(
        stub,
        async (_instance, state) =>
          (await state.storage.get<PublishCloudAgentSessionStatusParams[]>(
            LIST_STATUS_PUBLISHES_KEY
          )) ?? []
      );
      // The rename forces its own snapshot and leaves the snapshots after its delivery.
      expect(published).toContainEqual(
        expect.objectContaining({
          sessionId: kiloId,
          rename: expect.objectContaining({ title: 'Renamed by the agent' }),
        })
      );
      const latest = published.at(-1);
      expect(latest).toMatchObject({ sessionId: kiloId, status: 'idle' });
      expect(Date.parse(latest?.lastActivityAt ?? '')).toBeGreaterThanOrEqual(answeredFrom);
    });

    // Neither a repeated v2 source nor a v1 session update, whose CLI reports
    // its own titles, is a rename to publish.
    const settled = await readTransitionId();
    await stub.onEvents({
      events: [
        {
          type: 'conversation.source',
          properties: { sessionID: kiloId, source: source('Renamed by the agent') },
        },
        {
          type: 'session.updated',
          properties: { info: { id: kiloId, title: 'A title the CLI reports itself' } },
        },
      ],
    });
    expect(await readTransitionId()).toBe(settled);

    // A root event whose source names another session is never stored, so it is no rename.
    await stub.onEvents({
      events: [
        {
          type: 'conversation.source',
          properties: {
            sessionID: kiloId,
            source: source('A title from another session', 'ses_another_session'),
          },
        },
      ],
    });
    expect(await readTransitionId()).toBe(settled);
  });

  it('publishes the Kilo v2 session card summary and cost total with the list status', async () => {
    const { stub, peer, sessionId, kiloId, sessionMetadata, sandboxSelection } =
      await setupGeneratedTitleSession();
    const readPublished = () =>
      runInDurableObject(
        stub,
        async (_instance, state) =>
          (await state.storage.get<PublishCloudAgentSessionStatusParams[]>(
            LIST_STATUS_PUBLISHES_KEY
          )) ?? []
      );
    const source = {
      version: 'v2',
      session: {
        id: kiloId,
        location: { directory: '/workspace/app' },
        time: { created: 1, updated: 2 },
      },
    };
    const native = (message: Record<string, unknown>) => ({
      type: 'conversation.message.updated',
      properties: { sessionID: kiloId, source, message },
    });
    const firstMessage = messageId();
    await stub.createSessionWithInitialAdmission({
      metadata: sessionMetadata,
      sandboxSelection,
      message: promptPayload(firstMessage),
    });
    peer.prepareView = peer.view('ready');
    await stub.onRoute(peer.view('ready'));
    await stub.onEvents({
      events: [
        native({ id: 'msg_v2_first_prompt', type: 'user', time: { created: 1 }, text: 'hello' }),
        native({
          id: 'msg_v2_first_answer',
          type: 'assistant',
          time: { created: 2 },
          cost: 0.25,
          content: [
            {
              type: 'tool',
              id: 'call_plan',
              name: 'todowrite',
              state: {
                status: 'completed',
                input: {
                  todos: [
                    { content: 'Read the code', status: 'completed' },
                    { content: 'Write the tests', status: 'in_progress' },
                  ],
                },
              },
            },
            {
              type: 'tool',
              id: 'call_edit',
              name: 'edit',
              state: { status: 'running', input: { filePath: '/workspace/app/src/index.ts' } },
            },
          ],
        }),
      ],
    });
    await waitFor(async () => {
      expect((await readPublished()).at(-1)).toMatchObject({
        sessionId: kiloId,
        status: 'busy',
        liveSummary: {
          step: { verb: 'editing', target: 'index.ts' },
          plan: { done: 1, total: 2, current: 'Write the tests' },
          changes: null,
          failure: null,
        },
        totalCostMicrodollars: 250_000,
      });
    });
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: firstMessage });
    await waitFor(async () => {
      expect((await readPublished()).at(-1)).toMatchObject({
        status: 'idle',
        liveSummary: { step: null, plan: null, changes: null, failure: null },
        totalCostMicrodollars: 250_000,
      });
    });

    // The next turn fails at the provider: the finished turn keeps its failure and the cost grows.
    const secondMessage = messageId();
    await stub.send(promptPayload(secondMessage));
    await stub.onEvents({
      events: [
        native({ id: 'msg_v2_second_prompt', type: 'user', time: { created: 3 }, text: 'again' }),
        native({
          id: 'msg_v2_second_answer',
          type: 'assistant',
          time: { created: 4, completed: 5 },
          cost: 0.5,
          error: { type: 'provider.internal', message: 'overloaded' },
        }),
      ],
    });
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: secondMessage });
    await waitFor(async () => {
      expect((await readPublished()).at(-1)).toMatchObject({
        status: 'idle',
        liveSummary: { step: null, plan: null, changes: null, failure: { kind: 'provider' } },
        totalCostMicrodollars: 750_000,
      });
    });

    // A background command's completion opens the next turn with a busy status and no root user
    // message: the working snapshot must not carry the failure of the turn before it.
    await stub.onEvents({
      events: [
        { type: 'session.status', properties: { sessionID: kiloId, status: { type: 'busy' } } },
      ],
    });
    await waitFor(async () => {
      expect((await readPublished()).at(-1)).toMatchObject({
        status: 'busy',
        liveSummary: { step: null, plan: null, changes: null, failure: null },
        totalCostMicrodollars: 750_000,
      });
    });
  });

  it('opens a Kilo v2 turn without a user message without the step and plan of the last one', async () => {
    const { stub, peer, sessionId, kiloId, sessionMetadata, sandboxSelection } =
      await setupGeneratedTitleSession();
    const readPublished = () =>
      runInDurableObject(
        stub,
        async (_instance, state) =>
          (await state.storage.get<PublishCloudAgentSessionStatusParams[]>(
            LIST_STATUS_PUBLISHES_KEY
          )) ?? []
      );
    const source = {
      version: 'v2',
      session: {
        id: kiloId,
        location: { directory: '/workspace/app' },
        time: { created: 1, updated: 2 },
      },
    };
    const native = (message: Record<string, unknown>) => ({
      type: 'conversation.message.updated',
      properties: { sessionID: kiloId, source, message },
    });
    const status = (type: string, details: Record<string, unknown> = {}) => ({
      type: 'session.status',
      properties: { sessionID: kiloId, status: { type, ...details } },
    });
    const working = (id: string, created: number, tool: Record<string, unknown>) =>
      native({
        id,
        type: 'assistant',
        time: { created },
        content: [
          {
            type: 'tool',
            id: `call_plan_${created}`,
            name: 'todowrite',
            state: {
              status: 'completed',
              input: {
                todos: [
                  { content: 'Read the code', status: 'completed' },
                  { content: 'Write the tests', status: 'in_progress' },
                ],
              },
            },
          },
          tool,
        ],
      });
    const firstMessage = messageId();
    await stub.createSessionWithInitialAdmission({
      metadata: sessionMetadata,
      sandboxSelection,
      message: promptPayload(firstMessage),
    });
    peer.prepareView = peer.view('ready');
    await stub.onRoute(peer.view('ready'));
    await stub.onEvents({
      events: [
        status('busy'),
        native({ id: 'msg_v2_prompt', type: 'user', time: { created: 1 }, text: 'hello' }),
        working('msg_v2_answer', 2, {
          type: 'tool',
          id: 'call_edit',
          name: 'edit',
          state: { status: 'running', input: { filePath: '/workspace/app/src/index.ts' } },
        }),
      ],
    });
    await stub.onEvents({ events: [status('idle')] });
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: firstMessage });
    await waitFor(async () => {
      expect((await readPublished()).at(-1)).toMatchObject({
        status: 'idle',
        liveSummary: { step: null, plan: null },
      });
    });

    // A background command's completion opens the next turn with a synthetic notice.
    const notice = (id: string, created: number) =>
      native({ id, type: 'synthetic', time: { created }, text: 'Command completed' });
    await stub.onEvents({
      events: [
        notice('msg_v2_first_notice', 3),
        status('busy'),
        working('msg_v2_first_notice_answer', 4, {
          type: 'tool',
          id: 'call_grep',
          name: 'grep',
          state: { status: 'running', input: { pattern: 'TODO' } },
        }),
      ],
    });
    await waitFor(async () => {
      expect((await readPublished()).at(-1)).toMatchObject({
        status: 'busy',
        liveSummary: {
          step: { verb: 'searching', target: 'TODO' },
          plan: { done: 1, total: 2, current: 'Write the tests' },
        },
      });
    });

    // The previous turn ends, and a list tool named with the CLI's filePath spelling opens
    // the next one: the card resolves the basename the same way an edit does.
    await stub.onEvents({ events: [status('idle')] });
    await stub.onEvents({
      events: [
        notice('msg_v2_list_notice', 6),
        status('busy'),
        working('msg_v2_list_answer', 7, {
          type: 'tool',
          id: 'call_list',
          name: 'list',
          state: { status: 'running', input: { filePath: '/workspace/app/src/index.ts' } },
        }),
      ],
    });
    await waitFor(async () => {
      expect((await readPublished()).at(-1)).toMatchObject({
        status: 'busy',
        liveSummary: { step: { verb: 'searching', target: 'index.ts' } },
      });
    });

    // That turn ends and another completion opens the next one in the same delivery, so no
    // snapshot sees the root idle; the next snapshot must not carry the finished turn's work.
    await stub.onEvents({
      events: [status('idle'), notice('msg_v2_second_notice', 5), status('busy')],
    });
    await stub.onEvents({
      events: [status('retry', { attempt: 1, message: 'overloaded', next: 6 })],
    });
    await waitFor(async () => {
      expect((await readPublished()).at(-1)).toMatchObject({
        status: 'retry',
        liveSummary: { step: null, plan: null, changes: null, failure: null },
      });
    });
  });

  it('leaves the Kilo v1 session card summary and cost to its ingest client', async () => {
    const { stub, peer, sessionId, kiloId, sessionMetadata, sandboxSelection } =
      await setupGeneratedTitleSession();
    const firstMessage = messageId();
    await stub.createSessionWithInitialAdmission({
      metadata: sessionMetadata,
      sandboxSelection,
      message: promptPayload(firstMessage),
    });
    peer.prepareView = peer.view('ready');
    await stub.onRoute(peer.view('ready'));
    await stub.onEvents({
      events: [
        {
          type: 'message.updated',
          properties: {
            info: {
              id: 'msg_v1_answer',
              sessionID: kiloId,
              role: 'assistant',
              time: { created: 1 },
              cost: 0.25,
            },
          },
        },
      ],
    });
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: firstMessage });
    await waitFor(async () => {
      const published = await runInDurableObject(
        stub,
        async (_instance, state) =>
          (await state.storage.get<PublishCloudAgentSessionStatusParams[]>(
            LIST_STATUS_PUBLISHES_KEY
          )) ?? []
      );
      expect(published.at(-1)).toMatchObject({ sessionId: kiloId, status: 'idle' });
      for (const update of published) {
        expect(update).not.toHaveProperty('liveSummary');
        expect(update).not.toHaveProperty('totalCostMicrodollars');
      }
    });
  });

  it('accepts delivery when the runtime record has an invalid ingest session identity', async () => {
    const { stub, peer, sessionMetadata, sandboxSelection } = await setupGeneratedTitleSession();
    peer.prepareView = {
      ...peer.view('ready'),
      container: {
        provider: 'cloudflare-containers',
        sandboxId: 'sandbox-invalid-harness-id',
        runtimeHarness: 'kilo2',
      },
    };
    sessionMetadata.auth.kiloSessionId = 'legacy-session-id';
    await expect(
      stub.createSessionWithInitialAdmission({
        metadata: sessionMetadata,
        sandboxSelection,
        message: promptPayload(messageId()),
      })
    ).resolves.toMatchObject({ success: true });
    expect(peer.deliverCalls).toHaveLength(1);
    expect(await stub.getSession()).toMatchObject({ messages: [{ state: 'accepted' }] });
    expect(
      await runInDurableObject(stub, (_instance, state) =>
        state.storage.get('session_runtime_harness')
      )
    ).toBeUndefined();
  });

  it.each(['unavailable', 'unmatched'] as const)(
    'retries an %s harness record from the alarm after completion and eviction',
    async failure => {
      const { stub, peer, sessionId, kiloId, sessionMetadata, sandboxSelection } =
        await setupGeneratedTitleSession();
      await runInDurableObject(stub, async (instance, state) => {
        await state.storage.put(HARNESS_RECORDS_KEY, []);
        Object.assign(instance.env.SESSION_INGEST, {
          async recordCloudAgentSessionHarness(params: RecordCloudAgentSessionHarnessParams) {
            const records =
              (await state.storage.get<RecordCloudAgentSessionHarnessParams[]>(
                HARNESS_RECORDS_KEY
              )) ?? [];
            await state.storage.put(HARNESS_RECORDS_KEY, [...records, params]);
            if (records.length === 0) {
              if (failure === 'unavailable') throw new Error('ingest unavailable');
              return false;
            }
            return true;
          },
        });
      });
      const readRecords = () =>
        runInDurableObject(
          stub,
          async (_instance, state) =>
            (await state.storage.get<RecordCloudAgentSessionHarnessParams[]>(
              HARNESS_RECORDS_KEY
            )) ?? []
        );
      peer.prepareView = {
        state: 'ready',
        attemptId: peer.attemptId,
        container: {
          provider: 'cloudflare-containers',
          sandboxId: 'sandbox-harness',
          runtimeHarness: 'kilo2',
        },
      };
      const expected = {
        sessionId: kiloId,
        kiloUserId: USER_ID,
        cloudAgentSessionId: sessionId,
        runtimeHarness: 'kilo2',
      };

      const firstMessage = messageId();
      await stub.createSessionWithInitialAdmission({
        metadata: sessionMetadata,
        sandboxSelection,
        message: promptPayload(firstMessage),
      });
      await waitFor(async () => expect(await readRecords()).toEqual([expected]));

      await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: firstMessage });
      await waitFor(async () => {
        const pending = await runInDurableObject(stub, (_instance, state) =>
          state.storage.get<{ dueAt: number }>('session_runtime_harness')
        );
        expect(pending?.dueAt).toBeGreaterThan(Date.now());
      });
      await evictAllDurableObjects();
      await installGeneratedTitleFakes(stub);
      await runInDurableObject(stub, async (instance, state) => {
        instance.sandboxPeerFor = () => peer;
        Object.assign(instance.env.SESSION_INGEST, {
          async recordCloudAgentSessionHarness(params: RecordCloudAgentSessionHarnessParams) {
            const records =
              (await state.storage.get<RecordCloudAgentSessionHarnessParams[]>(
                HARNESS_RECORDS_KEY
              )) ?? [];
            await state.storage.put(HARNESS_RECORDS_KEY, [...records, params]);
            return true;
          },
        });
        const pending = await state.storage.get<{ dueAt: number }>('session_runtime_harness');
        if (pending === undefined) throw new Error('Expected a durable harness obligation');
        await state.storage.put('session_runtime_harness', { ...pending, dueAt: Date.now() - 1 });
        await instance.alarm();
      });
      await waitFor(async () => expect(await readRecords()).toEqual([expected, expected]));

      await runInDurableObject(stub, instance => instance.alarm());
      expect(await stub.getSession()).toMatchObject({ messages: [{ state: 'completed' }] });
      expect(peer.deliverCalls).toHaveLength(1);
      expect(await readRecords()).toEqual([expected, expected]);
    }
  );

  it('does not publish idle for registration alone, but still publishes autonomous native work', async () => {
    const { stub, kiloId, sessionMetadata, sandboxSelection } = await setupGeneratedTitleSession();
    await stub.registerSessionFromMetadata({ metadata: sessionMetadata, sandboxSelection });
    expect(
      await runInDurableObject(stub, (_instance, state) => state.storage.get('session_list_status'))
    ).toBeUndefined();
    await stub.onEvents({
      events: [
        { type: 'session.status', properties: { sessionID: kiloId, status: { type: 'busy' } } },
      ],
    });
    await waitFor(async () => {
      const updates = await runInDurableObject(stub, (_instance, state) =>
        state.storage.get<PublishCloudAgentSessionStatusParams[]>(LIST_STATUS_PUBLISHES_KEY)
      );
      expect(updates?.map(update => update.status)).toEqual(['busy']);
    });
  });

  it('repairs malformed status storage without failing admission or losing the execution alarm', async () => {
    const { stub, sessionMetadata, sandboxSelection } = await setupGeneratedTitleSession();
    await stub.registerSessionFromMetadata({ metadata: sessionMetadata, sandboxSelection });
    await runInDurableObject(stub, (_instance, state) =>
      state.storage.put('session_list_status', { old: 'invalid' })
    );
    await expect(stub.send(promptPayload(messageId()))).resolves.toEqual({ type: 'ok' });
    await waitFor(async () => {
      const updates = await runInDurableObject(stub, (_instance, state) =>
        state.storage.get<PublishCloudAgentSessionStatusParams[]>(LIST_STATUS_PUBLISHES_KEY)
      );
      expect(updates?.at(-1)?.status).toBe('busy');
    });
    expect(
      await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())
    ).not.toBeNull();
  });

  it('does not replace committed event results or original task errors when final alarm maintenance fails', async () => {
    const { stub, kiloId, sessionMetadata, sandboxSelection } = await setupGeneratedTitleSession();
    await stub.registerSessionFromMetadata({ metadata: sessionMetadata, sandboxSelection });
    await runInDurableObject(stub, async instance => {
      Object.assign(instance, {
        armAlarm: async () => {
          throw new Error('alarm unavailable');
        },
      });
      await expect(
        instance.onEvents({
          events: [
            { type: 'session.status', properties: { sessionID: kiloId, status: { type: 'busy' } } },
          ],
        })
      ).resolves.toBeUndefined();
      expect((await instance.getSession()).type).toBe('found');
      Object.assign(instance, {
        persistMessages: async () => {
          throw new Error('original message persistence error');
        },
      });
      await expect(instance.send(promptPayload(messageId()))).rejects.toThrow(
        'original message persistence error'
      );
    });
  });

  it('keeps execution backstops armed when writing the status projection fails', async () => {
    const { stub, sessionMetadata, sandboxSelection } = await setupGeneratedTitleSession();
    await stub.registerSessionFromMetadata({ metadata: sessionMetadata, sandboxSelection });
    await runInDurableObject(stub, async (instance, state) => {
      Object.assign(instance, {
        listStatusOutbox: {
          record: () => {
            throw new Error('metadata storage unavailable');
          },
          nextDueAt: () => null,
        },
      });
      await expect(instance.send(promptPayload(messageId()))).resolves.toEqual({ type: 'ok' });
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
  });

  it('serializes publication alarm re-arming behind an in-flight answer', async () => {
    const { stub, peer, sessionId, kiloId, sessionMetadata, sandboxSelection } =
      await setupGeneratedTitleSession();
    peer.prepareView = peer.view('ready');
    await stub.createSessionWithInitialAdmission({
      metadata: sessionMetadata,
      sandboxSelection,
      message: promptPayload(messageId()),
    });
    await waitFor(async () => {
      const pending = await runInDurableObject(stub, (_instance, state) =>
        state.storage.get<{ dueAt: number | null }>('session_list_status')
      );
      expect(pending?.dueAt).toBeNull();
    });
    await runInDurableObject(stub, async (instance, state) => {
      const publication = Promise.withResolvers<void>();
      const publicationStarted = Promise.withResolvers<void>();
      const answering = Promise.withResolvers<void>();
      const answerStarted = Promise.withResolvers<void>();
      let alarmWrites = 0;
      Object.assign(instance.env.SESSION_INGEST, {
        publishCloudAgentSessionStatus: async () => {
          publicationStarted.resolve();
          await publication.promise;
        },
      });
      const setAlarm = state.storage.setAlarm.bind(state.storage);
      vi.spyOn(state.storage, 'setAlarm').mockImplementation(async at => {
        alarmWrites += 1;
        await setAlarm(at);
      });
      peer.answer = async () => {
        answerStarted.resolve();
        await answering.promise;
        return 'sent';
      };
      await instance.onEvents({
        events: [
          {
            type: 'question.asked',
            properties: { id: 'question-lock', sessionID: kiloId, questions: [] },
          },
        ],
      });
      await publicationStarted.promise;
      const answer = instance.answer({
        sessionId,
        reply: { action: 'answer', questionId: 'question-lock', answers: [['continue']] },
      });
      try {
        await answerStarted.promise;
        const before = alarmWrites;
        publication.resolve();
        await waitFor(() => {
          expect(
            state.storage.kv.get<{ dueAt: number | null }>('session_list_status')?.dueAt
          ).toBeNull();
        });
        expect(alarmWrites).toBe(before);
      } finally {
        publication.resolve();
        answering.resolve();
        await answer;
      }
      await instance.onEvents({
        events: [
          { type: 'session.status', properties: { sessionID: kiloId, status: { type: 'busy' } } },
        ],
      });
      expect(alarmWrites).toBeGreaterThan(0);
    });
  });

  it('retains a failed status publication for alarm delivery without failing admission', async () => {
    const { stub, sessionMetadata, sandboxSelection } = await setupGeneratedTitleSession();
    await runInDurableObject(stub, instance => {
      Object.assign(instance.env.SESSION_INGEST, {
        publishCloudAgentSessionStatus: async () => {
          throw new Error('metadata unavailable');
        },
      });
    });
    await expect(
      stub.createSessionWithInitialAdmission({
        metadata: sessionMetadata,
        sandboxSelection,
        message: promptPayload(messageId()),
      })
    ).resolves.toMatchObject({ success: true });
    await waitFor(async () => {
      const pending = await runInDurableObject(stub, (_instance, state) =>
        state.storage.get<{ dueAt: number }>('session_list_status')
      );
      expect(pending?.dueAt).toBeGreaterThan(Date.now());
    });
    await evictAllDurableObjects();
    await installGeneratedTitleFakes(stub);
    await runInDurableObject(stub, async (instance, state) => {
      const pending = await state.storage.get<{
        update: PublishCloudAgentSessionStatusParams;
        dueAt: number;
      }>('session_list_status');
      if (pending === undefined) throw new Error('Expected a durable status obligation');
      await state.storage.put('session_list_status', { ...pending, dueAt: Date.now() - 1 });
      await instance.alarm();
    });
    await waitFor(async () => {
      const updates = await runInDurableObject(stub, (_instance, state) =>
        state.storage.get<PublishCloudAgentSessionStatusParams[]>(LIST_STATUS_PUBLISHES_KEY)
      );
      expect(updates?.at(-1)?.status).toBe('busy');
    });
  });

  it.each(
    ([undefined, 'unrestricted', 'allowlist'] as const).flatMap(egressMode =>
      [undefined, false, true].map(egressAudit => ({ egressMode, egressAudit }))
    )
  )(
    'retains audit policy %j after eviction and rejects changed or contradictory registration replays',
    async ({ egressMode, egressAudit }) => {
      const sessionId = newSessionId();
      const sandboxId = await generateSandboxId(sessionId);
      let stub = sessions.getByName(sessionId);
      const registered = metadata({
        sessionId,
        kiloSessionId: kiloSessionId(),
        sandboxId,
        sandboxProvider: 'cloudflare-containers',
        egressMode,
        egressAudit,
      });
      const input = {
        metadata: registered,
        sandboxSelection: {
          provider: 'cloudflare-containers' as const,
          egressMode,
          egressAudit,
        },
      };
      await expect(stub.registerSessionFromMetadata(input)).resolves.toEqual({ success: true });
      await evictAllDurableObjects();
      stub = sessions.getByName(sessionId);
      expect((await stub.getMetadata())?.workspace?.egressAudit).toBe(egressAudit);
      expect((await readRegistration(stub))?.sandboxSelection?.egressAudit).toBe(egressAudit);
      await expect(stub.registerSessionFromMetadata(input)).resolves.toEqual({ success: true });
      for (const changed of [undefined, false, true]) {
        const changedMetadata = {
          ...registered,
          workspace: { ...registered.workspace, egressAudit: changed },
        };
        const changedSelection = { ...input.sandboxSelection, egressAudit: changed };
        for (const replay of [
          { metadata: changedMetadata, sandboxSelection: changedSelection },
          { metadata: registered, sandboxSelection: changedSelection },
          { metadata: changedMetadata, sandboxSelection: input.sandboxSelection },
        ]) {
          const expected =
            (changed ?? false) === (egressAudit ?? false) &&
            replay.sandboxSelection.egressAudit === egressAudit
              ? { success: true }
              : {
                  success: false,
                  code: 'BAD_REQUEST',
                  failureBoundary: 'registration',
                  rejectionReason: 'intent_mismatch',
                };
          await expect(stub.registerSessionFromMetadata(replay)).resolves.toMatchObject(expected);
        }
      }
      expect((await stub.getMetadata())?.workspace?.egressAudit).toBe(egressAudit);
      expect((await readRegistration(stub))?.sandboxSelection?.egressAudit).toBe(egressAudit);
    }
  );

  it('rejects a registration replay that differs only in the GitHub expected head commit', async () => {
    const sessionId = newSessionId();
    const kiloId = kiloSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const expectedHeadSha = '0123456789abcdef0123456789abcdef01234567';
    const repository = {
      type: 'github',
      repo: 'acme/widgets',
      upstreamBranch: 'refs/pull/42/head',
      expectedHeadSha,
    };
    const registered = metadata({
      sessionId,
      kiloSessionId: kiloId,
      sandboxId,
      sandboxProvider: 'cloudflare-containers',
      repository,
    });
    const input = {
      metadata: registered,
      sandboxSelection: { provider: 'cloudflare-containers' as const },
    };
    let stub = sessions.getByName(sessionId);
    await expect(stub.registerSessionFromMetadata(input)).resolves.toEqual({ success: true });
    await evictAllDurableObjects();
    stub = sessions.getByName(sessionId);
    await expect(stub.registerSessionFromMetadata(input)).resolves.toEqual({ success: true });
    const changed = metadata({
      sessionId,
      kiloSessionId: kiloId,
      sandboxId,
      sandboxProvider: 'cloudflare-containers',
      repository: { ...repository, expectedHeadSha: 'b'.repeat(40) },
    });
    await expect(
      stub.registerSessionFromMetadata({ ...input, metadata: changed })
    ).resolves.toMatchObject({
      success: false,
      rejectionReason: 'intent_mismatch',
    });

    const plainSessionId = newSessionId();
    const plainKiloId = kiloSessionId();
    const plainSandboxId = await generateSandboxId(plainSessionId);
    const plainMetadata = metadata({
      sessionId: plainSessionId,
      kiloSessionId: plainKiloId,
      sandboxId: plainSandboxId,
      sandboxProvider: 'cloudflare-containers',
      repository: { type: 'github', repo: 'acme/widgets', upstreamBranch: 'refs/pull/42/head' },
    });
    const plainInput = {
      metadata: plainMetadata,
      sandboxSelection: { provider: 'cloudflare-containers' as const },
    };
    await expect(
      sessions.getByName(plainSessionId).registerSessionFromMetadata(plainInput)
    ).resolves.toEqual({ success: true });
  });

  it('does not republish a prepared bot session when a delayed registration follows deletion', async () => {
    const sessionId = newSessionId();
    const stub = sessions.getByName(sessionDoName(USER_ID, sessionId));
    const registered = metadata({
      sessionId,
      kiloSessionId: kiloSessionId(),
      sandboxId: await generateSandboxId(sessionId),
      kiloToken: 'fixture-runtime-token',
    });
    const initialMessageId = messageId();
    const input = {
      metadata: {
        ...registered,
        auth: { ...registered.auth, botRuntime: true as const },
        initialMessage: {
          id: initialMessageId,
          turn: { type: 'prompt' as const, prompt: 'Original' },
        },
      },
      sandboxSelection: { provider: 'cloudflare-containers' as const },
    };
    const ownership = {
      sessionId: registered.auth.kiloSessionId,
      cloudAgentSessionId: sessionId,
      kiloUserId: USER_ID,
      organizationId: ORG_ID,
      createdOnPlatform: 'slack',
    };
    await runInDurableObject(stub, async (instance, state) => {
      const { SESSION_INGEST } = instance.env;
      const rows = new Set<string>();
      const publish = vi.fn(async () => {
        rows.add(ownership.sessionId);
        return {
          status: 'ready' as const,
          clone: { sessionId: ownership.sessionId, copiedItemCount: 0 },
        };
      });
      Object.assign(instance.env, {
        SESSION_INGEST: { createSessionForCloudAgent: publish },
      });
      instance.sandboxPeerFor = () => null;
      try {
        const now = Math.floor(Date.now() / 1000);
        const reservation = {
          binding: {
            grantId: crypto.randomUUID(),
            subject: USER_ID,
            target: `installation:${crypto.randomUUID()}` as const,
            organizationId: ORG_ID,
            purpose: 'slack-bot' as const,
          },
          sessionId: BOT_SESSION_ID.parse(sessionId),
          deadline: now + 86_400,
          kiloSessionId: registered.auth.kiloSessionId,
          initialMessageId,
          intentFingerprint: 'a'.repeat(64),
        };
        await state.storage.put('bot_runtime_reservation', reservation);
        await state.storage.put('bot_runtime_lease', {
          delegationId: crypto.randomUUID(),
          token: registered.auth.kilocodeToken,
          expiresAt: now + 300,
          state: 'active',
        });

        const unavailableMcp = {
          ...input,
          metadata: {
            ...input.metadata,
            profile: {
              mcpServers: {
                local: {
                  type: 'local' as const,
                  command: ['true'],
                  environment: {
                    KEY: {
                      algorithm: 'rsa-aes-256-gcm' as const,
                      version: 1 as const,
                      encryptedData: 'fixture-data',
                      encryptedDEK: 'fixture-dek',
                    },
                  },
                },
              },
            },
          },
        };
        await expect(
          instance.registerSessionFromMetadata(unavailableMcp, ownership)
        ).resolves.toMatchObject({
          success: false,
          error: expect.stringMatching(/decrypt/i),
        });
        expect(rows.size).toBe(0);

        const pause = Promise.withResolvers<void>();
        const late = pause.promise.then(() =>
          instance.registerSessionFromMetadata(input, ownership)
        );
        const first = instance.registerSessionFromMetadata(input, ownership);
        const concurrent = instance.registerSessionFromMetadata(input, ownership);
        await expect(first).resolves.toEqual({ success: true });
        await expect(concurrent).resolves.toEqual({ success: true });
        expect(rows.has(ownership.sessionId)).toBe(true);
        expect(publish).toHaveBeenCalledTimes(1);
        const changed = {
          ...input,
          metadata: {
            ...input.metadata,
            initialMessage: { ...input.metadata.initialMessage, id: messageId() },
          },
        };
        await expect(
          instance.registerSessionFromMetadata(changed, ownership)
        ).resolves.toMatchObject({
          success: false,
          rejectionReason: 'intent_mismatch',
        });
        expect((await instance.getMetadata())?.initialMessage).toEqual(
          input.metadata.initialMessage
        );

        await state.storage.put('bot_runtime_stop', 'revoked');
        await instance.deleteSession();
        rows.delete(ownership.sessionId);
        pause.resolve();
        await expect(late).resolves.toMatchObject({ success: false });
        await expect(instance.reserveBotRuntime(reservation, 'fixture-launch')).resolves.toEqual({
          kind: 'denied',
        });
        expect(await instance.getMetadata()).toBeNull();
        expect(rows.size).toBe(0);
        expect(publish).toHaveBeenCalledTimes(1);
        expect(await state.storage.get('bot_launch_consumed')).toBe(true);
        expect(await state.storage.get('bot_runtime_reservation')).toBeUndefined();
        expect(await state.storage.get('bot_runtime_lease')).toBeUndefined();
        expect(await state.storage.get('bot_runtime_stop')).toBeUndefined();
      } finally {
        Object.assign(instance.env, { SESSION_INGEST });
      }
    });
  });

  it('revokes a stored bot reservation before acknowledging an absent personal delete', async () => {
    const sessionId = newSessionId();
    const kiloId = kiloSessionId();
    const stub = sessions.getByName(sessionDoName(USER_ID, sessionId));
    const identity = { ownerId: USER_ID, cloudAgentSessionId: sessionId, kiloSessionId: kiloId };
    const now = Math.floor(Date.now() / 1000);
    const revoke = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      expect(input instanceof URL ? input.href : input).toBe(
        `${UTS_ENDPOINTS.development.issuer}/internal/delegations/revoke`
      );
      expect(init?.body).toBe(
        JSON.stringify({ delegation_id: sessionId.slice('workspace_'.length) })
      );
      return new Response(null, { status: revoke.mock.calls.length === 1 ? 503 : 204 });
    });
    await runInDurableObject(stub, async (instance, state) => {
      const { STS, ENVIRONMENT } = instance.env;
      instance.env.ENVIRONMENT = 'development';
      instance.env.STS = {
        async mintTokens() {
          return {
            status: 'ok',
            tokens: [
              {
                status: 'issued',
                audience: 'uts',
                scope: 'uts:delegation-renew',
                token: 'fixture-sts',
                jti: 'fixture-sts-id',
                expiresAt: now + 600,
              },
            ],
          };
        },
      };
      instance.sandboxPeerFor = () => null;
      await state.storage.put('bot_runtime_reservation', {
        binding: {
          grantId: crypto.randomUUID(),
          subject: USER_ID,
          target: `installation:${crypto.randomUUID()}`,
          organizationId: null,
          purpose: 'slack-bot',
        },
        sessionId: BOT_SESSION_ID.parse(sessionId),
        deadline: now + 86_400,
        kiloSessionId: kiloId,
        initialMessageId: messageId(),
        intentFingerprint: 'a'.repeat(64),
      });
      try {
        // The reservation alone must not widen the owner or tenant the identity names.
        await expect(
          instance.preparePersonalSessionDeletion({ ...identity, ownerId: 'another-owner' })
        ).resolves.toMatchObject({ kind: 'absent' });
        const target = await instance.preparePersonalSessionDeletion(identity);
        if (target?.kind !== 'live') throw new Error('Reservation-only runtime was not live');
        await expect(instance.deletePersonalSessionIfCurrent(target.receipt)).resolves.toBe(
          'revocation-pending'
        );
        expect(await state.storage.get('bot_runtime_stop')).toBe('pending');
        expect(await state.storage.get('bot_runtime_reservation')).toBeDefined();
        await expect(instance.deletePersonalSessionIfCurrent(target.receipt)).resolves.toBe(true);
        expect(await state.storage.get('bot_runtime_reservation')).toBeUndefined();
        expect(await state.storage.get('bot_launch_consumed')).toBe(true);
      } finally {
        Object.assign(instance.env, { STS, ENVIRONMENT });
      }
    });
    await evictAllDurableObjects();
    await expect(stub.preparePersonalSessionDeletion(identity)).resolves.toMatchObject({
      kind: 'deleted',
    });
    expect(revoke).toHaveBeenCalledTimes(2);
  });

  it('acknowledges an ordinary absent personal delete with the null-generation receipt', async () => {
    const sessionId = newSessionId();
    const identity = {
      ownerId: USER_ID,
      cloudAgentSessionId: sessionId,
      kiloSessionId: kiloSessionId(),
    };
    const stub = sessions.getByName(sessionDoName(USER_ID, sessionId));
    const target = await stub.preparePersonalSessionDeletion(identity);
    if (target?.kind !== 'absent') throw new Error('Expected an absent runtime');
    await expect(stub.deletePersonalSessionIfCurrent(target.receipt)).resolves.toBe(true);
    await evictAllDurableObjects();
    await expect(stub.preparePersonalSessionDeletion(identity)).resolves.toEqual({
      kind: 'deleted',
      receipt: target.receipt,
    });
  });

  const botStopPhases = ['reserved', 'accepted', 'preparing'];
  it.each(botStopPhases)('requires a durable bot Stop receipt (%s)', async phase => {
    const issued = phase !== 'reserved';
    const sessionId = newSessionId();
    const delegationId = sessionId.slice('workspace_'.length);
    const stub = sessions.getByName(sessionDoName(USER_ID, sessionId));
    const registered = metadata({
      sessionId,
      kiloSessionId: kiloSessionId(),
      sandboxId: await generateSandboxId(sessionId),
      kiloToken: 'fixture-runtime-token',
    });
    const initialMessageId = messageId();
    const input = {
      metadata: {
        ...registered,
        auth: { ...registered.auth, botRuntime: true as const },
        initialMessage: {
          id: initialMessageId,
          turn: { type: 'prompt' as const, prompt: 'Original' },
        },
      },
      sandboxSelection: { provider: 'cloudflare-containers' as const },
    };
    const ownership = {
      sessionId: registered.auth.kiloSessionId,
      cloudAgentSessionId: sessionId,
      kiloUserId: USER_ID,
      organizationId: ORG_ID,
      createdOnPlatform: 'slack',
    };
    const stopRequest = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      expect(url instanceof URL ? url.href : url).toBe(
        `${UTS_ENDPOINTS.development.issuer}/internal/delegations/revoke`
      );
      expect(init?.method).toBe('POST');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-sts');
      expect(init?.body).toBe(JSON.stringify({ delegation_id: delegationId }));
      return new Response(null, { status: 204 });
    });
    if (phase !== 'preparing')
      stopRequest.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await runInDurableObject(stub, async (instance, state) => {
      const { STS, ENVIRONMENT, SESSION_INGEST } = instance.env;
      const rows = new Set(issued ? [] : [ownership.sessionId]);
      Object.assign(instance.env, {
        SESSION_INGEST: {
          async createSessionForCloudAgent() {
            rows.add(ownership.sessionId);
            return {
              status: 'ready',
              clone: { sessionId: ownership.sessionId, copiedItemCount: 0 },
            };
          },
        },
      });
      instance.env.ENVIRONMENT = 'development';
      instance.env.STS = {
        async mintTokens() {
          return {
            status: 'ok',
            tokens: [
              {
                status: 'issued',
                audience: 'uts',
                scope: 'uts:delegation-renew',
                token: 'fixture-sts',
                jti: 'fixture-sts-id',
                expiresAt: Math.floor(Date.now() / 1000) + 600,
              },
            ],
          };
        },
      };
      instance.sandboxPeerFor = () => null;
      try {
        const now = Math.floor(Date.now() / 1000);
        await state.storage.put('bot_runtime_reservation', {
          binding: {
            grantId: crypto.randomUUID(),
            subject: USER_ID,
            target: `installation:${crypto.randomUUID()}`,
            organizationId: ORG_ID,
            purpose: 'slack-bot',
          },
          sessionId,
          deadline: now + 86_400,
          kiloSessionId: registered.auth.kiloSessionId,
          initialMessageId,
          intentFingerprint: 'a'.repeat(64),
        });
        if (issued) {
          await state.storage.put('bot_runtime_lease', {
            delegationId,
            token: registered.auth.kilocodeToken,
            expiresAt: now + 300,
            state: 'active',
          });
          await expect(instance.registerSessionFromMetadata(input, ownership)).resolves.toEqual({
            success: true,
          });
        }
        if (!issued) {
          const resumeRegistration = Promise.withResolvers<void>();
          const lateRegistration = resumeRegistration.promise.then(() =>
            instance.registerSessionFromMetadata(input, ownership)
          );
          expect(await instance.getMetadata()).toBeNull();
          expect(await instance.hasBotReservation()).toBe(true);
          await expect(instance.deleteSession()).resolves.toBe('revocation-pending');
          expect(await instance.hasBotReservation()).toBe(true);
          expect(await state.storage.get('bot_runtime_stop')).toBe('pending');
          expect(rows.has(ownership.sessionId)).toBe(true);
          await expect(instance.deleteSession()).resolves.toBe('deleted');
          rows.delete(ownership.sessionId);
          resumeRegistration.resolve();
          await expect(lateRegistration).resolves.toMatchObject({ success: false });
          expect(await instance.getMetadata()).toBeNull();
          expect(rows.has(ownership.sessionId)).toBe(false);
          expect(await instance.hasBotReservation()).toBe(false);
          expect(await state.storage.get('bot_launch_consumed')).toBe(true);
          await expect(instance.deleteSession()).resolves.toBe('deleted');
          expect(stopRequest).toHaveBeenCalledTimes(2);
          return;
        }
        const peer = new FakeSandboxPeer();
        peer.prepareView = peer.view(phase === 'preparing' ? 'preparing' : 'ready');
        instance.sandboxPeerFor = () => peer;
        const live = promptPayload(messageId());
        await expect(instance.send(live)).resolves.toEqual({ type: 'ok' });
        if (phase === 'preparing') {
          peer.cancelWorkspaceError = new Error('Sandbox cancellation unavailable');
          stopTestAccess.set(sessionId, ownership.sessionId);
          const caller = router(createSessionManagementHandlers()).createCaller({
            env: instance.env,
            userId: USER_ID,
            authToken: 'fixture-control-token',
            request: new Request('https://worker.test/trpc/interruptSession'),
          });
          await expect(caller.interruptSession({ sessionId })).rejects.toMatchObject({
            code: 'CONFLICT',
          });
          expect(await instance.getSession()).toMatchObject({
            messages: [{ messageId: live.messageId, state: 'cancelled' }],
          });
          expect(stopRequest).toHaveBeenCalledTimes(1);
          const attempts = peer.cancelWorkspaceCalls.length;
          expect(attempts).toBeGreaterThan(0);
          peer.stopEpoch = 1;
          peer.stopAt = Date.now();
          peer.workspacePreparing = false;
          peer.prepareView = { state: 'unknown' };
          peer.cancelWorkspaceError = null;
          await expect(caller.interruptSession({ sessionId })).resolves.toMatchObject({
            success: true,
          });
          expect(peer.cancelWorkspaceCalls).toHaveLength(attempts + 1);
          await expect(caller.interruptSession({ sessionId })).resolves.toMatchObject({
            success: false,
            message: 'No session work to interrupt',
          });
          expect(peer.cancelWorkspaceCalls).toHaveLength(attempts + 1);
          expect(stopRequest).toHaveBeenCalledTimes(1);
          return;
        }
        expect(await instance.getSession()).toMatchObject({
          messages: [{ messageId: live.messageId, state: 'accepted' }],
        });
        const permissionId = 'pending-bot-permission';
        await instance.onEvents({
          events: [
            {
              type: 'permission.asked',
              properties: { id: permissionId, sessionID: registered.auth.kiloSessionId },
            },
          ],
        });
        expect((await instance.getPendingInteractions()).permissions).toMatchObject([
          { id: permissionId },
        ]);
        const lateMessage = promptPayload(messageId());
        const releaseSend = Promise.withResolvers<void>();
        const delayedSend = releaseSend.promise.then(() => instance.send(lateMessage));
        await expect(instance.stop()).resolves.toEqual({ state: 'workspace-stop-retry' });
        await expect(
          instance.answer({
            sessionId,
            reply: { action: 'permission', permissionId, response: 'once' },
          })
        ).resolves.toBe('not_connected');
        expect(peer.answerCalls).toEqual([]);
        expect(peer.abortCalls).toEqual([sessionId]);
        expect(await instance.getSession()).toMatchObject({
          messages: [{ messageId: live.messageId, state: 'cancelled' }],
        });
        await instance.onRoute(peer.view('ready'));
        await instance.alarm();
        expect(peer.prepareCalls).toHaveLength(1);
        expect(peer.deliverCalls).toHaveLength(1);
        await expect(instance.getRuntimeAuthorizationStatus()).resolves.toEqual({
          state: 'revoked',
        });
        stopRequest.mockResolvedValueOnce(new Response(null, { status: 503 }));
        await expect(instance.deleteSession()).resolves.toBe('revocation-pending');
        await expect(instance.send(lateMessage)).resolves.toEqual({ type: 'bot-runtime-stopped' });
        expect((await instance.getMetadata())?.identity.sessionId).toBe(sessionId);
        expect(await state.storage.get('bot_runtime_stop')).toBe('pending');
        expect(await state.storage.get('bot_launch_consumed')).toBeUndefined();
        await expect(instance.stop()).resolves.toEqual({ interrupted: true });
        await expect(instance.stop()).resolves.toEqual({ interrupted: false });
        releaseSend.resolve();
        await expect(delayedSend).resolves.toEqual({ type: 'bot-runtime-stopped' });
        await expect(instance.getMessageResult(lateMessage.messageId)).resolves.toEqual({
          type: 'message-not-found',
        });
        await expect(instance.registerSessionFromMetadata(input, ownership)).resolves.toMatchObject(
          {
            success: false,
            rejectionReason: 'invalid_input',
          }
        );
        expect(stopRequest).toHaveBeenCalledTimes(3);
      } finally {
        stopTestAccess.delete(sessionId);
        Object.assign(instance.env, { STS, ENVIRONMENT, SESSION_INGEST });
      }
    });
  });

  it.each([undefined, [], ['example.com']].map(egressAllowlist => ({ egressAllowlist })))(
    'retains registration policy after eviction and rejects changed replays %j',
    async ({ egressAllowlist }) => {
      const sessionId = newSessionId();
      const sandboxId = await generateSandboxId(sessionId);
      let stub = sessions.getByName(sessionId);
      const registered = metadata({
        sessionId,
        kiloSessionId: kiloSessionId(),
        sandboxId,
        sandboxProvider: 'cloudflare-containers',
        egressMode: 'allowlist',
        egressAllowlist,
      });
      const input = {
        metadata: registered,
        sandboxSelection: {
          provider: 'cloudflare-containers' as const,
          egressMode: 'allowlist' as const,
          egressAllowlist,
        },
      };
      await expect(stub.registerSessionFromMetadata(input)).resolves.toEqual({ success: true });
      await evictAllDurableObjects();
      stub = sessions.getByName(sessionId);
      const persisted = (await stub.getMetadata()) as SessionMetadata | null;
      expect(persisted?.workspace?.egressAllowlist).toEqual(egressAllowlist);
      expect(persisted?.workspace?.egressMode).toBe('allowlist');
      expect((await readRegistration(stub))?.sandboxSelection?.egressMode).toBe('allowlist');
      expect((await readRegistration(stub))?.sandboxSelection?.egressAllowlist).toEqual(
        egressAllowlist
      );
      await expect(stub.registerSessionFromMetadata(input)).resolves.toEqual({ success: true });
      for (const changed of [undefined, ['other.example.com']]) {
        const changedSelection = { ...input.sandboxSelection, egressAllowlist: changed };
        const expected =
          egressAllowlist === undefined && changed === undefined
            ? { success: true }
            : { success: false, code: 'BAD_REQUEST', failureBoundary: 'registration' };
        const result = await stub.registerSessionFromMetadata({
          metadata: {
            ...registered,
            workspace: { ...registered.workspace, egressAllowlist: changed },
          },
          sandboxSelection: changedSelection,
        });
        expect(result).toMatchObject(expected);
        expect(
          await stub.registerSessionFromMetadata({ ...input, sandboxSelection: changedSelection })
        ).toMatchObject(expected);
      }
      if ((egressAllowlist?.length ?? 0) === 0) {
        await expect(
          stub.registerSessionFromMetadata({
            metadata: {
              ...registered,
              workspace: { ...registered.workspace, egressAllowlist: [] },
            },
            sandboxSelection: { ...input.sandboxSelection, egressAllowlist: [] },
          })
        ).resolves.toMatchObject(
          egressAllowlist === undefined
            ? { success: false, rejectionReason: 'intent_mismatch' }
            : { success: true }
        );
      }
      for (const egressMode of [undefined, 'unrestricted'] as const) {
        const changedMetadata = {
          ...registered,
          workspace: { ...registered.workspace, egressMode, egressAllowlist: undefined },
        };
        const changedSelection = {
          ...input.sandboxSelection,
          egressMode,
          egressAllowlist: undefined,
        };
        for (const replay of [
          { metadata: changedMetadata, sandboxSelection: changedSelection },
          { metadata: registered, sandboxSelection: changedSelection },
          { metadata: changedMetadata, sandboxSelection: input.sandboxSelection },
        ]) {
          await expect(stub.registerSessionFromMetadata(replay)).resolves.toMatchObject({
            success: false,
            code: 'BAD_REQUEST',
          });
        }
      }
    }
  );

  it('rejects a changed initial-create egress policy', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const stub = sessions.getByName(sessionId);
    await runInDurableObject(stub, instance => {
      instance.sandboxPeerFor = () => new FakeSandboxPeer();
    });
    const registered = metadata({
      sessionId,
      kiloSessionId: kiloSessionId(),
      sandboxId,
      sandboxProvider: 'cloudflare-containers',
      egressMode: 'allowlist',
      egressAllowlist: [],
    });
    const input = {
      metadata: registered,
      message: promptPayload(messageId()),
      sandboxSelection: {
        provider: 'cloudflare-containers' as const,
        egressMode: 'allowlist' as const,
        egressAllowlist: [],
      },
    };
    await expect(stub.createSessionWithInitialAdmission(input)).resolves.toMatchObject({
      success: true,
    });
    await expect(
      stub.createSessionWithInitialAdmission({
        ...input,
        metadata: { ...registered, workspace: { ...registered.workspace, egressAudit: true } },
        sandboxSelection: { ...input.sandboxSelection, egressAudit: true },
      })
    ).resolves.toMatchObject({ success: false, code: 'BAD_REQUEST' });
    await expect(stub.createSessionWithInitialAdmission(input)).resolves.toMatchObject({
      success: true,
    });
    await expect(
      stub.createSessionWithInitialAdmission({
        ...input,
        metadata: {
          ...registered,
          workspace: { ...registered.workspace, egressAllowlist: ['example.com'] },
        },
        sandboxSelection: {
          provider: 'cloudflare-containers',
          egressMode: 'allowlist',
          egressAllowlist: ['example.com'],
        },
      })
    ).resolves.toMatchObject({ success: false, code: 'BAD_REQUEST' });
    await expect(
      stub.createSessionWithInitialAdmission({
        ...input,
        metadata: {
          ...registered,
          workspace: { ...registered.workspace, egressAllowlist: undefined },
        },
        sandboxSelection: { provider: 'cloudflare-containers', egressMode: 'allowlist' },
      })
    ).resolves.toMatchObject({ success: true });
    await expect(
      stub.createSessionWithInitialAdmission({
        ...input,
        metadata: {
          ...registered,
          workspace: {
            ...registered.workspace,
            egressMode: 'unrestricted',
            egressAllowlist: undefined,
          },
        },
        sandboxSelection: { provider: 'cloudflare-containers', egressMode: 'unrestricted' },
      })
    ).resolves.toMatchObject({ success: false, code: 'BAD_REQUEST' });
  });

  it('accepts explicit unrestricted on a non-container provider and rejects an omitted selection', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const stub = sessions.getByName(sessionId);
    const registered = metadata({
      sessionId,
      kiloSessionId: kiloSessionId(),
      sandboxId,
      sandboxProvider: 'cloudflare',
      egressMode: 'unrestricted',
    });
    await expect(
      stub.registerSessionFromMetadata({
        metadata: registered,
        sandboxSelection: { provider: 'cloudflare', egressMode: 'unrestricted' },
      })
    ).resolves.toEqual({ success: true });
    await evictAllDurableObjects();
    const persisted = (await stub.getMetadata()) as SessionMetadata | null;
    expect(persisted?.workspace?.egressMode).toBe('unrestricted');
    await expect(
      stub.registerSessionFromMetadata({
        metadata: { ...registered, workspace: { ...registered.workspace, egressMode: undefined } },
        sandboxSelection: { provider: 'cloudflare' },
      })
    ).resolves.toMatchObject({ success: false, rejectionReason: 'intent_mismatch' });
  });

  it('records the Worker selection, carries it to the sandbox pin, and admits the turn', async () => {
    const sessionId = newSessionId();
    const kiloId = kiloSessionId();
    // A deliberately different sandbox id than the DO would derive for this
    // session: proves the DO records the given selection and never re-derives (H2).
    const providedSandboxId = await generateSandboxId('other_session');
    const provider = createFakeProvider();
    const sandboxStub = await installSandbox(providedSandboxId, provider);

    const sessionStub = sessions.getByName(sessionId);
    const firstMessageId = messageId();
    const result = await sessionStub.createSessionWithInitialAdmission({
      metadata: metadata({
        sessionId,
        kiloSessionId: kiloId,
        sandboxId: providedSandboxId,
        sandboxProvider: 'aws-ec2',
        kiloToken: runtimeAuthorizedKiloToken(),
        // A generic git remote avoids the direct managed-GitHub path.
        repository: {
          type: 'git',
          url: 'https://github.com/acme/widgets.git',
          platform: 'github',
        },
      }),
      message: promptPayload(firstMessageId),
      sandboxSelection: { provider: 'aws-ec2', allocationName: 'alloc_test', byoc: BYOC },
    });

    // M2: legacy admission ack shape.
    expect(result).toEqual({
      success: true,
      outcome: 'queued',
      messageId: firstMessageId,
      compatibilityDelivery: 'queued',
    });

    // H2: the provided sandbox id is used verbatim.
    const registration = await readRegistration(sessionStub);
    expect(registration?.sandboxId).toBe(providedSandboxId);
    expect(registration?.sandboxSelection).toMatchObject({
      provider: 'aws-ec2',
      allocationName: 'alloc_test',
    });
    // Low: the raw Kilo token never reaches the route spec.
    expect(
      (registration?.spec.env as Record<string, string> | undefined)?.KILOCODE_TOKEN
    ).toBeUndefined();

    // The session is prepared.
    await expect(sessionStub.getSession()).resolves.toMatchObject({
      type: 'found',
      route: { state: 'preparing' },
      messages: [{ messageId: firstMessageId, state: 'queued' }],
    });

    // AWS pins each physical allocation under its own immutable name.
    const allocation = await sandboxStub.getAllocationState();
    expect(allocation.allocationId).toEqual(expect.any(String));
    expect(allocation.provider).toBe('aws-ec2');
    const pin = await runInDurableObject(sandboxStub, (_instance, state) =>
      readProviderPinJson(drizzle(state.storage, { logger: false }))
    );
    expect(JSON.parse(String(pin)).allocationName).toBe(
      `sbx-${allocation.allocationId?.replaceAll('-', '')}`
    );
    expect(provider.createCalls).toBe(1);

    // The stored route keeps isolation for legacy wrappers. Preparation removes
    // it on the wire only after this allocation negotiates a shared runtime.
    const row = await readSandboxRouteRow(sandboxStub, sessionId);
    expect(row.state).toBe('preparing');
    expect(row.spec.runtimeIsolation).toBe('per-session');
    const kilo = row.spec.kilo as { token?: string; scopeId?: string } | undefined;
    expect(typeof kilo?.token).toBe('string');
    expect((kilo?.token ?? '').length).toBeGreaterThan(0);
    expect(kilo?.scopeId).toBe(sessionId);
  });

  it('registers a worktree sibling from metadata through the DO', async () => {
    const sessionId = newSessionId();
    const siblingId = newSessionId();
    const worktreeId = `worktree_${crypto.randomUUID()}`;
    const identityPath = getWorktreeWorkspacePath(ORG_ID, USER_ID, worktreeId);
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createFakeProvider();
    const sandboxStub = await installSandbox(sandboxId, provider);

    const startStub = sessions.getByName(sessionId);
    await startStub.createSessionWithInitialAdmission({
      metadata: metadata({ sessionId, kiloSessionId: kiloSessionId(), sandboxId, worktreeId }),
      message: promptPayload(messageId()),
      sandboxSelection: { provider: 'cloudflare-containers' },
    });

    // H3: the sibling registers through the DO, which builds the registration.
    const siblingStub = sessions.getByName(siblingId);
    const siblingResult = await siblingStub.registerSessionFromMetadata({
      metadata: metadata({
        sessionId: siblingId,
        kiloSessionId: kiloSessionId(),
        sandboxId,
        worktreeId,
        workspacePath: identityPath,
      }),
      sandboxSelection: { provider: 'cloudflare-containers' },
    });
    expect(siblingResult).toEqual({ success: true });

    // The sibling prepares on the same sandbox once it has a message.
    await siblingStub.send(promptPayload(messageId()));

    const siblingRegistration = await readRegistration(siblingStub);
    expect(siblingRegistration?.sandboxId).toBe(sandboxId);
    expect(siblingRegistration?.spec.directory).toBe('/workspace/app');
    // scopeId follows the worktree id.
    expect(
      (await readSandboxRouteRow(sandboxStub, siblingId)).spec.kilo as { scopeId?: string }
    ).toMatchObject({ scopeId: worktreeId });

    // H3: grouped metadata is stored and readable.
    const stored = await siblingStub.getMetadata();
    expect(stored?.identity.sessionId).toBe(siblingId);
    expect(stored?.workspace?.worktreeId).toBe(worktreeId);
    // The stored metadata keeps the identity worktree path; only the route spec
    // directory is the isolated checkout.
    expect(stored?.workspace?.workspacePath).toBe(identityPath);
  });

  it('batches changed worktree base adoption writes and skips no-op adoption writes', async () => {
    const sessionId = newSessionId();
    const worktreeId = `worktree_${crypto.randomUUID()}`;
    const sandboxId = await generateSandboxId(sessionId);
    const stub = sessions.getByName(sessionId);
    const initialBase = { baseBranch: 'main', baseSha: 'a'.repeat(40) };
    const adoptedBase = { baseBranch: 'release', baseSha: 'b'.repeat(40) };
    await expect(
      stub.registerSessionFromMetadata({
        metadata: metadata({
          sessionId,
          kiloSessionId: kiloSessionId(),
          sandboxId,
          worktreeId,
          repository: { type: 'github', repo: 'acme/widgets', ...initialBase },
        }),
        sandboxSelection: { provider: 'cloudflare-containers' },
      })
    ).resolves.toEqual({ success: true });

    const baselineMetadata = await stub.getMetadata();
    const baselineRegistration = await readStoredRegistration(stub);
    expect(baselineMetadata?.repository).toMatchObject(initialBase);
    expect(baselineRegistration?.spec).toMatchObject(initialBase);

    const adoptionPuts: Array<Record<string, unknown>> = [];
    await runInDurableObject(stub, async (instance, state) => {
      const put = state.storage.put.bind(state.storage);
      vi.spyOn(state.storage, 'put').mockImplementation(async (key, value) => {
        if (typeof key === 'string') {
          if (key === 'session_metadata' || key === 'control_plane_session') {
            adoptionPuts.push({ [key]: value });
          }
          return put(key, value);
        }
        const entries = key as Record<string, unknown>;
        if ('session_metadata' in entries || 'control_plane_session' in entries) {
          adoptionPuts.push(entries);
        }
        return put(key);
      });

      await expect(
        instance.adoptWorktreeBase({ expectedWorktreeId: worktreeId, ...adoptedBase })
      ).resolves.toEqual({ ok: true });
      expect(adoptionPuts).toHaveLength(1);
      expect(adoptionPuts[0]).toHaveProperty('session_metadata');
      expect(adoptionPuts[0]).toHaveProperty('control_plane_session');

      const adoptedMetadata = await instance.getMetadata();
      const adoptedRegistration =
        await state.storage.get<ControlPlaneSessionRegistration>('control_plane_session');
      expect(adoptedMetadata?.repository).toMatchObject(adoptedBase);
      expect(adoptedMetadata).not.toEqual(baselineMetadata);
      expect(adoptedRegistration?.spec).toMatchObject(adoptedBase);
      expect(adoptedRegistration).not.toEqual(baselineRegistration);

      adoptionPuts.length = 0;
      await expect(
        instance.adoptWorktreeBase({ expectedWorktreeId: worktreeId, ...adoptedBase })
      ).resolves.toEqual({ ok: true });
      expect(adoptionPuts).toHaveLength(0);
      await expect(instance.getMetadata()).resolves.toEqual(adoptedMetadata);
      await expect(
        state.storage.get<ControlPlaneSessionRegistration>('control_plane_session')
      ).resolves.toEqual(adoptedRegistration);
    });
  });

  it('writes only the changed worktree base adoption blob when one target differs', async () => {
    const sessionId = newSessionId();
    const worktreeId = `worktree_${crypto.randomUUID()}`;
    const sandboxId = await generateSandboxId(sessionId);
    const stub = sessions.getByName(sessionId);
    const initialBase = { baseBranch: 'main', baseSha: 'a'.repeat(40) };
    const adoptedBase = { baseBranch: 'release', baseSha: 'b'.repeat(40) };
    const nextBase = { baseBranch: 'staging', baseSha: 'c'.repeat(40) };
    await expect(
      stub.registerSessionFromMetadata({
        metadata: metadata({
          sessionId,
          kiloSessionId: kiloSessionId(),
          sandboxId,
          worktreeId,
          repository: { type: 'github', repo: 'acme/widgets', ...initialBase },
        }),
        sandboxSelection: { provider: 'cloudflare-containers' },
      })
    ).resolves.toEqual({ success: true });

    await runInDurableObject(stub, async (instance, state) => {
      const baselineRegistration =
        await state.storage.get<ControlPlaneSessionRegistration>('control_plane_session');
      expect(baselineRegistration).toBeDefined();

      const adoptionPuts: Array<Record<string, unknown>> = [];
      const put = state.storage.put.bind(state.storage);
      vi.spyOn(state.storage, 'put').mockImplementation(async (key, value) => {
        if (typeof key === 'string') {
          if (key === 'session_metadata' || key === 'control_plane_session') {
            adoptionPuts.push({ [key]: value });
          }
          return put(key, value);
        }
        const entries = key as Record<string, unknown>;
        if ('session_metadata' in entries || 'control_plane_session' in entries) {
          adoptionPuts.push(entries);
        }
        return put(key);
      });

      await expect(
        instance.adoptWorktreeBase({ expectedWorktreeId: worktreeId, ...adoptedBase })
      ).resolves.toEqual({ ok: true });
      expect(adoptionPuts).toHaveLength(1);
      expect(Object.keys(adoptionPuts[0]!).sort()).toEqual([
        'control_plane_session',
        'session_metadata',
      ]);

      // Registration is stale while metadata already matches: only the registration blob is written.
      adoptionPuts.length = 0;
      Object.assign(instance, { registration: baselineRegistration });
      await expect(
        instance.adoptWorktreeBase({ expectedWorktreeId: worktreeId, ...adoptedBase })
      ).resolves.toEqual({ ok: true });
      expect(adoptionPuts).toHaveLength(1);
      expect(Object.keys(adoptionPuts[0]!)).toEqual(['control_plane_session']);
      expect(adoptionPuts[0]!.control_plane_session).toMatchObject({
        spec: { ...adoptedBase },
      });

      // Metadata changes while no registration is present: only the metadata blob is written.
      adoptionPuts.length = 0;
      Object.assign(instance, { registration: null });
      await expect(
        instance.adoptWorktreeBase({ expectedWorktreeId: worktreeId, ...nextBase })
      ).resolves.toEqual({ ok: true });
      expect(adoptionPuts).toHaveLength(1);
      expect(Object.keys(adoptionPuts[0]!)).toEqual(['session_metadata']);
      await expect(instance.getMetadata()).resolves.toMatchObject({
        repository: nextBase,
      });
      await expect(
        state.storage.get<ControlPlaneSessionRegistration>('control_plane_session')
      ).resolves.toMatchObject({ spec: { ...adoptedBase } });

      // With metadata already matching and no registration, adoption remains write-free.
      adoptionPuts.length = 0;
      await expect(
        instance.adoptWorktreeBase({ expectedWorktreeId: worktreeId, ...nextBase })
      ).resolves.toEqual({ ok: true });
      expect(adoptionPuts).toHaveLength(0);
    });
  });

  it('recomputes adopted base metadata and registration from the queued snapshot', async () => {
    const sessionId = newSessionId();
    const worktreeId = `worktree_${crypto.randomUUID()}`;
    const sandboxId = await generateSandboxId(sessionId);
    const stub = sessions.getByName(sessionId);
    const initialBase = { baseBranch: 'main', baseSha: 'a'.repeat(40) };
    const adoptedBase = { baseBranch: 'release', baseSha: 'b'.repeat(40) };
    await expect(
      stub.registerSessionFromMetadata({
        metadata: metadata({
          sessionId,
          kiloSessionId: kiloSessionId(),
          sandboxId,
          worktreeId,
          repository: { type: 'github', repo: 'acme/widgets', ...initialBase },
        }),
        sandboxSelection: { provider: 'cloudflare-containers' },
      })
    ).resolves.toEqual({ success: true });

    await runInDurableObject(stub, async (instance, state) => {
      // Normalize the stacked instruction for the initial base so re-adopting it
      // is a no-op while a queued adoption is using a stale snapshot.
      await expect(
        instance.adoptWorktreeBase({ expectedWorktreeId: worktreeId, ...initialBase })
      ).resolves.toEqual({ ok: true });
      let releaseBlocker!: () => void;
      const blocker = new Promise<void>(resolve => {
        releaseBlocker = resolve;
      });
      const enqueue = (
        instance as unknown as {
          enqueue<T>(operation: string, task: () => Promise<T>): Promise<T>;
        }
      ).enqueue.bind(instance);
      const ahead = enqueue('testBlocker', async () => {
        await blocker;
      });
      // Both calls queue while the metadata still holds the initial base. The first
      // adopts `release`; the second must recompute against `release` rather than the
      // pre-queue initial snapshot so metadata and registration end on the same base.
      const adoptRelease = instance.adoptWorktreeBase({
        expectedWorktreeId: worktreeId,
        ...adoptedBase,
      });
      const adoptInitial = instance.adoptWorktreeBase({
        expectedWorktreeId: worktreeId,
        ...initialBase,
      });
      await new Promise(resolve => setTimeout(resolve, 0));
      releaseBlocker();
      await ahead;
      await expect(adoptRelease).resolves.toEqual({ ok: true });
      await expect(adoptInitial).resolves.toEqual({ ok: true });

      const finalMetadata = await instance.getMetadata();
      const finalRegistration =
        await state.storage.get<ControlPlaneSessionRegistration>('control_plane_session');
      expect(finalMetadata?.repository).toMatchObject(initialBase);
      expect(finalRegistration?.spec).toMatchObject(initialBase);
    });
  });

  it('keeps a queued worktree base adoption when a null-result outcome queues behind it', async () => {
    const sessionId = newSessionId();
    const worktreeId = `worktree_${crypto.randomUUID()}`;
    const sandboxId = await generateSandboxId(sessionId);
    const stub = sessions.getByName(sessionId);
    const initialBase = { baseBranch: 'main', baseSha: 'a'.repeat(40) };
    const adoptedBase = { baseBranch: 'release', baseSha: 'b'.repeat(40) };
    await expect(
      stub.registerSessionFromMetadata({
        metadata: metadata({
          sessionId,
          kiloSessionId: kiloSessionId(),
          sandboxId,
          worktreeId,
          repository: { type: 'github', repo: 'acme/widgets', ...initialBase },
        }),
        sandboxSelection: { provider: 'cloudflare-containers' },
      })
    ).resolves.toEqual({ success: true });

    await runInDurableObject(stub, async (instance, state) => {
      const persistBranchOperation = (
        instance as unknown as {
          persistWorktreeBranchOperation(outcome: unknown): Promise<void>;
        }
      ).persistWorktreeBranchOperation.bind(instance);
      const enqueue = (
        instance as unknown as {
          enqueue<T>(operation: string, task: () => Promise<T>): Promise<T>;
        }
      ).enqueue.bind(instance);
      let releaseBlocker!: () => void;
      const blocker = new Promise<void>(resolve => {
        releaseBlocker = resolve;
      });
      const ahead = enqueue('testBlocker', async () => {
        await blocker;
      });
      const adoptRelease = instance.adoptWorktreeBase({
        expectedWorktreeId: worktreeId,
        ...adoptedBase,
      });
      // Let the adoption enqueue ahead of the branch outcome.
      await new Promise(resolve => setTimeout(resolve, 0));
      // The outcome has null base fields, so the queued fallback must come from
      // the current metadata snapshot (release) instead of the pre-queue one.
      const branchOperation = persistBranchOperation({
        status: 'unchanged',
        operation: 'sync',
        branch: 'feature',
        baseBranch: null,
        baseSha: null,
        previousRemoteSha: null,
        remoteSha: null,
        headSha: 'c'.repeat(40),
      });
      await new Promise(resolve => setTimeout(resolve, 0));
      releaseBlocker();
      await ahead;
      await expect(adoptRelease).resolves.toEqual({ ok: true });
      await expect(branchOperation).resolves.toBeUndefined();

      const finalMetadata = await instance.getMetadata();
      const finalRegistration =
        await state.storage.get<ControlPlaneSessionRegistration>('control_plane_session');
      expect(finalMetadata?.repository).toMatchObject(adoptedBase);
      expect(finalRegistration?.spec).toMatchObject(adoptedBase);
    });
  });

  it('replays a repeated sibling register and rejects a changed intent (N3)', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const otherSandboxId = await generateSandboxId(`${sessionId}_other`);
    const secret = 'test-nextauth-secret';
    const seal = await sealFor(sessionId, secret);
    const storedDirectory = getWorktreeWorkspacePath(
      ORG_ID,
      USER_ID,
      `worktree_${crypto.randomUUID()}`
    );

    const sessionStub = sessions.getByName(sessionId);
    const peer = new FakeSandboxPeer();
    await runInDurableObject(sessionStub, instance => {
      instance.env.NEXTAUTH_SECRET = secret;
      instance.sandboxPeerFor = () => peer;
    });

    const input = (id: string, sbx: string) => ({
      metadata: metadata({
        sessionId: id,
        kiloSessionId: kiloSessionId(),
        sandboxId: sbx,
        kiloToken: runtimeAuthorizedKiloToken(),
      }),
      sandboxSelection: { provider: 'cloudflare-containers' as const },
      runtimeAuthorizationSeal: seal,
    });

    // The first register stores the seal; the repeat must replay success before
    // touching the seal (a naive unseal would fail "already installed").
    await expect(
      sessionStub.registerSessionFromMetadata(input(sessionId, sandboxId))
    ).resolves.toEqual({ success: true });

    // Seed a registration whose directory predates this change; a replay must
    // keep that stored directory rather than rebuilding the isolated one.
    await runInDurableObject(sessionStub, async (instance, state) => {
      const stored =
        await state.storage.get<ControlPlaneSessionRegistration>('control_plane_session');
      if (!stored) throw new Error('expected a stored registration');
      const legacy = { ...stored, spec: { ...stored.spec, directory: storedDirectory } };
      await state.storage.put('control_plane_session', legacy);
      Object.assign(instance, { registration: legacy });
    });

    await expect(
      sessionStub.registerSessionFromMetadata(input(sessionId, sandboxId))
    ).resolves.toEqual({ success: true });
    await expect(readRegistration(sessionStub)).resolves.toMatchObject({
      spec: { directory: storedDirectory },
    });

    // A subsequent prepare frame carries the stored old directory.
    await sessionStub.send(promptPayload(messageId()));
    expect(peer.prepareCalls[0]?.spec.directory).toBe(storedDirectory);

    // A changed sandbox id is a different intent.
    await expect(
      sessionStub.registerSessionFromMetadata(input(sessionId, otherSandboxId))
    ).resolves.toMatchObject({
      success: false,
      code: 'BAD_REQUEST',
      failureBoundary: 'registration',
    });
  });

  it('replays a repeated create and rejects a different initial messageId', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createFakeProvider();
    await installSandbox(sandboxId, provider);
    const sessionStub = sessions.getByName(sessionId);
    const first = messageId();
    const second = messageId();
    const createInput = (id: string) => ({
      metadata: metadata({ sessionId, kiloSessionId: kiloSessionId(), sandboxId }),
      message: promptPayload(id),
      sandboxSelection: { provider: 'cloudflare-containers' as const },
    });

    await expect(
      sessionStub.createSessionWithInitialAdmission(createInput(first))
    ).resolves.toMatchObject({ success: true, messageId: first });

    // M3: same identity/repository/sandbox/message replays.
    await expect(
      sessionStub.createSessionWithInitialAdmission(createInput(first))
    ).resolves.toMatchObject({ success: true, messageId: first });

    // M3: a different initial messageId is rejected.
    await expect(
      sessionStub.createSessionWithInitialAdmission(createInput(second))
    ).resolves.toMatchObject({
      success: false,
      code: 'BAD_REQUEST',
      failureBoundary: 'registration',
    });
  });

  it('gives a session one registration across repeated create and register calls', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const otherSandboxId = await generateSandboxId(`${sessionId}_other`);
    const kiloId = kiloSessionId();
    const sessionStub = sessions.getByName(sessionId);
    const first = messageId();
    const createInput = (input: {
      sandboxId: string;
      kiloToken?: string;
      egressAllowlist?: string[];
    }) => ({
      metadata: metadata({
        sessionId,
        kiloSessionId: kiloId,
        sandboxId: input.sandboxId,
        ...(input.kiloToken === undefined ? {} : { kiloToken: input.kiloToken }),
        ...(input.egressAllowlist === undefined
          ? {}
          : { egressMode: 'allowlist' as const, egressAllowlist: input.egressAllowlist }),
      }),
      message: promptPayload(first),
      sandboxSelection: {
        provider: 'cloudflare-containers' as const,
        ...(input.egressAllowlist === undefined
          ? {}
          : { egressMode: 'allowlist' as const, egressAllowlist: input.egressAllowlist }),
      },
    });

    await expect(
      sessionStub.createSessionWithInitialAdmission(createInput({ sandboxId }))
    ).resolves.toMatchObject({ success: true, messageId: first });
    const stored = await readStoredRegistration(sessionStub);
    expect(stored?.sandboxId).toBe(sandboxId);

    // A repeat that names another sandbox is a different intent.
    await expect(
      sessionStub.createSessionWithInitialAdmission(createInput({ sandboxId: otherSandboxId }))
    ).resolves.toMatchObject({
      success: false,
      code: 'BAD_REQUEST',
      failureBoundary: 'registration',
    });
    // A repeat that names another egress policy is a different intent too.
    await expect(
      sessionStub.createSessionWithInitialAdmission(
        createInput({ sandboxId, egressAllowlist: ['other.example.com'] })
      )
    ).resolves.toMatchObject({ success: false, code: 'BAD_REQUEST' });

    // A repeat with the same parameters returns the ack, whatever token it carries.
    await expect(
      sessionStub.createSessionWithInitialAdmission(
        createInput({ sandboxId, kiloToken: 'rotated-create-token' })
      )
    ).resolves.toMatchObject({ success: true, messageId: first });

    await expect(readStoredRegistration(sessionStub)).resolves.toEqual(stored);

    // The register call follows the same rules.
    const siblingId = newSessionId();
    const siblingSandboxId = await generateSandboxId(siblingId);
    const siblingOtherSandboxId = await generateSandboxId(`${siblingId}_other`);
    const siblingStub = sessions.getByName(siblingId);
    const siblingKiloId = kiloSessionId();
    const registerInput = (input: { sandboxId: string; kiloToken?: string }) => ({
      metadata: metadata({
        sessionId: siblingId,
        kiloSessionId: siblingKiloId,
        sandboxId: input.sandboxId,
        ...(input.kiloToken === undefined ? {} : { kiloToken: input.kiloToken }),
      }),
      sandboxSelection: { provider: 'cloudflare-containers' as const },
    });

    await expect(
      siblingStub.registerSessionFromMetadata(registerInput({ sandboxId: siblingSandboxId }))
    ).resolves.toEqual({ success: true });
    const siblingStored = await readStoredRegistration(siblingStub);
    const siblingMetadata = await siblingStub.getMetadata();
    expect(siblingStored?.sandboxId).toBe(siblingSandboxId);

    await expect(
      siblingStub.registerSessionFromMetadata(registerInput({ sandboxId: siblingOtherSandboxId }))
    ).resolves.toMatchObject({ success: false, code: 'BAD_REQUEST' });
    await expect(
      siblingStub.registerSessionFromMetadata(
        registerInput({ sandboxId: siblingSandboxId, kiloToken: 'rotated-sibling-token' })
      )
    ).resolves.toEqual({ success: true });

    await expect(readStoredRegistration(siblingStub)).resolves.toEqual(siblingStored);
    await expect(siblingStub.getMetadata()).resolves.toEqual(siblingMetadata);
  });

  it('rejects invalid create input with the legacy failure shape (M2)', async () => {
    const sessionStub = sessions.getByName(newSessionId());
    const result = await sessionStub.createSessionWithInitialAdmission({
      // Missing sandboxSelection fails the input schema.
      metadata: metadata({
        sessionId: newSessionId(),
        kiloSessionId: kiloSessionId(),
        sandboxId: await generateSandboxId('input'),
      }),
      message: promptPayload(messageId()),
    } as never);
    expect(result).toEqual({
      success: false,
      code: 'BAD_REQUEST',
      error: 'Invalid session create input',
      failureBoundary: 'registration',
    });
  });

  it('rejects a selection that disagrees with the metadata provider (N2)', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const sessionStub = sessions.getByName(sessionId);

    await expect(
      sessionStub.createSessionWithInitialAdmission({
        metadata: metadata({ sessionId, kiloSessionId: kiloSessionId(), sandboxId }),
        message: promptPayload(messageId()),
        sandboxSelection: { provider: 'aws-ec2', byoc: BYOC },
      })
    ).resolves.toEqual({
      success: false,
      code: 'BAD_REQUEST',
      error: 'Sandbox selection provider does not match session metadata',
      failureBoundary: 'registration',
    });

    // The selection's own configuration must not contradict its provider.
    await expect(
      sessionStub.createSessionWithInitialAdmission({
        metadata: metadata({ sessionId, kiloSessionId: kiloSessionId(), sandboxId }),
        message: promptPayload(messageId()),
        sandboxSelection: {
          provider: 'cloudflare-containers',
          configuration: { provider: 'aws-ec2' },
        },
      })
    ).resolves.toMatchObject({
      success: false,
      code: 'BAD_REQUEST',
      failureBoundary: 'registration',
    });
  });

  it('rejects stored metadata that fails validation (Low)', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const sessionStub = sessions.getByName(sessionId);
    // A prompt payload accepts a loose messageId, but the metadata
    // `initialMessage.id` pattern does not: the stored-metadata validation must
    // reject it rather than throwing or storing it.
    await expect(
      sessionStub.createSessionWithInitialAdmission({
        metadata: metadata({ sessionId, kiloSessionId: kiloSessionId(), sandboxId }),
        message: promptPayload('m1'),
        sandboxSelection: { provider: 'cloudflare-containers' },
      })
    ).resolves.toEqual({
      success: false,
      code: 'BAD_REQUEST',
      error: 'Invalid session metadata',
      failureBoundary: 'registration',
    });
  });

  it('distinguishes input, builder validation, credential upgrade and configuration rejections', async () => {
    const sessionId = newSessionId();
    const sessionStub = sessions.getByName(sessionId);
    const registered = metadata({
      sessionId,
      kiloSessionId: kiloSessionId(),
      sandboxId: await generateSandboxId(sessionId),
    });
    const input = {
      metadata: registered,
      sandboxSelection: { provider: 'cloudflare-containers' as const },
    };
    await expect(
      sessionStub.registerSessionFromMetadata({ ...input, runtimeAuthorizationSeal: '' })
    ).resolves.toMatchObject({
      success: false,
      code: 'BAD_REQUEST',
      rejectionReason: 'invalid_input',
    });
    await expect(
      sessionStub.registerSessionFromMetadata({
        ...input,
        sandboxSelection: { provider: 'cloudflare' },
      })
    ).resolves.toMatchObject({
      success: false,
      code: 'BAD_REQUEST',
      rejectionReason: 'builder_validation_failed',
    });
    await expect(
      sessionStub.registerSessionFromMetadata({
        ...input,
        metadata: { ...registered, auth: { ...registered.auth, kilocodeToken: 'legacy-token' } },
      })
    ).resolves.toMatchObject({
      success: false,
      code: 'BAD_REQUEST',
      rejectionReason: 'credential_upgrade_required',
    });
    const workerUrl = await runInDurableObject(sessionStub, instance => {
      const original = instance.env.WORKER_URL;
      instance.env.WORKER_URL = '';
      return original;
    });
    try {
      await expect(sessionStub.registerSessionFromMetadata(input)).resolves.toMatchObject({
        success: false,
        code: 'BAD_REQUEST',
        rejectionReason: 'builder_configuration_failed',
      });
      expect(await sessionStub.getMetadata()).toBeNull();
    } finally {
      await runInDurableObject(sessionStub, instance => {
        instance.env.WORKER_URL = workerUrl;
      });
    }
  });

  it('distinguishes the four runtime authorization rejections without changing RPC codes', async () => {
    const sessionId = newSessionId();
    const stub = sessions.getByName(sessionId);
    const input = {
      metadata: metadata({
        sessionId,
        kiloSessionId: kiloSessionId(),
        sandboxId: await generateSandboxId(sessionId),
      }),
      sandboxSelection: { provider: 'cloudflare-containers' as const },
      runtimeAuthorizationSeal: 'invalid-seal',
    };
    const secret = 'test-nextauth-secret';
    const authorization = authorizationFor(sessionId);
    const revokedSeal = await sealRuntimeAuthorization(
      { ...authorization, state: 'revoked' },
      secret
    );
    // The Durable Object env object belongs to the isolate, so restore what this test changes.
    const baseSecretsEnv = await runInDurableObject(stub, instance => ({
      nextAuthSecret: instance.env.NEXTAUTH_SECRET,
      secretsSource: instance.env.SECRETS_SOURCE,
      sts: instance.env.STS,
    }));
    try {
      for (const [nextAuthSecret, seal, code, rejectionReason] of [
        ['', input.runtimeAuthorizationSeal, 'INTERNAL', 'authorization_unavailable'],
        [secret, input.runtimeAuthorizationSeal, 'BAD_REQUEST', 'authorization_invalid'],
        [secret, revokedSeal, 'BAD_REQUEST', 'authorization_revoked'],
      ] as const) {
        await runInDurableObject(stub, instance => {
          instance.env.NEXTAUTH_SECRET = nextAuthSecret;
          instance.env.SECRETS_SOURCE = 'secrets-store';
          delete instance.env.STS;
        });
        await expect(
          stub.registerSessionFromMetadata({ ...input, runtimeAuthorizationSeal: seal })
        ).resolves.toMatchObject({ success: false, code, rejectionReason });
      }
      await runInDurableObject(stub, instance => {
        instance.env.NEXTAUTH_SECRET = '';
        instance.env.SECRETS_SOURCE = 'secrets-store';
        delete instance.env.STS;
      });
      await expect(stub.registerSessionFromMetadata(input)).resolves.toMatchObject({
        success: false,
        rejectionReason: 'authorization_unavailable',
        secretFailure: { reason: 'empty', retryable: false },
      });
      // A source that cannot read at all classifies no reason, and never invites a retry.
      await runInDurableObject(stub, instance => {
        instance.env.SECRETS_SOURCE = 'sts';
        delete instance.env.STS;
      });
      await expect(stub.registerSessionFromMetadata(input)).resolves.toMatchObject({
        success: false,
        code: 'INTERNAL',
        rejectionReason: 'authorization_unavailable',
        secretFailure: { reason: 'unclassified', retryable: false },
      });
      // The rejection reason stays the base one; the classified read travels in secretFailure.
      for (const [bundle, rejectionReason, secretFailure] of [
        [
          { status: 'unavailable', reason: 'internal', retryAfterSeconds: 30 },
          'authorization_unavailable',
          { reason: 'unavailable', retryable: true },
        ],
        [
          { status: 'denied', reason: 'identity_rejected' },
          'authorization_unavailable',
          { reason: 'denied', retryable: false },
        ],
      ] as const) {
        await runInDurableObject(stub, instance => {
          instance.env.SECRETS_SOURCE = 'sts';
          instance.env.STS = {
            getBundle: () => Promise.resolve(bundle),
          } as unknown as typeof instance.env.STS;
        });
        await expect(stub.registerSessionFromMetadata(input)).resolves.toMatchObject({
          success: false,
          code: 'INTERNAL',
          rejectionReason,
          secretFailure,
        });
      }
    } finally {
      await runInDurableObject(stub, instance => {
        instance.env.NEXTAUTH_SECRET = baseSecretsEnv.nextAuthSecret;
        if (baseSecretsEnv.secretsSource === undefined) delete instance.env.SECRETS_SOURCE;
        else instance.env.SECRETS_SOURCE = baseSecretsEnv.secretsSource;
        if (baseSecretsEnv.sts === undefined) delete instance.env.STS;
        else instance.env.STS = baseSecretsEnv.sts;
      });
    }
    await runInDurableObject(stub, (_instance, state) =>
      state.storage.put('runtime_authorization', authorization)
    );
    await evictAllDurableObjects();
    const reloaded = sessions.getByName(sessionId);
    await expect(reloaded.registerSessionFromMetadata(input)).resolves.toMatchObject({
      success: false,
      code: 'BAD_REQUEST',
      rejectionReason: 'authorization_already_installed',
    });
    expect(await reloaded.getMetadata()).toBeNull();
  });

  it('replays a committed split registration on a fresh stub without admitting the initial turn', async () => {
    const sessionId = newSessionId();
    const stub = sessions.getByName(sessionId);
    type RegisterInput = Parameters<typeof stub.registerSessionFromMetadata>[0];
    const authorization = authorizationFor(sessionId);
    const secret = 'test-nextauth-secret';
    await runInDurableObject(stub, instance => {
      instance.env.NEXTAUTH_SECRET = secret;
    });
    const initialMessage = {
      id: messageId(),
      prompt: 'Initial prompt',
      turn: { type: 'prompt' as const, prompt: 'Initial prompt' },
    };
    const suppliedPrompt = 'Keep the examples short.';
    const agent = {
      mode: 'code',
      model: 'test/model',
      variant: 'low',
      appendSystemPrompt: withStackedWorkspaceInstruction(
        suppliedPrompt,
        'main',
        'kilo/test-branch'
      ),
    };
    const environment = {
      environmentId: crypto.randomUUID(),
      owner: { type: 'organization', id: ORG_ID },
      repository: { platform: 'github', repoFullName: 'acme/widgets' },
      configurationRevision: 1,
    } as const;
    const worktreeId = `worktree_${crypto.randomUUID()}`;
    const sandboxId = await generateSandboxId(sessionId);
    const billing = {
      sandboxId,
      subject: { type: 'org', id: ORG_ID },
      actor: { type: 'user', id: USER_ID },
      metadata: { origin: 'fixture', route: 'fixture' },
    } as const;
    const input = {
      metadata: {
        ...metadata({
          sessionId,
          kiloSessionId: kiloSessionId(),
          sandboxId,
          worktreeId,
          workspacePath: getWorktreeWorkspacePath(ORG_ID, USER_ID, worktreeId),
          repository: { type: 'github', repo: 'acme/widgets', baseBranch: 'main' },
        }),
        initialMessage,
        agent,
        environment,
        finalization: { autoCommit: false, condenseOnComplete: true },
        profile: {
          builtinAgents: { code: { model: 'test/model' } },
          envVars: { FIXTURE: 'example-1' },
        },
      },
      sandboxSelection: {
        provider: 'cloudflare-containers' as const,
        configuration: {
          provider: 'cloudflare-containers' as const,
          instance: 'standard-3' as const,
        },
        billing,
      },
      runtimeAuthorizationSeal: await sealRuntimeAuthorization(authorization, secret),
    } satisfies RegisterInput;

    await expect(stub.registerSessionFromMetadata(input)).resolves.toEqual({ success: true });
    const registration = await readStoredRegistration(stub);
    expect(registration).toMatchObject({
      sandboxId: input.metadata.workspace?.sandboxId,
      environment,
    });
    await evictAllDurableObjects();
    const freshStub = sessions.getByName(sessionId);
    const assertReplay = async (
      stub: typeof freshStub,
      name: string,
      replay: RegisterInput,
      accepted: boolean
    ) => {
      const storedRegistration = await readStoredRegistration(stub);
      const storedMetadata = await stub.getMetadata();
      expect(storedRegistration).toBeDefined();
      expect(storedMetadata).not.toBeNull();
      await expect(stub.registerSessionFromMetadata(replay), name).resolves.toMatchObject(
        accepted ? { success: true } : { success: false, rejectionReason: 'intent_mismatch' }
      );
      await expect(readStoredRegistration(stub)).resolves.toEqual(storedRegistration);
      await expect(stub.getMetadata()).resolves.toEqual(storedMetadata);
      await expect(
        runInDurableObject(stub, (_instance, state) => state.storage.get('runtime_authorization'))
      ).resolves.toEqual(authorization);
      await expect(stub.getSession()).resolves.toMatchObject({ type: 'found', messages: [] });
    };
    await assertReplay(freshStub, 'exact input', input, true);
    await assertReplay(
      freshStub,
      'rebuilt authorization, lifecycle and commands',
      {
        ...input,
        metadata: {
          ...input.metadata,
          auth: { ...input.metadata.auth, kilocodeToken: 'fixture-refreshed-token' },
          lifecycle: { version: 2, timestamp: 2 },
        },
        runtimeAuthorizationSeal: 'unused-replay-seal',
        initialCommands: { commands: [] },
      },
      true
    );
    await assertReplay(
      freshStub,
      'rebuilt profile',
      {
        ...input,
        metadata: {
          ...input.metadata,
          profile: {
            builtinAgents: { code: { model: 'test/other-model' } },
            envVars: { FIXTURE: 'example-2' },
          },
        },
      },
      true
    );
    await assertReplay(
      freshStub,
      'reordered billing fields',
      {
        ...input,
        sandboxSelection: {
          ...input.sandboxSelection,
          billing: { ...billing, metadata: { route: 'fixture', origin: 'fixture' } },
        },
      },
      true
    );

    const changedSettings = {
      initialMessageId: { initialMessage: { ...initialMessage, id: messageId() } },
      prompt: {
        initialMessage: {
          ...initialMessage,
          prompt: 'Changed prompt',
          turn: { type: 'prompt', prompt: 'Changed prompt' },
        },
      },
      model: { agent: { ...agent, model: 'test/other-model' } },
      variant: { agent: { ...agent, variant: 'high' } },
      mode: { agent: { ...agent, mode: 'ask' } },
      appendSystemPrompt: { agent: { ...agent, appendSystemPrompt: 'Additional instruction' } },
      finalization: { finalization: { autoCommit: true } },
      environment: { environment: { ...environment, configurationRevision: 2 } },
    } satisfies Record<string, Partial<SessionMetadata>>;
    for (const [setting, change] of Object.entries(changedSettings)) {
      await assertReplay(
        freshStub,
        setting,
        { ...input, metadata: { ...input.metadata, ...change } },
        false
      );
    }
    const changedSelections = {
      provider: { provider: 'cloudflare' },
      configuration: {
        ...input.sandboxSelection,
        configuration: { provider: 'cloudflare-containers', instance: 'standard-4' },
      },
      billing: { ...input.sandboxSelection, billing: { ...billing, enforcementRequested: true } },
    } satisfies Record<string, RegisterInput['sandboxSelection']>;
    for (const [setting, sandboxSelection] of Object.entries(changedSelections)) {
      await assertReplay(freshStub, setting, { ...input, sandboxSelection }, false);
    }

    const adoptedBase = { baseBranch: 'release', baseSha: 'a'.repeat(40) };
    await expect(
      freshStub.adoptWorktreeBase({ expectedWorktreeId: worktreeId, ...adoptedBase })
    ).resolves.toEqual({ ok: true });
    const adoptedMetadata = await freshStub.getMetadata();
    expect(adoptedMetadata).toMatchObject({ repository: adoptedBase });
    expect(adoptedMetadata?.agent?.appendSystemPrompt).toContain('stacked on `release`');
    await assertReplay(freshStub, 'original input after base adoption', input, true);
    if (!adoptedMetadata) throw new Error('Expected adopted metadata');
    await assertReplay(
      freshStub,
      'rebuilt input after base adoption',
      { ...input, metadata: adoptedMetadata },
      true
    );

    const callbackTarget = { url: 'https://example.com/updated-callback' };
    await expect(freshStub.tryUpdate({ callbackTarget })).resolves.toEqual({ success: true });
    await expect(freshStub.getMetadata()).resolves.toMatchObject({
      callback: { target: callbackTarget },
    });
    await assertReplay(freshStub, 'original input after callback update', input, true);
    await assertReplay(
      freshStub,
      'different callback in replay',
      {
        ...input,
        metadata: {
          ...input.metadata,
          callback: { target: { url: 'https://example.com/other-callback' } },
        },
      },
      true
    );

    const adoptedRegistration = await readStoredRegistration(freshStub);
    await runInDurableObject(freshStub, (_instance, state) =>
      state.storage.put('control_plane_session', {
        ...adoptedRegistration,
        sandboxSelection: undefined,
        environment: undefined,
      })
    );
    await evictAllDurableObjects();
    await assertReplay(sessions.getByName(sessionId), 'legacy registration', input, true);
  });

  it('stores a runtime authorization seal and resolves unknown handles to null (H4)', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const secret = 'test-nextauth-secret';
    const seal = await sealFor(sessionId, secret);

    const sessionStub = sessions.getByName(sessionId);
    await runInDurableObject(sessionStub, instance => {
      instance.env.NEXTAUTH_SECRET = secret;
      instance.sandboxPeerFor = () => new FakeSandboxPeer();
    });

    await expect(
      sessionStub.createSessionWithInitialAdmission({
        metadata: metadata({
          sessionId,
          kiloSessionId: kiloSessionId(),
          sandboxId,
          kiloToken: runtimeAuthorizedKiloToken(),
        }),
        message: promptPayload(messageId()),
        sandboxSelection: { provider: 'cloudflare-containers' },
        runtimeAuthorizationSeal: seal,
      })
    ).resolves.toMatchObject({ success: true });

    const storedAuthorization = await runInDurableObject(sessionStub, (_instance, state) =>
      state.storage.get<{ state?: string }>('runtime_authorization')
    );
    expect(storedAuthorization?.state).toBe('active');

    // R1 mints on the Sandbox DO at the connected `session.prepare`; resolution
    // of an unknown handle is still null.
    await expect(
      sessionStub.resolveRuntimeCredentialProxyGrant('not-a-handle')
    ).resolves.toBeNull();
  });

  it('denies a fence scope mismatch and rethrows a fence transport failure without scope fallback', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const worktreeId = `worktree_${crypto.randomUUID()}`;
    const authorizationId = crypto.randomUUID();
    const secret = 'test-nextauth-secret';
    const sessionStub = sessions.getByName(sessionId);
    const peer = new FakeSandboxPeer();
    const fence = {
      plane: 'control',
      allocationId: 'allocation_1',
      providerInstanceId: 'provider_1',
      connectionId: 'connection_1',
      wrapperInstanceId: 'wrapper_1',
    } as const;
    const readFence = vi.spyOn(peer, 'getRuntimeCredentialProxyFence');
    const resolveScope = vi.spyOn(peer, 'resolveScopeHandle');
    await runInDurableObject(sessionStub, instance => {
      instance.env.NEXTAUTH_SECRET = secret;
      instance.sandboxPeerFor = () => peer;
    });
    await expect(
      sessionStub.registerSessionFromMetadata({
        metadata: metadata({
          sessionId,
          kiloSessionId: kiloSessionId(),
          sandboxId,
          worktreeId,
          workspacePath: getWorktreeWorkspacePath(ORG_ID, USER_ID, worktreeId),
          kiloToken: runtimeAuthorizedKiloToken(
            Math.floor(Date.now() / 1000) + 30 * 60,
            authorizationId
          ),
        }),
        sandboxSelection: { provider: 'cloudflare-containers' },
        runtimeAuthorizationSeal: await sealFor(sessionId, secret, authorizationId),
      })
    ).resolves.toEqual({ success: true });

    const handle = await sessionStub.issueRuntimeCredentialProxyGrant(fence);
    if (typeof handle !== 'string') throw new Error('Expected a runtime credential proxy handle');

    readFence.mockResolvedValue({ ...fence, scopeViewUnavailable: 'scope_mismatch' });
    await expect(sessionStub.resolveRuntimeCredentialProxyGrant(handle)).resolves.toBeNull();
    expect(readFence).toHaveBeenCalledOnce();
    expect(resolveScope).not.toHaveBeenCalled();

    readFence.mockRejectedValue(Object.assign(new Error('sandbox RPC reset'), { retryable: true }));
    await runInDurableObject(sessionStub, async instance => {
      const resolution = instance.resolveRuntimeCredentialProxyGrant(handle, undefined, 'kilo-api');
      await expect(resolution).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
      const error = await resolution.catch((caught: unknown) => caught);
      expect(shouldCaptureCloudAgentException(error)).toBe(false);
    });
    expect(resolveScope).not.toHaveBeenCalled();

    // The rest of this test offers a sibling that CAN serve the handle, so the
    // two branches are told apart by whether that sibling is consulted at all.
    const siblingSessionId = newSessionId();
    const served = {
      type: 'served' as const,
      token: 'synthetic-sibling-backing-token',
      organizationId: ORG_ID,
      runtimeAuthorization: {
        userId: USER_ID,
        authorizationId: crypto.randomUUID(),
        resourceId: siblingSessionId,
      },
      scopeView: {
        scopeId: 'scope_1',
        expectedOrganizationId: ORG_ID,
        memberRoots: [{ kiloSessionId: kiloSessionId(), cloudAgentSessionId: siblingSessionId }],
      },
    };
    readFence.mockResolvedValue({ ...fence });
    resolveScope.mockResolvedValue(served);

    /**
     * Fails the local grant resolution at its backing-token read. An own
     * property shadows the DO method, so the path under test runs unchanged up
     * to the injected fault, and the call stays inside the DO so the rejection
     * is handled where it is raised.
     */
    const failLocalGrant = (error: Error) =>
      runInDurableObject(sessionStub, async instance => {
        Object.defineProperty(instance, 'getStoredRuntimeToken', {
          value: () => Promise.reject(error),
          configurable: true,
        });
        return await instance.resolveRuntimeCredentialProxyGrant(handle, undefined, 'kilo-api');
      });

    // An unrecognized grant failure keeps the retryable 503 answer. A sibling
    // that can serve exists here and is not consulted.
    await expect(failLocalGrant(new Error('storage read failed'))).rejects.toThrow(
      'storage read failed'
    );
    expect(resolveScope).not.toHaveBeenCalled();

    // A revoked local runtime authorization uses the scope fallback, and the
    // sibling serves the handle with its own backing credential.
    await expect(failLocalGrant(new RuntimeAuthorizationRevokedError())).resolves.toMatchObject({
      token: 'synthetic-sibling-backing-token',
      runtimeAuthorization: { resourceId: siblingSessionId },
    });
    expect(resolveScope).toHaveBeenCalledOnce();

    peer.runtimeCredentialProxyFence = fence;
    resolveScope.mockResolvedValue({ type: 'denied' });
    await expect(failLocalGrant(new RuntimeAuthorizationRevokedError())).resolves.toEqual({
      type: 'denied',
      reason: 'revoked',
    });
    await expect(failLocalGrant(new RuntimeAuthorizationExpiredError())).resolves.toEqual({
      type: 'denied',
      reason: 'expired',
    });
  });
});

describe('SandboxSessionV2 generated titles', () => {
  it('generates and persists a title for the first admitted message', async () => {
    const session = await setupGeneratedTitleSession();
    const firstMessageId = messageId();

    await expect(
      session.stub.createSessionWithInitialAdmission({
        metadata: session.sessionMetadata,
        message: promptPayload(firstMessageId, 'Summarize this change'),
        sandboxSelection: session.sandboxSelection,
      })
    ).resolves.toMatchObject({ success: true, messageId: firstMessageId });

    await waitFor(async () =>
      expect(await readGeneratedTitlePersists(session.stub)).toHaveLength(1)
    );

    const aiCalls = await readGeneratedTitleAiCalls(session.stub);
    expect(aiCalls).toHaveLength(1);
    expect(aiCalls[0]?.model).toContain('glm-4.7-flash');
    expect(aiCalls[0]?.input.max_tokens).toBe(64);
    expect(aiCalls[0]?.input.temperature).toBe(0);
    expect(JSON.stringify(aiCalls[0]?.input.messages)).toContain('Summarize this change');
    expect(await readGeneratedTitlePersists(session.stub)).toEqual([
      {
        sessionId: session.kiloId,
        kiloUserId: USER_ID,
        cloudAgentSessionId: session.sessionId,
        title: 'Generated title',
      },
    ]);
  });

  it('does not regenerate for a create replay or a subsequent message', async () => {
    const session = await setupGeneratedTitleSession();
    const firstMessageId = messageId();
    const createInput = {
      metadata: session.sessionMetadata,
      message: promptPayload(firstMessageId),
      sandboxSelection: session.sandboxSelection,
    };

    await session.stub.createSessionWithInitialAdmission(createInput);
    await waitFor(async () =>
      expect(await readGeneratedTitlePersists(session.stub)).toHaveLength(1)
    );

    await expect(
      session.stub.createSessionWithInitialAdmission(createInput)
    ).resolves.toMatchObject({ success: true, messageId: firstMessageId });
    await expect(session.stub.send(promptPayload(messageId(), 'second'))).resolves.toEqual({
      type: 'ok',
    });

    await new Promise(resolve => setTimeout(resolve, 500));
    expect(await readGeneratedTitleAiCalls(session.stub)).toHaveLength(1);
    expect(await readGeneratedTitlePersists(session.stub)).toHaveLength(1);
  });

  it('generates on the first send after an empty-chat register', async () => {
    const session = await setupGeneratedTitleSession();

    await expect(
      session.stub.registerSessionFromMetadata({
        metadata: session.sessionMetadata,
        sandboxSelection: session.sandboxSelection,
      })
    ).resolves.toEqual({ success: true });

    await new Promise(resolve => setTimeout(resolve, 250));
    expect(await readGeneratedTitleAiCalls(session.stub)).toHaveLength(0);
    expect(await readGeneratedTitlePersists(session.stub)).toHaveLength(0);

    await expect(session.stub.send(promptPayload(messageId(), 'first prompt'))).resolves.toEqual({
      type: 'ok',
    });

    await waitFor(async () =>
      expect(await readGeneratedTitlePersists(session.stub)).toHaveLength(1)
    );
    expect(await readGeneratedTitleAiCalls(session.stub)).toHaveLength(1);
    expect((await readGeneratedTitlePersists(session.stub))[0]).toMatchObject({
      sessionId: session.kiloId,
      cloudAgentSessionId: session.sessionId,
      title: 'Generated title',
    });
  });

  it('admits the first message when title inference rejects', async () => {
    const session = await setupGeneratedTitleSession({ aiRejects: true });
    const firstMessageId = messageId();

    await expect(
      session.stub.createSessionWithInitialAdmission({
        metadata: session.sessionMetadata,
        message: promptPayload(firstMessageId),
        sandboxSelection: session.sandboxSelection,
      })
    ).resolves.toMatchObject({ success: true, messageId: firstMessageId });

    await waitFor(async () =>
      expect(await readGeneratedTitleAiCalls(session.stub)).toHaveLength(2)
    );
    expect(await readGeneratedTitlePersists(session.stub)).toHaveLength(0);
    await expect(session.stub.getSession()).resolves.toMatchObject({
      type: 'found',
      messages: [{ messageId: firstMessageId, state: 'queued' }],
    });
  });
});
