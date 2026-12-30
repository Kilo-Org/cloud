import { SecretUnavailableError } from '@kilocode/secrets-client';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import type { HonoContext } from '../hono-context.js';
import {
  ENVIRONMENT_BUILD_SECRET_READ_FAILED_LOG_TAG,
  registerEnvironmentBuildRoutes,
} from './routes.js';
import { mintRunnerCredential } from './runner-credential.js';

const secret = 'environment-build-route-test-secret';
const claims = {
  environmentId: '8f1f1c58-6c3f-4a1a-9e64-0d5f1f3c2b11',
  buildId: 'b0b4a9cf-7d8e-4a49-9d5e-6ef2b9b0f2aa',
  allocationId: '1f0c3f5e-6f43-4c38-8e2f-1d1d6f8f3c11',
  credential: 'a'.repeat(64),
};
const baseUrl = `http://worker.test/environment-build/${claims.environmentId}/${claims.buildId}`;
const headers = { authorization: `Bearer ${mintRunnerCredential(claims, secret)}` };
const traceparent = `00-${'4'.repeat(32)}-${'5'.repeat(16)}-01`;
const traceId = '4'.repeat(32);
const tracestate = 'congo=t61rcWkgMzE';

function setup(overrides: Record<string, unknown> = {}) {
  const runnerRetireScm = vi.fn().mockResolvedValue('ok');
  const runnerStartupFailure = vi.fn().mockResolvedValue('ok');
  const runnerInput = vi.fn().mockResolvedValue({
    environmentId: claims.environmentId,
    buildId: claims.buildId,
    allocationId: claims.allocationId,
    commands: [],
    env: {},
    secretKeys: [],
    deadlineAt: 1,
    git: { url: 'https://github.com/acme/widgets.git' },
    directory: '/workspace',
  });
  const runnerEvents = vi.fn().mockResolvedValue({ action: 'continue' });
  const runnerResult = vi.fn().mockResolvedValue('ok');
  const app = new Hono<HonoContext>();
  registerEnvironmentBuildRoutes(app);
  const env = {
    NEXTAUTH_SECRET: secret,
    ENVIRONMENT_BUILD: {
      getByName: () => ({
        runnerRetireScm,
        runnerStartupFailure,
        runnerInput,
        runnerEvents,
        runnerResult,
      }),
    },
    ...overrides,
  };
  return {
    runnerRetireScm,
    runnerStartupFailure,
    runnerInput,
    runnerEvents,
    runnerResult,
    app,
    send: (init: RequestInit, path = '/events') => app.request(`${baseUrl}${path}`, init, env),
  };
}

async function captureLogs<T>(run: () => Promise<T>): Promise<{
  result: T;
  records: Record<string, unknown>[];
}> {
  const records: Record<string, unknown>[] = [];
  const capture = (...args: unknown[]) => {
    const first = args[0];
    if (first && typeof first === 'object') {
      records.push(first as Record<string, unknown>);
      return;
    }
    if (typeof first !== 'string') return;
    try {
      const parsed = JSON.parse(first);
      if (parsed && typeof parsed === 'object') records.push(parsed as Record<string, unknown>);
    } catch {
      // Ignore unrelated non-JSON console output.
    }
  };
  const logSpy = vi.spyOn(console, 'log').mockImplementation(capture);
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(capture);
  try {
    return { result: await run(), records };
  } finally {
    logSpy.mockRestore();
    errorSpy.mockRestore();
  }
}

function secretFailures(records: Record<string, unknown>[]): Record<string, unknown>[] {
  return records.filter(record => record.logTag === ENVIRONMENT_BUILD_SECRET_READ_FAILED_LOG_TAG);
}

