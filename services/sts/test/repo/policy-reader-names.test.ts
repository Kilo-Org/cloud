import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { WORKER_SECRET_CONTRACTS } from '@kilocode/sts-contracts';
import { describe, expect, it } from 'vitest';
import { experimental_readRawConfig } from 'wrangler';
import { parsePolicySources } from '../../src/policy/load';
import { effectivePolicy, PolicySchema } from '../../src/policy/schema';
import {
  deriveWorkerSecretPolicyGrants,
  renderWorkerSecretsModule,
} from '../../scripts/compile-policies.mjs';
import { repoRoot, shippedPolicySources } from './repo';
import { parseWorkerConfig, workerConfigPaths, type WorkerConfig } from './worker-configs';

/**
 * A Worker that reads its runtime secrets through STS declares them in one place: the `BINDINGS`
 * map in its `src/secrets.ts`. Each entry is `STS lookup name -> the binding the deployment reads
 * today`; the lookup name is canonical (no environment suffix) and is both what the reader asks STS
 * for and what the policy grants, so it is the Infisical target. An entry's binding may be an
 * alias of that name (a prefixed or legacy binding name).
 *
 * The three artefacts must agree one-to-one:
 * - the policy's `secrets` list,
 * - the reader's map keys,
 * - and the wrangler manifest: an entry's binding may never be a `vars` entry, and where the
 *   manifest declares a Secrets Store binding of that name, its `secret_name` is the name the
 *   lookup name denotes — that name, or that name behind a manager prefix — with or without the
 *   `_PROD` suffix the first entries used.
 *
 * A name present in one place and absent from another fails only at cutover: the legacy read keeps
 * working while `sts` answers `not_granted`.
 *
 * Readers declare one of two map shapes and both are checked the same way: `BINDINGS` (the
 * canonical name an STS reader asks for) and the earlier `SECRETS_STORE_BINDINGS`, which main's
 * `notifications` reader still uses, so a sibling batch that has not renamed its map yet is
 * checked instead of failing the parse. `bouncer-watch` has no `src/secrets.ts` here (it lives
 * in another repository); `audit-relay` declares no map at all — its names are a type union, one
 * name per binding, no table to copy — so its own suite covers it.
 */

