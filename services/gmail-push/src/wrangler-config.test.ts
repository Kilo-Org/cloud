import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { experimental_readRawConfig, unstable_readConfig } from 'wrangler';
import { readGmailPushSecret, resetStsReadMarkerForTest, STS_SOURCE_READ_EVENT } from './secrets';

// Resolves the effective config Wrangler deploys, inheritance applied, rather than the raw file.
const config = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href);

function productionVar(name: string): string {
  const value = unstable_readConfig({ config }).vars[name];
  if (typeof value !== 'string') throw new Error(`${name} is not a string var`);
  return value;
}

describe('gmail-push wrangler.jsonc', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('serves production from STS only and keeps every binding', () => {
    const production = unstable_readConfig({ config });

    expect(production.name).toBe('cloudflare-gmail-push');
    expect(production.vars).toEqual({
      OIDC_AUDIENCE_BASE: 'https://kiloclaw-gmail.kiloapps.io',
      WORKER_ENV: 'production',
    });
    // No `remote` flag: a raw local `wrangler dev` resolves `sts` and `kiloclaw` only through the
    // local dev registry, never the deployed Workers.
    expect(production.services).toEqual([
      { binding: 'KILOCLAW', service: 'kiloclaw' },
      {
        binding: 'STS',
        service: 'sts',
        entrypoint: 'SecretsBroker',
        props: { caller: 'cloudflare-gmail-push' },
      },
    ]);
    // Bound for local development, which reads it; production never does.
    expect(production.secrets_store_secrets).toEqual([
      {
        binding: 'INTERNAL_API_SECRET',
        store_id: '342a86d9e3a94da698e82d0c6e2a36f0',
        secret_name: 'INTERNAL_API_SECRET_PROD',
      },
    ]);
    expect(production.queues).toEqual({
      producers: [{ binding: 'GMAIL_PUSH_QUEUE', queue: 'gmail-push-notifications' }],
      consumers: [{ queue: 'gmail-push-notifications', max_retries: 0 }],
    });
    expect(production.durable_objects).toEqual({
      bindings: [{ name: 'IDEMPOTENCY', class_name: 'GmailPushIdempotency' }],
    });
    // The one custom domain and Workers Logs without traces. Logpush is not this cleanup's to set.
    expect(production.routes).toEqual([
      { pattern: 'kiloclaw-gmail.kiloapps.io', zone_name: 'kiloapps.io', custom_domain: true },
    ]);
    expect(production.observability).toEqual({ enabled: true, traces: { enabled: false } });
  });

  it('refuses every environment besides production instead of rendering production', () => {
    const { rawConfig } = experimental_readRawConfig({ config });
    expect(rawConfig.env).toEqual({});
    for (const env of ['dev', 'staging', 'preview']) {
      // Wrangler's own reason when `env` is declared but has no section of that name.
      expect(() => unstable_readConfig({ config, env })).toThrow(
        `No environment found in configuration with name "${env}".`
      );
    }
  });

  it('makes the configured environment serve the bundle and mark it', async () => {
    resetStsReadMarkerForTest();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const getBundle = vi.fn(async () => ({
      status: 'ok' as const,
      workload: 'cloudflare-gmail-push',
      environment: 'production' as const,
      etag: '"0123456789abcdef"',
      stale: false,
      fetchedAt: '2026-11-28T00:00:00.000Z',
      secrets: { INTERNAL_API_SECRET: { value: 'bundle-internal-secret', version: 1 } },
      missing: [],
    }));
    const legacyGet = vi.fn(() => Promise.resolve('legacy-internal-secret'));
    const env = {
      WORKER_ENV: productionVar('WORKER_ENV'),
      STS: { getBundle },
      INTERNAL_API_SECRET: { get: legacyGet },
    };

    expect(await readGmailPushSecret(env, 'INTERNAL_API_SECRET')).toBe('bundle-internal-secret');
    expect(legacyGet).not.toHaveBeenCalled();
    expect(log.mock.calls.filter(call => call[0] === STS_SOURCE_READ_EVENT)).toEqual([
      [STS_SOURCE_READ_EVENT, { source: 'sts' }],
    ]);
    expect(getBundle).toHaveBeenCalledOnce();
  });

  it('keeps local development on the Secrets Store binding', async () => {
    const example = readFileSync(
      fileURLToPath(new URL('../.dev.vars.example', import.meta.url).href),
      'utf8'
    );
    // `@override` keeps a WORKER_ENV from .env.local out of this Worker's .dev.vars.
    expect(example).toContain('# @override\nWORKER_ENV=development\n');
    const assignments = example.split('\n').filter(line => line !== '' && !line.startsWith('#'));
    expect(assignments).toEqual(['WORKER_ENV=development']);

    const getBundle = vi.fn();
    const legacyGet = vi.fn(() => Promise.resolve('legacy-internal-secret'));
    const env = {
      WORKER_ENV: assignments[0].slice('WORKER_ENV='.length),
      STS: { getBundle },
      INTERNAL_API_SECRET: { get: legacyGet },
    };

    expect(await readGmailPushSecret(env, 'INTERNAL_API_SECRET')).toBe('legacy-internal-secret');
    expect(getBundle).not.toHaveBeenCalled();
  });
});
