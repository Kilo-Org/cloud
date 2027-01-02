import { trpcServer } from '@hono/trpc-server';
import type * as DbClientModule from '@kilocode/db/client';
import type * as OrganizationSsoModule from '@kilocode/worker-utils/organization-sso';
import type * as UserTokenAuthModule from '@kilocode/worker-utils/kilo-token-auth';
import type * as SessionAccessModule from '@kilocode/worker-utils/cloud-agent-session-access';
import { queryAccessibleCloudAgentSession } from '@kilocode/worker-utils/cloud-agent-session-access';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { authMiddleware } from './auth.js';
import { balanceMiddleware } from './balance.js';
import type { HonoContext } from '../hono-context.js';
import { router } from '../router/auth.js';
import { createSessionExecutionV2Handlers } from '../router/handlers/session-execution.js';
import { createSessionQuestionHandlers } from '../router/handlers/session-questions.js';
import { createSessionWorktreeChangesHandlers } from '../router/handlers/session-worktree-changes.js';
import { createTrpcContext } from '../trpc-context.js';
import type * as QueueMessageModule from '../session/queue-message.js';
import type * as ModelPreflightModule from '../session/model-preflight.js';
import type * as WorkspaceAuthorityRenewalModule from '../session/workspace-authority-renewal.js';
import type * as SessionMetadataModule from '../session/metadata.js';
import type { Env } from '../types.js';

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SESSION_A = `workspace_${ORG_A}`;
const SESSION_B = `workspace_${ORG_B}`;
const USER = 'extension-user';

const { enqueue, initiate, answer } = vi.hoisted(() => ({
  enqueue: vi.fn(),
  initiate: vi.fn(),
  answer: vi.fn(),
}));

vi.mock('@kilocode/db/client', async importOriginal => ({
  ...(await importOriginal<typeof DbClientModule>()),
  getWorkerDb: vi.fn(),
}));
// The write path answers the live organization SSO policy from the real database; this suite
// fixes its answer so the write flow stays the subject. SSO itself has its own tests.
vi.mock('@kilocode/worker-utils/organization-sso', async importOriginal => ({
  ...(await importOriginal<typeof OrganizationSsoModule>()),
  admitsInteractiveOrganizationCredential: vi.fn(async () => true),
}));
vi.mock('@kilocode/worker-utils/kilo-token-auth', async importOriginal => ({
  ...(await importOriginal<typeof UserTokenAuthModule>()),
  findKiloUserPepper: vi.fn(async () => ({ pepper: null, blocked: false })),
}));
vi.mock('@kilocode/worker-utils/cloud-agent-session-access', async importOriginal => ({
  ...(await importOriginal<typeof SessionAccessModule>()),
  queryAccessibleCloudAgentSession: vi.fn(async (_db, input) => {
    if (input.kiloUserId !== USER) return null;
    if (input.cloudAgentSessionId === SESSION_A)
      return { kiloSessionId: ORG_A, organizationId: ORG_A };
    if (input.cloudAgentSessionId === SESSION_B)
      return { kiloSessionId: ORG_B, organizationId: ORG_B };
    return null;
  }),
}));
vi.mock('../session/queue-message.js', async importOriginal => ({
  ...(await importOriginal<typeof QueueMessageModule>()),
  preflightAndQueuePromptMessage: enqueue,
  preflightRuntimeAuthorizationRecovery: vi.fn(),
  inspectRuntimeAuthorizationStatus: vi.fn(async () => ({
    workspaceSessionId: undefined,
    decodedClaims: null,
  })),
  completeRuntimeAuthorizationRecovery: vi.fn(async () => undefined),
}));
vi.mock('../session/workspace-authority-renewal.js', async importOriginal => ({
  ...(await importOriginal<typeof WorkspaceAuthorityRenewalModule>()),
  renewWorkspaceAuthorityForUserSend: vi.fn(async () => undefined),
}));
vi.mock('../session/prepared-session-admission.js', () => ({
  replayPreparedInitialMessageIfAlreadyAdmitted: vi.fn(),
  admitPreparedInitialMessage: initiate,
}));
vi.mock('../session/model-preflight.js', async importOriginal => ({
  ...(await importOriginal<typeof ModelPreflightModule>()),
  preflightPreparedInitialPromptModel: vi.fn(),
}));
vi.mock('../session/metadata.js', async importOriginal => ({
  ...(await importOriginal<typeof SessionMetadataModule>()),
  fetchSessionMetadata: vi.fn(async (_env, userId, sessionId) => ({
    metadataSchemaVersion: 2,
    identity: { sessionId, userId, createdOnPlatform: 'cloud-agent-web' },
    auth: { kilocodeToken: 'token' },
    agent: { mode: 'code', model: 'kilo/vendor/model' },
    lifecycle: { version: 1, timestamp: 1 },
  })),
}));
vi.mock('../session/answer-admission.js', () => ({ answerWithAdmission: answer }));

