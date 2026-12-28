import type { BundleRequest, BundleResult } from '@kilocode/sts-contracts';
import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import { describe, expect, it, vi, type Mock } from 'vitest';
import devVarsExample from '../.dev.vars.example?raw';
import wranglerTest from '../wrangler.test.jsonc?raw';
import stsPolicy from '../../sts/policy/audit-relay.yaml?raw';
import workloadsRaw from '../../../dev/local/auth/workloads.json?raw';
import {
  AUDIT_RELAY_SECRET_NAMES,
  LOCAL_AUDIT_RELAY_SECRET_KEYS,
  PRODUCTION_AUDIT_RELAY_SECRET_KEYS,
  secretsFor,
} from '../src/secrets';
import type { SecretsEnv } from '../src/secrets';

const FETCHED_AT = '2026-11-25T10:00:00.000Z';
const ETAG = '"0123456789abcdef"';

function okBundle(secrets: Record<string, { value: string; version: number }>): BundleResult {
  return {
    status: 'ok',
    workload: 'audit-relay',
    environment: 'production',
    etag: ETAG,
    stale: false,
    fetchedAt: FETCHED_AT,
    secrets,
    missing: [],
  };
}

/** A stand-in for the STS service binding that records each request. */
type FakeBinding = { getBundle: Mock<BundleBinding['getBundle']> };

function binding(result: BundleResult | ((request: BundleRequest) => BundleResult)): FakeBinding {
  const getBundle = vi.fn(async (request: BundleRequest) =>
    typeof result === 'function' ? result(request) : result
  );
  return { getBundle };
}

function envWith(sts: FakeBinding, overrides: Partial<SecretsEnv> = {}): SecretsEnv {
  return {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    AUDIT_ENVIRONMENT: 'production',
    STS: sts,
    ...overrides,
  };
}

async function failureFrom(read: Promise<string>): Promise<SecretUnavailableError> {
  const error = await read.then(
    () => null,
    (caught: unknown) => caught
  );
  expect(error).toBeInstanceOf(SecretUnavailableError);
  return error as SecretUnavailableError;
}

