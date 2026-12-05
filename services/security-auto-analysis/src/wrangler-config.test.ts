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

  it('serves production from the STS bundle and keeps the legacy bindings', () => {
    const manifest = Manifest.parse(config);

    expect(manifest.vars).not.toHaveProperty('SECRETS_SOURCE');
    expect(manifest.vars).not.toHaveProperty('SECRETS_COMPARE_ENABLED');
    expect(manifest.vars.ENVIRONMENT).toBe('production');
    expect(manifest.services).toContainEqual({
      binding: 'STS',
      service: 'sts',
      entrypoint: 'SecretsBroker',
      props: { caller: 'security-auto-analysis' },
    });

    // The bindings stay configured and hold their values; production no longer reads them.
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

  it('accepts binding callers and creates typed binding callback targets in production', () => {
    const manifest = Manifest.parse(config);

    expect(manifest.vars.SECURITY_CALLBACK_CREDENTIAL_ACCEPT).toBe('legacy-and-binding');
    expect(manifest.vars.SECURITY_CALLBACK_TARGET_AUTH).toBe('binding');
    expect(manifest.env?.dev.vars).not.toHaveProperty('SECURITY_CALLBACK_CREDENTIAL_ACCEPT');
    expect(manifest.env?.dev.vars).not.toHaveProperty('SECURITY_CALLBACK_TARGET_AUTH');
  });

  it('keeps local development on its own store names and off STS', () => {
    const dev = Manifest.parse(config).env?.dev;
    expect(dev).toBeDefined();

    expect(dev?.vars.ENVIRONMENT).toBe('development');
    expect(dev?.vars).not.toHaveProperty('SECRETS_SOURCE');
    expect(dev?.vars).not.toHaveProperty('SECRETS_COMPARE_ENABLED');
    expect(dev?.services.map(service => service.binding)).not.toContain('STS');
    expect(dev?.secrets_store_secrets?.map(entry => entry.secret_name).sort()).toEqual([
      'CALLBACK_TOKEN_SECRET_DEV',
      'INTERNAL_API_SECRET_DEV',
      'NEXTAUTH_SECRET_DEV',
    ]);
  });
});