const fixture = await createUtsFixture();
const env = {
  HYPERDRIVE: { connectionString: 'postgres://fixture' },
  ENVIRONMENT: 'development',
  UTS_FEED: fixture.feed,
  KILOCODE_BACKEND_BASE_URL: 'http://127.0.0.1:3000',
} as Env;
const app = new Hono<HonoContext>();
app.use('/trpc/*', authMiddleware, balanceMiddleware);
app.use(
  '/trpc/*',
  trpcServer({
    endpoint: '/trpc',
    router: router({
      ...createSessionExecutionV2Handlers(),
      ...createSessionQuestionHandlers(),
      ...createSessionWorktreeChangesHandlers(),
    }),
    createContext: createTrpcContext,
  })
);

async function writeBearer(organizationId: string | null = ORG_A) {
  return fixture.mint({
    aud: 'kilo-api',
    scope: 'kilo-api:cloud-agent.sessions.write',
    client_id: 'kilo-extension',
    sub: USER,
    ...(organizationId === null ? {} : { org: organizationId }),
  });
}

async function post(path: string, bearer: string, input: Record<string, unknown>, bindings = env) {
  const pending: Promise<unknown>[] = [];
  const response = await app.request(
    `/trpc/${path}`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
    bindings,
    {
      waitUntil: promise => void pending.push(promise),
      passThroughOnException() {},
      props: {},
    }
  );
  await Promise.allSettled(pending);
  return response;
}

function ack() {
  return {
    cloudAgentSessionId: SESSION_A,
    status: 'started',
    streamUrl: 'ws://127.0.0.1:3000/session',
    messageId: 'msg_0123456789ab0123456789abcd',
    delivery: 'queued',
  };
}

