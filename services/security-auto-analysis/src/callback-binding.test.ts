import { getWorkerDb } from '@kilocode/db/client';
import { deriveCallbackToken } from '@kilocode/worker-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashToken } from './callback-attempt.js';
import {
  SECURITY_ANALYSIS_ATTEMPT_PROOF_HEADER,
  SECURITY_ANALYSIS_ATTEMPT_PROOF_SCOPE,
  SECURITY_ANALYSIS_CALLBACK_SCOPE,
  SECURITY_ANALYSIS_CALLBACK_WEB_PATH_PREFIX,
  SECURITY_CALLBACK_ATTEMPT_QUERY_PARAM,
  SECURITY_CALLBACK_BINDING_PATH,
  SECURITY_CALLBACK_SCOPES,
  SECURITY_CALLBACK_TOKEN_HEADER,
  SECURITY_CALLBACK_WORKER_PATH_PREFIX,
  SECURITY_REMEDIATION_CALLBACK_SCOPE,
  securityCallbackAttemptQuery,
  securityCallbackResourceParts,
  securityCallbackWorkerPath,
} from '@kilocode/worker-utils/security-callback-binding';
import worker from './index.js';
import { securityBindingTarget } from './callback-credential.js';
import { consumeAnalysisCallbackBatch } from './callbacks.js';
import { consumeRemediationCallbackBatch } from './remediation.js';
import { logger } from './logger.js';

vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn() }));

const ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PROOF = '0b7e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d';
const OTHER_PROOF = '1b7e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d';
const CALLER = { caller: 'cloud-agent-next' };
const ORIGIN = 'http://127.0.0.1:8082';
const CALLBACK_SECRET = 'fixture-callback-secret';

const payload = {
  sessionId: 'session-1',
  cloudAgentSessionId: 'cloud-agent-1',
  executionId: 'execution-1',
  status: 'completed',
};

