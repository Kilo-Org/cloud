import { once } from 'node:events';
import { createServer } from 'node:http';
import { getWorkerDb } from '@kilocode/db/client';
import {
  STS_SECURITY_AUTO_ANALYSIS_ANALYSIS_CALLBACK,
  STS_SECURITY_AUTO_ANALYSIS_REMEDIATION_CALLBACK,
} from '@kilocode/sts-contracts';
import { deriveCallbackToken } from '@kilocode/worker-utils';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashToken } from './callback-attempt.js';
import { SECURITY_CALLBACK_BINDING_PATH } from '@kilocode/worker-utils/security-callback-binding';
import worker from './index.js';
import { securityBindingTarget } from './callback-credential.js';
import { consumeAnalysisCallbackBatch } from './callbacks.js';
import { consumeRemediationCallbackBatch } from './remediation.js';
import { logger } from './logger.js';
import { serviceClaims, signToken, testSigner, type TestSigner } from './sts-token.test-fixture';

vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn() }));

const ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PROOF = '0b7e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d';
const OTHER_PROOF = '1b7e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d';
const CALLER = { caller: 'cloud-agent-next' };
const LEGACY_AND_BINDING = 'legacy-and-binding';
const ADDITIVE = 'legacy-binding-and-sts';
const ORIGIN = 'http://127.0.0.1:8082';
let issuer: string;
const CALLBACK_SECRET = 'fixture-callback-secret';
let signer: TestSigner;
const jwksServer = createServer((request, response) => {
  if (request.method !== 'GET' || request.url !== '/.well-known/jwks.json') {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(signer.jwks));
});

beforeAll(async () => {
  signer = await testSigner();
  const listening = once(jwksServer, 'listening');
  jwksServer.listen(0, '127.0.0.1');
  await listening;
  const address = jwksServer.address();
  if (!address || typeof address === 'string') throw new Error('Expected loopback JWKS address');
  issuer = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  if (!jwksServer.listening) return;
  const closed = once(jwksServer, 'close');
  jwksServer.close();
  await closed;
});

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

