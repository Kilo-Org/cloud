import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DurableAdmissionAck } from '../../src/execution/types.js';
import type { KiloFacadeRequestDeps } from '../../src/kilo-facade/user-kilo-facade.js';
import { publicCloudAgentDirectory } from '../../src/kilo-facade/public-sdk-projection.js';
import type { Env } from '../../src/types.js';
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
  callerPrefix: 'oauth/payer-scope-',
  userName: 'Payer scope fixture',
  organizationName: 'Payer scope fixture organization',
});
// This suite drives the request path after authentication, so any signed token
// stands in for the caller's bearer.
const {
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
} = fixture;

const QUEUED_ADMISSION: DurableAdmissionAck = {
  success: true,
  outcome: 'queued',
  compatibilityDelivery: 'queued',
  messageId: 'msg_018f1e2d3c4bPayerScopeAbCdEf',
};

const stubs = new Map(
  [
    [organizationCloudAgentSessionId, organizationId],
    [personalCloudAgentSessionId, null],
  ].map(([sessionId, sessionOrganizationId]) => [
    sessionId as string,
    {
      getMetadata: async () => sessionMetadata(sessionId as string, sessionOrganizationId),
    },
  ])
);

function envStub() {
  return fixture.envStub(sessionId => stubs.get(sessionId));
}

function postMutation(params: {
  kiloSessionId: string;
  path: 'prompt_async' | 'command';
  body: unknown;
  admitPrompt: KiloFacadeRequestDeps['admitPrompt'];
}) {
  return handleKiloFacadeRequest({
    request: new Request(`http://worker.test/kilo/session/${params.kiloSessionId}/${params.path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params.body),
    }),
    env: envStub(),
    userId: callerId,
    authToken,
    // Only admission and root resolution are stubbed: the payer resolution
    // (session access read, balance call) runs for real.
    deps: { resolveRootSessionForKiloSession: resolveRoot, admitPrompt: params.admitPrompt },
  });
}

beforeAll(async () => {
  await fixture.installFetchAndSeed();
});

afterEach(() => {
  fixture.resetRecording();
});

afterAll(async () => {
  await fixture.teardown();
});

/**
 * A settled answer becomes a new turn, so the same payer preflight runs before
 * the Session DO admits it. The stub answers the way the DO does: a settled
 * reply returns the continuation intent, and the admit call writes it.
 */
function postAnswer(params: {
  reply: unknown;
  answer: () => Promise<unknown>;
  admitAnswerContinuation: () => Promise<'sent' | 'not_connected' | 'queue-full'>;
}) {
  const stub = {
    getMetadata: async () => sessionMetadata(personalCloudAgentSessionId, null),
    answer: vi.fn(params.answer),
    admitAnswerContinuation: vi.fn(params.admitAnswerContinuation),
  };
  const env = {
    ...envStub(),
    SANDBOX_SESSION: { idFromName: (name: string) => name, get: () => stub },
  } as unknown as Env;
  return {
    stub,
    response: handleKiloFacadeRequest({
      request: new Request(
        `http://worker.test/kilo/question/q_1/reply?directory=${encodeURIComponent(publicCloudAgentDirectory(personalKiloSessionId))}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params.reply),
        }
      ),
      env,
      userId: callerId,
      authToken,
      // Only root resolution is stubbed; the payer read and balance call are real.
      deps: { resolveRootSessionForKiloSession: resolveRoot },
    }),
  };
}

const CONTINUATION = {
  messageId: 'msg_018f1e2d3c4bAnswerGateAbCdEf',
  turn: { type: 'prompt' as const, prompt: 'Blue' },
  agent: { mode: 'code', model: 'kilo/anthropic/claude-sonnet-4' },
};

