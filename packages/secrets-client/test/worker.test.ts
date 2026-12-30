import {
  verifyBrokerCallerProof,
  type BundleRequest,
  type BundleResult,
} from '@kilocode/sts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isSecretUnavailableReason,
  legacyBindingNotConfiguredMessage,
  mapSecretReadFailure,
  readLegacyBinding,
  SECRET_UNAVAILABLE_REASONS,
  SECRET_UNAVAILABLE_RETRYABLE,
  WORKER_SECRETS_CONFIG_ERROR_CODES,
  WORKER_SECRETS_CONFIG_ERROR_MESSAGES,
  WorkerSecretsConfigError,
} from '../src';
import { FIRST_LOAD_DEADLINE_MS } from '../src/client';
import { SecretUnavailableError } from '../src/errors';
import {
  brokerProofFromEnv,
  createStsSourceReadMarker,
  createWorkerBrokerProof,
  createWorkerSecrets,
  parseWorkerEnvironment,
  requireWorkerEnvironment,
  secretsSource,
  WORKER_ENV_ERROR_MESSAGE,
  workerBrokerProofFromEnv,
  workerSecretsFor,
} from '../src/worker';

const BROKER_KEY = 'o11y-broker-key-that-is-long-enough-0123456789';
const PROOF = {
  brokerProof: { key: BROKER_KEY, caller: 'o11y', environment: 'production' },
} as const;

function okBundle(): BundleResult {
  return {
    status: 'ok',
    workload: 'o11y',
    environment: 'production',
    etag: ETAG,
    stale: false,
    fetchedAt: '2026-11-25T00:00:00.000Z',
    secrets: { [SECRET]: { value: 'binding-token', version: 7 } },
    missing: [],
  };
}