/** The map shapes a reader may declare; a source file carries at most one of them. */
const BINDINGS_MAPS = [
  /^(?:export )?const BINDINGS = \{/m,
  /^(?:export )?const SECRETS_STORE_BINDINGS = \{/m,
];

/** The optional map from a reader's lookup name to the canonical STS name it prefers. */
const CANONICAL_STS_MAP = /^(?:export )?const CANONICAL_STS_NAMES(?::[^=]+)? = \{/m;

/** The map's entries of a source file, or null when it declares no such map. */
function bindingEntries(source: string): Array<[stsName: string, binding: string]> | null {
  for (const start of BINDINGS_MAPS) {
    const found = start.exec(source);
    if (found === null) continue;
    const end = source.indexOf('} as const;', found.index);
    if (end === -1)
      throw new Error(`a map matching ${String(start)} without an \`} as const;\` end`);
    const body = source.slice(found.index, end);
    return [...body.matchAll(/^\s*([A-Z][A-Z0-9_]*): '([A-Z][A-Z0-9_]*)',/gm)].map(match => [
      match[1],
      match[2],
    ]);
  }
  return null;
}

/** The canonical lookup entries of a source file, or null when it maps no canonical names. */
function canonicalEntries(source: string): Array<[name: string, canonicalName: string]> | null {
  const found = CANONICAL_STS_MAP.exec(source);
  if (found === null) return null;
  const end = source.indexOf('};', found.index);
  if (end === -1)
    throw new Error(`a map matching ${String(CANONICAL_STS_MAP)} without a \`};\` end`);
  const body = source.slice(found.index, end);
  return [...body.matchAll(/^\s*([A-Z][A-Z0-9_]*): '([A-Z][A-Z0-9_]*)',/gm)].map(match => [
    match[1],
    match[2],
  ]);
}

/**
 * The config a directory deploys from. A file named anything else — `wrangler.test.jsonc`,
 * `wrangler.dev.jsonc`, `wrangler.e2e-workers.jsonc` — is a harness: it carries its own `name` and
 * usually no store entries, so including it would register a workload no policy grants and make
 * the manifest check read the harness instead of the deployment.
 */
const DEPLOYMENT_CONFIGS: Readonly<Record<string, true>> = {
  'wrangler.jsonc': true,
  'wrangler.json': true,
  'wrangler.toml': true,
};

/**
 * Names a reader still maps while its shipped policy grants no such secret. The migrated Workers
 * declare theirs in `WORKER_SECRET_CONTRACTS`; the remaining readers keep `INTERNAL_API_SECRET` or
 * `NEXTAUTH_SECRET` for a non-production arm: `kilo-code-review-worker` for its `legacy` caller
 * arm, `cloud-agent-next` for its local `pnpm dev` and e2e profiles, `auto-routing-benchmark` for
 * its local assignment signing, and `git-token-service` for its local shared-key git assertion.
 * Production mints every bot token at UTS and pins the STS sender, so the policy grants none of
 * them.
 */
const LOCAL_ONLY_READER_NAMES: Readonly<Record<string, readonly string[]>> = {
  'kilo-code-review-worker': ['INTERNAL_API_SECRET'],
  'cloudflare-gmail-push': ['INTERNAL_API_SECRET'],
  'cloud-agent-next': ['INTERNAL_API_SECRET'],
  'auto-routing-benchmark': ['INTERNAL_API_SECRET'],
  'git-token-service': ['NEXTAUTH_SECRET'],
};

const migratedContracts = Object.entries(WORKER_SECRET_CONTRACTS);

function localOnlyReaderNames(workload: string): readonly string[] {
  if (workload in WORKER_SECRET_CONTRACTS) {
    return WORKER_SECRET_CONTRACTS[workload as keyof typeof WORKER_SECRET_CONTRACTS]
      .localOnlyReaderNames;
  }
  return LOCAL_ONLY_READER_NAMES[workload] ?? [];
}

/** Every deployable Worker config, by the directory it is deployed from, and by its top-level name. */
function configs(): { byDir: Map<string, WorkerConfig>; dirOf: Map<string, string> } {
  const byDir = new Map<string, WorkerConfig>();
  const dirOf = new Map<string, string>();
  for (const path of workerConfigPaths(repoRoot)) {
    if (DEPLOYMENT_CONFIGS[basename(path)] !== true) continue;
    // Wrangler's own JSON, JSONC and TOML parser, the one a deploy uses.
    const raw = experimental_readRawConfig({ config: join(repoRoot, path) }).rawConfig;
    const parsed = parseWorkerConfig(path, raw);
    const dir = dirname(path);
    byDir.set(dir, parsed);
    if (parsed.config.name !== undefined) dirOf.set(parsed.config.name, dir);
  }
  return { byDir, dirOf };
}

describe('policy secrets match the reader that serves them', () => {
  const { byDir, dirOf } = configs();
  const readerOf = new Map<string, Array<[string, string]>>();
  const canonicalOf = new Map<string, Array<[string, string]>>();
  for (const [workload, contract] of migratedContracts) {
    if ('bindings' in contract) readerOf.set(workload, Object.entries(contract.bindings));
    if ('canonicalStsNames' in contract) {
      canonicalOf.set(workload, Object.entries(contract.canonicalStsNames));
    }
  }
  for (const [workload, dir] of dirOf) {
    const file = join(dir, 'src/secrets.ts');
    if (!existsSync(join(repoRoot, file))) continue;
    const source = readFileSync(join(repoRoot, file), 'utf8');
    const entries = bindingEntries(source);
    if (entries !== null) readerOf.set(workload, entries);
    const canonical = canonicalEntries(source);
    if (canonical !== null) canonicalOf.set(workload, canonical);
  }

  const policies = Object.entries(parsePolicySources(shippedPolicySources()))
    .map(([file, document]) => ({ file, policy: PolicySchema.parse(document) }))
    .filter(({ policy }) => policy.identity.kind === 'worker-binding');

  it('reads at least one reader, so a parse change cannot make the check vacuous', () => {
    expect(readerOf.size).toBeGreaterThan(0);
  });

  it('reads at least one canonical lookup, so a parse change cannot make the check vacuous', () => {
    expect(canonicalOf.size).toBeGreaterThan(0);
  });

  it('keeps the generated worker secret grants in sync with the shipped policy YAML sources', () => {
    const grants = deriveWorkerSecretPolicyGrants(parsePolicySources(shippedPolicySources()));
    const expected = renderWorkerSecretsModule(grants);
    const generated = readFileSync(
      join(repoRoot, 'packages/sts-contracts/src/worker-secrets.generated.ts'),
      'utf8'
    );
    expect(generated).toBe(expected);
  });

  it('registers cloudflare-webhook-agent-ingest with its reader bindings and canonical lookup', () => {
    expect(WORKER_SECRET_CONTRACTS['cloudflare-webhook-agent-ingest']).toEqual({
      baseSecrets: ['CALLBACK_TOKEN_SECRET', 'NEXTAUTH_SECRET'],
      productionSecrets: ['CODE_REVIEW_CALLBACK_TOKEN_SECRET'],
      aliases: {},
      bindings: {
        INTERNAL_API_SECRET: 'INTERNAL_API_SECRET',
        CALLBACK_TOKEN_SECRET: 'CALLBACK_TOKEN_SECRET',
        NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
      },
      canonicalStsNames: {
        CALLBACK_TOKEN_SECRET: 'CODE_REVIEW_CALLBACK_TOKEN_SECRET',
      },
      localOnlySecrets: [],
      localOnlyReaderNames: ['INTERNAL_API_SECRET'],
    });
  });

  for (const [workload, contract] of migratedContracts) {
    it(`${workload}'s shipped policy matches the shared secret contract`, () => {
      const entry = policies.find(candidate => candidate.policy.workload === workload);
      if (entry === undefined) throw new Error(`no shipped policy for ${workload}`);
      const { policy } = entry;
      const localOnlySecrets = policy.localOnlySecrets ?? [];
      const baseSecrets = policy.secrets.filter(name => !localOnlySecrets.includes(name));
      expect([...baseSecrets].sort()).toEqual([...contract.baseSecrets].sort());
      expect([...localOnlySecrets].sort()).toEqual([...contract.localOnlySecrets].sort());
      const production = policy.environmentGrants.production;
      expect([...(production?.secrets ?? [])].sort()).toEqual(
        [...contract.productionSecrets].sort()
      );
      expect(production?.aliases ?? {}).toEqual(contract.aliases);
    });
  }

  for (const { file, policy } of policies) {
    const reader = readerOf.get(policy.workload);
    const canonical = canonicalOf.get(policy.workload);
    // No map in either shape: the reader names its secrets one per binding, so its own suite is
    // the only place that can pin them.
    if (reader === undefined) {
      if (canonical === undefined) continue;
      it(`${file} grants ${policy.workload}'s canonical lookup names in production`, () => {
        const production = effectivePolicy(policy, 'production');
        const missing = canonical
          .map(([, canonicalName]) => canonicalName)
          .filter(name => !production.secrets.includes(name));
        expect(missing).toEqual([]);
      });
      continue;
    }
    it(`${file} grants exactly the names ${policy.workload} reads`, () => {
      const names = reader
        .map(([stsName]) => stsName)
        .filter(name => !localOnlyReaderNames(policy.workload).includes(name));
      const canonicalNames = (canonical ?? []).map(([, canonicalName]) => canonicalName);
      const granted = effectivePolicy(policy, 'production').secrets;
      expect([...names, ...canonicalNames].sort()).toEqual([...granted].sort());
    });
    if (canonical === undefined) continue;
    it(`${policy.workload} maps canonical names only for declared lookups`, () => {
      const unknown = canonical
        .map(([name]) => name)
        .filter(name => !reader.some(([declared]) => declared === name));
      expect(unknown).toEqual([]);
    });
  }

  it('keeps every local-only reader name while its reader still declares it', () => {
    const unknown = [
      ...Object.entries(LOCAL_ONLY_READER_NAMES),
      ...migratedContracts.map(
        ([workload, contract]) => [workload, contract.localOnlyReaderNames] as const
      ),
    ].flatMap(([workload, names]) =>
      names
        .filter(name => !(readerOf.get(workload) ?? []).some(([declared]) => declared === name))
        .map(name => `${workload}:${name}`)
    );
    expect(unknown).toEqual([]);
  });

  it.each([
    ['cloudflare-security-sync', []],
    ['container-usage-meter', []],
  ])('limits %s to its explicit bundle grants', (workload, names) => {
    const entry = policies.find(candidate => candidate.policy.workload === workload);
    if (entry === undefined) throw new Error(`no shipped policy for ${workload}`);
    expect(entry.policy.environments).toEqual(['production']);
    expect(entry.policy.secrets).toEqual(names);
  });

  for (const [workload, reader] of readerOf) {
    it(`${workload} maps each lookup name to a secret of its own manifest`, () => {
      const dir = dirOf.get(workload);
      const worker = dir === undefined ? undefined : byDir.get(dir);
      if (worker === undefined) throw new Error(`${workload} has no config`);
      const vars = new Set(Object.keys(worker.config.vars ?? {}));
      const storeEntries = worker.config.secrets_store_secrets ?? [];
      expect(new Set(reader.map(([stsName]) => stsName)).size).toBe(reader.length);
      for (const [stsName, binding] of reader) {
        expect(vars.has(binding), `${workload}: ${binding} is a var, not a secret`).toBe(false);
        // A Secrets Store binding is in the manifest, and the entry behind it must hold the secret
        // the lookup name denotes: its own name, or that name behind a manager prefix
        // (`NOTIFICATIONS_APNS_PRIVATE_KEY` reads `APNS_PRIVATE_KEY`). Either may carry the `_PROD`
        // suffix the first entries used. A row that would copy an unrelated secret fails here
        // instead of at cutover. A plain Worker secret (`wrangler secret put`) has no manifest
        // entry at all: only the deployment holds it, and the Worker's own reader suite pins the
        // binding names it reads.
        const entry = storeEntries.find(secret => secret.binding === binding);
        if (entry !== undefined) {
          const base = entry.secret_name.endsWith('_PROD')
            ? entry.secret_name.slice(0, -'_PROD'.length)
            : entry.secret_name;
          expect(
            base === stsName || stsName.endsWith(`_${base}`),
            `${workload}: ${stsName} -> ${binding} stores ${entry.secret_name}`
          ).toBe(true);
        }
      }
    });
  }

  it('serves every reader from an active policy', () => {
    const granted = new Set(policies.map(({ policy }) => policy.workload));
    expect([...readerOf.keys()].filter(workload => !granted.has(workload))).toEqual([]);
  });
});