describe('facade answer admission against PostgreSQL', () => {
  it('reads the payer balance before it admits a settled answer', async () => {
    const { stub, response } = postAnswer({
      reply: { answers: [['Blue']] },
      answer: async () => ({ result: 'continuation', intent: CONTINUATION }),
      admitAnswerContinuation: async () => 'sent',
    });

    expect((await response).status).toBe(200);
    const [balance] = balanceRequests();
    expect(new URL(balance.url).pathname).toBe('/api/profile/balance');
    expect(balance.headers['x-kilocode-organizationid']).toBeUndefined();
    expect(stub.admitAnswerContinuation).toHaveBeenCalledOnce();
    expect(
      fixture.recorded.some(entry => new URL(entry.url).pathname.endsWith('/models/validate'))
    ).toBe(true);
  });

  it('refuses a depleted payer and never admits the answer', async () => {
    fixture.balanceAnswer = { balance: 0, isDepleted: true };
    const { stub, response } = postAnswer({
      reply: { answers: [['Blue']] },
      answer: async () => ({ result: 'continuation', intent: CONTINUATION }),
      admitAnswerContinuation: async () => 'sent',
    });

    expect((await response).status).toBe(402);
    expect(stub.admitAnswerContinuation).not.toHaveBeenCalled();
    expect(
      fixture.recorded.some(entry => new URL(entry.url).pathname.endsWith('/models/validate'))
    ).toBe(false);
  });

  it('answers a live question turn without reading the balance', async () => {
    const { stub, response } = postAnswer({
      reply: { answers: [['Blue']] },
      answer: async () => 'sent',
      admitAnswerContinuation: async () => 'sent',
    });

    expect((await response).status).toBe(200);
    expect(balanceRequests()).toEqual([]);
    expect(stub.admitAnswerContinuation).not.toHaveBeenCalled();
  });

  it('reports the retryable capacity refusal and reads no payer balance', async () => {
    fixture.balanceAnswer = { balance: 0, isDepleted: true };
    const { stub, response } = postAnswer({
      reply: { answers: [['Blue']] },
      answer: async () => ({ result: 'queue-full' }),
      admitAnswerContinuation: async () => 'sent',
    });

    expect((await response).status).toBe(429);
    expect(balanceRequests()).toEqual([]);
    expect(stub.admitAnswerContinuation).not.toHaveBeenCalled();
    expect(
      fixture.recorded.some(entry => new URL(entry.url).pathname.endsWith('/models/validate'))
    ).toBe(false);
  });

  it('reports the capacity refusal when the queue filled after the preflight', async () => {
    const { response } = postAnswer({
      reply: { answers: [['Blue']] },
      answer: async () => ({ result: 'continuation', intent: CONTINUATION }),
      admitAnswerContinuation: async () => 'queue-full',
    });

    expect((await response).status).toBe(429);
    expect(balanceRequests()).toHaveLength(1);
  });
});

describe('facade prompt payer scope against PostgreSQL', () => {
  it('charges the organization that owns the session and admits the prompt', async () => {
    const admitPrompt = vi.fn().mockResolvedValue(QUEUED_ADMISSION);

    const response = await postMutation({
      kiloSessionId: organizationKiloSessionId,
      path: 'prompt_async',
      body: { parts: [{ type: 'text', text: 'hello' }] },
      admitPrompt,
    });

    expect(response.status).toBe(204);
    const [balance] = balanceRequests();
    expect(balanceRequests()).toHaveLength(1);
    expect(new URL(balance.url).pathname).toBe('/api/profile/balance');
    expect(balance.headers['x-kilocode-organizationid']).toBe(organizationId);
    expect(balance.headers.authorization).toBe(`Bearer ${authToken}`);
    expect(admitPrompt).toHaveBeenCalledOnce();
    expect(admitPrompt.mock.calls[0]?.[0]).toMatchObject({
      userId: callerId,
      cloudAgentSessionId: organizationCloudAgentSessionId,
    });
  });

  it('charges the personal account when the session has no organization', async () => {
    const admitPrompt = vi.fn().mockResolvedValue(QUEUED_ADMISSION);

    const response = await postMutation({
      kiloSessionId: personalKiloSessionId,
      path: 'prompt_async',
      body: { parts: [{ type: 'text', text: 'hello' }] },
      admitPrompt,
    });

    expect(response.status).toBe(204);
    const [balance] = balanceRequests();
    expect(balanceRequests()).toHaveLength(1);
    expect(balance.headers['x-kilocode-organizationid']).toBeUndefined();
    expect(admitPrompt).toHaveBeenCalledOnce();
    expect(admitPrompt.mock.calls[0]?.[0]).toMatchObject({
      cloudAgentSessionId: personalCloudAgentSessionId,
    });
  });

  it('refuses a depleted organization payer without admitting the prompt', async () => {
    fixture.balanceAnswer = { balance: 0, isDepleted: true };
    const admitPrompt = vi.fn().mockResolvedValue(QUEUED_ADMISSION);

    const response = await postMutation({
      kiloSessionId: organizationKiloSessionId,
      path: 'prompt_async',
      body: { parts: [{ type: 'text', text: 'hello' }] },
      admitPrompt,
    });

    expect(response.status).toBe(402);
    await expect(response.json()).resolves.toMatchObject({
      error: 'KILO_BALANCE_VALIDATION_FAILED',
      message: 'Insufficient credits: $1 minimum required',
    });
    const [balance] = balanceRequests();
    expect(balance.headers['x-kilocode-organizationid']).toBe(organizationId);
    expect(admitPrompt).not.toHaveBeenCalled();
  });

  it('charges the organization that owns the session before admitting a command', async () => {
    const admitPrompt = vi.fn().mockResolvedValue(QUEUED_ADMISSION);

    const response = await postMutation({
      kiloSessionId: organizationKiloSessionId,
      path: 'command',
      body: { command: 'compact' },
      admitPrompt,
    });

    expect(response.status).toBe(204);
    const [balance] = balanceRequests();
    expect(balanceRequests()).toHaveLength(1);
    expect(balance.headers['x-kilocode-organizationid']).toBe(organizationId);
    expect(admitPrompt).toHaveBeenCalledOnce();
    expect(admitPrompt.mock.calls[0]?.[0]).toMatchObject({
      cloudAgentSessionId: organizationCloudAgentSessionId,
    });
  });
});