describe('runner trace context', () => {
  it('forwards the validated trace carrier to every runner callback', async () => {
    const { send, runnerRetireScm, runnerStartupFailure, runnerInput, runnerEvents, runnerResult } =
      setup();
    const tracedHeaders = { ...headers, traceparent, tracestate };
    const carrier = { traceparent, tracestate };

    const retireResponse = await send({ method: 'POST', headers: tracedHeaders }, '/retire-scm');
    expect(retireResponse.status).toBe(200);
    expect(runnerRetireScm).toHaveBeenCalledWith(claims, carrier);

    const startupResponse = await send(
      {
        method: 'POST',
        headers: tracedHeaders,
        body: JSON.stringify({
          allocationId: claims.allocationId,
          code: 'artifact_unavailable',
        }),
      },
      '/startup-failure'
    );
    expect(startupResponse.status).toBe(200);
    expect(runnerStartupFailure).toHaveBeenCalledWith(claims, 'artifact_unavailable', carrier);

    const inputResponse = await send({ method: 'GET', headers: tracedHeaders }, '/input');
    expect(inputResponse.status).toBe(200);
    expect(runnerInput).toHaveBeenCalledWith(claims, carrier);

    const eventsResponse = await send(
      {
        method: 'POST',
        headers: tracedHeaders,
        body: JSON.stringify({ sequence: 1, logs: [] }),
      },
      '/events'
    );
    expect(eventsResponse.status).toBe(200);
    expect(runnerEvents).toHaveBeenCalledWith(claims, { sequence: 1, logs: [] }, carrier);

    const resultResponse = await send(
      {
        method: 'POST',
        headers: tracedHeaders,
        body: JSON.stringify({ outcome: 'failed', step: 'clone', reason: 'clone_failed' }),
      },
      '/result'
    );
    expect(resultResponse.status).toBe(200);
    expect(runnerResult).toHaveBeenCalledWith(
      claims,
      { outcome: 'failed', step: 'clone', reason: 'clone_failed' },
      carrier
    );
  });

  it('drops a malformed traceparent and its tracestate before the RPC hop', async () => {
    const { runnerEvents, send } = setup();
    const response = await send({
      method: 'POST',
      headers: {
        ...headers,
        traceparent: `ff-${'4'.repeat(32)}-${'5'.repeat(16)}-01`,
        tracestate,
      },
      body: JSON.stringify({ sequence: 1, logs: [] }),
    });
    expect(response.status).toBe(200);
    expect(runnerEvents.mock.calls[0]).toHaveLength(2);
  });

  it('drops an oversized tracestate while preserving the valid traceparent', async () => {
    const { runnerEvents, send } = setup();
    const response = await send({
      method: 'POST',
      headers: { ...headers, traceparent, tracestate: 'a'.repeat(513) },
      body: JSON.stringify({ sequence: 1, logs: [] }),
    });
    expect(response.status).toBe(200);
    expect(runnerEvents).toHaveBeenCalledWith(claims, { sequence: 1, logs: [] }, { traceparent });
  });
});

describe('runner control bodies', () => {
  it('stops reading a streamed body at the cap', async () => {
    const { runnerEvents, send } = setup();
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    let sentBytes = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          // 8 MiB, thirty-two times the cap: a buffering reader would consume all of it.
          if (sentBytes >= 8 * 1024 * 1024) return controller.close();
          sentBytes += chunk.byteLength;
          controller.enqueue(chunk);
        },
      },
      { highWaterMark: 0 }
    );
    const response = await send({ method: 'POST', headers, body, duplex: 'half' } as RequestInit);
    expect(response.status).toBe(400);
    expect(sentBytes).toBeLessThanOrEqual(512 * 1024);
    expect(runnerEvents).not.toHaveBeenCalled();
  });

  it('delivers a body within the cap', async () => {
    const { runnerEvents, send } = setup();
    const response = await send({
      method: 'POST',
      headers,
      body: JSON.stringify({ sequence: 1, logs: ['ready'] }),
    });
    expect(response.status).toBe(200);
    expect(runnerEvents).toHaveBeenCalledWith(
      claims,
      expect.objectContaining({ sequence: 1, logs: ['ready'] })
    );
  });
});