function bindingRequest(body: unknown): Request {
  return new Request(`https://security-auto-analysis${SECURITY_CALLBACK_BINDING_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-kilo-caller': 'cloud-agent-next' },
    body: JSON.stringify(body),
  });
}

function setup(environment = 'production') {
  const sendBatch = vi.fn(async (_messages: Array<{ body: unknown }>) => undefined);
  const limit = vi.fn<() => Promise<unknown[]>>();
  const query = { from: () => query, innerJoin: () => query, where: () => query, limit };
  vi.mocked(getWorkerDb).mockReturnValue({ select: () => query } as never);
  const env = {
    ENVIRONMENT: environment,
    WORKER_ENV: 'development',
    CALLBACK_TOKEN_SECRET: { get: async () => CALLBACK_SECRET },
    HYPERDRIVE: { connectionString: 'postgres://unused' },
    CALLBACK_QUEUE: { sendBatch },
    REMEDIATION_CALLBACK_QUEUE: { sendBatch },
  } as unknown as CloudflareEnv;
  const send = async (props: unknown, request: Request) => {
    const ctx = { props, waitUntil: vi.fn(), passThroughOnException: vi.fn() };
    return (await worker.fetch(request, env, props === undefined ? undefined : ctx)).status;
  };
  return { env, limit, send, sendBatch };
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.restoreAllMocks());

describe.each(['analysis', 'remediation'] as const)('%s binding callback', kind => {
  const target = { kind, resourceId: ID, attemptProof: PROOF };
  const running = async () =>
    kind === 'analysis'
      ? { queueStatus: 'running', findingStatus: 'running', claimToken: PROOF }
      : { status: 'running', tokenHash: await hashToken(PROOF) };

  it('enqueues a running attempt with its proof', async () => {
    const { env, limit, send, sendBatch } = setup();
    limit.mockResolvedValue([await running()]);
    const prepared = securityBindingTarget(env, kind, ID, PROOF);
    expect(prepared).toEqual({ url: 'security-callback:binding', securityCallback: target });
    await expect(send(CALLER, bindingRequest({ target, payload }))).resolves.toBe(202);
    expect(sendBatch).toHaveBeenCalledWith([
      {
        body: {
          [kind === 'analysis' ? 'findingId' : 'attemptId']: ID,
          payload,
          attemptToken: PROOF,
          requireRunning: true,
        },
        contentType: 'json',
      },
    ]);
  });

  it.each([undefined, {}, { caller: 'web' }, { ...CALLER, extra: true }])(
    'refuses malformed caller props before touching state: %j',
    async props => {
      const { send, sendBatch } = setup();
      const request = bindingRequest({ target, payload });
      const parseBody = vi.spyOn(request, 'json');
      await expect(send(props, request)).resolves.toBe(401);
      expect(parseBody).not.toHaveBeenCalled();
      expect(getWorkerDb).not.toHaveBeenCalled();
      expect(sendBatch).not.toHaveBeenCalled();
    }
  );

  it('keeps binding ingress off in development', async () => {
    await expect(
      setup('development').send(CALLER, bindingRequest({ target, payload }))
    ).resolves.toBe(404);
    expect(getWorkerDb).not.toHaveBeenCalled();
  });

  it.each(['', `manual-restart:${ID}`])(
    'refuses a missing or deterministic proof',
    async attemptProof => {
      const { send, sendBatch } = setup();
      await expect(
        send(CALLER, bindingRequest({ target: { ...target, attemptProof }, payload }))
      ).resolves.toBe(400);
      expect(getWorkerDb).not.toHaveBeenCalled();
      expect(sendBatch).not.toHaveBeenCalled();
    }
  );

  it('permanently refuses a wrong proof or a settled attempt', async () => {
    const { limit, send, sendBatch } = setup();
    limit.mockResolvedValueOnce([await running()]).mockResolvedValueOnce([]);
    await expect(
      send(CALLER, bindingRequest({ target: { ...target, attemptProof: OTHER_PROOF }, payload }))
    ).resolves.toBe(409);
    await expect(send(CALLER, bindingRequest({ target, payload }))).resolves.toBe(409);
    expect(sendBatch).not.toHaveBeenCalled();
  });

  it.each(['settled', 'read failure'])('rechecks at consume time: %s', async outcome => {
    const { env, limit, send, sendBatch } = setup();
    limit.mockResolvedValueOnce([await running()]);
    await expect(send(CALLER, bindingRequest({ target, payload }))).resolves.toBe(202);
    const [{ body }] = sendBatch.mock.calls[0]![0];
    if (outcome === 'settled') limit.mockResolvedValueOnce([]);
    else limit.mockRejectedValueOnce(new Error(`synthetic DB error ${PROOF}`));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const workerWarn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const workerError = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const message = { body, ack: vi.fn(), retry: vi.fn() };
    const batch = { messages: [message] } as unknown as MessageBatch<unknown>;
    const finalize = vi.fn();
    if (kind === 'analysis') await consumeAnalysisCallbackBatch(batch, env, finalize);
    else await consumeRemediationCallbackBatch(batch, env);
    expect(limit).toHaveBeenCalledTimes(2);
    expect(finalize).not.toHaveBeenCalled();
    expect(message.ack).toHaveBeenCalledTimes(outcome === 'settled' ? 1 : 0);
    expect(message.retry).toHaveBeenCalledTimes(outcome === 'read failure' ? 1 : 0);
    expect(
      JSON.stringify([
        warn.mock.calls,
        error.mock.calls,
        workerWarn.mock.calls,
        workerError.mock.calls,
      ])
    ).not.toContain(PROOF);
  });
});

describe.each(['analysis', 'remediation'] as const)('%s HTTP callback', kind => {
  function request(headers: Record<string, string>) {
    const url = new URL(`/internal/security-${kind}-callback/${ID}`, ORIGIN);
    url.searchParams.set('attempt', PROOF);
    return new Request(url, { method: 'POST', headers, body: JSON.stringify(payload) });
  }

  async function legacy() {
    return {
      'x-callback-token': await deriveCallbackToken({
        secret: CALLBACK_SECRET,
        scope: `security-${kind}-callback`,
        resourceParts: [ID, PROOF],
      }),
    };
  }

  it('accepts a legacy HMAC in development', async () => {
    const { send, sendBatch } = setup('development');
    await expect(send(undefined, request(await legacy()))).resolves.toBe(202);
    expect(getWorkerDb).not.toHaveBeenCalled();
    expect(sendBatch.mock.calls[0]?.[0][0]?.body).toEqual({
      [kind === 'analysis' ? 'findingId' : 'attemptId']: ID,
      payload,
      attemptToken: PROOF,
    });
  });

  it('refuses a service bearer on the HTTP route', async () => {
    const { send, sendBatch } = setup('development');
    await expect(send(undefined, request({ authorization: 'Bearer service-token' }))).resolves.toBe(
      401
    );
    expect(getWorkerDb).not.toHaveBeenCalled();
    expect(sendBatch).not.toHaveBeenCalled();
  });

  it('refuses HTTP callbacks without credentials in development', async () => {
    const { send, sendBatch } = setup('development');
    await expect(send(undefined, request({}))).resolves.toBe(401);
    expect(getWorkerDb).not.toHaveBeenCalled();
    expect(sendBatch).not.toHaveBeenCalled();
  });

  it('refuses valid legacy credentials in production', async () => {
    const { send, sendBatch } = setup();
    await expect(send(undefined, request(await legacy()))).resolves.toBe(401);
    expect(getWorkerDb).not.toHaveBeenCalled();
    expect(sendBatch).not.toHaveBeenCalled();
  });
});

it('asks the sender to retry a matching analysis claim whose start is not yet recorded', async () => {
  const { limit, send, sendBatch } = setup();
  limit.mockResolvedValue([
    { queueStatus: 'pending', findingStatus: 'pending', claimToken: PROOF },
  ]);
  await expect(
    send(
      CALLER,
      bindingRequest({ target: { kind: 'analysis', resourceId: ID, attemptProof: PROOF }, payload })
    )
  ).resolves.toBe(503);
  expect(sendBatch).not.toHaveBeenCalled();
});

describe('legacy callback wire contract', () => {
  it('pins the shared header, scopes, paths, attempt parameter and resource parts', () => {
    expect(SECURITY_CALLBACK_TOKEN_HEADER).toBe('X-Callback-Token');
    expect(SECURITY_CALLBACK_ATTEMPT_QUERY_PARAM).toBe('attempt');
    expect(SECURITY_ANALYSIS_CALLBACK_SCOPE).toBe('security-analysis-callback');
    expect(SECURITY_REMEDIATION_CALLBACK_SCOPE).toBe('security-remediation-callback');
    expect(SECURITY_CALLBACK_SCOPES).toEqual({
      analysis: 'security-analysis-callback',
      remediation: 'security-remediation-callback',
    });
    expect(SECURITY_ANALYSIS_ATTEMPT_PROOF_HEADER).toBe('X-Security-Analysis-Attempt-Proof');
    expect(SECURITY_ANALYSIS_ATTEMPT_PROOF_SCOPE).toBe('security-analysis-attempt-proof');
    expect(SECURITY_ANALYSIS_CALLBACK_WEB_PATH_PREFIX).toBe(
      '/api/internal/security-analysis-callback'
    );
    expect(SECURITY_CALLBACK_WORKER_PATH_PREFIX).toEqual({
      analysis: '/internal/security-analysis-callback',
      remediation: '/internal/security-remediation-callback',
    });
    expect(securityCallbackWorkerPath('analysis', ID)).toBe(
      `/internal/security-analysis-callback/${ID}`
    );
    expect(securityCallbackWorkerPath('remediation', 'attempt-1')).toBe(
      '/internal/security-remediation-callback/attempt-1'
    );
    expect(securityCallbackAttemptQuery('a b')).toBe('attempt=a%20b');
    expect(securityCallbackResourceParts(ID, PROOF)).toEqual([ID, PROOF]);
  });
});

describe('binding target construction', () => {
  const RESTART = `manual-restart:${PROOF}`;

  it.each([
    ['analysis', RESTART],
    ['analysis', `manual-restart:${PROOF}x`],
    ['analysis', 'manual-restart:not-a-command'],
    ['analysis', `Manual-restart:${PROOF}`],
    ['analysis', ''],
    ['remediation', RESTART],
  ] as const)('refuses a %s target with an unknown proof format %j', (kind, proof) => {
    expect(() => securityBindingTarget(setup().env, kind, ID, proof)).toThrow(
      'Security callback binding target is invalid'
    );
  });
});
