import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { experimental_readRawConfig } from 'wrangler';
import { secretsSource, type KiloOpsSecretName } from '../../../kilo-ops/src/secrets';
import { PolicySchema, type Policy } from '../../src/policy/schema';
import { repoRoot, shippedPolicyDocuments } from './repo';
import { parseWorkerConfig } from './worker-configs';

const WORKLOAD = 'kilo-ops';
const CONFIG_PATH = 'services/kilo-ops/wrangler.jsonc';

/** No policy secret may carry an environment suffix (src/policy/schema.ts): the folder picks it. */
const ENVIRONMENT_SUFFIX = /_(PROD|PRODUCTION|STAGING|DEV|DEVELOPMENT)$/;

/** The reader's own name union: a name outside it is a type error here, not a runtime failure. */
const NAMES: readonly KiloOpsSecretName[] = ['O11Y_CF_AE_API_TOKEN', 'GF_SECRET_KEY'];

/**
 * The entry the `dev` block reads, by binding. It has to exist in the account's Secrets Store
 * before `wrangler deploy --env dev` works, and it may not hold a production value: a config that
 * binds STS may not read a production-named store secret from a non-production block
 * (worker-configs.ts). Nothing else is bound there: no dev-scoped Analytics Engine token has been
 * minted, so dev runs that proxy off (src/worker.ts, `readSecretState`).
 */
const EXPECTED_DEV_ENTRIES: readonly { binding: string; secret_name: string }[] = [
  { binding: 'GF_SECRET_KEY', secret_name: 'GF_SECRET_KEY_DEV' },
];

/**
 * Reads a config with Wrangler's own JSON, JSONC and TOML parser, the one a deploy uses. It lives
 * in this test file because wrangler's published types re-export from `@cloudflare/workers-utils`,
 * which wrangler does not ship, so type-aware lint sees the function as `error` typed everywhere
 * but `*.test.ts`.
 */
const readWorkerConfig = (path: string) =>
  parseWorkerConfig(path, experimental_readRawConfig({ config: join(repoRoot, path) }).rawConfig);

function shippedPolicies(): Policy[] {
  return shippedPolicyDocuments().map(({ document }) => PolicySchema.parse(document));
}

function shippedPolicy(workload: string): Policy {
  const found = shippedPolicies().find(policy => policy.workload === workload);
  if (found === undefined) throw new Error(`no shipped policy for ${workload}`);
  return found;
}

describe('kilo-ops secret sources', () => {
  it('binds STS in production and keeps only a development Grafana store binding', () => {
    const policy = shippedPolicy(WORKLOAD);
    expect(policy.identity.kind).toBe('worker-binding');
    expect(policy.environments).toEqual(['production']);

    // Policy <-> reader: every policy entry is a name the reader serves, exactly once, canonical.
    expect([...policy.secrets].sort(), WORKLOAD).toEqual([...NAMES].sort());
    for (const name of NAMES) {
      expect(name, `${WORKLOAD}: ${name}`).toMatch(/^[A-Z][A-Z0-9_]*$/);
      expect(name, `${WORKLOAD}: ${name}`).not.toMatch(ENVIRONMENT_SUFFIX);
    }

    const { config } = readWorkerConfig(CONFIG_PATH);
    // Production admits only STS: the top-level profile has no source selector.
    expect(config.vars?.ENVIRONMENT).toBe('production');
    expect(config.vars).not.toHaveProperty('SECRETS_SOURCE');
    expect(secretsSource({ ENVIRONMENT: 'production' })).toBe('sts');
    const sts = (config.services ?? []).find(service => service.binding === 'STS');
    expect(sts?.service, WORKLOAD).toBe('sts');
    expect(sts?.entrypoint, WORKLOAD).toBe('SecretsBroker');
    expect(sts?.props?.caller, WORKLOAD).toBe(WORKLOAD);

    expect(config.secrets_store_secrets ?? [], WORKLOAD).toEqual([]);

    // The `dev` block binds exactly one dev-only store entry, for the Grafana key — nothing for the
    // Analytics Engine proxy, whose dev deployment runs off, and never a production name.
    const devEntries = config.env?.['dev']?.secrets_store_secrets ?? [];
    expect(
      devEntries
        .map(entry => ({ binding: entry.binding, secret_name: entry.secret_name }))
        .sort((a, b) => a.binding.localeCompare(b.binding)),
      WORKLOAD
    ).toEqual([...EXPECTED_DEV_ENTRIES].sort((a, b) => a.binding.localeCompare(b.binding)));
    for (const entry of devEntries) {
      expect(entry.secret_name, `${WORKLOAD}: dev ${entry.binding}`).toMatch(ENVIRONMENT_SUFFIX);
    }
  });
});
