import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError } from '@kilocode/secrets-client';
import type { Env } from '../types.js';
import type { HonoContext } from '../hono-context.js';
import {
  RUNTIME_ARTIFACT_READ_FAILED_LOG_TAG,
  registerRuntimeArtifactRoutes,
} from './runtime-artifact-routes.js';
import { mintRuntimeArtifactGrant } from './runtime-artifact-grant.js';
import { runtimeArtifactObjectKey } from './runtime-artifact-keys.js';

const hashes: [string, string] = ['a'.repeat(64), 'b'.repeat(64)];
const secret = 'test-signing-secret';
const expiresAt = Date.now() + 60_000;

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
  return records.filter(record => record.logTag === RUNTIME_ARTIFACT_READ_FAILED_LOG_TAG);
}

function request(path: string, token: string, env: Env): Promise<Response> {
  const app = new Hono<HonoContext>();
  registerRuntimeArtifactRoutes(app);
  return Promise.resolve(
    app.request(
      `/sandbox-artifacts/v1/objects/${path}`,
      { headers: { Authorization: `Bearer ${token}` } },
      env
    )
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('runtime artifact route logging', () => {
  it('logs a typed signing-secret read failure when returning 503', async () => {
    const records = captureLogs();
    const rawCause = 'raw-secret-store-cause-value';
    const env = {
      NEXTAUTH_SECRET: {
        async get() {
          throw new SecretUnavailableError('unavailable', {
            secretName: 'NEXTAUTH_SECRET',
            cause: new Error(rawCause),
          });
        },
      },
    } as unknown as Env;
    const token = mintRuntimeArtifactGrant(hashes, secret, expiresAt);

    const response = await request(hashes[0], token, env);

    expect(response.status).toBe(503);
    expect(await response.text()).toBe('Authentication unavailable');
    const failures = failureRecords(records);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      stage: 'secret_read',
      secretReason: 'unavailable',
      retryable: true,
    });
    const serialized = JSON.stringify(failures[0]);
    expect(serialized).not.toContain(rawCause);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain('Authorization');
  });

  it('logs a bounded R2 read failure when returning 503 without exposing request data', async () => {
    const records = captureLogs();
    const objectKey = runtimeArtifactObjectKey(hashes[0]);
    const rawMessage = `get ${objectKey}: failed using ${secret} (10001)`;
    const env = {
      NEXTAUTH_SECRET: secret,
      RUNTIME_RELEASE_BUCKET: {
        async get() {
          throw new Error(rawMessage);
        },
      },
    } as unknown as Env;
    const token = mintRuntimeArtifactGrant(hashes, secret, expiresAt);
    const authorization = `Bearer ${token}`;

    const response = await request(hashes[0], token, env);

    expect(response.status).toBe(503);
    expect(await response.text()).toBe('Artifact storage unavailable');
    const failures = failureRecords(records);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      stage: 'object_read',
      reason: 'r2_10001',
      errorCode: 10001,
    });
    const serialized = JSON.stringify(failures[0]);
    expect(serialized).not.toContain(rawMessage);
    expect(serialized).not.toContain(objectKey);
    expect(serialized).not.toContain(hashes[0]);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain(authorization);
  });

  it('does not emit a failure log for a successful artifact read', async () => {
    const records = captureLogs();
    const env = {
      NEXTAUTH_SECRET: secret,
      RUNTIME_RELEASE_BUCKET: {
        async get() {
          return { body: 'payload', size: 7 };
        },
      },
    } as unknown as Env;
    const token = mintRuntimeArtifactGrant(hashes, secret, expiresAt);

    const response = await request(hashes[0], token, env);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('payload');
    expect(failureRecords(records)).toHaveLength(0);
  });
});
