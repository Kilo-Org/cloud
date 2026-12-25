import { Hono } from 'hono';
import { trpcServer } from '@hono/trpc-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createUtsFixture, FIXTURE_REVOKED_SESSION } from '@kilocode/worker-uts-auth/testing';
import { UTS_ACCESS_TOKEN_TYPE_URN } from '@kilocode/uts-contracts';
import { TRPCError } from '@trpc/server';
import {
  RuntimeAuthorizationExpiredError,
  RuntimeAuthorizationRevokedError,
} from '@kilocode/worker-utils/runtime-authorization';
import type { Env } from '../types.js';
import type { HonoContext } from '../hono-context.js';
import { authMiddleware } from '../middleware/auth.js';
import { balanceMiddleware } from '../middleware/balance.js';
import { createSessionPrepareHandlers } from '../router/handlers/session-prepare.js';
import { createSessionExecutionV2Handlers } from '../router/handlers/session-execution.js';
import { router } from '../router/auth.js';
import {
  BOT_SESSION_ID,
  botDependencyUnavailable,
  registerDiscordRunStream,
  type BotGrantBinding,
  type BotReservation,
} from '../bot-work-grant.js';
import type { SessionMetadata } from '../persistence/session-metadata.js';
import { createBotSessionRuntime } from './bot-session-runtime.js';
import { sessionDoName } from '../session-identity.js';

const session = vi.hoisted(() => ({
  metadata: null as SessionMetadata | null,
  reserve: vi.fn(),
  register: vi.fn(),
  live: vi.fn(),
  getMetadata: vi.fn(),
  send: vi.fn(),
  getMessageResult: vi.fn(),
  admitDiscordRunStream: vi.fn(),
}));

vi.mock(import('../internal-service-auth.js'), async importOriginal => ({
  ...(await importOriginal()),
  verifyServiceToken: async (_env, credential) =>
    credential === 'Bearer web-fixture'
      ? { ok: true, workload: 'web' }
      : {
          ok: false,
          status: 401,
          reason: 'invalid',
          response: new Response(null, { status: 401 }),
        },
}));
vi.mock(import('@kilocode/worker-utils/sts-sender'), async importOriginal => ({
  ...(await importOriginal()),
  readStsToken: async (_binding: unknown, request: { scope: string }) => ({
    kind: 'token',
    token: `fixture-${request.scope}`,
  }),
}));
vi.mock(import('@kilocode/service-token-client'), async importOriginal => ({
  ...(await importOriginal()),
  workerServiceTokensFor: () => ({
    get: async (request: { scope: string }) => `fixture-${request.scope}`,
  }),
}));
vi.mock('../router/handlers/session-creation-preflight.js', () => ({
  preflightSessionCreation: async (input: unknown) => input,
}));
vi.mock('../session-access.js', () => ({
  requireCurrentSessionAccess: async (input: {
    kiloUserId: string;
    expectedOrganizationId: string | null;
  }) => {
    if (
      input.kiloUserId !== session.metadata?.identity.userId ||
      input.expectedOrganizationId !== (session.metadata?.identity.orgId ?? null)
    ) {
      throw new TRPCError({ code: 'FORBIDDEN' });
    }
    return { organizationId: input.expectedOrganizationId };
  },
}));
vi.mock('../sandbox-session/session-stub.js', () => ({
  getSandboxSessionStub: () => ({
    reserveBotRuntime: session.reserve,
    registerSessionFromMetadata: session.register,
    checkBotRuntime: session.live,
    getMetadata: session.getMetadata,
    getMessageResult: session.getMessageResult,
    admitDiscordRunStream: session.admitDiscordRunStream,
    send: session.send,
  }),
}));
vi.mock(import('../sandbox-placement.js'), async importOriginal => ({
  ...(await importOriginal()),
  selectControlPlaneSandbox: async () => ({
    sandboxId: `sbx-${'a'.repeat(48)}`,
    provider: 'cloudflare-containers',
    sandboxKind: 'isolated',
  }),
}));
vi.mock('../telemetry/report-store.js', () => ({
  createCloudAgentReportStore: () => ({
    createSessionReport: async () => undefined,
    recordSandboxIdentity: async () => ({ applied: true }),
    recordSessionFailure: async () => ({ applied: true }),
  }),
}));

