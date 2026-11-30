import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'jsonc-parser';
import { describe, expect, it } from 'vitest';
import { CONTAINER_USAGE_RECONCILIATION_CRON } from './reconciliation';

type WranglerConfig = {
  triggers?: { crons?: string[] };
  hyperdrive?: { binding?: string }[];
  vars?: Record<string, string>;
  services?: { binding?: string; service?: string; props?: { caller?: string } }[];
  secrets_store_secrets?: { binding?: string }[];
};

describe('container usage meter deployment configuration', () => {
  const config: WranglerConfig = parse(
    fs.readFileSync(path.join(process.cwd(), 'wrangler.jsonc'), 'utf8')
  );

  it('keeps cron and required bindings aligned with source', () => {
    expect(config.triggers?.crons).toContain(CONTAINER_USAGE_RECONCILIATION_CRON);
    expect(config.hyperdrive).toContainEqual(expect.objectContaining({ binding: 'HYPERDRIVE' }));
  });

  it('runs `production` with STS and the legacy binding, without a source setting', () => {
    expect(config.vars?.WORKER_ENV).toBe('production');
    expect(config.vars).not.toHaveProperty('SECRETS_SOURCE');
    expect(config.vars).not.toHaveProperty('SECRETS_COMPARE_ENABLED');
    expect(config.vars).not.toHaveProperty('WEB_INTERNAL_AUTH');
    expect(config.secrets_store_secrets).toContainEqual(
      expect.objectContaining({ binding: 'INTERNAL_API_SECRET_PROD' })
    );
    expect(config.services).toContainEqual(
      expect.objectContaining({
        binding: 'STS',
        service: 'sts',
        props: { caller: 'container-usage-meter' },
      })
    );
  });

  it('pins WORKER_ENV=development in local development', () => {
    const lines = fs
      .readFileSync(path.join(process.cwd(), '.dev.vars.example'), 'utf8')
      .split('\n')
      .map(line => line.trim());
    const flag = lines.indexOf('WORKER_ENV=development');

    expect(flag).toBeGreaterThan(0);
    // `@override` makes env sync write the value into an existing .dev.vars on every sync.
    expect(lines[flag - 1]).toBe('# @override');
    expect(lines.filter(line => line.startsWith('SECRETS_'))).toEqual([]);
  });
});
