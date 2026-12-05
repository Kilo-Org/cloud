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
 *   `_PROD` suffix the first entries used, except a row whose store entry names the resource after
 *   the lookup name (`STORE_SUFFIX_EXCEPTIONS`, kept to one explicit row per secret).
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

/**
 * The store entries whose name carries a resource suffix instead of a manager prefix, so the rule
 * below cannot derive them. Listed one row at a time: an entry is accepted only when its
 * `secret_name` is exactly the value here, never because it merely shares the canonical name's
 * prefix, which would let a row copy another app's key of the same name.
 */
const STORE_SUFFIX_EXCEPTIONS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  // kilo-chat reads the media bucket's dedicated R2 token, not the account-wide one.
  'kilo-chat': {
    R2_ACCESS_KEY_ID: 'R2_ACCESS_KEY_ID_KILOCHAT_MEDIA',
    R2_SECRET_ACCESS_KEY: 'R2_SECRET_ACCESS_KEY_KILOCHAT_MEDIA',
  },
};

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
 * `BENCHMARK_CASE_GATEWAY_AUTH=legacy` assignment signing. `auto-routing-benchmark` also keeps
 * `BOT_TOKEN_MINT_SECRET` for its local `BENCHMARK_BOT_MINT_SENDER_AUTH=legacy` Web mint.
 * Production mints every bot token at UTS and pins the STS sender, so the policy grants none of
 * them.
 */
const LOCAL_ONLY_READER_NAMES: Readonly<Record<string, readonly string[]>> = {
  'session-ingest': ['INTERNAL_API_SECRET'],
  'auto-routing': ['INTERNAL_API_SECRET'],
  'kilo-code-review-worker': ['INTERNAL_API_SECRET'],
  'user-data-export': ['INTERNAL_API_SECRET'],
  'cloud-agent-next': ['INTERNAL_API_SECRET'],
  'auto-routing-benchmark': ['BOT_TOKEN_MINT_SECRET', 'INTERNAL_API_SECRET'],
};

/** Names a shipped policy keeps for a deployment the current reader does not serve (rollback). */
const ROLLBACK_ONLY_POLICY_NAMES: Readonly<Record<string, readonly string[]>> = {
  // The previous Attribution deployment still needs its old bundle name during rollback.
  'kilo-ai-attribution': ['ADMIN_SECRET'],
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
      const names = reader
        .map(([stsName]) => stsName)
        .filter(name => !(LOCAL_ONLY_READER_NAMES[policy.workload] ?? []).includes(name))
        .concat(ROLLBACK_ONLY_POLICY_NAMES[policy.workload] ?? []);
      expect(names.sort()).toEqual([...policy.secrets].sort());
    });
  }

  it('keeps every local-only reader name while its reader still declares it', () => {
    const unknown = Object.entries(LOCAL_ONLY_READER_NAMES).flatMap(([workload, names]) =>
      names
        .filter(name => !(readerOf.get(workload) ?? []).some(([declared]) => declared === name))
        .map(name => `${workload}:${name}`)
    );
    expect(unknown).toEqual([]);
  });

  it('keeps every rollback-only policy name while its policy still grants it', () => {
    const granted = new Map(policies.map(({ policy }) => [policy.workload, policy.secrets]));
    const unknown = Object.entries(ROLLBACK_ONLY_POLICY_NAMES).flatMap(([workload, names]) =>
      names
        .filter(name => !(granted.get(workload) ?? []).includes(name))
        .map(name => `${workload}:${name}`)
    );
    expect(unknown).toEqual([]);
  });

  // A Worker with no bundle reader is skipped above, so a re-granted secret would go unnoticed.
  it.each(['container-usage-meter', 'cloudflare-security-sync'])(
    'grants %s no secret while it declares no bundle reader',
    workload => {
      const entry = policies.find(candidate => candidate.policy.workload === workload);
      if (entry === undefined) throw new Error(`no shipped policy for ${workload}`);
      expect(entry.policy.environments).toEqual(['production']);
      expect(entry.policy.secrets).toEqual([]);
    }
  );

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
        const exception = STORE_SUFFIX_EXCEPTIONS[workload]?.[stsName];
        const entry = storeEntries.find(secret => secret.binding === binding);
        if (exception !== undefined) {
          // A named row must be spent: a rename of the store entry or of the binding fails here
          // instead of leaving the exception accepted but unchecked.
          expect(
            entry,
            `${workload}: ${stsName} names ${exception} but the manifest has no store entry for ${binding}`
          ).toBeDefined();
        }
        if (entry !== undefined) {
          if (exception !== undefined) {
            // Named row: the entry is that exact secret, not merely one sharing the name's prefix.
            expect(
              entry.secret_name,
              `${workload}: ${stsName} -> ${binding} stores ${entry.secret_name}`
            ).toBe(exception);
          } else {
            const base = entry.secret_name.endsWith('_PROD')
              ? entry.secret_name.slice(0, -'_PROD'.length)
              : entry.secret_name;
            expect(
              base === stsName || stsName.endsWith(`_${base}`),
              `${workload}: ${stsName} -> ${binding} stores ${entry.secret_name}`
            ).toBe(true);
          }
        }
      }
    });
  }

  it('names a store exception only for a row its reader declares', () => {
    const unknown = Object.entries(STORE_SUFFIX_EXCEPTIONS).flatMap(([workload, rows]) =>
      Object.keys(rows)
        .filter(stsName => !(readerOf.get(workload) ?? []).some(([name]) => name === stsName))
        .map(stsName => `${workload}:${stsName}`)
    );
    expect(unknown).toEqual([]);
  });

  it('serves every reader from an active policy', () => {
    const granted = new Set(policies.map(({ policy }) => policy.workload));
    expect([...readerOf.keys()].filter(workload => !granted.has(workload))).toEqual([]);
  });
});
