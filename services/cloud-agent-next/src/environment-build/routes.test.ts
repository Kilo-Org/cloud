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
const url = `http://worker.test/environment-build/${claims.environmentId}/${claims.buildId}/events`;
const headers = { authorization: `Bearer ${mintRunnerCredential(claims, secret)}` };

function setup(overrides: Record<string, unknown> = {}) {
  const runnerEvents = vi.fn().mockResolvedValue({ action: 'continue' });
  const app = new Hono<HonoContext>();
  registerEnvironmentBuildRoutes(app);
  const env = {
    NEXTAUTH_SECRET: secret,
    ENVIRONMENT_BUILD: { getByName: () => ({ runnerEvents }) },
    ...overrides,
  };
  return { runnerEvents, app, send: (init: RequestInit) => app.request(url, init, env) };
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