const subject = 'fixture-user';
const org = '466cbe17-f97e-44c0-9c8a-8dd195986887';
const installation = 'installation:3ea229bc-d450-4a9b-972e-1616200747f0';
const grantId = 'e5a9ee5b-d850-44de-98a7-7ce3d320a989';
const launchId = 'dbac0cb2-5596-4c3e-bc9b-2e98508aa18d';
const delegationId = launchId;
const sessionId = BOT_SESSION_ID.parse(`workspace_${launchId}`);
const otherSessionId = 'workspace_5c8759cc-97cb-41a4-a899-c7afe30b169b';
const fixture = await createUtsFixture();
const env = {
  ENVIRONMENT: 'development',
  NEXTAUTH_SECRET: 'synthetic-intent-key',
  UTS_FEED: fixture.feed,
  STS: { mintTokens: async () => ({ status: 'unavailable' }) },
  STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
  KILOCODE_BACKEND_BASE_URL: 'http://127.0.0.1:8811',
  SESSION_INGEST: { createSessionForCloudAgent: async () => undefined },
  CONTAINER_USAGE_METER: {
    getBillingMode: async () => 'shadow',
    getBillingPolicy: async () => ({ policy: 'shadow', admitted: false }),
  },
  HYPERDRIVE: { connectionString: 'postgres://127.0.0.1:5432/fixture' },
} as unknown as Env;
const app = new Hono<HonoContext>();
app.use('/trpc/*', authMiddleware);
app.use('/trpc/*', balanceMiddleware);
app.use(
  '/trpc/*',
  trpcServer({
    router: router({
      ...createSessionPrepareHandlers(),
      ...createSessionExecutionV2Handlers(),
    }),
    endpoint: '/trpc',
    createContext: (_opts: unknown, c) => ({
      env: c.env,
      request: c.req.raw,
      userId: c.get('userId'),
      authToken: c.get('authToken'),
      botWorkGrant: c.get('botWorkGrant'),
    }),
  })
);

function launchToken(overrides: Record<string, unknown> = {}) {
  const claims = {
    aud: 'cloud-agent-next',
    scope: 'cloud-agent-next:slack.session.launch',
    sub: subject,
    org,
    target: installation,
    sid: grantId,
    act: { sub: 'web' },
    jti: launchId,
    req: 'web',
    client_id: 'kilo-web',
    workflow_grant: true as const,
    ...overrides,
  };
  return fixture.mint(claims);
}