function setup(mode?: string, ingress = 'true') {
  const sendBatch = vi.fn(async (_messages: Array<{ body: unknown }>) => undefined);
  const limit = vi.fn<() => Promise<unknown[]>>();
  const query = { from: () => query, innerJoin: () => query, where: () => query, limit };
  vi.mocked(getWorkerDb).mockReturnValue({ select: () => query } as never);
  const env = {
    ENVIRONMENT: 'development',
    WORKER_ENV: 'development',
    STS_ENVIRONMENT: 'staging',
    STS_ISSUER: issuer,
    STS_RESOURCE_ORIGIN: ORIGIN,
    CALLBACK_TOKEN_SECRET: { get: async () => CALLBACK_SECRET },
    SECURITY_CALLBACK_CREDENTIAL_ACCEPT: mode,
    SECURITY_CALLBACK_TARGET_AUTH: 'binding',
    SECURITY_ANALYSIS_CALLBACK_ROUTING_MODE: 'worker',
    SECURITY_ANALYSIS_CALLBACK_WORKER_INGRESS_ENABLED: ingress,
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

  it.each([LEGACY_AND_BINDING, 'binding-only', ADDITIVE])(
    'enqueues a running attempt with the proof under %s',
    async mode => {
      const { env, limit, send, sendBatch } = setup(mode);
      limit.mockResolvedValue([await running()]);
      const prepared = securityBindingTarget(env, kind, ID, PROOF);
      expect(prepared?.url).toBe('security-callback:binding');
      expect(prepared?.url).not.toContain(PROOF);
      expect(prepared?.securityCallback).toEqual(target);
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
    }
  );

  it.each([undefined, {}, { caller: 'web' }, { ...CALLER, extra: true }])(
    'refuses malformed caller props before touching state: %j',
    async props => {
      const { send, sendBatch } = setup(LEGACY_AND_BINDING);
      const request = bindingRequest({ target, payload });
      const parseBody = vi.spyOn(request, 'json');
      await expect(send(props, request)).resolves.toBe(401);
      expect(parseBody).not.toHaveBeenCalled();
      expect(getWorkerDb).not.toHaveBeenCalled();
      expect(sendBatch).not.toHaveBeenCalled();
    }
  );

  it('refuses a binding caller in a misconfigured receiver before touching state', async () => {
    const { send, sendBatch } = setup('invalid');
    await expect(send(CALLER, bindingRequest({ target, payload }))).resolves.toBe(500);
    expect(getWorkerDb).not.toHaveBeenCalled();
    expect(sendBatch).not.toHaveBeenCalled();
  });

  it('is dormant by default and respects the ingress pause', async () => {
    await expect(setup().send(CALLER, bindingRequest({ target, payload }))).resolves.toBe(404);
    await expect(
      setup('binding-only', 'false').send(CALLER, bindingRequest({ target, payload }))
    ).resolves.toBe(503);
    expect(getWorkerDb).not.toHaveBeenCalled();
  });

  it.each(['', `manual-restart:${ID}`])(
    'refuses a missing or deterministic proof',
    async attemptProof => {
      const { send, sendBatch } = setup('binding-only');
      await expect(
        send(CALLER, bindingRequest({ target: { ...target, attemptProof }, payload }))
      ).resolves.toBe(400);
      expect(getWorkerDb).not.toHaveBeenCalled();
      expect(sendBatch).not.toHaveBeenCalled();
    }
  );

  it('permanently refuses a wrong proof or a settled attempt', async () => {
    const { limit, send, sendBatch } = setup('binding-only');
    limit.mockResolvedValueOnce([await running()]).mockResolvedValueOnce([]);
    await expect(
      send(CALLER, bindingRequest({ target: { ...target, attemptProof: OTHER_PROOF }, payload }))
    ).resolves.toBe(409);
    await expect(send(CALLER, bindingRequest({ target, payload }))).resolves.toBe(409);
    expect(sendBatch).not.toHaveBeenCalled();
  });

  it.each(['settled', 'read failure'])('rechecks at consume time: %s', async outcome => {
    const { env, limit, send, sendBatch } = setup('binding-only');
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
  const contract =
    kind === 'analysis'
      ? STS_SECURITY_AUTO_ANALYSIS_ANALYSIS_CALLBACK
      : STS_SECURITY_AUTO_ANALYSIS_REMEDIATION_CALLBACK;
  const running = async () =>
    kind === 'analysis'
      ? { queueStatus: 'running', findingStatus: 'running', claimToken: PROOF }
      : { status: 'running', tokenHash: await hashToken(PROOF) };

  function request(headers: Record<string, string>, proof = PROOF) {
    const url = new URL(`/internal/security-${kind}-callback/${ID}`, ORIGIN);
    url.searchParams.set('attempt', proof);
    return new Request(url, { method: 'POST', headers, body: JSON.stringify(payload) });
  }

  async function bearer(workload = 'cloud-agent-next', scope: string = contract.scope) {
    const token = await signToken(
      signer,
      serviceClaims({
        issuer,
        environment: 'staging',
        workload,
        audience: contract.audience,
        scope,
      })
    );
    return { authorization: `Bearer ${token}` };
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

  it('accepts a signed request for a running attempt and skips redelivery after settlement', async () => {
    const { env, send, sendBatch, limit } = setup(ADDITIVE);
    limit.mockResolvedValueOnce([await running()]).mockResolvedValue([]);
    const headers = await bearer();
    await expect(send(undefined, request(headers))).resolves.toBe(202);
    const [{ body }] = sendBatch.mock.calls[0]![0];
    expect(body).toEqual({
      [kind === 'analysis' ? 'findingId' : 'attemptId']: ID,
      payload,
      attemptToken: PROOF,
      requireRunning: true,
    });

    const message = { body, ack: vi.fn(), retry: vi.fn() };
    const batch = { messages: [message] } as unknown as MessageBatch<unknown>;
    const finalize = vi.fn();
    if (kind === 'analysis') await consumeAnalysisCallbackBatch(batch, env, finalize);
    else await consumeRemediationCallbackBatch(batch, env);
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
    expect(finalize).not.toHaveBeenCalled();
    await expect(send(undefined, request(headers))).resolves.toBe(409);
    expect(sendBatch).toHaveBeenCalledOnce();
  });

  it.each([LEGACY_AND_BINDING, ADDITIVE])('accepts legacy HMAC under %s', async mode => {
    const { send, sendBatch } = setup(mode);
    await expect(send(undefined, request(await legacy()))).resolves.toBe(202);
    expect(getWorkerDb).not.toHaveBeenCalled();
    expect(sendBatch.mock.calls[0]?.[0][0]?.body).toEqual({
      [kind === 'analysis' ? 'findingId' : 'attemptId']: ID,
      payload,
      attemptToken: PROOF,
    });
  });

  it('refuses HTTP callbacks without credentials in dual mode', async () => {
    const { send, sendBatch } = setup(LEGACY_AND_BINDING);
    await expect(send(undefined, request({}))).resolves.toBe(401);
    expect(getWorkerDb).not.toHaveBeenCalled();
    expect(sendBatch).not.toHaveBeenCalled();
  });

  it('refuses valid legacy credentials in a misconfigured receiver', async () => {
    const { send, sendBatch } = setup('invalid');
    await expect(send(undefined, request(await legacy()))).resolves.toBe(500);
    expect(getWorkerDb).not.toHaveBeenCalled();
    expect(sendBatch).not.toHaveBeenCalled();
  });

  it('does not admit STS before activation or when ingress is paused', async () => {
    const headers = await bearer();
    await expect(setup().send(undefined, request(headers))).resolves.toBe(401);
    await expect(setup(LEGACY_AND_BINDING).send(undefined, request(headers))).resolves.toBe(401);
    await expect(setup(ADDITIVE, 'false').send(undefined, request(headers))).resolves.toBe(503);
    expect(getWorkerDb).not.toHaveBeenCalled();
  });

  it('rejects wrong caller and sibling scope before checking attempt state', async () => {
    const sibling =
      kind === 'analysis'
        ? STS_SECURITY_AUTO_ANALYSIS_REMEDIATION_CALLBACK
        : STS_SECURITY_AUTO_ANALYSIS_ANALYSIS_CALLBACK;
    const { send, sendBatch } = setup(ADDITIVE);
    await expect(send(undefined, request(await bearer('web')))).resolves.toBe(403);
    await expect(
      send(undefined, request(await bearer('cloud-agent-next', sibling.scope)))
    ).resolves.toBe(403);
    expect(getWorkerDb).not.toHaveBeenCalled();
    expect(sendBatch).not.toHaveBeenCalled();
  });

  it('rejects missing, invalid and mixed credentials without reading attempt state', async () => {
    const { send, sendBatch } = setup(ADDITIVE);
    const invalid = { authorization: 'Bearer invalid' };
    await expect(send(undefined, request({}))).resolves.toBe(401);
    await expect(send(undefined, request(invalid))).resolves.toBe(401);
    await expect(send(undefined, request({ ...invalid, ...(await legacy()) }))).resolves.toBe(400);
    expect(getWorkerDb).not.toHaveBeenCalled();
    expect(sendBatch).not.toHaveBeenCalled();
  });

  it('rejects wrong random or deterministic proof even with a valid STS credential', async () => {
    const { send, sendBatch, limit } = setup(ADDITIVE);
    limit.mockResolvedValue([await running()]);
    const headers = await bearer();
    await expect(send(undefined, request(headers, OTHER_PROOF))).resolves.toBe(409);
    await expect(send(undefined, request(headers, `manual-restart:${ID}`))).resolves.toBe(409);
    expect(limit).toHaveBeenCalledOnce();
    expect(sendBatch).not.toHaveBeenCalled();
  });
});

it('asks the sender to retry a matching analysis claim whose start is not yet recorded', async () => {
  const { limit, send, sendBatch } = setup('binding-only');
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

describe('binding target construction', () => {
  const RESTART = `manual-restart:${PROOF}`;

  it.each([undefined, '', 'legacy-only', 'legacy-and-binding'])(
    'keeps a deterministic restart on its legacy HMAC target with receiver mode %j',
    mode => {
      expect(securityBindingTarget(setup(mode).env, 'analysis', ID, RESTART)).toBeNull();
    }
  );

  it.each(['binding-only', 'disabled', 'invalid'])(
    'refuses a deterministic restart with incompatible receiver mode %j',
    mode => {
      expect(() => securityBindingTarget(setup(mode).env, 'analysis', ID, RESTART)).toThrow(
        'Security callback receiver does not accept legacy restart targets'
      );
    }
  );

  it.each([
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

  it('does not let a restart claim bypass a misconfigured writer', () => {
    const { env } = setup();
    expect(() =>
      securityBindingTarget(
        { ...env, SECURITY_ANALYSIS_CALLBACK_ROUTING_MODE: 'web' } as CloudflareEnv,
        'analysis',
        ID,
        RESTART
      )
    ).toThrow('Security callback target credential is misconfigured');
  });
});
