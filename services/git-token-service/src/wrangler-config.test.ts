import { fileURLToPath } from 'node:url';
import { GIT_TOKEN_SERVICE_PRODUCTION_ORIGIN } from '@kilocode/sts-contracts';
import { describe, expect, it } from 'vitest';
import { unstable_readConfig } from 'wrangler';

// Resolves the effective config Wrangler deploys, inheritance applied, rather
// than the raw file, so a key the environment silently inherits is caught too.
const config = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href);

const PRODUCTION_HYPERDRIVE = '624ec80650dd414199349f4e217ddb10';
const PRODUCTION_TOKEN_CACHE = 'ab4d777d134a43248639044613ea29ef';
const PRODUCTION_HOST = 'git-token-service.kilosessions.ai';
const LOCAL_DATABASE = 'postgres://postgres:postgres@localhost:5432/postgres';

describe('git-token-service wrangler.jsonc', () => {
  it('renders production on the STS secret source with unchanged resources', () => {
    const production = unstable_readConfig({ config });

    expect(production.name).toBe('git-token-service');
    expect(production.targetEnvironment).toBeUndefined();
    expect(production.workers_dev).toBe(false);
    expect(production.preview_urls).toBe(false);
    expect(production.compatibility_flags).toContain('global_fetch_strictly_public');
    expect(production.vars?.SECRETS_SOURCE).toBeUndefined();
    expect(production.vars?.GIT_TOKEN_DEV_SECRET_BINDINGS).toBeUndefined();
    expect(production.vars?.SECRETS_COMPARE_ENABLED).toBeUndefined();
    expect(production.vars).toMatchObject({
      GITHUB_APP_ID: '2193792',
      GITHUB_APP_CLIENT_ID: 'Iv23liqBUYl6hSadD9Us',
      GITHUB_LITE_APP_ID: '2745442',
    });
    expect(production.vars?.BITBUCKET_CLIENT_ID).toBe('Jc3XkYW8EsEw8wGIu5j8CE3J0HjFN2V5');
    expect(new URL(GIT_TOKEN_SERVICE_PRODUCTION_ORIGIN).hostname).toBe(PRODUCTION_HOST);
    expect(production.vars?.STS_RESOURCE_ORIGIN).toBe(GIT_TOKEN_SERVICE_PRODUCTION_ORIGIN);
    expect(production.routes).toEqual([
      { pattern: PRODUCTION_HOST, zone_name: 'kilosessions.ai', custom_domain: true },
    ]);
    expect(production.kv_namespaces).toEqual([
      { binding: 'TOKEN_CACHE', id: PRODUCTION_TOKEN_CACHE },
    ]);
    expect(production.hyperdrive).toEqual([
      { binding: 'HYPERDRIVE', id: PRODUCTION_HYPERDRIVE, localConnectionString: LOCAL_DATABASE },
    ]);
    expect(production.secrets_store_secrets).toEqual([]);
  });

  it('uses the same AWS account and region for the signing binding and key checks', () => {
    const production = unstable_readConfig({ config });
    const account = production.vars?.GITHUB_COMMIT_SIGNING_KMS_ACCOUNT_ID;
    const region = production.vars?.GITHUB_COMMIT_SIGNING_KMS_REGION;
    if (typeof account !== 'string') throw new Error('Missing signing account ID');
    expect(account).toMatch(/^\d{12}$/);
    expect(region).toBeTruthy();
    expect(production.federated_credentials).toContainEqual(
      expect.objectContaining({
        binding: 'GITHUB_COMMIT_SIGNING_KMS',
        provider: 'aws',
        role_arn: `arn:aws:iam::${account}:role/git-signing-signer`,
        region,
      })
    );
  });

  it('keeps env.dev local: no ingress and no production Hyperdrive', () => {
    const dev = unstable_readConfig({ config, env: 'dev' });

    expect(dev.name).toBe('git-token-service-dev');
    expect(dev.targetEnvironment).toBe('dev');
    expect(dev.workers_dev).toBe(false);
    expect(dev.preview_urls).toBe(false);
    expect(dev.federated_credentials).toEqual([]);
    expect(dev.routes).toEqual([]);
    expect(dev.route).toBeUndefined();
    // `local-only` names no Hyperdrive resource; local dev uses the loopback database.
    expect(dev.hyperdrive).toEqual([
      { binding: 'HYPERDRIVE', id: 'local-only', localConnectionString: LOCAL_DATABASE },
    ]);
    expect(dev.vars?.SECRETS_SOURCE).toBeUndefined();
    expect(dev.vars?.GIT_TOKEN_DEV_SECRET_BINDINGS).toBe('true');
    expect(dev.vars?.WORKER_ENV).toBe('development');
    expect(dev.vars?.SECRETS_COMPARE_ENABLED).toBeUndefined();
    expect(dev.vars?.GITHUB_APP_ID).toBeUndefined();
    expect(dev.vars?.GITHUB_APP_CLIENT_ID).toBeUndefined();
    expect(dev.vars?.GITHUB_LITE_APP_ID).toBeUndefined();
    // The public client ID is a var in every block, so `wrangler dev --env dev` keeps refresh defined.
    expect(dev.vars?.BITBUCKET_CLIENT_ID).toBe('local-bitbucket-client-id');

    expect(dev.vars).not.toHaveProperty('BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID');
    expect(dev.secrets_store_secrets).not.toContainEqual(
      expect.objectContaining({ binding: 'BITBUCKET_CLIENT_ID' })
    );
    expect(dev.vars).not.toHaveProperty('BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY');
    expect(dev.secrets_store_secrets).not.toContainEqual(
      expect.objectContaining({ binding: 'BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID' })
    );
    const rendered = JSON.stringify(dev);
    for (const absentValue of [
      PRODUCTION_HYPERDRIVE,
      PRODUCTION_TOKEN_CACHE,
      PRODUCTION_HOST,
      'kilosessions.ai',
      'custom_domain',
    ]) {
      expect(rendered).not.toContain(absentValue);
    }
  });

  it('refuses an undeclared environment instead of rendering production', () => {
    // Wrangler's own reason when `env` is declared but has no section of that name.
    expect(() => unstable_readConfig({ config, env: 'preview' })).toThrow(
      'No environment found in configuration with name "preview".'
    );
  });
});