describe('runner auth signing-secret diagnostics', () => {
  it('logs one structured error for a typed secret read failure', async () => {
    const env = {
      NEXTAUTH_SECRET: {
        get: async () => {
          throw new SecretUnavailableError('unavailable');
        },
      },
    };
    const { result, records } = await captureLogs(async () => {
      const { send } = setup(env);
      return send({ method: 'POST', headers, body: JSON.stringify({ sequence: 1, logs: [] }) });
    });
    expect(result.status).toBe(503);
    expect(await result.json()).toEqual({ error: 'temporarily unavailable' });
    expect(secretFailures(records)).toEqual([
      expect.objectContaining({
        logTag: ENVIRONMENT_BUILD_SECRET_READ_FAILED_LOG_TAG,
        stage: 'secret_read',
        environmentId: claims.environmentId,
        buildId: claims.buildId,
        secretReason: 'unavailable',
        retryable: true,
        errorClass: 'SecretUnavailableError',
      }),
    ]);
  });

  it('logs an unclassified secret read failure without raw causes or credentials', async () => {
    const rawError = 'secret-store-upstream-detail: synthetic failure';
    const env = {
      NEXTAUTH_SECRET: {
        get: async () => {
          throw new Error(rawError);
        },
      },
    };
    const { result, records } = await captureLogs(async () => {
      const { send } = setup(env);
      return send({ method: 'POST', headers, body: JSON.stringify({ sequence: 1, logs: [] }) });
    });
    expect(result.status).toBe(503);
    expect(secretFailures(records)).toEqual([
      expect.objectContaining({
        logTag: ENVIRONMENT_BUILD_SECRET_READ_FAILED_LOG_TAG,
        stage: 'secret_read',
        environmentId: claims.environmentId,
        buildId: claims.buildId,
        secretReason: 'unclassified',
        retryable: false,
        errorClass: 'Error',
      }),
    ]);
    const serialized = JSON.stringify(records);
    expect(serialized).not.toContain(rawError);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain(headers.authorization);
  });

  it('logs an empty signing secret distinctly without credentials', async () => {
    const { result, records } = await captureLogs(async () => {
      const { send } = setup({ NEXTAUTH_SECRET: '' });
      return send({ method: 'POST', headers, body: JSON.stringify({ sequence: 1, logs: [] }) });
    });
    expect(result.status).toBe(503);
    expect(secretFailures(records)).toEqual([
      expect.objectContaining({
        logTag: ENVIRONMENT_BUILD_SECRET_READ_FAILED_LOG_TAG,
        stage: 'secret_read',
        environmentId: claims.environmentId,
        buildId: claims.buildId,
        secretReason: 'empty',
        retryable: false,
        errorClass: 'EmptySecret',
      }),
    ]);
    const serialized = JSON.stringify(records);
    expect(serialized).not.toContain(headers.authorization);
    expect(serialized).not.toContain(secret);
  });

  it('correlates a secret read failure with the inbound trace id without logging headers', async () => {
    const env = {
      NEXTAUTH_SECRET: {
        get: async () => {
          throw new SecretUnavailableError('unavailable');
        },
      },
    };
    const { result, records } = await captureLogs(async () => {
      const { send } = setup(env);
      return send({
        method: 'POST',
        headers: { ...headers, traceparent, tracestate },
        body: JSON.stringify({ sequence: 1, logs: [] }),
      });
    });
    expect(result.status).toBe(503);
    expect(secretFailures(records)).toEqual([
      expect.objectContaining({
        logTag: ENVIRONMENT_BUILD_SECRET_READ_FAILED_LOG_TAG,
        environmentId: claims.environmentId,
        buildId: claims.buildId,
        traceId,
      }),
    ]);
    const serialized = JSON.stringify(records);
    expect(serialized).not.toContain(tracestate);
    expect(serialized).not.toContain(traceparent);
    expect(serialized).not.toContain(headers.authorization);
    expect(serialized).not.toContain(secret);
  });

  it('omits trace ids from secret read failures when traceparent is malformed', async () => {
    const env = {
      NEXTAUTH_SECRET: {
        get: async () => {
          throw new SecretUnavailableError('unavailable');
        },
      },
    };
    const { result, records } = await captureLogs(async () => {
      const { send } = setup(env);
      return send({
        method: 'POST',
        headers: {
          ...headers,
          traceparent: `ff-${'4'.repeat(32)}-${'5'.repeat(16)}-01`,
          tracestate,
        },
        body: JSON.stringify({ sequence: 1, logs: [] }),
      });
    });
    expect(result.status).toBe(503);
    expect(secretFailures(records)).toHaveLength(1);
    expect(secretFailures(records)[0]).not.toHaveProperty('traceId');
  });

  it('does not emit a failure log for successful authentication', async () => {
    const { result, records } = await captureLogs(async () => {
      const { send } = setup();
      return send({
        method: 'POST',
        headers,
        body: JSON.stringify({ sequence: 1, logs: ['ready'] }),
      });
    });
    expect(result.status).toBe(200);
    expect(secretFailures(records)).toEqual([]);
  });
});
