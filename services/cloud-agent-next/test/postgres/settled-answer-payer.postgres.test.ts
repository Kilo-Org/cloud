/**
 * A settled answer becomes a new turn, so the tRPC answer mutation and the Kilo
 * facade reply route each run the payer preflight before the Session DO admits
 * the continuation. Both routes are driven here against the real session
 * ownership record, so the payer that reaches the balance endpoint is the payer
 * the seeded session belongs to.
 */
import { randomUUID } from 'node:crypto';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { queryPersonalRuntimeControlTarget } from '@kilocode/worker-utils/cloud-agent-session-access';
import { publicCloudAgentDirectory } from '../../src/kilo-facade/public-sdk-projection.js';
import { t } from '../../src/router/auth.js';
import { createSessionQuestionHandlers } from '../../src/router/handlers/session-questions.js';
import { createKiloFacadePayerFixture } from './kilo-facade-payer-fixture.js';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    ctx: unknown;
    env: unknown;

    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

// The facade module imports `cloudflare:workers`, which Node cannot resolve, so
// the import waits until the stub above is hoisted in place of the real module.
const { handleKiloFacadeRequest } = await import('../../src/kilo-facade/user-kilo-facade.js');

const fixture = createKiloFacadePayerFixture({
  callerPrefix: 'oauth/settled-answer-payer-',
  userName: 'Settled answer payer fixture',
  organizationName: 'Settled answer payer fixture organization',
});
// This suite drives the request path after authentication, so any signed token
// stands in for the caller's bearer. It carries no runtime-admission claim, so
// the send path renews no workspace authority.
const {
  client,
  callerId,
  organizationId,
  organizationKiloSessionId,
  organizationCloudAgentSessionId,
  personalKiloSessionId,
  personalCloudAgentSessionId,
  authToken,
  sessionMetadata,
  resolveRoot,
  balanceRequests,
  catalogueRequests,
} = fixture;

type SessionStub = {
  getMetadata: () => Promise<unknown>;
  answer: Mock;
  admitAnswerContinuation: Mock;
};

const CONTINUATION = {
  messageId: 'msg_018f1e2d3c4bSettledAnswerPayer',
  turn: { type: 'prompt' as const, prompt: 'Blue' },
  agent: { mode: 'code', model: 'kilo/anthropic/claude-sonnet-4' },
};

let stubs = new Map<string, SessionStub>();

/** The DO answers the way a settled question does: it hands back the continuation. */
function sessionStub(sessionId: string, sessionOrganizationId: string | null): SessionStub {
  return {
    getMetadata: async () => sessionMetadata(sessionId, sessionOrganizationId),
    answer: vi.fn(async () => ({ result: 'continuation', intent: CONTINUATION })),
    admitAnswerContinuation: vi.fn(async () => 'sent'),
  };
}

function resetStubs(): void {
  stubs = new Map([
    [organizationCloudAgentSessionId, sessionStub(organizationCloudAgentSessionId, organizationId)],
    [personalCloudAgentSessionId, sessionStub(personalCloudAgentSessionId, null)],
  ]);
}

function envStub() {
  return fixture.envStub(sessionId => stubs.get(sessionId));
}

function answerStub(sessionId: string): SessionStub {
  const stub = stubs.get(sessionId);
  if (!stub) throw new Error(`No session stub for ${sessionId}`);
  return stub;
}

function answerCaller() {
  const handlers = createSessionQuestionHandlers();
  const router = t.router({ answerQuestion: handlers.answerQuestion });
  // Only the DO, the balance endpoint and the catalogue are stubbed: the
  // session access read against PostgreSQL runs for real.
  return router.createCaller({
    userId: callerId,
    authToken,
    request: new Request('https://worker.test/trpc/sessionQuestions.answerQuestion'),
    env: envStub(),
  });
}