const ETAG = '"0123456789abcdef"';
const SECRET = 'O11Y_CF_AE_API_TOKEN';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('createWorkerSecrets', () => {
  it('reads the bundle through the service binding', async () => {
    const result: BundleResult = {
      status: 'ok',
      workload: 'o11y',
      environment: 'production',
      etag: ETAG,
      stale: false,
      fetchedAt: '2026-11-25T00:00:00.000Z',
      secrets: { [SECRET]: { value: 'binding-token', version: 7 } },
      missing: [],
    };
    const getBundle = vi.fn<(request: BundleRequest) => Promise<BundleResult>>(async () => result);
    const secrets = createWorkerSecrets({ getBundle }, PROOF);

    expect(await secrets.get(SECRET)).toBe('binding-token');
    expect(getBundle).toHaveBeenCalledTimes(1);
    expect(getBundle.mock.calls[0][0]).toEqual({});
  });

  it('disposes the RPC result once it has the bundle', async () => {
    const dispose = vi.fn();
    const getBundle = vi.fn<(request: BundleRequest) => Promise<BundleResult>>(async () => ({
      status: 'ok',
      workload: 'o11y',
      environment: 'production',
      etag: ETAG,
      stale: false,
      fetchedAt: '2026-11-25T00:00:00.000Z',
      secrets: { [SECRET]: { value: 'binding-token', version: 7 } },
      missing: [],
      [Symbol.dispose]: dispose,
    }));
    const secrets = createWorkerSecrets({ getBundle }, PROOF);

    expect(await secrets.get(SECRET)).toBe('binding-token');
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('rejects a binding result that does not match the contract', async () => {
    const getBundle = vi.fn<(request: BundleRequest) => Promise<BundleResult>>(
      async () => ({ status: 'ok' }) as BundleResult
    );
    const secrets = createWorkerSecrets({ getBundle }, PROOF);

    const read = secrets.get(SECRET).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(25_000);
    const error = await read;
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({ reason: 'unavailable', retryable: true });
  });

  it.each([null, undefined, 'garbage'])(
    'classifies a %s binding answer as malformed, never a raw TypeError',
    async answer => {
      const deadline = Date.now() + FIRST_LOAD_DEADLINE_MS;
      const getBundle = vi.fn<(request: BundleRequest) => Promise<BundleResult>>(async () => {
        vi.setSystemTime(deadline);
        return answer as unknown as BundleResult;
      });
      const secrets = createWorkerSecrets({ getBundle }, PROOF);

      const error = await secrets.get(SECRET).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(SecretUnavailableError);
      expect(error).toMatchObject({
        reason: 'unavailable',
        retryable: true,
        code: 'malformed_response',
      });
      expect((error as SecretUnavailableError).cause).toMatchObject({
        name: 'StsTransportError',
        code: 'malformed_response',
      });
    }
  );

  it('keeps one client per binding', () => {
    const result: BundleResult = {
      status: 'ok',
      workload: 'o11y',
      environment: 'production',
      etag: ETAG,
      stale: false,
      fetchedAt: '2026-11-25T00:00:00.000Z',
      secrets: { [SECRET]: { value: 'binding-token', version: 7 } },
      missing: [],
    };
    const getBundle = vi.fn<(request: BundleRequest) => Promise<BundleResult>>(async () => result);
    const binding = { getBundle };

    expect(workerSecretsFor(binding, PROOF)).toBe(workerSecretsFor(binding, PROOF));
    expect(workerSecretsFor({ getBundle }, PROOF)).not.toBe(workerSecretsFor(binding, PROOF));
  });

  it('refuses a missing binding as a deploy error', () => {
    expect(() => workerSecretsFor(undefined, PROOF)).toThrow(/STS service binding is missing/);
  });

  it('sends a caller proof the contracts verifier accepts', async () => {
    const calls: Array<[BundleRequest, string]> = [];
    const getBundle = vi.fn(async (request: BundleRequest, proof: string) => {
      calls.push([request, proof]);
      return okBundle();
    });
    const secrets = createWorkerSecrets(
      { getBundle },
      {
        brokerProof: brokerProofFromEnv(
          { STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY },
          'o11y',
          'production'
        ),
      }
    );

    expect(await secrets.get(SECRET)).toBe('binding-token');
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toEqual({});
    await expect(
      verifyBrokerCallerProof(BROKER_KEY, 'getBundle', 'production', 'o11y', calls[0][1])
    ).resolves.toBe(true);
  });

  it('throws at construction on a malformed broker key', () => {
    const getBundle = vi.fn(async () => okBundle());
    expect(() =>
      brokerProofFromEnv({ STS_BROKER_CALLER_HMAC_KEY: 'short' }, 'o11y', 'production')
    ).toThrow(/STS_BROKER_CALLER_HMAC_KEY is malformed/);
    expect(() =>
      createWorkerSecrets(
        { getBundle },
        { brokerProof: { key: 'short', caller: 'o11y', environment: 'production' } }
      )
    ).toThrow(/STS_BROKER_CALLER_HMAC_KEY is malformed/);
    expect(getBundle).not.toHaveBeenCalled();
  });

  it('refuses a second workerSecretsFor call with mismatched proof options', () => {
    const binding = { getBundle: vi.fn(async () => okBundle()) };
    const proof = { key: BROKER_KEY, caller: 'o11y', environment: 'production' } as const;
    const first = workerSecretsFor(binding, { brokerProof: proof });
    expect(workerSecretsFor(binding, { brokerProof: { ...proof } })).toBe(first);
    expect(() => workerSecretsFor(binding, { brokerProof: { ...proof, caller: 'uts' } })).toThrow(
      /mismatched broker proof options/
    );
  });
});

describe('parseWorkerEnvironment', () => {
  it('classifies only exact production and development values', () => {
    expect(parseWorkerEnvironment('production')).toBe('production');
    expect(parseWorkerEnvironment('development')).toBe('development');
    for (const value of [undefined, '', 'staging', 'sts', 'Production', 'development ']) {
      expect(parseWorkerEnvironment(value)).toBeUndefined();
    }
  });

  it('requireWorkerEnvironment refuses unsupported values with the fixed message', () => {
    expect(requireWorkerEnvironment('production')).toBe('production');
    expect(requireWorkerEnvironment('development')).toBe('development');
    for (const value of [undefined, '', 'staging', 'sts', 'Production']) {
      expect(() => requireWorkerEnvironment(value)).toThrow(WORKER_ENV_ERROR_MESSAGE);
    }
  });
});

describe('workerBrokerProofFromEnv', () => {
  it('selects development only for the development selector', () => {
    const env = { STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY };
    expect(workerBrokerProofFromEnv(env, 'o11y', 'development')).toEqual({
      key: BROKER_KEY,
      caller: 'o11y',
      environment: 'development',
    });
    for (const selector of ['production', 'staging', '', undefined]) {
      expect(workerBrokerProofFromEnv(env, 'o11y', selector)).toEqual({
        key: BROKER_KEY,
        caller: 'o11y',
        environment: 'production',
      });
    }
  });

  it('fails closed when the broker key is missing or malformed', () => {
    expect(() => workerBrokerProofFromEnv({}, 'o11y', 'development')).toThrow(
      /STS_BROKER_CALLER_HMAC_KEY is missing/
    );
    expect(() =>
      workerBrokerProofFromEnv({ STS_BROKER_CALLER_HMAC_KEY: 'short' }, 'o11y', 'production')
    ).toThrow(/STS_BROKER_CALLER_HMAC_KEY is malformed/);
  });
});

describe('createWorkerBrokerProof', () => {
  it('resolves a dynamic caller per environment and defaults to production', () => {
    type Env = { STS_BROKER_CALLER_HMAC_KEY?: string; WORKER_ENV?: string };
    const proof = createWorkerBrokerProof<Env>(
      env => (env.WORKER_ENV === 'development' ? 'svc-dev' : 'svc'),
      env => env.WORKER_ENV
    );
    const env = { STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY };
    expect(proof({ ...env, WORKER_ENV: 'development' })).toEqual({
      key: BROKER_KEY,
      caller: 'svc-dev',
      environment: 'development',
    });
    expect(proof({ ...env, WORKER_ENV: 'production' })).toEqual({
      key: BROKER_KEY,
      caller: 'svc',
      environment: 'production',
    });
    expect(createWorkerBrokerProof<Env>('svc')(env)).toEqual({
      key: BROKER_KEY,
      caller: 'svc',
      environment: 'production',
    });
  });
});

describe('secretsSource', () => {
  it('fails closed on a selector its development deployment does not name', () => {
    expect(secretsSource({ WORKER_ENV: 'development', SECRETS_SOURCE: 'legacy' })).toBeUndefined();
  });
});

describe('createStsSourceReadMarker', () => {
  it('logs once on the first non-empty value and never latches on an empty one', () => {
    const log = vi.fn();
    const marker = createStsSourceReadMarker(log);

    marker.record('');
    expect(log).not.toHaveBeenCalled();

    marker.record('value');
    marker.record('later');
    expect(log).toHaveBeenCalledTimes(1);

    marker.resetForTest();
    marker.record('again');
    expect(log).toHaveBeenCalledTimes(2);
  });
});

describe('secret unavailable reason contracts', () => {
  it('accepts only canonical reasons, including against prototype keys', () => {
    for (const reason of SECRET_UNAVAILABLE_REASONS) {
      expect(isSecretUnavailableReason(reason)).toBe(true);
      expect(SECRET_UNAVAILABLE_RETRYABLE[reason]).toBe(reason === 'unavailable');
    }
    for (const value of [
      'unknown',
      '',
      'toString',
      '__proto__',
      'constructor',
      'hasOwnProperty',
      42,
      null,
      undefined,
      {},
    ]) {
      expect(isSecretUnavailableReason(value)).toBe(false);
    }
  });

  it('maps secret read failures to canonical refusal labels', () => {
    for (const reason of SECRET_UNAVAILABLE_REASONS) {
      expect(mapSecretReadFailure(new SecretUnavailableError(reason))).toBe(reason);
    }
    expect(mapSecretReadFailure(new Error('boom'))).toBe('read_failed');
    expect(mapSecretReadFailure({ reason: 'missing' })).toBe('read_failed');
    const forged = Object.assign(new SecretUnavailableError('missing'), { reason: 'toString' });
    expect(mapSecretReadFailure(forged)).toBe('read_failed');
  });
});

describe('WorkerSecretsConfigError', () => {
  it('preserves exact messages, bounded codes, and cross-bundle branding', () => {
    for (const code of WORKER_SECRETS_CONFIG_ERROR_CODES) {
      const error = new WorkerSecretsConfigError(code);
      expect(error).toBeInstanceOf(Error);
      expect(error).toBeInstanceOf(WorkerSecretsConfigError);
      expect(error.name).toBe('WorkerSecretsConfigError');
      expect(error.message).toBe(WORKER_SECRETS_CONFIG_ERROR_MESSAGES[code]);
      expect(error.code).toMatch(/^[A-Z][A-Z0-9_]{1,31}$/);
    }
    const foreign = Object.assign(new Error('foreign'), {
      [Symbol.for('kilocode.secrets.WorkerSecretsConfigError')]: true,
    });
    expect(foreign).toBeInstanceOf(WorkerSecretsConfigError);
  });

  it('throws structured errors from workerSecretsFor', () => {
    expect(() => workerSecretsFor(undefined, PROOF)).toThrow(WorkerSecretsConfigError);
    const binding = { getBundle: vi.fn(async () => okBundle()) };
    workerSecretsFor(binding, PROOF);
    let caught: unknown;
    try {
      workerSecretsFor(binding, { brokerProof: { ...PROOF.brokerProof, caller: 'uts' } });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(WorkerSecretsConfigError);
    expect((caught as WorkerSecretsConfigError).code).toBe('BROKER_PROOF_MISMATCH');
  });

  it('keeps the legacy binding message for a missing read', async () => {
    expect(legacyBindingNotConfiguredMessage('NEXTAUTH_SECRET')).toBe(
      'NEXTAUTH_SECRET is not configured'
    );
    await expect(readLegacyBinding({}, 'NEXTAUTH_SECRET')).rejects.toThrow(
      'NEXTAUTH_SECRET is not configured'
    );
  });
});
