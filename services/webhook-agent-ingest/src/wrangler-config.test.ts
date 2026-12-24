import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { experimental_readRawConfig, unstable_readConfig } from 'wrangler';

// Resolves the effective config Wrangler deploys, inheritance applied, rather than the raw file.
// Scope: the environments that fix the secret source, and every binding a secret read can reach.
const config = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href);

const STORE = '342a86d9e3a94da698e82d0c6e2a36f0';

describe('webhook-agent-ingest wrangler.jsonc ingress', () => {
  it.each([undefined, 'dev'])('publishes no workers.dev or preview hostname (env %s)', env => {
    const resolved = unstable_readConfig({ config, env });
    expect(resolved.workers_dev).toBe(false);
    expect(resolved.preview_urls).toBe(false);
  });

  it('serves production from its own domain and limits public ingress', () => {
    const production = unstable_readConfig({ config });
    expect(production.routes).toEqual([
      { pattern: 'hooks.kilosessions.ai', zone_name: 'kilosessions.ai', custom_domain: true },
    ]);
    expect(production.ratelimits?.map(limit => limit.name)).toEqual([
      'INBOUND_SENDER_RATE_LIMITER',
      'INBOUND_TRIGGER_RATE_LIMITER',
    ]);
  });
});

describe('webhook-agent-ingest wrangler.jsonc secrets', () => {
  it('runs production with STS and no Secrets Store bindings', () => {
    const production = unstable_readConfig({ config });

    expect(production.name).toBe('cloudflare-webhook-agent-ingest');
    expect(production.targetEnvironment).toBeUndefined();
    expect(production.vars).toEqual({
      ENVIRONMENT: 'production',
      STS_ENVIRONMENT: 'production',
      STS_RESOURCE_ORIGIN: 'https://hooks.kilosessions.ai',
      KILOCODE_BACKEND_BASE_URL: 'https://api.kilo.ai',
      WEBHOOK_AGENT_URL: 'https://hooks.kilosessions.ai',
      KILOCLAW_API_URL: 'https://claw.kilosessions.ai',
      OPENROUTER_ORG_ID: 'org_2uwFc1szZKyZweUX7pX97kXQf2O',
    });
    expect(production.services).toEqual([
      { binding: 'CLOUD_AGENT', service: 'cloud-agent-next' },
      { binding: 'KILO_CHAT', service: 'kilo-chat', entrypoint: 'KiloChatService' },
      {
        binding: 'STS',
        service: 'sts',
        entrypoint: 'SecretsBroker',
        props: { caller: 'cloudflare-webhook-agent-ingest' },
      },
    ]);
    expect(production.secrets_store_secrets).toEqual([]);
  });

  it('runs env.dev as `development`, without the STS binding', () => {
    const dev = unstable_readConfig({ config, env: 'dev' });

    expect(dev.name).toBe('cloudflare-webhook-agent-ingest-dev');
    expect(dev.vars).toEqual({
      ENVIRONMENT: 'development',
      KILOCODE_BACKEND_BASE_URL: 'http://localhost:3000',
      KILOCLAW_API_URL: 'http://localhost:8795',
      WEBHOOK_AGENT_URL: 'http://localhost:8793',
    });
    expect(dev.services).toEqual([
      { binding: 'CLOUD_AGENT', service: 'cloud-agent-next-dev' },
      { binding: 'KILO_CHAT', service: 'kilo-chat', entrypoint: 'KiloChatService' },
    ]);
    expect(dev.secrets_store_secrets).toEqual([
      { binding: 'INTERNAL_API_SECRET', store_id: STORE, secret_name: 'INTERNAL_API_SECRET_DEV' },
      {
        binding: 'CALLBACK_TOKEN_SECRET',
        store_id: STORE,
        secret_name: 'CALLBACK_TOKEN_SECRET_DEV',
      },
      { binding: 'NEXTAUTH_SECRET', store_id: STORE, secret_name: 'NEXTAUTH_SECRET_DEV' },
    ]);
  });

  it('declares no environment beyond production and env.dev', () => {
    // src/secrets.ts reads only for `production` (top level) and `development` (`env.dev`).
    const { rawConfig } = experimental_readRawConfig({ config });
    expect(Object.keys(rawConfig.env ?? {})).toEqual(['dev']);
    // Wrangler's own reason when `env` is declared but has no section of that name.
    expect(() => unstable_readConfig({ config, env: 'staging' })).toThrow(
      'No environment found in configuration with name "staging".'
    );
  });
});