function postAnswer(params: { kiloSessionId: string; reply: unknown }) {
  return handleKiloFacadeRequest({
    request: new Request(
      `http://worker.test/kilo/question/q_1/reply?directory=${encodeURIComponent(publicCloudAgentDirectory(params.kiloSessionId))}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params.reply),
      }
    ),
    env: envStub(),
    userId: callerId,
    authToken,
    // Only root resolution is stubbed; the payer read and balance call are real.
    deps: { resolveRootSessionForKiloSession: resolveRoot },
  });
}

beforeAll(async () => {
  await fixture.installFetchAndSeed();
});

beforeEach(() => {
  resetStubs();
});

afterEach(() => {
  fixture.resetRecording();
});

afterAll(async () => {
  await fixture.teardown();
});

it('admits an owned standalone personal root but refuses a foreign owner or organization', async () => {
  await expect(
    queryPersonalRuntimeControlTarget(client.db, callerId, personalCloudAgentSessionId)
  ).resolves.toEqual({ kiloSessionId: personalKiloSessionId, worktreeId: null });
  await expect(
    queryPersonalRuntimeControlTarget(client.db, 'another-owner', personalCloudAgentSessionId)
  ).resolves.toBeNull();
  await expect(
    queryPersonalRuntimeControlTarget(client.db, callerId, organizationCloudAgentSessionId)
  ).resolves.toBeNull();
});

it('admits an existing owned standalone root whose scope was never recorded', async () => {
  const cloudAgentSessionId = `workspace_${randomUUID()}`;
  const kiloSessionId = `ses_${randomUUID().replace(/-/g, '').slice(0, 26)}`;
  await client.db.insert(cli_sessions_v2).values({
    session_id: kiloSessionId,
    kilo_user_id: callerId,
    cloud_agent_session_id: cloudAgentSessionId,
    cloud_agent_session_scope_id: null,
  });
  await expect(
    queryPersonalRuntimeControlTarget(client.db, callerId, cloudAgentSessionId)
  ).resolves.toEqual({ kiloSessionId, worktreeId: null });
  await expect(
    queryPersonalRuntimeControlTarget(client.db, 'another-owner', cloudAgentSessionId)
  ).resolves.toBeNull();
});

it('refuses a cloud session with a parent even when its own scope is NULL', async () => {
  const child = `workspace_${randomUUID()}`;
  await client.db.insert(cli_sessions_v2).values({
    session_id: `ses_${randomUUID().replace(/-/g, '').slice(0, 26)}`,
    kilo_user_id: callerId,
    cloud_agent_session_id: child,
    cloud_agent_session_scope_id: null,
    parent_session_id: personalKiloSessionId,
  });
  await expect(queryPersonalRuntimeControlTarget(client.db, callerId, child)).resolves.toBeNull();
});

it('refuses a standalone Cloud ID with scope bound to a different Cloud ID', async () => {
  const nonRoot = `workspace_${randomUUID()}`;
  await client.db.insert(cli_sessions_v2).values({
    session_id: `ses_${randomUUID().replace(/-/g, '').slice(0, 26)}`,
    kilo_user_id: callerId,
    cloud_agent_session_id: nonRoot,
    cloud_agent_session_scope_id: personalCloudAgentSessionId,
  });
  await expect(queryPersonalRuntimeControlTarget(client.db, callerId, nonRoot)).resolves.toBeNull();
});

describe('settled answer payer on the tRPC answer mutation', () => {
  it('charges the organization that owns the session when the tRPC answer admits a settled turn', async () => {
    const result = await answerCaller().answerQuestion({
      sessionId: organizationCloudAgentSessionId,
      questionId: 'q_1',
      answers: [['Blue']],
    });

    expect(result).toEqual({ success: true });
    const balances = balanceRequests();
    expect(balances).toHaveLength(1);
    expect(new URL(balances[0]?.url ?? '').pathname).toBe('/api/profile/balance');
    expect(balances[0]?.headers['x-kilocode-organizationid']).toBe(organizationId);
    expect(catalogueRequests()).toHaveLength(1);
    expect(
      answerStub(organizationCloudAgentSessionId).admitAnswerContinuation
    ).toHaveBeenCalledOnce();
  });

  it('charges the personal account when the session has no organization on the tRPC answer route', async () => {
    const result = await answerCaller().answerQuestion({
      sessionId: personalCloudAgentSessionId,
      questionId: 'q_1',
      answers: [['Blue']],
    });

    expect(result).toEqual({ success: true });
    const balances = balanceRequests();
    expect(balances).toHaveLength(1);
    expect(balances[0]?.headers['x-kilocode-organizationid']).toBeUndefined();
    expect(answerStub(personalCloudAgentSessionId).admitAnswerContinuation).toHaveBeenCalledOnce();
  });

  it('refuses a depleted organization payer on the tRPC answer route and keeps the interaction answerable', async () => {
    fixture.balanceAnswer = { balance: 0, isDepleted: true };

    await expect(
      answerCaller().answerQuestion({
        sessionId: organizationCloudAgentSessionId,
        questionId: 'q_1',
        answers: [['Blue']],
      })
    ).rejects.toMatchObject({ code: 'PAYMENT_REQUIRED' });

    const balances = balanceRequests();
    expect(balances).toHaveLength(1);
    expect(balances[0]?.headers['x-kilocode-organizationid']).toBe(organizationId);
    expect(catalogueRequests()).toHaveLength(0);
    expect(
      answerStub(organizationCloudAgentSessionId).admitAnswerContinuation
    ).not.toHaveBeenCalled();
  });
});

describe('settled answer payer on the facade answer route', () => {
  it('charges the organization that owns the session on the facade answer route', async () => {
    const response = await postAnswer({
      kiloSessionId: organizationKiloSessionId,
      reply: { answers: [['Blue']] },
    });

    expect(response.status).toBe(200);
    const balances = balanceRequests();
    expect(balances).toHaveLength(1);
    expect(new URL(balances[0]?.url ?? '').pathname).toBe('/api/profile/balance');
    expect(balances[0]?.headers['x-kilocode-organizationid']).toBe(organizationId);
    expect(
      answerStub(organizationCloudAgentSessionId).admitAnswerContinuation
    ).toHaveBeenCalledOnce();
  });
});
