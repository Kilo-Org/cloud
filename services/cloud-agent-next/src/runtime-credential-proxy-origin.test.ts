import { afterEach, describe, expect, it, vi } from 'vitest';
import { logger } from './logger.js';
import {
  parseRuntimeProxyOriginProof,
  runtimeProxyOriginProof,
} from './runtime-credential-proxy-origin.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('parseRuntimeProxyOriginProof', () => {
  it('accepts exactly one platform proof', async () => {
    const proof = await runtimeProxyOriginProof({ NEXTAUTH_SECRET: 'secret' }, 'sandbox-1');
    expect(proof).not.toBeNull();
    expect(parseRuntimeProxyOriginProof(proof)).toBe(proof);
  });

  it('treats a joined duplicate, a wrong length, or a missing value as absent', async () => {
    const proof = await runtimeProxyOriginProof({ NEXTAUTH_SECRET: 'secret' }, 'sandbox-1');
    expect(parseRuntimeProxyOriginProof(`forged, ${proof}`)).toBeUndefined();
    expect(parseRuntimeProxyOriginProof(`${proof}A`)).toBeUndefined();
    expect(parseRuntimeProxyOriginProof('')).toBeUndefined();
    expect(parseRuntimeProxyOriginProof(undefined)).toBeUndefined();
  });
});

describe('runtimeProxyOriginProof', () => {
  function captureFailures() {
    const failures: Array<{ secretReason?: unknown; retryable?: unknown }> = [];
    vi.spyOn(logger, 'withFields').mockImplementation(fields => {
      failures.push(fields as { secretReason?: unknown; retryable?: unknown });
      return logger;
    });
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    return failures;
  }

  it('reports a missing secret binding distinctly from an unclassified read failure', async () => {
    const failures = captureFailures();
    expect(await runtimeProxyOriginProof({}, 'sandbox-1')).toBeNull();
    const failing = {
      get: () => Promise.reject(new Error('secret store unavailable')),
    };
    expect(await runtimeProxyOriginProof({ NEXTAUTH_SECRET: failing }, 'sandbox-1')).toBeNull();
    expect(failures).toEqual([
      expect.objectContaining({ secretReason: 'not_configured', retryable: false }),
      expect.objectContaining({ secretReason: 'unclassified', retryable: false }),
    ]);
  });

  it('names the classified reason and retryability of a bundle read', async () => {
    const failures = captureFailures();
    const paused = {
      getBundle: () =>
        Promise.resolve({
          status: 'unavailable' as const,
          reason: 'internal' as const,
          retryAfterSeconds: 30,
        }),
    };
    expect(
      await runtimeProxyOriginProof(
        {
          SECRETS_SOURCE: 'sts',
          STS: paused,
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
        },
        'sandbox-1'
      )
    ).toBeNull();
    const denied = {
      getBundle: () =>
        Promise.resolve({ status: 'denied' as const, reason: 'identity_rejected' as const }),
    };
    expect(
      await runtimeProxyOriginProof(
        {
          SECRETS_SOURCE: 'sts',
          STS: denied,
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
        },
        'sandbox-1'
      )
    ).toBeNull();

    expect(failures).toEqual([
      expect.objectContaining({ secretReason: 'unavailable', retryable: true }),
      expect.objectContaining({ secretReason: 'denied', retryable: false }),
    ]);
  });
});
