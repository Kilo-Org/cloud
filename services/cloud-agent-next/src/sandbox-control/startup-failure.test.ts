import { SecretUnavailableError } from '@kilocode/secrets-client';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../types.js';
import type { HonoContext } from '../hono-context.js';
import { SANDBOX_CONTROL_SECRET_READ_FAILED_LOG_TAG } from './socket-admission.js';
import { registerStartupFailureRoute } from './startup-failure.js';

const token = 'synthetic-startup-token';
const rawCause = 'raw-secret-store-cause-value';
const rawSecret = 'synthetic-raw-secret-value';

function captureLogs(): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [];
  const capture = (...args: unknown[]) => {
    for (const arg of args) {
      if (arg && typeof arg === 'object') {
        records.push(arg as Record<string, unknown>);
        continue;
      }
      if (typeof arg !== 'string') continue;
      try {
        const parsed = JSON.parse(arg);
        if (parsed && typeof parsed === 'object') records.push(parsed as Record<string, unknown>);
      } catch {
        // Ignore non-JSON console output from unrelated code.
      }
    }
  };
  vi.spyOn(console, 'log').mockImplementation(capture);
  vi.spyOn(console, 'warn').mockImplementation(capture);
  vi.spyOn(console, 'error').mockImplementation(capture);
  return records;
}

function failureRecords(records: Record<string, unknown>[]): Record<string, unknown>[] {
  return records.filter(record => record.logTag === SANDBOX_CONTROL_SECRET_READ_FAILED_LOG_TAG);
}

function setup(error: unknown) {
  const getByName = vi.fn(() => ({ reportStartupFailure: vi.fn() }));
  const app = new Hono<HonoContext>();
  registerStartupFailureRoute(app);
  const env = {
    ENVIRONMENT: 'development',
    SECRETS_SOURCE: 'secrets-store',
    NEXTAUTH_SECRET: {
      async get() {
        throw error;
      },
    },
    SANDBOX_CONTROL: { getByName },
  } as unknown as Env;
  const send = (headers: Record<string, string> = { Authorization: `Bearer ${token}` }) =>
    app.request(
      'http://worker.test/sandbox-control/sbx_test/startup-failure',
      { method: 'POST', headers },
      env
    );
  return { app, env, getByName, send };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('startup failure route secret read failures', () => {
  it('logs one bounded typed failure and returns 503 without resolving a stub', async () => {
    const records = captureLogs();
    const { getByName, send } = setup(
      new SecretUnavailableError('denied', {
        secretName: 'NEXTAUTH_SECRET',
        cause: new Error(rawCause),
      })
    );

    const response = await send();

    expect(response.status).toBe(503);
    expect(await response.text()).toBe('Authentication unavailable');
    expect(getByName).not.toHaveBeenCalled();
    const failures = failureRecords(records);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      scope: 'startup_failure',
      stage: 'secret_read',
      secretReason: 'denied',
      retryable: false,
    });
    const serialized = JSON.stringify(failures[0]);
    expect(serialized).not.toContain(rawCause);
    expect(serialized).not.toContain(rawSecret);
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain('[redacted]');
  });

  it('logs one bounded unclassified failure and preserves unauthorized handling', async () => {
    const records = captureLogs();
    const { getByName, send } = setup(new Error(`secret read failed: ${rawSecret}`));

    const response = await send();

    expect(response.status).toBe(503);
    expect(await response.text()).toBe('Authentication unavailable');
    expect(getByName).not.toHaveBeenCalled();
    const failures = failureRecords(records);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      scope: 'startup_failure',
      stage: 'secret_read',
      secretReason: 'unclassified',
      retryable: false,
    });
    const serialized = JSON.stringify(failures[0]);
    expect(serialized).not.toContain(rawCause);
    expect(serialized).not.toContain(rawSecret);
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain('[redacted]');

    const unauthorizedRecords = captureLogs();
    const unauthorized = await send({});
    expect(unauthorized.status).toBe(401);
    expect(getByName).not.toHaveBeenCalled();
    expect(failureRecords(unauthorizedRecords)).toEqual([]);
  });
});