describe('secretsFor', () => {
  it('reports a denied bundle as non-retryable', async () => {
    const sts = binding({ status: 'denied', reason: 'unknown_workload' });

    const error = await failureFrom(secretsFor(envWith(sts)).get('AUDIT_RELAY_AXIOM_TOKEN'));

    expect(error).toMatchObject({ reason: 'denied', retryable: false });
  });

  it('reports an unavailable bundle as retryable once the first-load window ends', async () => {
    vi.useFakeTimers();
    try {
      const sts = binding({
        status: 'unavailable',
        reason: 'manager_unreachable_no_copy',
        retryAfterSeconds: 5,
      });

      const read = failureFrom(secretsFor(envWith(sts)).get('AUDIT_RELAY_AXIOM_TOKEN'));
      await vi.advanceTimersByTimeAsync(25_000);
      const error = await read;

      expect(error).toMatchObject({ reason: 'unavailable', retryable: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a name the bundle lists as missing as non-retryable', async () => {
    const sts = binding(okBundle({}));

    const error = await failureFrom(secretsFor(envWith(sts)).get('AUDIT_RELAY_AXIOM_TOKEN'));

    expect(error).toMatchObject({ reason: 'not_granted', retryable: false });
  });

  it('reports a granted name the manager does not hold as non-retryable', async () => {
    const bundle = okBundle({}) as Extract<BundleResult, { status: 'ok' }>;
    const sts = binding({ ...bundle, missing: ['AUDIT_RELAY_AXIOM_TOKEN'] });

    const error = await failureFrom(secretsFor(envWith(sts)).get('AUDIT_RELAY_AXIOM_TOKEN'));

    expect(error).toMatchObject({ reason: 'missing', retryable: false });
  });

  it('reuses the isolate bundle, then revalidates with If-None-Match', async () => {
    // Only Date is faked: the client's request deadlines keep real timers.
    vi.useFakeTimers({ now: Date.parse(FETCHED_AT), toFake: ['Date'] });
    try {
      const sts = binding(request => {
        if (request.ifNoneMatch === undefined) {
          return okBundle({ AUDIT_RELAY_AXIOM_TOKEN: { value: 'axiom-token', version: 3 } });
        }
        expect(request.ifNoneMatch).toBe(ETAG);
        return { status: 'not_modified', etag: ETAG, stale: false, fetchedAt: FETCHED_AT };
      });
      const env = envWith(sts);

      await expect(secretsFor(env).get('AUDIT_RELAY_AXIOM_TOKEN')).resolves.toBe('axiom-token');
      expect(sts.getBundle).toHaveBeenNthCalledWith(1, {}, expect.any(String));

      vi.setSystemTime(Date.parse(FETCHED_AT) + 60_000);
      await expect(secretsFor(env).get('AUDIT_RELAY_AXIOM_TOKEN')).resolves.toBe('axiom-token');
      expect(sts.getBundle).toHaveBeenCalledTimes(1);

      vi.setSystemTime(Date.parse(FETCHED_AT) + 241_000);
      await expect(secretsFor(env).get('AUDIT_RELAY_AXIOM_TOKEN')).resolves.toBe('axiom-token');
      await vi.waitFor(() => expect(sts.getBundle).toHaveBeenCalledTimes(2));
      expect(sts.getBundle).toHaveBeenNthCalledWith(2, { ifNoneMatch: ETAG }, expect.any(String));
    } finally {
      vi.useRealTimers();
    }
  });
});

function sortedKeys(names: readonly string[]): string[] {
  return [...names].sort();
}

function localSecretsFromDevVars(source: string): Record<string, string> {
  const prefix = 'AUDIT_RELAY_LOCAL_SECRETS=';
  const line = source
    .split(/\r?\n/)
    .map(entry => entry.trim())
    .find(entry => entry.startsWith(prefix));
  if (!line) throw new Error('AUDIT_RELAY_LOCAL_SECRETS missing from .dev.vars.example');
  return JSON.parse(line.slice(prefix.length)) as Record<string, string>;
}

function localSecretsFromWrangler(source: string): Record<string, string> {
  const match = /"AUDIT_RELAY_LOCAL_SECRETS"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(source);
  if (!match) throw new Error('AUDIT_RELAY_LOCAL_SECRETS missing from wrangler.test.jsonc');
  return JSON.parse(JSON.parse(match[1]!)) as Record<string, string>;
}

function parseStsPolicySecrets(source: string): { base: string[]; production: string[] } {
  const base: string[] = [];
  const production: string[] = [];
  let mode: 'base' | 'grant' | 'other' = 'other';
  let productionIndent: number | null = null;
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '');
    const text = line.trim();
    if (text === '' || text.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      productionIndent = null;
      mode = text === 'secrets:' ? 'base' : text === 'environmentGrants:' ? 'grant' : 'other';
      continue;
    }
    if (mode === 'base' && text.startsWith('- ')) {
      base.push(text.slice(2).trim());
      continue;
    }
    if (mode !== 'grant') continue;
    if (productionIndent === null) {
      if (text === 'production:') productionIndent = indent;
      continue;
    }
    if (indent <= productionIndent) {
      productionIndent = null;
      continue;
    }
    if (text.startsWith('- ')) production.push(text.slice(2).trim());
  }
  return { base, production };
}

describe('secret name parity', () => {
  it('keeps .dev.vars.example local secrets in sync', () => {
    const keys = Object.keys(localSecretsFromDevVars(devVarsExample));
    expect(sortedKeys(keys)).toEqual(sortedKeys(LOCAL_AUDIT_RELAY_SECRET_KEYS));
  });

  it('keeps wrangler.test.jsonc local secrets in sync', () => {
    const keys = Object.keys(localSecretsFromWrangler(wranglerTest));
    expect(sortedKeys(keys)).toEqual(sortedKeys(LOCAL_AUDIT_RELAY_SECRET_KEYS));
  });

  it('keeps the STS policy production grants in sync', () => {
    const policy = parseStsPolicySecrets(stsPolicy);
    expect(sortedKeys([...policy.base, ...policy.production])).toEqual(
      sortedKeys(PRODUCTION_AUDIT_RELAY_SECRET_KEYS)
    );
  });

  it('keeps local development overrides in sync', () => {
    const workloads = JSON.parse(workloadsRaw) as Record<string, { secrets?: string[] }>;
    const override = workloads['audit-relay']?.secrets ?? [];
    expect(sortedKeys(override)).toEqual(
      sortedKeys([AUDIT_RELAY_SECRET_NAMES.localSlackWebhookPage])
    );
    const policy = parseStsPolicySecrets(stsPolicy);
    expect(sortedKeys([...policy.base, ...override])).toEqual(
      sortedKeys(LOCAL_AUDIT_RELAY_SECRET_KEYS)
    );
  });
});

describe('local secrets', () => {
  it('reads the local values in a local environment', async () => {
    const env = envWith(binding(okBundle({})), {
      AUDIT_ENVIRONMENT: 'development',
      AUDIT_RELAY_LOCAL_SECRETS: '{"AUDIT_RELAY_AXIOM_TOKEN":"local-token"}',
    });

    await expect(secretsFor(env).get('AUDIT_RELAY_AXIOM_TOKEN')).resolves.toBe('local-token');
  });

  it('reports a local name it does not hold as non-retryable', async () => {
    const env = envWith(binding(okBundle({})), {
      AUDIT_ENVIRONMENT: 'development',
      AUDIT_RELAY_LOCAL_SECRETS: '{"AUDIT_RELAY_AXIOM_TOKEN":"local-token"}',
    });

    const error = await failureFrom(secretsFor(env).get('AUDIT_RELAY_SLACK_WEBHOOK_PAGE'));

    expect(error).toMatchObject({ reason: 'missing', retryable: false });
  });

  it('never reads the local values outside a local environment', async () => {
    const sts = binding(okBundle({ AUDIT_RELAY_AXIOM_TOKEN: { value: 'sts-token', version: 1 } }));
    const env = envWith(sts, {
      AUDIT_ENVIRONMENT: 'production',
      AUDIT_RELAY_LOCAL_SECRETS: '{"AUDIT_RELAY_AXIOM_TOKEN":"local-token"}',
    });

    await expect(secretsFor(env).get('AUDIT_RELAY_AXIOM_TOKEN')).resolves.toBe('sts-token');
    expect(sts.getBundle).toHaveBeenCalledTimes(1);
  });

  it('resolves an unrecognized environment to production and never reads local values', async () => {
    const sts = binding(okBundle({ AUDIT_RELAY_AXIOM_TOKEN: { value: 'sts-token', version: 1 } }));
    const env = envWith(sts, {
      AUDIT_ENVIRONMENT: 'staging',
      AUDIT_RELAY_LOCAL_SECRETS: '{"AUDIT_RELAY_AXIOM_TOKEN":"local-token"}',
    });

    await expect(secretsFor(env).get('AUDIT_RELAY_AXIOM_TOKEN')).resolves.toBe('sts-token');
    expect(sts.getBundle).toHaveBeenCalledTimes(1);
  });
});
