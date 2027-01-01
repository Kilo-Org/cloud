import { SecretUnavailableError } from '@kilocode/secrets-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../types.js';
import {
  admitSandboxTerminalUpgrade,
  admitSandboxWrapperUpgrade,
  SANDBOX_CONTROL_SECRET_READ_FAILED_LOG_TAG,
  verifyWrapperLaunch,
} from './socket-admission.js';

const token = 'synthetic-wrapper-launch-token';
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

function rejectingEnv(error: unknown): {
  env: Pick<Env, 'NEXTAUTH_SECRET' | 'SANDBOX_CONTROL'>;
  getByName: ReturnType<typeof vi.fn>;
} {
  const getByName = vi.fn(() => ({ fetch: vi.fn(), reportStartupFailure: vi.fn() }));
  const env = {
    ENVIRONMENT: 'development',
    SECRETS_SOURCE: 'secrets-store',
    NEXTAUTH_SECRET: {
      async get() {
        throw error;
      },
    },
    SANDBOX_CONTROL: { getByName },
  } as unknown as Pick<Env, 'NEXTAUTH_SECRET' | 'SANDBOX_CONTROL'>;
  return { env, getByName };
}

function wrapperRequest(): Request {
  return new Request('http://worker.test/sandbox-control/sbx_test/wrapper', {
    headers: { Upgrade: 'websocket', Authorization: `Bearer ${token}` },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('wrapper launch secret read failures', () => {
  it('logs one bounded typed failure and returns 503 without resolving a stub', async () => {
    const records = captureLogs();
    const { env, getByName } = rejectingEnv(
      new SecretUnavailableError('unavailable', {
        secretName: 'NEXTAUTH_SECRET',
        cause: new Error(rawCause),
      })
    );

    const response = await admitSandboxWrapperUpgrade(wrapperRequest(), env, 'sbx_test');

    expect(response.status).toBe(503);
    expect(await response.text()).toBe('Authentication unavailable');
    expect(getByName).not.toHaveBeenCalled();
    const failures = failureRecords(records);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      scope: 'wrapper_launch',
      stage: 'secret_read',
      secretReason: 'unavailable',
      retryable: true,
    });
    const serialized = JSON.stringify(failures[0]);
    expect(serialized).not.toContain(rawCause);
    expect(serialized).not.toContain(rawSecret);
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain('[redacted]');
  });

  it('logs one bounded unclassified failure for terminal admission', async () => {
    const records = captureLogs();
    const { env, getByName } = rejectingEnv(new Error(`secret read failed: ${rawSecret}`));

    const response = await admitSandboxTerminalUpgrade(
      wrapperRequest(),
      env,
      'sbx_test',
      '00000000-0000-4000-8000-000000000001'
    );

    expect(response.status).toBe(503);
    expect(await response.text()).toBe('Authentication unavailable');
    expect(getByName).not.toHaveBeenCalled();
    const failures = failureRecords(records);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      scope: 'wrapper_launch',
      stage: 'secret_read',
      secretReason: 'unclassified',
      retryable: false,
    });
    const serialized = JSON.stringify(failures[0]);
    expect(serialized).not.toContain(rawCause);
    expect(serialized).not.toContain(rawSecret);
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain('[redacted]');
  });

  it('returns a 503 refusal from verifyWrapperLaunch for a rejected secret read', async () => {
    const records = captureLogs();
    const { env, getByName } = rejectingEnv(
      new SecretUnavailableError('denied', { secretName: 'NEXTAUTH_SECRET' })
    );

    const verdict = await verifyWrapperLaunch(wrapperRequest(), env, 'sbx_test');

    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.refusal).toBeInstanceOf(Response);
      const response = verdict.refusal as Response;
      expect(response.status).toBe(503);
      expect(await response.text()).toBe('Authentication unavailable');
    }
    expect(getByName).not.toHaveBeenCalled();
    const failures = failureRecords(records);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      scope: 'wrapper_launch',
      stage: 'secret_read',
      secretReason: 'denied',
      retryable: false,
    });
  });
});
