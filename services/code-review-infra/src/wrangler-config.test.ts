import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCAL_STS_ISSUER, stsIssuerOf } from '@kilocode/sts-contracts';
import { describe, expect, it, vi } from 'vitest';
import { unstable_readConfig } from 'wrangler';

// Resolves the effective config Wrangler deploys, inheritance applied, rather than the raw file.
const config = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href);
const serviceDir = dirname(config);

type WorkersPoolPluginOptions = {
  wrangler?: { configPath?: string };
  remoteBindings?: boolean;
  miniflare?: {
    bindings?: Record<string, unknown>;
    serviceBindings?: Record<string, { name?: string; entrypoint?: string }>;
    workers?: Array<{ name?: string }>;
  };
};

async function loadWorkersPoolOptions(): Promise<WorkersPoolPluginOptions | undefined> {
  let captured: WorkersPoolPluginOptions | undefined;
  vi.resetModules();
  vi.doMock('@cloudflare/vitest-plugin', () => ({
    cloudflareTest: (options: WorkersPoolPluginOptions) => {
      captured = options;
      return { name: '@cloudflare/vitest-plugin' };
    },
  }));
  try {
    await import('../vitest.workers.config');
  } finally {
    vi.doUnmock('@cloudflare/vitest-plugin');
    vi.resetModules();
  }
  return captured;
}

describe('code-review-infra wrangler.jsonc ingress', () => {
  it('serves the custom domain beside the workers.dev name its callers use', () => {
    const production = unstable_readConfig({ config });

    expect(production.name).toBe('kilo-code-review-worker');
    expect(production.definedEnvironments).toEqual([]);
    expect(production.routes).toEqual([
      { pattern: 'code-review.kiloapps.io', zone_name: 'kiloapps.io', custom_domain: true },
    ]);
    // The web sender and the receiver's STS resource origin (src/backend-auth.ts) name the
    // workers.dev address, so the subdomain stays on until those callers move (IMP-20).
    expect(production.workers_dev).toBe(true);
  });
});

describe('code-review-infra integration pool config', () => {
  it('reuses production wrangler.jsonc topology without a duplicate test wrangler file', async () => {
    const options = await loadWorkersPoolOptions();
    expect(options?.wrangler?.configPath).toBeTypeOf('string');

    const resolvedConfigPath = resolve(serviceDir, options?.wrangler?.configPath ?? '');
    expect(resolvedConfigPath).toBe(config);
    expect(existsSync(resolve(serviceDir, 'wrangler.test.jsonc'))).toBe(false);

    const effective = unstable_readConfig({ config: resolvedConfigPath });
    expect(effective.main).toBe(resolve(serviceDir, 'src/index.ts'));
    expect(effective.compatibility_flags).toEqual(
      expect.arrayContaining(['nodejs_compat', 'webcrypto_modern_algorithms'])
    );
    expect(effective.durable_objects.bindings).toEqual([
      {
        name: 'CODE_REVIEW_ORCHESTRATOR',
        class_name: 'CodeReviewOrchestrator',
      },
    ]);
    expect(effective.migrations).toEqual([
      expect.objectContaining({
        tag: 'v1',
        new_sqlite_classes: ['CodeReviewOrchestrator'],
      }),
    ]);
  });

  it('keeps production vars unchanged and applies synthetic dev bindings with an STS stub', async () => {
    const production = unstable_readConfig({ config });
    expect(production.vars).toMatchObject({
      ENVIRONMENT: 'production',
      API_URL: 'https://app.kilo.ai',
      CLOUD_AGENT_NEXT_URL: 'https://cloud-agent-next.kilosessions.ai',
      STS_ENVIRONMENT: 'production',
    });
    expect(production.services).toEqual([
      {
        binding: 'STS',
        service: 'sts',
        entrypoint: 'SecretsBroker',
        props: { caller: 'kilo-code-review-worker' },
      },
    ]);

    const options = await loadWorkersPoolOptions();
    expect(options?.remoteBindings).toBe(false);
    const bindings = options?.miniflare?.bindings;
    expect(bindings).toMatchObject({
      ENVIRONMENT: 'development',
      STS_ENVIRONMENT: 'development',
      CLOUD_AGENT_NEXT_URL: 'https://cloud-agent-next.example.test',
      INTERNAL_API_SECRET: expect.any(String),
      CALLBACK_TOKEN_SECRET: expect.any(String),
      STS_BROKER_CALLER_HMAC_KEY: expect.any(String),
    });
    const configuredIssuer =
      typeof bindings?.STS_ISSUER === 'string' ? bindings.STS_ISSUER : undefined;
    expect(stsIssuerOf('development', configuredIssuer)).toBe(LOCAL_STS_ISSUER);

    const stsBinding = options?.miniflare?.serviceBindings?.STS;
    expect(stsBinding).toEqual({
      name: 'sts-test',
      entrypoint: 'SecretsBroker',
    });
    expect(options?.miniflare?.workers?.map(worker => worker.name)).toContain(stsBinding?.name);
  });
});
