import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  INTERNAL_AUTH_ANALYTICS_BINDING,
  INTERNAL_AUTH_ANALYTICS_DATASET,
  STS_CANARY_WEB_PATH,
  STS_ISSUERS,
} from '@kilocode/sts-contracts';
import { LLM_USAGE_WRITE_PATH } from '@kilocode/usage-contracts';
import { KILO_WEB_ORIGIN } from '@kilocode/worker-utils';
import { describe, expect, it } from 'vitest';
import { unstable_readConfig } from 'wrangler';
import { CANONICAL_WEB_ORIGINS, pinnedOrigin } from './pinned-destination';
import { stsVerifyConfig } from './sts';

// Resolves the effective config Wrangler deploys, inheritance applied, rather than the raw file,
// so a route or subdomain switch a block silently inherits is caught too.
const config = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href);
const workersEnvConfig = fileURLToPath(
  new URL('../../../config/env/workers.yaml', import.meta.url).href
);

function productionValueOf(yaml: string, name: string): string | undefined {
  const lines = yaml.split('\n');
  const start = lines.findIndex(line => line === `  ${name}:`);
  if (start === -1) return undefined;
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith('    ')) break;
    const match = line.match(/^ {4}production: (.+)$/);
    if (match) return match[1].trim();
  }
  return undefined;
}

describe('usage-ingest wrangler.jsonc ingress', () => {
  it('serves the custom domain beside the workers.dev name its callers use', () => {
    const production = unstable_readConfig({ config });

    expect(production.name).toBe('usage-ingest');
    expect(production.routes).toEqual([
      { pattern: 'usage-ingest.kiloapps.io', zone_name: 'kiloapps.io', custom_domain: true },
    ]);
    // Every publisher and the challenge origin in src/sts.ts name the workers.dev address, so the
    // subdomain stays on: turning it off before those callers move breaks production (IMP-20).
    expect(production.workers_dev).toBe(true);
    expect(production.preview_urls).toBe(false);
    expect(production.logpush).toBe(true);
    expect(production.observability).toEqual({
      enabled: true,
      logs: { enabled: true, invocation_logs: false },
      traces: { enabled: false },
    });
    expect(production.analytics_engine_datasets).toEqual([
      { binding: INTERNAL_AUTH_ANALYTICS_BINDING, dataset: INTERNAL_AUTH_ANALYTICS_DATASET },
    ]);
  });

  it('refuses an undeclared staging environment instead of rendering production', () => {
    expect(() => unstable_readConfig({ config, env: 'staging' })).toThrow(
      'No environment found in configuration with name "staging".'
    );
  });

  it('keeps production vars aligned with code-level origin and issuer allowlists', () => {
    const production = unstable_readConfig({ config });
    const vars = (production.vars ?? {}) as unknown as Record<string, string | undefined>;
    const environment = vars.STS_ENVIRONMENT;
    const origin = CANONICAL_WEB_ORIGINS.production;

    expect(environment).toBe('production');
    expect(vars.STS_URL).toBe(STS_ISSUERS.production);
    expect(stsVerifyConfig(vars)).toEqual({
      stsUrl: STS_ISSUERS.production,
      environment: 'production',
    });
    expect(CANONICAL_WEB_ORIGINS.production).toBe(KILO_WEB_ORIGIN);
    expect(vars.USAGE_WRITER_URL).toBe(`${origin}${LLM_USAGE_WRITE_PATH}`);
    expect(vars.WEB_STS_CANARY_URL).toBe(`${origin}${STS_CANARY_WEB_PATH}`);
    expect(pinnedOrigin(vars.USAGE_WRITER_URL, LLM_USAGE_WRITE_PATH, origin, environment)).toBe(
      origin
    );
    expect(pinnedOrigin(vars.WEB_STS_CANARY_URL, STS_CANARY_WEB_PATH, origin, environment)).toBe(
      origin
    );
  });

  it('keeps config/env/workers.yaml WEB_STS_CANARY_URL aligned with the canonical path', () => {
    const workersYaml = readFileSync(workersEnvConfig, 'utf8');
    expect(productionValueOf(workersYaml, 'WEB_STS_CANARY_URL')).toBe(
      `${CANONICAL_WEB_ORIGINS.production}${STS_CANARY_WEB_PATH}`
    );
  });
});