function request(path: string, token: string, body: object, bindings: Env = env) {
  return app.fetch(
    new Request(`https://worker.test/trpc/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-kilo-service-authorization': 'Bearer web-fixture',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    }),
    bindings
  );
}

const prepareBody = {
  prompt: 'Review a change',
  githubRepo: 'acme/repo',
  model: 'kilo/test/model',
  mode: 'code',
  kilocodeOrganizationId: org,
};
const active = {
  current: true,
  authorizationStatus: 204,
  wrongRuntimeTarget: false,
  renewals: 0,
  issues: 0,
  failFirstIssue: false,
  revokes: 0,
  revokeDelegationIds: [] as string[],
  acceptAnyRevokeDelegation: false,
  revokeStatus: 204,
};
const streamReference = '53814ec0-4315-4b05-ad4c-0478f0b2c422';
let admittedPurpose: 'slack-bot' | 'github-bot' | 'discord-bot' = 'slack-bot';
let runtimeIssueStarted: (() => void) | undefined;
let runtimeIssueGate: Promise<void> | undefined;
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => {
    resolve = r;
  });
  return { promise, resolve };
}
const stored = new Map<string, unknown>();
const doCtx = {
  id: { name: sessionDoName(subject, sessionId) },
  waitUntil() {},
  storage: {
    async get(key: string) {
      return stored.get(key);
    },
    async put(key: string, value: unknown) {
      stored.set(key, value);
    },
    async delete(key: string) {
      return stored.delete(key);
    },
  },
} as unknown as DurableObjectState;

function resetRuntime() {
  session.reserve.mockReset();
  session.live.mockReset();
  session.register
    .mockReset()
    .mockImplementation(async ({ metadata }: { metadata: SessionMetadata }) => {
      session.metadata = metadata;
      return { success: true };
    });
  stored.clear();
  session.metadata = null;
  session.getMetadata.mockReset().mockImplementation(async () => session.metadata);
  session.send.mockReset().mockResolvedValue({ type: 'queued' });
  session.getMessageResult.mockReset().mockResolvedValue({ type: 'message-not-found' });
  session.admitDiscordRunStream.mockReset();
  admittedPurpose = 'slack-bot';
  active.current = true;
  active.authorizationStatus = 204;
  active.wrongRuntimeTarget = false;
  active.renewals = 0;
  active.issues = 0;
  active.failFirstIssue = false;
  active.revokes = 0;
  active.revokeDelegationIds = [];
  active.acceptAnyRevokeDelegation = false;
  active.revokeStatus = 204;
  const runtime = createBotSessionRuntime(doCtx, env, sessionId);
  session.reserve.mockImplementation((reservation, token: string) =>
    runtime.reserve(reservation, token, session.metadata !== null)
  );
  session.live.mockImplementation(async (binding: BotGrantBinding) => {
    const metadata = session.metadata;
    if (!metadata || !metadata.auth.botRuntime || !(await runtime.matches(binding))) {
      return { live: false, metadata };
    }
    try {
      return {
        live: typeof (await runtime.getToken()) === 'string',
        metadata,
      };
    } catch (error) {
      if (
        error instanceof RuntimeAuthorizationExpiredError ||
        error instanceof RuntimeAuthorizationRevokedError
      ) {
        return { live: false, metadata };
      }
      throw error;
    }
  });
  return runtime;
}

beforeAll(() => {
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit) => {
    const url = new URL(input);
    const authorization = new Headers(init.headers).get('authorization');
    const body: unknown = JSON.parse(z.string().parse(init.body));
    if (
      url.origin === 'http://127.0.0.1:8811' &&
      url.pathname === '/api/internal/work-grants/authorize-cloud-agent-bot'
    ) {
      expect(authorization).toBe('Bearer fixture-web:cloud-agent-bot.authorize');
      // Web authorizes only the one active grant row; any other binding is a validated denial.
      const authorized = z
        .object({
          cloudAgentSessionId: z.literal(sessionId),
          grantId: z.literal(grantId),
          subject: z.literal(subject),
          target: z.literal(installation),
          organizationId: z.literal(org),
          purpose: z.literal(admittedPurpose),
          modelId: z.literal('test/model'),
        })
        .safeParse(body).success;
      return new Response(null, {
        status: active.current && authorized ? active.authorizationStatus : 403,
      });
    }
    if (url.origin !== fixture.issuer) throw new Error('Unexpected destination');
    if (url.pathname === '/internal/discord-stream/register') {
      expect(authorization).toBe('Bearer fixture-uts:discord-stream.register');
      const reservation = await createBotSessionRuntime(doCtx, env, sessionId).read();
      expect(body).toEqual({
        runId: launchId,
        kiloSessionId: reservation?.reservation.kiloSessionId,
        subject,
        organizationId: org,
        payerId: subject,
        payerOrganizationId: org,
        rootId: grantId,
        deadline: reservation?.reservation.deadline,
      });
      return Response.json({ reference: streamReference });
    }
    if (url.pathname === '/internal/delegations/revoke') {
      expect(init.method).toBe('POST');
      expect(authorization).toBe('Bearer fixture-uts:delegation-renew');
      active.revokeDelegationIds.push(String((body as { delegation_id?: unknown }).delegation_id));
      if (!active.acceptAnyRevokeDelegation) {
        expect(body).toEqual({ delegation_id: delegationId });
      }
      active.revokes++;
      return new Response(null, { status: active.revokeStatus });
    }
    const issue = url.pathname === '/internal/work-grants/runtime';
    if (issue) {
      expect(authorization).toBe('Bearer fixture-uts:work-grant.runtime');
      active.issues++;
      const reservation = z
        .object({ sessionId: z.string(), deadline: z.number() })
        .parse(stored.get('bot_runtime_reservation'));
      expect(body).toMatchObject({
        session_id: reservation.sessionId,
        session_deadline: reservation.deadline,
      });
      if (active.failFirstIssue && active.issues === 1) return new Response(null, { status: 503 });
      runtimeIssueStarted?.();
      if (runtimeIssueGate) await runtimeIssueGate;
    } else {
      expect(url.pathname).toBe('/internal/delegations/renew');
      expect(authorization).toBe('Bearer fixture-uts:delegation-renew');
      expect(body).toEqual({ delegation_id: delegationId });
      active.renewals++;
      if (!active.current) return Response.json({ error: 'invalid_grant' }, { status: 400 });
    }
    const claims = {
      aud: 'kilo-gateway',
      scope: 'kilo-gateway:inference',
      org,
      sub: subject,
      act: { sub: 'cloud-agent-next' },
      req: 'cloud-agent-next',
      client_id: 'kilo-web',
      sid: delegationId,
      workflow_root: grantId,
      workflow_grant: true as const,
      target: active.wrongRuntimeTarget ? otherSessionId : sessionId,
      exp: Math.floor(Date.now() / 1000) + (issue ? 30 : 270),
    };
    return Response.json({
      access_token: await fixture.mint(claims),
      issued_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
      token_type: 'Bearer',
      expires_in: issue ? 30 : 270,
      scope: claims.scope,
      ...(issue ? { delegation_id: delegationId } : {}),
    });
  });
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe('installation grants at the Cloud Agent Worker boundary', () => {
  it('prepares and initiates a prompt using the session delegation, not the incoming JWT', async () => {
    resetRuntime();
    const token = await launchToken();
    const prepared = await request('prepareSession', token, prepareBody);
    expect(prepared.status).toBe(200);
    expect(JSON.stringify([session.metadata, ...stored.values()]).includes(token)).toBe(false);
    const started = await request('initiateFromKilocodeSessionV2', token, {
      cloudAgentSessionId: sessionId,
    });
    expect(started.status).toBe(200);
    await expect(started.json()).resolves.toMatchObject({
      result: { data: { streamUrl: `/stream?cloudAgentSessionId=${sessionId}` } },
    });
    expect(active.renewals).toBe(1);
  });

  it.each([402, 503])(
    'denies a stopped legacy bot before consulting Web (Web status %s)',
    async status => {
      const runtime = resetRuntime();
      const token = await launchToken();
      expect((await request('prepareSession', token, prepareBody)).status).toBe(200);
      await expect(runtime.stop(async () => true)).resolves.toBe('confirmed');
      active.authorizationStatus = status;

      const response = await request('initiateFromKilocodeSessionV2', token, {
        cloudAgentSessionId: sessionId,
      });
      expect(response.status).toBe(403);
      expect(session.send).not.toHaveBeenCalled();
    }
  );

  it('fails closed after one bot registration storage reset', async () => {
    const runtime = resetRuntime();
    const reset = Object.assign(
      new Error(
        'Durable Object storage operation exceeded timeout which caused object to be reset.'
      ),
      {
        retryable: true,
        durableObjectReset: true,
      }
    );
    session.register.mockRejectedValueOnce(reset);

    const response = await request('prepareSession', await launchToken(), prepareBody);

    expect(response.status).toBe(500);
    const reservation = (await runtime.read())?.reservation;
    expect(reservation).toBeDefined();
    expect(session.reserve).toHaveBeenCalledOnce();
    expect(active.issues).toBe(1);
    expect(session.register).toHaveBeenCalledOnce();
    const [first] = session.register.mock.calls;
    expect(first?.[0]).toMatchObject({
      metadata: {
        identity: { sessionId },
        auth: { kiloSessionId: reservation?.kiloSessionId, botRuntime: true },
        initialMessage: { id: reservation?.initialMessageId },
      },
    });
    expect(first?.[1]).toMatchObject({
      sessionId: reservation?.kiloSessionId,
      cloudAgentSessionId: sessionId,
      kiloUserId: subject,
      organizationId: org,
    });
  });

  it('refuses installation grants on human writes and user grants on bot preparation', async () => {
    resetRuntime();
    const bot = await launchToken({ scope: 'cloud-agent-next:slack.session.continue' });
    const human = await fixture.mint({
      aud: 'kilo-api',
      scope: 'kilo-api:cloud-agent.sessions.write',
      client_id: 'kilo-extension',
    });
    expect((await request('answerQuestion', bot, {})).status).toBe(403);
    // A user's Kilo API write grant is decided by its own prepare gate, never as a bot grant.
    expect((await request('prepareSession', human, prepareBody)).status).not.toBe(200);
    expect(session.reserve).not.toHaveBeenCalled();
  });

  it('returns a stream receipt only for an admitted signed Discord launch and replays it', async () => {
    const runtime = resetRuntime();
    admittedPurpose = 'discord-bot';
    session.admitDiscordRunStream.mockImplementation(
      async (messageId: string, binding: BotGrantBinding) => {
        const bot = await runtime.read();
        if (!bot || !(await runtime.matches(binding))) throw new Error('Missing live reservation');
        expect(messageId).toBe(bot.reservation.initialMessageId);
        return registerDiscordRunStream(env, bot.reservation);
      }
    );
    const token = await launchToken({ scope: 'cloud-agent-next:discord.session.launch' });
    const args = { cloudAgentSessionId: sessionId, discordRunStream: true };
    expect(
      (
        await request('prepareSession', token, {
          ...prepareBody,
          createdOnPlatform: 'discord',
        })
      ).status
    ).toBe(200);
    expect(session.admitDiscordRunStream).not.toHaveBeenCalled();
    session.admitDiscordRunStream.mockRejectedValueOnce(botDependencyUnavailable());
    expect((await request('initiateFromKilocodeSessionV2', token, args)).status).toBe(503);
    expect(session.send).not.toHaveBeenCalled();
    const started = await request('initiateFromKilocodeSessionV2', token, args);
    expect(started.status).toBe(200);
    await expect(started.json()).resolves.toMatchObject({
      result: { data: { discordRunStreamReference: streamReference } },
    });
    session.getMessageResult.mockImplementation(async (messageId: string) => ({
      type: 'found',
      result: {
        messageId,
        cloudAgentSessionId: sessionId,
        status: 'queued',
        createdAt: Date.now(),
      },
    }));
    const retry = await request('initiateFromKilocodeSessionV2', token, args);
    expect(retry.status).toBe(200);
    await expect(retry.json()).resolves.toMatchObject({
      result: { data: { discordRunStreamReference: streamReference } },
    });
    expect(session.send).toHaveBeenCalledTimes(1);
  });

  it('retries the same launch against the reserved workspace, deadline, and session IDs', async () => {
    const runtime = resetRuntime();
    active.failFirstIssue = true;
    const iat = Math.floor(Date.now() / 1000) - 25;
    const token = await launchToken({ iat });
    const body = { ...prepareBody, envVars: { FEATURE: 'fixture-feature-value' } };

    expect((await request('prepareSession', token, body)).status).toBe(503);
    const reserved = stored.get('bot_runtime_reservation');
    expect(reserved).toMatchObject({ sessionId, deadline: iat + 86_400 });
    expect(JSON.stringify(reserved)).not.toContain('fixture-feature-value');
    const changedEnvironment = await request('prepareSession', token, {
      ...body,
      envVars: { FEATURE: 'changed-feature-value' },
    });
    expect(changedEnvironment.status).toBe(403);

    const prepared = await request('prepareSession', token, body);
    const retried = await request('prepareSession', token, body);
    expect(prepared.status).toBe(200);
    expect(retried.status).toBe(200);
    await expect(retried.json()).resolves.toEqual(await prepared.json());
    expect((await runtime.read())?.reservation).toEqual(reserved);
    expect(active.issues).toBe(2);
    const changed = await request('prepareSession', token, { ...body, prompt: 'Different' });
    expect(changed.status).toBe(403);
  });

  it.each([false, true])('fences issuance and renewal on Stop (issued=%s)', async issued => {
    let runtime = resetRuntime();
    active.failFirstIssue = !issued;
    const token = await launchToken();
    expect((await request('prepareSession', token, prepareBody)).status).toBe(issued ? 200 : 503);

    const cancelLocalWork = vi.fn(async () => {
      expect(await runtime.isStopped()).toBe(true);
      return true;
    });
    active.revokeStatus = 503;
    await expect(runtime.stop(cancelLocalWork)).resolves.toBe('retry');
    runtime = createBotSessionRuntime(doCtx, env, sessionId);
    await expect(runtime.getToken()).rejects.toThrow('revoked');
    expect((await request('prepareSession', token, prepareBody)).status).toBe(403);
    expect(active.issues).toBe(1);
    expect(active.renewals).toBe(0);

    active.revokeStatus = 204;
    await expect(runtime.stop(cancelLocalWork)).resolves.toBe('completed-retry');
    await expect(runtime.stop(cancelLocalWork)).resolves.toBe('confirmed');
    expect(active.revokes).toBe(2);
    expect(cancelLocalWork).toHaveBeenCalledTimes(1);
    expect((await request('prepareSession', token, prepareBody)).status).toBe(403);
  });

  it.each([
    { target: 'installation:6979e351-6b85-4a15-aaaf-98cb5056b741' },
    { org: 'e5fdca31-ac08-4ab8-902a-c196ee05c18f' },
    { sub: 'other-fixture-user' },
    { sid: FIXTURE_REVOKED_SESSION },
    { jti: '5c8759cc-97cb-41a4-a899-c7afe30b169b' },
    { scope: 'cloud-agent-next:slack.session.continue' },
  ])('refuses a different or revoked grant on initiate (%o)', async overrides => {
    resetRuntime();
    expect((await request('prepareSession', await launchToken(), prepareBody)).status).toBe(200);
    const response = await request('initiateFromKilocodeSessionV2', await launchToken(overrides), {
      cloudAgentSessionId: sessionId,
    });
    expect(response.status).toBe(403);
    expect(session.send).not.toHaveBeenCalled();
  });

  it('continues only under the same active grant, without creating a second delegation', async () => {
    resetRuntime();
    expect((await request('prepareSession', await launchToken(), prepareBody)).status).toBe(200);
    const scope = 'cloud-agent-next:slack.session.continue';
    const input = {
      cloudAgentSessionId: sessionId,
      prompt: 'Continue the review',
      model: prepareBody.model,
      mode: prepareBody.mode,
    };
    const reenrolled = await launchToken({ scope, sid: 'b017737e-487c-4ea7-87dc-740fc87cd982' });
    expect((await request('sendMessageV2', reenrolled, input)).status).toBe(403);
    const sameGrant = await launchToken({ scope });
    session.getMetadata.mockClear();
    expect((await request('sendMessageV2', sameGrant, input)).status).toBe(200);
    expect(session.reserve).toHaveBeenCalledTimes(1);
    expect(session.live).toHaveBeenCalled();
    expect(session.getMetadata).not.toHaveBeenCalled();
  });

  it('refuses renewal for another session without replacing its backing lease', async () => {
    const runtime = resetRuntime();
    expect((await request('prepareSession', await launchToken(), prepareBody)).status).toBe(200);
    active.wrongRuntimeTarget = true;
    const prior = await runtime.read();
    await expect(runtime.getToken()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(await runtime.read()).toEqual(prior);
  });

  it('refuses a revoked live link before reserving any runtime', async () => {
    resetRuntime();
    active.current = false;
    const response = await request('prepareSession', await launchToken(), prepareBody);
    expect(response.status).toBe(403);
    expect(stored.size).toBe(0);
  });
});

function botReservation(now: number): BotReservation {
  return {
    binding: {
      grantId,
      subject,
      target: installation,
      organizationId: org,
      purpose: 'slack-bot',
    },
    sessionId,
    deadline: now + 3600,
    kiloSessionId: 'kilo-session-fixture',
    initialMessageId: 'initial-message-fixture',
    intentFingerprint: 'a'.repeat(64),
  };
}

function botLease(now: number, expiresAt = now + 3600) {
  return {
    delegationId: launchId,
    token: 'leased-token',
    expiresAt,
    state: 'active' as const,
  };
}

function createCacheRuntime() {
  const data = new Map<string, unknown>();
  const get = vi.fn(async (key: string) => data.get(key));
  const put = vi.fn(async (key: string, value: unknown) => {
    data.set(key, value);
  });
  const remove = vi.fn(async (key: string) => data.delete(key));
  const ctx = {
    id: { name: sessionDoName(subject, sessionId) },
    waitUntil() {},
    storage: { get, put, delete: remove },
  } as unknown as DurableObjectState;
  return { runtime: createBotSessionRuntime(ctx, env, sessionId), data, get };
}

describe('bot session runtime cache', () => {
  beforeEach(() => {
    active.current = true;
    active.authorizationStatus = 204;
    active.wrongRuntimeTarget = false;
    active.renewals = 0;
    active.issues = 0;
    active.failFirstIssue = false;
    active.revokes = 0;
    active.revokeDelegationIds = [];
    active.acceptAnyRevokeDelegation = false;
    active.revokeStatus = 204;
    runtimeIssueStarted = undefined;
    runtimeIssueGate = undefined;
  });

  it('hydrates once and serves warm reads without storage calls', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { runtime, data, get } = createCacheRuntime();
    const reservation = botReservation(now);
    const lease = botLease(now);
    data.set('bot_runtime_reservation', reservation);
    data.set('bot_runtime_lease', lease);

    await expect(runtime.read()).resolves.toEqual({ reservation, lease });
    get.mockClear();
    await expect(runtime.read()).resolves.toEqual({ reservation, lease });
    await expect(runtime.getToken()).resolves.toBe('leased-token');
    await expect(runtime.matches(reservation.binding)).resolves.toBe(true);
    await expect(runtime.reservation()).resolves.toEqual(reservation);
    await expect(runtime.isStopped()).resolves.toBe(false);
    await expect(runtime.hasReservation()).resolves.toBe(true);
    expect(get).not.toHaveBeenCalled();
  });

  it('coalesces concurrent initial hydrations into one storage read batch', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { runtime, data, get } = createCacheRuntime();
    const reservation = botReservation(now);
    const lease = botLease(now);
    data.set('bot_runtime_reservation', reservation);
    data.set('bot_runtime_lease', lease);

    const [state, storedReservation, hasReservation] = await Promise.all([
      runtime.read(),
      runtime.reservation(),
      runtime.hasReservation(),
    ]);
    expect(state).toEqual({ reservation, lease });
    expect(storedReservation).toEqual(reservation);
    expect(hasReservation).toBe(true);
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('writes reserve results through to the cache', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { runtime, data, get } = createCacheRuntime();
    const reservation = botReservation(now);
    stored.set('bot_runtime_reservation', reservation);

    const result = await runtime.reserve(reservation, 'launch-token-fixture', false);
    stored.clear();
    expect(result.kind).toBe('issued');
    if (result.kind !== 'issued') return;
    expect(data.get('bot_runtime_lease')).toMatchObject({
      token: result.token,
      state: 'active',
    });
    get.mockClear();
    const state = await runtime.read();
    expect(state?.reservation).toEqual(reservation);
    expect(state?.lease.token).toBe(result.token);
    expect(get).not.toHaveBeenCalled();
  });

  it('writes renewed leases through so the same wake does not re-read or re-renew', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { runtime, data, get } = createCacheRuntime();
    const reservation = botReservation(now);
    const lease = botLease(now, now + 30);
    data.set('bot_runtime_reservation', reservation);
    data.set('bot_runtime_lease', lease);

    const token = await runtime.getToken();
    expect(token).toEqual(expect.any(String));
    expect(active.renewals).toBe(1);
    expect(data.get('bot_runtime_lease')).toMatchObject({ token, state: 'active' });
    get.mockClear();
    await expect(runtime.getToken()).resolves.toBe(token);
    expect(active.renewals).toBe(1);
    expect(get).not.toHaveBeenCalled();
  });

  it('writes stop transitions through while reading stop keys directly', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { runtime, data, get } = createCacheRuntime();
    const reservation = botReservation(now);
    data.set('bot_runtime_reservation', reservation);
    data.set('bot_runtime_lease', botLease(now));
    await expect(runtime.read()).resolves.not.toBeNull();
    get.mockClear();

    const cancelLocalWork = vi.fn(async () => true);
    await expect(runtime.stop(cancelLocalWork)).resolves.toBe('confirmed');
    expect(get).toHaveBeenCalledTimes(3);
    expect(data.has('bot_runtime_lease')).toBe(false);
    expect(data.get('bot_runtime_stop')).toBe('revoked');

    get.mockClear();
    await expect(runtime.read()).resolves.toBeNull();
    await expect(runtime.isStopped()).resolves.toBe(true);
    await expect(runtime.reservation()).resolves.toEqual(reservation);
    expect(get).not.toHaveBeenCalled();
  });

  it('rehydrates after the cache TTL expires', async () => {
    const nowMs = Date.now();
    const now = Math.floor(nowMs / 1000);
    const { runtime, data, get } = createCacheRuntime();
    data.set('bot_runtime_reservation', botReservation(now));
    data.set('bot_runtime_lease', botLease(now));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(nowMs);
    try {
      await runtime.read();
      expect(get).toHaveBeenCalledTimes(3);
      get.mockClear();
      clock.mockReturnValue(nowMs + 60_000);
      await runtime.read();
      expect(get).toHaveBeenCalledTimes(3);
    } finally {
      clock.mockRestore();
    }
  });

  it('invalidates cached state explicitly', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { runtime, data, get } = createCacheRuntime();
    data.set('bot_runtime_reservation', botReservation(now));
    data.set('bot_runtime_lease', botLease(now));
    await runtime.read();
    expect(get).toHaveBeenCalledTimes(3);
    get.mockClear();

    data.delete('bot_runtime_reservation');
    runtime.invalidate();
    await expect(runtime.read()).resolves.toBeNull();
    await expect(runtime.hasReservation()).resolves.toBe(false);
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('does not seed a stopped snapshot when stop() runs during an in-flight reserve()', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { runtime, data } = createCacheRuntime();
    const reservation = botReservation(now);
    stored.set('bot_runtime_reservation', reservation);
    const issueStarted = deferred();
    const issueRelease = deferred();
    runtimeIssueStarted = issueStarted.resolve;
    runtimeIssueGate = issueRelease.promise;

    const pendingReserve = runtime.reserve(reservation, 'launch-token-fixture', false);
    try {
      await issueStarted.promise;
      await expect(runtime.stop(async () => true)).resolves.toBe('confirmed');
    } finally {
      stored.clear();
      issueRelease.resolve();
      runtimeIssueStarted = undefined;
      runtimeIssueGate = undefined;
    }
    await expect(pendingReserve).resolves.toMatchObject({ kind: 'issued' });
    expect(data.get('bot_runtime_stop')).toBe('revoked');
    await expect(runtime.isStopped()).resolves.toBe(true);
    await expect(runtime.read()).resolves.toBeNull();
    await expect(runtime.getToken()).rejects.toThrow('revoked');
  });

  it('does not resurrect state when invalidate() runs during an in-flight reserve()', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { runtime, data } = createCacheRuntime();
    const reservation = botReservation(now);
    stored.set('bot_runtime_reservation', reservation);
    const issueStarted = deferred();
    const issueRelease = deferred();
    runtimeIssueStarted = issueStarted.resolve;
    runtimeIssueGate = issueRelease.promise;

    const pendingReserve = runtime.reserve(reservation, 'launch-token-fixture', false);
    try {
      await issueStarted.promise;
      data.clear();
      runtime.invalidate();
    } finally {
      stored.clear();
      issueRelease.resolve();
      runtimeIssueStarted = undefined;
      runtimeIssueGate = undefined;
    }
    await expect(pendingReserve).resolves.toMatchObject({ kind: 'issued' });
    await expect(runtime.hasReservation()).resolves.toBe(false);
    await expect(runtime.reservation()).resolves.toBeNull();
    await expect(runtime.read()).resolves.toBeNull();
  });

  it('does not let an in-flight hydration overwrite a concurrent stop()', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { runtime, data, get } = createCacheRuntime();
    const reservation = botReservation(now);
    const lease = botLease(now);
    data.set('bot_runtime_reservation', reservation);
    data.set('bot_runtime_lease', lease);
    const hydrationStarted = deferred();
    const hydrationRelease = deferred();
    let gated = 3;
    get.mockImplementation(async (key: string) => {
      if (gated > 0) {
        gated--;
        if (gated === 2) hydrationStarted.resolve();
        const value = data.get(key);
        await hydrationRelease.promise;
        return value;
      }
      return data.get(key);
    });

    const pendingRead = runtime.read();
    try {
      await hydrationStarted.promise;
      await expect(runtime.stop(async () => true)).resolves.toBe('confirmed');
    } finally {
      hydrationRelease.resolve();
    }
    await expect(pendingRead).resolves.toBeNull();
    await expect(runtime.isStopped()).resolves.toBe(true);
    await expect(runtime.reservation()).resolves.toEqual(reservation);
  });

  it('does not resurrect invalidated state from an in-flight hydration', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { runtime, data, get } = createCacheRuntime();
    const reservation = botReservation(now);
    const lease = botLease(now);
    data.set('bot_runtime_reservation', reservation);
    data.set('bot_runtime_lease', lease);
    const hydrationStarted = deferred();
    const hydrationRelease = deferred();
    let gated = 3;
    get.mockImplementation(async (key: string) => {
      if (gated > 0) {
        gated--;
        if (gated === 2) hydrationStarted.resolve();
        const value = data.get(key);
        await hydrationRelease.promise;
        return value;
      }
      return data.get(key);
    });

    const pendingRead = runtime.read();
    try {
      await hydrationStarted.promise;
      data.clear();
      runtime.invalidate();
    } finally {
      hydrationRelease.resolve();
    }
    await expect(pendingRead).resolves.toBeNull();
    await expect(runtime.hasReservation()).resolves.toBe(false);
    await expect(runtime.reservation()).resolves.toBeNull();
  });

  it('preserves malformed and mismatched reservation semantics', async () => {
    const now = Math.floor(Date.now() / 1000);
    const lease = botLease(now);
    const malformed = createCacheRuntime();
    malformed.data.set('bot_runtime_reservation', { malformed: true });
    malformed.data.set('bot_runtime_lease', lease);
    await expect(malformed.runtime.hasReservation()).resolves.toBe(true);
    await expect(malformed.runtime.reservation()).resolves.toBeNull();
    await expect(malformed.runtime.read()).resolves.toBeNull();

    const mismatched = createCacheRuntime();
    mismatched.data.set('bot_runtime_reservation', {
      ...botReservation(now),
      sessionId: otherSessionId,
    });
    mismatched.data.set('bot_runtime_lease', lease);
    await expect(mismatched.runtime.hasReservation()).resolves.toBe(true);
    await expect(mismatched.runtime.reservation()).resolves.toBeNull();
    await expect(mismatched.runtime.read()).resolves.toBeNull();
  });

  it.each([
    ['malformed', { malformed: true }, false],
    [
      'mismatched',
      { ...botReservation(Math.floor(Date.now() / 1000)), sessionId: otherSessionId },
      true,
    ],
  ])(
    'stops a runtime with a %s stored reservation using the authoritative session',
    async (_, stored, acceptAnyRevokeDelegation) => {
      const now = Math.floor(Date.now() / 1000);
      const { runtime, data } = createCacheRuntime();
      active.acceptAnyRevokeDelegation = acceptAnyRevokeDelegation;
      data.set('bot_runtime_reservation', stored);
      data.set('bot_runtime_lease', botLease(now));
      const cancelLocalWork = vi.fn(async () => true);

      await expect(runtime.stop(cancelLocalWork)).resolves.toBe('confirmed');
      expect(cancelLocalWork).toHaveBeenCalledWith(false);
      expect(active.revokes).toBe(1);
      expect(active.revokeDelegationIds).toEqual([delegationId]);
      expect(data.has('bot_runtime_lease')).toBe(false);
      expect(data.get('bot_runtime_stop')).toBe('revoked');
      await expect(runtime.isStopped()).resolves.toBe(true);
      await expect(runtime.hasReservation()).resolves.toBe(true);
      await expect(runtime.read()).resolves.toBeNull();
    }
  );
});
