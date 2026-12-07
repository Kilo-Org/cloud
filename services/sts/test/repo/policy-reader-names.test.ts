import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { experimental_readRawConfig } from 'wrangler';
import { PolicySchema } from '../../src/policy/schema';
import { repoRoot, shippedPolicyDocuments } from './repo';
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
 * in another repository); `o11y`, `audit-relay` and
 * `cloudflare-webhook-agent-ingest` declare no map at all — their names are a type union, one name
 * per binding, no table to copy — so their own suites cover them.
 */

/** The map shapes a reader may declare; a source file carries at most one of them. */
const BINDINGS_MAPS = [
  /^(?:export )?const BINDINGS = \{/m,
  /^(?:export )?const SECRETS_STORE_BINDINGS = \{/m,
];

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
 * Names a reader still maps while its shipped policy grants no such secret. All six keep
 * `INTERNAL_API_SECRET` for a non-production shared-key arm: `session-ingest` for local `pnpm dev`
 * (`SESSION_INGEST_CALLER_ACCEPT=legacy-only` against the loopback broker), `auto-routing` for its
 * sender switches, `kilo-code-review-worker` for its `legacy` caller arm, `user-data-export`
 * for its `INTERNAL_CREDENTIAL_ACCEPT` shared-key admission arm, `cloud-agent-next` for its
 * local `pnpm dev` and e2e profiles and `auto-routing-benchmark` for its local
 * `BENCHMARK_CASE_GATEWAY_AUTH=legacy` assignment signing. Production mints every bot token at
 * UTS and pins the STS sender, so the policy grants none of them.
 */
const LOCAL_ONLY_READER_NAMES: Readonly<Record<string, readonly string[]>> = {
  'session-ingest': ['INTERNAL_API_SECRET'],
  'auto-routing': ['INTERNAL_API_SECRET'],
  'kilo-code-review-worker': ['INTERNAL_API_SECRET'],
  'user-data-export': ['INTERNAL_API_SECRET'],
  'cloud-agent-next': ['INTERNAL_API_SECRET'],
  'auto-routing-benchmark': ['INTERNAL_API_SECRET'],
  'kilo-ai-attribution': ['AI_ATTRIBUTION_ADMIN_SECRET'],
};

/**
 * Grants that outlive their reader by exactly one rollout window. The Worker now reads each name
 * from a plain `vars` entry, but `deploy-workers.yml` deploys `services/sts` before the Worker, so
 * dropping the grant in the same change would fail the deployment still reading its bundle. Phase 2
 * removes the name from both this table and the policy once that deployment is gone.
 */
const PHASE1_RETIRING_GRANTS: Readonly<Record<string, readonly string[]>> = {
  'cloudflare-scim-sync': ['WORKOS_CLIENT_ID'],
  'git-token-service': ['BITBUCKET_CLIENT_ID'],
};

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
  for (const [workload, dir] of dirOf) {
    const file = join(dir, 'src/secrets.ts');
    if (!existsSync(join(repoRoot, file))) continue;
    const entries = bindingEntries(readFileSync(join(repoRoot, file), 'utf8'));
    if (entries !== null) readerOf.set(workload, entries);
  }

  const policies = shippedPolicyDocuments()
    .map(({ file, document }) => ({ file, policy: PolicySchema.parse(document) }))
    .filter(({ policy }) => policy.identity.kind === 'worker-binding');

  it('reads at least one reader, so a parse change cannot make the check vacuous', () => {
    expect(readerOf.size).toBeGreaterThan(0);
  });

  for (const { file, policy } of policies) {
    const reader = readerOf.get(policy.workload);
    // No map in either shape: the reader names its secrets one per binding, so its own suite is
    // the only place that can pin them.
    if (reader === undefined) continue;
    it(`${file} grants exactly the names ${policy.workload} reads`, () => {
      const retiring = PHASE1_RETIRING_GRANTS[policy.workload] ?? [];
      const names = reader
        .map(([stsName]) => stsName)
        .filter(name => !(LOCAL_ONLY_READER_NAMES[policy.workload] ?? []).includes(name));
      const grants = policy.secrets.filter(name => !retiring.includes(name));
      expect(names.sort()).toEqual([...grants].sort());
    });
  }

  it('keeps every Phase 1 retiring grant granted until Phase 2 drops it', () => {
    const missing = Object.entries(PHASE1_RETIRING_GRANTS).flatMap(([workload, names]) => {
      const policy = policies.find(candidate => candidate.policy.workload === workload)?.policy;
      return names
        .filter(name => !(policy?.secrets ?? []).includes(name))
        .map(name => `${workload}:${name}`);
    });
    expect(missing).toEqual([]);
  });

  it('keeps every local-only reader name while its reader still declares it', () => {
    const unknown = Object.entries(LOCAL_ONLY_READER_NAMES).flatMap(([workload, names]) =>
      names
        .filter(name => !(readerOf.get(workload) ?? []).some(([declared]) => declared === name))
        .map(name => `${workload}:${name}`)
    );
    expect(unknown).toEqual([]);
  });

  it.each([
    ['cloudflare-security-sync', []],
    ['container-usage-meter', ['CONTAINER_BILLING_CLOUD_AGENT_USER_IDS']],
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