describe('UTS writes through auth, billing and tRPC', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it.each([
    [
      'sendMessageV2',
      enqueue,
      { cloudAgentSessionId: SESSION_A, prompt: 'hello', mode: 'code', model: 'kilo/vendor/model' },
    ],
    ['initiateFromKilocodeSessionV2', initiate, { cloudAgentSessionId: SESSION_A }],
  ] as const)(
    'admits %s only after checking the verified session payer',
    async (path, dispatch, input) => {
      dispatch.mockResolvedValue(ack());
      const bearer = await writeBearer();
      const requests: unknown[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: URL, init: RequestInit) => {
          const request = new Request(url, init);
          requests.push([request.url, request.headers.get('authorization'), await request.json()]);
          return new Response(null, { status: requests.length === 1 ? 402 : 204 });
        })
      );
      expect((await post(path, bearer, input)).status).toBe(402);
      expect(dispatch).not.toHaveBeenCalled();
      const admitted = await post(path, bearer, input);
      expect(admitted.status).toBe(200);
      await expect(admitted.json()).resolves.toMatchObject({ result: { data: ack() } });
      expect(requests).toEqual(
        Array.from({ length: 2 }, () => [
          'http://127.0.0.1:3000/api/cloud-agent-next/write-admission',
          `Bearer ${bearer}`,
          {
            cloudAgentSessionId: SESSION_A,
            organizationId: ORG_A,
            requiresBalance: true,
            ...('model' in input && { modelId: 'vendor/model' }),
          },
        ])
      );
    }
  );

  it('checks an immediate prepare against the write-admission payer and organization', async () => {
    const requests: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: URL, init: RequestInit) => {
        const request = new Request(url, init);
        requests.push([request.url, request.headers.get('authorization'), await request.json()]);
        return new Response(null, { status: 402 });
      })
    );
    const signed = await writeBearer();

    const response = await post('prepareSession', signed, {
      autoInitiate: true,
      kilocodeOrganizationId: ORG_A,
      model: 'kilo/vendor/model',
    });

    expect(response.status).toBe(402);
    expect(requests).toEqual([
      [
        `${env.KILOCODE_BACKEND_BASE_URL}/api/cloud-agent-next/write-admission`,
        `Bearer ${signed}`,
        {
          operation: 'prepare',
          organizationId: ORG_A,
          requiresBalance: true,
          modelId: 'vendor/model',
        },
      ],
    ]);
  });

  it('admits an organization write with an unbound UTS bearer and no organization header', async () => {
    answer.mockResolvedValue({ outcome: 'sent' });
    const admission = vi.fn(async (url: URL, init: RequestInit) => {
      expect(await new Request(url, init).json()).toMatchObject({
        organizationId: ORG_A,
        requiresBalance: false,
      });
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal('fetch', admission);
    const response = await post('answerQuestion', await writeBearer(null), {
      sessionId: SESSION_A,
      questionId: 'question',
      answers: [['yes']],
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ result: { data: { success: true } } });
    expect(admission).toHaveBeenCalledOnce();
  });

  it('refuses a direct personal session reader on a same-owner organization worktree', async () => {
    const bearer = await fixture.mint({
      aud: 'cloud-agent-next',
      scope: 'cloud-agent-next:sessions.read',
      client_id: 'kilo-web',
      sub: USER,
    });
    const query = new URLSearchParams({
      input: JSON.stringify({
        cloudAgentSessionId: SESSION_A,
        path: 'README.md',
        expectedRevision: 1,
      }),
    });
    const response = await app.request(
      `/trpc/getWorktreeFile?${query.toString()}`,
      { headers: { Authorization: `Bearer ${bearer}` } },
      env
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: { message: 'Session access denied', data: { code: 'FORBIDDEN' } },
    });
    expect(vi.mocked(queryAccessibleCloudAgentSession).mock.calls[0]?.[1]).toEqual({
      kiloUserId: USER,
      cloudAgentSessionId: SESSION_A,
    });
  });

  it.each(['kilo-auto/free', 'kilo/kilo-auto/free'])(
    'admits low-balance prompts on %s but still requires balance for slash commands',
    async model => {
      enqueue.mockResolvedValue(ack());
      const bearer = await writeBearer();
      let funded = false;
      const admissionRequest = z.object({
        requiresBalance: z.boolean(),
        modelId: z.string().optional(),
      });
      const http = vi.fn(async (url: URL, init: RequestInit) => {
        const { requiresBalance, modelId } = admissionRequest.parse(
          await new Request(url, init).json()
        );
        const admitted = requiresBalance === true && (funded || modelId === 'kilo-auto/free');
        return new Response(null, { status: admitted ? 204 : 402 });
      });
      vi.stubGlobal('fetch', http);
      const prompt = { cloudAgentSessionId: SESSION_A, prompt: 'hello', mode: 'code', model };
      const command = {
        cloudAgentSessionId: SESSION_A,
        payload: { type: 'command', command: 'review', model },
      };

      expect((await post('sendMessageV2', bearer, prompt)).status).toBe(200);
      expect(enqueue).toHaveBeenCalledWith(
        expect.objectContaining({ agent: expect.objectContaining({ model }) }),
        expect.anything(),
        'sendMessageV2'
      );
      enqueue.mockClear();
      expect((await post('sendMessageV2', bearer, command)).status).toBe(402);
      expect(enqueue).not.toHaveBeenCalled();

      funded = true;
      expect((await post('sendMessageV2', bearer, command)).status).toBe(200);
      expect(enqueue).toHaveBeenCalledWith(
        expect.objectContaining({ turn: expect.objectContaining({ type: 'command' }) }),
        expect.anything(),
        'sendMessageV2'
      );
    }
  );

  it('refuses another organization before billing even when the same subject owns both sessions', async () => {
    const http = vi.fn(
      async (_url: URL, _init?: RequestInit) => new Response(null, { status: 204 })
    );
    vi.stubGlobal('fetch', http);
    const bearer = await writeBearer();
    expect(
      (
        await post('sendMessageV2', bearer, {
          cloudAgentSessionId: SESSION_B,
          prompt: 'hello',
          mode: 'code',
          model: 'kilo/vendor/model',
        })
      ).status
    ).toBe(403);
    expect(
      (
        await post('answerPermission', bearer, {
          sessionId: SESSION_B,
          permissionId: 'perm',
          response: 'reject',
        })
      ).status
    ).toBe(403);
    expect(http).toHaveBeenCalledTimes(2);
    for (const [url] of http.mock.calls) {
      expect(String(url)).toContain('/api/cloud-agent-next/write-admission');
    }
    expect(enqueue).not.toHaveBeenCalled();
    expect(answer).not.toHaveBeenCalled();
  });

  it('checks organization entitlement on an intervention without imposing the prepaid balance gate', async () => {
    answer.mockResolvedValue({ outcome: 'sent' });
    const bearer = await writeBearer();
    const bodies: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: URL, init: RequestInit) => {
        bodies.push(await new Request(url, init).json());
        return new Response(null, { status: bodies.length === 1 ? 403 : 204 });
      })
    );
    const input = { sessionId: SESSION_A, permissionId: 'perm', response: 'reject' };
    expect((await post('answerPermission', bearer, input)).status).toBe(403);
    expect(answer).not.toHaveBeenCalled();
    expect((await post('answerPermission', bearer, input)).status).toBe(200);
    expect(bodies).toEqual(
      Array.from({ length: 2 }, () => ({
        cloudAgentSessionId: SESSION_A,
        organizationId: ORG_A,
        requiresBalance: false,
      }))
    );
  });

  it('overlaps session access with org-scoped write admission', async () => {
    enqueue.mockResolvedValue(ack());
    const bearer = await writeBearer();
    let admissionStarted = false;
    let admissionStartedBeforeAccessResolved = false;
    vi.mocked(queryAccessibleCloudAgentSession).mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
      admissionStartedBeforeAccessResolved = admissionStarted;
      return { kiloSessionId: ORG_A, organizationId: ORG_A };
    });
    const admission = vi.fn(async () => {
      admissionStarted = true;
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal('fetch', admission);

    const response = await post('sendMessageV2', bearer, {
      cloudAgentSessionId: SESSION_A,
      prompt: 'hello',
      mode: 'code',
      model: 'kilo/vendor/model',
    });

    expect(response.status).toBe(200);
    expect(admissionStartedBeforeAccessResolved).toBe(true);
    expect(admission).toHaveBeenCalledOnce();
    expect(enqueue).toHaveBeenCalledOnce();
  });

  it('rejects invalid sendMessageV2 input before session access or write admission', async () => {
    const bearer = await writeBearer();
    const admission = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', admission);

    const response = await post('sendMessageV2', bearer, {
      cloudAgentSessionId: SESSION_A,
      prompt: 42,
    });

    expect(response.status).toBe(400);
    expect(queryAccessibleCloudAgentSession).not.toHaveBeenCalled();
    expect(admission).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });
});
