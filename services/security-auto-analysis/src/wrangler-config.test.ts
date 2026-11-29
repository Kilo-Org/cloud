import { readFileSync } from 'node:fs';
// Node's URL: `readFileSync` does not accept the Workers runtime's global `URL`.
import { URL } from 'node:url';
import { parse, type ParseError } from 'jsonc-parser';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

// Read from this file, so the suite checks the manifest it ships with whatever directory it runs
// from.
const parseErrors: ParseError[] = [];
const config: unknown = parse(
  readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'),
  parseErrors,
  { allowTrailingComma: true }
);

const StoreSecret = z.object({
  binding: z.string(),
  store_id: z.string(),
  secret_name: z.string(),
});

const Service = z.object({
  binding: z.string(),
  service: z.string(),
  entrypoint: z.string().optional(),
  props: z.record(z.string(), z.string()).optional(),
});

const Block = z.object({
  vars: z.record(z.string(), z.string()),
  services: z.array(Service),
  secrets_store_secrets: z.array(StoreSecret).optional(),
});

const Manifest = Block.extend({ env: z.object({ dev: Block }).optional() });

describe('security-auto-analysis wrangler.jsonc', () => {
  it('parses with Wrangler’s trailing-comma JSONC', () => {
    expect(parseErrors).toEqual([]);
  });

  it('serves production from the STS bundle and keeps the legacy bindings for rollback', () => {
    const manifest = Manifest.parse(config);

    expect(manifest.vars.SECRETS_SOURCE).toBe('sts');
    expect(manifest.vars.SECRETS_COMPARE_ENABLED).toBe('false');
    expect(manifest.services).toContainEqual({
      binding: 'STS',
      service: 'sts',
      entrypoint: 'SecretsBroker',
      props: { caller: 'security-auto-analysis' },
    });

    // The rollback target, unchanged: the same three names from the production Secrets Store.
    expect(manifest.secrets_store_secrets?.map(entry => entry.binding).sort()).toEqual([
      'CALLBACK_TOKEN_SECRET',
      'INTERNAL_API_SECRET',
      'NEXTAUTH_SECRET',
    ]);
    expect(manifest.secrets_store_secrets?.map(entry => entry.secret_name).sort()).toEqual([
      'CALLBACK_TOKEN_SECRET_PROD',
      'INTERNAL_API_SECRET_PROD',
      'NEXTAUTH_SECRET_PROD',
    ]);
  });

  it('keeps local development off STS and on its own store names', () => {
    const dev = Manifest.parse(config).env?.dev;
    expect(dev).toBeDefined();

    // No source var means `secrets-store`; the dev block also binds no STS service.
    expect(dev?.vars.SECRETS_SOURCE).toBeUndefined();
    expect(dev?.services.map(service => service.binding)).not.toContain('STS');
    expect(dev?.secrets_store_secrets?.map(entry => entry.secret_name).sort()).toEqual([
      'CALLBACK_TOKEN_SECRET_DEV',
      'INTERNAL_API_SECRET_DEV',
      'NEXTAUTH_SECRET_DEV',
    ]);
  });
});
