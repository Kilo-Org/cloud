import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  connectFailureCode,
  connectRetryDecision,
  isConnectPhaseFailure,
  localWorkerConnectFault,
  logWorkerConnectRetry,
  WORKER_CONNECT_RETRY_MIN_REMAINING_MS,
} from './worker-connect-retry';

const CONNECT_TIMEOUT = Object.assign(new TypeError('fetch failed'), {
  cause: Object.assign(new Error('Connect Timeout Error'), {
    code: 'UND_ERR_CONNECT_TIMEOUT',
  }),
});

function withCode(code: string, message = 'transport error') {
  return Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error(message), { code }),
  });
}

describe('isConnectPhaseFailure', () => {
  it.each(['UND_ERR_CONNECT_TIMEOUT', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'])(
    'accepts %s: the request bytes never left',
    code => {
      expect(isConnectPhaseFailure(withCode(code))).toBe(true);
    }
  );

  it.each(['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'ECONNRESET'])(
    'refuses %s: the request may have been delivered',
    code => {
      expect(isConnectPhaseFailure(withCode(code))).toBe(false);
    }
  );

  it('accepts an aggregate in which every attempted address failed before delivery', () => {
    const error = Object.assign(new TypeError('fetch failed'), {
      cause: new AggregateError([
        Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
        Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      ]),
    });
    expect(isConnectPhaseFailure(error)).toBe(true);
  });

  it('refuses an aggregate in which one address may have received the request', () => {
    const error = Object.assign(new TypeError('fetch failed'), {
      cause: new AggregateError([
        Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
        Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
      ]),
    });
    expect(isConnectPhaseFailure(error)).toBe(false);
  });

  it('refuses an error with no transport code', () => {
    expect(isConnectPhaseFailure(new TypeError('fetch failed'))).toBe(false);
    expect(isConnectPhaseFailure(new DOMException('AbortError', 'AbortError'))).toBe(false);
    expect(isConnectPhaseFailure(undefined)).toBe(false);
  });

  it('reports the observed code for the retry log', () => {
    expect(connectFailureCode(CONNECT_TIMEOUT)).toBe('UND_ERR_CONNECT_TIMEOUT');
    expect(connectFailureCode(withCode('ECONNREFUSED'))).toBe('ECONNREFUSED');
    expect(connectFailureCode(new TypeError('fetch failed'))).toBeUndefined();
  });
});

describe('connectRetryDecision', () => {
  it('retries a connect failure while the deadline still has room', () => {
    expect(
      connectRetryDecision({
        error: CONNECT_TIMEOUT,
        deadlineAt: 10_000,
        now: 1_000,
      })
    ).toBe('retry');
  });

  it('does not retry an ambiguous failure', () => {
    expect(connectRetryDecision({ error: withCode('UND_ERR_SOCKET') })).toBe('not_connect_phase');
    expect(connectRetryDecision({ error: new Error('redirect refused') })).toBe(
      'not_connect_phase'
    );
  });

  it('does not retry after the caller cancelled', () => {
    const caller = new AbortController();
    caller.abort();
    expect(connectRetryDecision({ error: CONNECT_TIMEOUT, signal: caller.signal })).toBe(
      'cancelled'
    );
  });

  it('does not retry when too little of the deadline remains', () => {
    expect(
      connectRetryDecision({
        error: CONNECT_TIMEOUT,
        deadlineAt: 1_000,
        now: 1_000 - (WORKER_CONNECT_RETRY_MIN_REMAINING_MS - 1),
      })
    ).toBe('deadline');
  });
});

describe('logWorkerConnectRetry', () => {
  let log: jest.SpiedFunction<typeof console.log>;

  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    log.mockRestore();
  });

  it('writes one line with the destination, procedure, attempts and outcome', () => {
    logWorkerConnectRetry({
      destination: 'session-ingest',
      procedure: 'active_sessions_list',
      attempts: 2,
      outcome: 'recovered',
    });

    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({
      type: 'worker_connect_retry',
      destination: 'session-ingest',
      procedure: 'active_sessions_list',
      attempts: 2,
      outcome: 'recovered',
    });
  });

  it('carries a skip reason but never request data', () => {
    logWorkerConnectRetry({
      destination: 'cloud-agent-next',
      procedure: 'getWakeup',
      attempts: 1,
      outcome: 'skipped',
      skippedReason: 'deadline',
      failureCode: 'UND_ERR_CONNECT_TIMEOUT',
    });

    const line = String(log.mock.calls[0]?.[0]);
    expect(JSON.parse(line)).toEqual({
      type: 'worker_connect_retry',
      destination: 'cloud-agent-next',
      procedure: 'getWakeup',
      attempts: 1,
      outcome: 'skipped',
      skippedReason: 'deadline',
      failureCode: 'UND_ERR_CONNECT_TIMEOUT',
    });
    expect(line).not.toContain('/trpc/');
    expect(line).not.toContain('?');
  });
});

describe('localWorkerConnectFault', () => {
  const original = { ...process.env };

  beforeEach(() => {
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_TARGET_ENV;
    delete process.env.WORKER_CONNECT_RETRY_FAULT;
    Object.assign(process.env, { NODE_ENV: 'test' });
  });

  afterEach(() => {
    process.env = { ...original };
  });

  it('is off unless the local fault switch is set', () => {
    expect(localWorkerConnectFault()).toBeUndefined();
  });

  it('produces a connect timeout the retry policy accepts, locally', () => {
    process.env.WORKER_CONNECT_RETRY_FAULT = 'first-attempt';
    const fault = localWorkerConnectFault();
    expect(fault).toBeInstanceOf(TypeError);
    expect(isConnectPhaseFailure(fault)).toBe(true);
    expect(connectFailureCode(fault)).toBe('UND_ERR_CONNECT_TIMEOUT');
  });

  it.each(['VERCEL', 'VERCEL_ENV', 'VERCEL_TARGET_ENV'])('is inert when %s is set', variable => {
    process.env.WORKER_CONNECT_RETRY_FAULT = 'first-attempt';
    process.env[variable] = '1';
    expect(localWorkerConnectFault()).toBeUndefined();
  });

  it('is inert in a production build', () => {
    process.env.WORKER_CONNECT_RETRY_FAULT = 'first-attempt';
    Object.assign(process.env, { NODE_ENV: 'production' });
    expect(localWorkerConnectFault()).toBeUndefined();
  });
});
