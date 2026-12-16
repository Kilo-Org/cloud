import {
  verifyBrokerCallerProof,
  type BundleRequest,
  type BundleResult,
} from '@kilocode/sts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError } from '../src/errors';
import {
  brokerProofFromEnv,
  createWorkerSecrets,
  secretsSource,
  workerSecretsFor,
} from '../src/worker';

const BROKER_KEY = 'o11y-broker-key-that-is-long-enough-0123456789';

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
    const secrets = createWorkerSecrets({ getBundle });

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
    const secrets = createWorkerSecrets({ getBundle });

    expect(await secrets.get(SECRET)).toBe('binding-token');
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('rejects a binding result that does not match the contract', async () => {
    const getBundle = vi.fn<(request: BundleRequest) => Promise<BundleResult>>(
      async () => ({ status: 'ok' }) as BundleResult
    );
    const secrets = createWorkerSecrets({ getBundle });

    const read = secrets.get(SECRET).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(25_000);
    const error = await read;
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({ reason: 'unavailable', retryable: true });
  });

  it.each([null, undefined, 'garbage'])(
    'classifies a %s binding answer as malformed, never a raw TypeError',
    async answer => {
      const getBundle = vi.fn<(request: BundleRequest) => Promise<BundleResult>>(
        async () => answer as unknown as BundleResult
      );
      const secrets = createWorkerSecrets({ getBundle });

      const read = secrets.get(SECRET).catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(25_000);
      const error = await read;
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

    expect(workerSecretsFor(binding)).toBe(workerSecretsFor(binding));
    expect(workerSecretsFor({ getBundle })).not.toBe(workerSecretsFor(binding));
  });

  it('refuses a missing binding as a deploy error', () => {
    expect(() => workerSecretsFor(undefined)).toThrow(/STS service binding is missing/);
  });

  it('sends a caller proof the contracts verifier accepts when configured', async () => {
    const calls: Array<[BundleRequest, string | undefined]> = [];
    const getBundle = vi.fn(async (request: BundleRequest, proof?: string) => {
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

  it('sends no proof argument while unconfigured', async () => {
    const getBundle = vi.fn<(request: BundleRequest, proof?: string) => Promise<BundleResult>>(
      async () => okBundle()
    );
    const secrets = createWorkerSecrets(
      { getBundle },
      { brokerProof: brokerProofFromEnv({}, 'o11y', 'production') }
    );

    expect(await secrets.get(SECRET)).toBe('binding-token');
    expect(getBundle.mock.calls[0]).toHaveLength(1);
    expect(getBundle.mock.calls[0][1]).toBeUndefined();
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
    expect(() => workerSecretsFor(binding)).toThrow(/mismatched broker proof options/);
    expect(() => workerSecretsFor(binding, { brokerProof: { ...proof, caller: 'uts' } })).toThrow(
      /mismatched broker proof options/
    );
  });
});

describe('secretsSource', () => {
  it('fails closed on a selector its development deployment does not name', () => {
    expect(secretsSource({ WORKER_ENV: 'development', SECRETS_SOURCE: 'legacy' })).toBeUndefined();
  });
});
