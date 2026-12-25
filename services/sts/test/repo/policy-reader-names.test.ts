import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { WORKER_POLICY_SECRETS, type WorkerPolicyWorkload } from '@kilocode/sts-contracts';
import { describe, expect, it } from 'vitest';
import { experimental_readRawConfig } from 'wrangler';
import { effectivePolicy, PolicySchema } from '../../src/policy/schema';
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

/** A reader that derives its map from the compiled policy manifest with `workerSecretBindings`. */
const WORKER_SECRET_BINDINGS_CALL =
  /^(?:export )?const [A-Z][A-Z0-9_]*(?:\s*:\s*[^=]+?)?\s*=\s*workerSecretBindings\s*\(\s*(['"])([^'"]+)\1/m;

/** Any `workerSecretBindings(` call site, matched independently so an unparsed call fails closed. */
const WORKER_SECRET_BINDINGS_CALL_SITE = /\bworkerSecretBindings\s*\(/;

/** An import of `workerSecretBindings`, including an aliased one, so an unparsed call fails closed. */
const WORKER_SECRET_BINDINGS_IMPORT =
  /\bimport\s*(?:type\s*)?\{[^}]*\bworkerSecretBindings\b[^}]*\}\s*from\b/;

const LITERAL_ENTRY = /([A-Z][A-Z0-9_]*)\s*:\s*(['"])([A-Z][A-Z0-9_]*)\2/g;

/** The entries of an uppercase entry map, or throw when the literal holds anything else. */
function literalEntries(literal: string, label: string): Array<[string, string]> {
  const entries = [...literal.matchAll(LITERAL_ENTRY)].map((match): [string, string] => [
    match[1],
    match[3],
  ]);
  const residue = literal.replace(LITERAL_ENTRY, '').replace(/[{},\s]/g, '');
  if (residue !== '')
    throw new Error(`unparseable workerSecretBindings ${label}: unexpected ${residue}`);
  return entries;
}

/** The index of the `}` closing the object literal that opens at `open`. */
function closingBrace(source: string, open: number, label: string): number {
  let depth = 0;
  for (let index = open; index < source.length; index++) {
    if (source[index] === '{') depth++;
    else if (source[index] === '}') {
      depth--;
      if (depth === 0) return index;
    }
  }
  throw new Error(`unclosed ${label} object literal`);
}

/**
 * The options a `workerSecretBindings(workload, options)` call passes: only object-literal
 * `bindings` and `localOnly` maps. A dynamic argument, spread, variable or extra key throws so a
 * reader whose map cannot be read fails the guard instead of disappearing from it.
 */
function callOptionsEntries(body: string): {
  bindings: Array<[string, string]>;
  localOnly: Array<[string, string]>;
} {
  const clean = body.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '');
  const workload = /^\s*(['"])([^'"]+)\1/.exec(clean);
  if (workload === null) throw new Error('unparseable workerSecretBindings call: missing workload');
  const rest = clean.slice(workload[0].length).trim();
  if (rest === '') return { bindings: [], localOnly: [] };
  if (!rest.startsWith(',')) {
    throw new Error('unparseable workerSecretBindings call: expected options');
  }
  const options = rest.slice(1).trim().replace(/,\s*$/, '').trim();
  if (
    !options.startsWith('{') ||
    closingBrace(options, 0, 'workerSecretBindings options') !== options.length - 1
  ) {
    throw new Error('unparseable workerSecretBindings call: expected an options object literal');
  }
  const literal = options.slice(1, -1);
  const result: {
    bindings: Array<[string, string]>;
    localOnly: Array<[string, string]>;
  } = { bindings: [], localOnly: [] };
  const seen = new Set<string>();
  let cursor = 0;
  while (cursor < literal.length) {
    while (cursor < literal.length && /[\s,]/.test(literal[cursor]!)) cursor++;
    if (cursor >= literal.length) break;
    const key = /^(bindings|localOnly)\s*:\s*/.exec(literal.slice(cursor));
    if (key === null) {
      throw new Error(
        `unparseable workerSecretBindings options: unexpected ${literal.slice(cursor).trim()}`
      );
    }
    const name = key[1] as 'bindings' | 'localOnly';
    if (seen.has(name)) throw new Error(`duplicate workerSecretBindings ${name}`);
    seen.add(name);
    const open = cursor + key[0].length;
    if (literal[open] !== '{') {
      throw new Error(`unparseable workerSecretBindings ${name}: expected an object literal`);
    }
    const end = closingBrace(literal, open, `workerSecretBindings ${name}`);
    result[name] = literalEntries(literal.slice(open, end + 1), name);
    cursor = end + 1;
  }
  return result;
}

type ReaderBindings = {
  entries: Array<[stsName: string, binding: string]>;
  /** Present for a reader built with `workerSecretBindings`: its declared workload argument. */
  callWorkload?: string;
  overrideNames?: string[];
  localOnlyNames?: string[];
};

/** The bindings a `workerSecretBindings(workload, options)` call derives, or null when absent. */
function workerSecretBindingsReader(source: string): ReaderBindings | null {
  const found = WORKER_SECRET_BINDINGS_CALL.exec(source);
  if (found === null) {
    if (
      WORKER_SECRET_BINDINGS_CALL_SITE.test(source) ||
      WORKER_SECRET_BINDINGS_IMPORT.test(source)
    ) {
      throw new Error('unparseable workerSecretBindings call: expected a const declaration');
    }
    return null;
  }
  const callWorkload = found[2];
  const open = source.indexOf('(', found.index);
  let depth = 0;
  let end = -1;
  for (let index = open; index < source.length; index++) {
    if (source[index] === '(') depth++;
    else if (source[index] === ')') {
      depth--;
      if (depth === 0) {
        end = index;
        break;
      }
    }
  }
  if (end === -1) throw new Error('unclosed workerSecretBindings call');
  const body = source.slice(open + 1, end);
  const { bindings: overrides, localOnly } = callOptionsEntries(body);
  const policyNames: readonly string[] =
    WORKER_POLICY_SECRETS[callWorkload as WorkerPolicyWorkload] ?? [];
  const map = new Map<string, string>(
    policyNames.map((name): [string, string] => [
      name,
      overrides.find(([key]) => key === name)?.[1] ?? name,
    ])
  );
  for (const [name, binding] of localOnly) map.set(name, binding);
  return {
    entries: [...map],
    callWorkload,
    overrideNames: overrides.map(([name]) => name),
    localOnlyNames: localOnly.map(([name]) => name),
  };
}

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
 * Names a reader still maps while its shipped policy grants no such secret. All seven keep
 * `INTERNAL_API_SECRET` or `NEXTAUTH_SECRET` for a non-production arm: `session-ingest` for local
 * `pnpm dev` (`SESSION_INGEST_CALLER_ACCEPT=legacy-only` against the loopback broker), `auto-routing`
 * for its sender switches, `kilo-code-review-worker` for its `legacy` caller arm, `user-data-export`
 * for its non-production shared-key admission arm, `cloud-agent-next` for its
 * local `pnpm dev` and e2e profiles, `auto-routing-benchmark` for its local assignment signing,
 * and `git-token-service` for its local shared-key git assertion. Production mints every bot token at UTS
 * and pins the STS sender, so the policy grants none of them.
 */
const LOCAL_ONLY_READER_NAMES: Readonly<Record<string, readonly string[]>> = {
  'session-ingest': ['INTERNAL_API_SECRET'],
  'auto-routing': ['INTERNAL_API_SECRET'],
  'kilo-code-review-worker': ['INTERNAL_API_SECRET'],
  'cloudflare-gmail-push': ['INTERNAL_API_SECRET'],
  'kiloclaw-inbound-email': ['INTERNAL_API_SECRET'],
  'user-data-export': ['INTERNAL_API_SECRET'],
  'cloud-agent-next': ['INTERNAL_API_SECRET'],
  'auto-routing-benchmark': ['INTERNAL_API_SECRET'],
  'kilo-ai-attribution': ['AI_ATTRIBUTION_ADMIN_SECRET'],
  'git-token-service': ['NEXTAUTH_SECRET'],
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
  const readerOf = new Map<string, ReaderBindings>();
  const canonicalOf = new Map<string, Array<[string, string]>>();
  for (const [workload, dir] of dirOf) {
    const file = join(dir, 'src/secrets.ts');
    if (!existsSync(join(repoRoot, file))) continue;
    const source = readFileSync(join(repoRoot, file), 'utf8');
    const derived = workerSecretBindingsReader(source);
    if (derived !== null) readerOf.set(workload, derived);
    else {
      const entries = bindingEntries(source);
      if (entries !== null) readerOf.set(workload, { entries });
    }
    const canonical = canonicalEntries(source);
    if (canonical !== null) canonicalOf.set(workload, canonical);
  }

  const policies = shippedPolicyDocuments()
    .map(({ file, document }) => ({ file, policy: PolicySchema.parse(document) }))
    .filter(({ policy }) => policy.identity.kind === 'worker-binding');

  it('reads at least one reader, so a parse change cannot make the check vacuous', () => {
    expect(readerOf.size).toBeGreaterThan(0);
  });

  it('reads at least one canonical lookup, so a parse change cannot make the check vacuous', () => {
    expect(canonicalOf.size).toBeGreaterThan(0);
  });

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
    if (reader.callWorkload !== undefined) {
      it(`${file} derives its binding map from the ${policy.workload} policy`, () => {
        expect(reader.callWorkload).toBe(policy.workload);
        const unknownOverrides = (reader.overrideNames ?? []).filter(
          name => !policy.secrets.includes(name)
        );
        expect(unknownOverrides).toEqual([]);
        const allowedLocalOnly = LOCAL_ONLY_READER_NAMES[policy.workload] ?? [];
        const unexpectedLocalOnly = (reader.localOnlyNames ?? []).filter(
          name => !allowedLocalOnly.includes(name) || policy.secrets.includes(name)
        );
        expect(unexpectedLocalOnly).toEqual([]);
      });
    }
    it(`${file} grants exactly the names ${policy.workload} reads`, () => {
      const names = reader.entries
        .map(([stsName]) => stsName)
        .filter(name => !(LOCAL_ONLY_READER_NAMES[policy.workload] ?? []).includes(name));
      const canonicalNames = (canonical ?? []).map(([, canonicalName]) => canonicalName);
      const granted =
        canonical === undefined ? policy.secrets : effectivePolicy(policy, 'production').secrets;
      expect([...names, ...canonicalNames].sort()).toEqual([...granted].sort());
    });
    if (canonical === undefined) continue;
    it(`${policy.workload} maps canonical names only for declared lookups`, () => {
      const unknown = canonical
        .map(([name]) => name)
        .filter(name => !reader.entries.some(([declared]) => declared === name));
      expect(unknown).toEqual([]);
    });
  }

  it('keeps every local-only reader name while its reader still declares it', () => {
    const unknown = Object.entries(LOCAL_ONLY_READER_NAMES).flatMap(([workload, names]) =>
      names
        .filter(
          name => !(readerOf.get(workload)?.entries ?? []).some(([declared]) => declared === name)
        )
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
      const entries = reader.entries;
      const dir = dirOf.get(workload);
      const worker = dir === undefined ? undefined : byDir.get(dir);
      if (worker === undefined) throw new Error(`${workload} has no config`);
      const vars = new Set(Object.keys(worker.config.vars ?? {}));
      const storeEntries = worker.config.secrets_store_secrets ?? [];
      expect(new Set(entries.map(([stsName]) => stsName)).size).toBe(entries.length);
      for (const [stsName, binding] of entries) {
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

describe('workerSecretBindingsReader', () => {
  it('parses double-quoted workloads, type annotations and both option maps', () => {
    const source = [
      'export const BINDINGS: WorkerSecretBindings = workerSecretBindings("auto-routing", {',
      '  bindings: { OPENROUTER_API_KEY: "OVERRIDE_KEY" },',
      "  localOnly: { INTERNAL_API_SECRET: 'INTERNAL_API_SECRET_PROD' },",
      '});',
    ].join('\n');
    const reader = workerSecretBindingsReader(source);
    expect(reader?.callWorkload).toBe('auto-routing');
    expect(reader?.overrideNames).toEqual(['OPENROUTER_API_KEY']);
    expect(reader?.localOnlyNames).toEqual(['INTERNAL_API_SECRET']);
  });

  it('fails closed when an aliased import call cannot be parsed', () => {
    const source = [
      "import { workerSecretBindings as bind } from '@kilocode/secrets-client';",
      "const BINDINGS = bind('auto-routing');",
    ].join('\n');
    expect(() => workerSecretBindingsReader(source)).toThrow(/expected a const declaration/);
  });

  it('fails closed on dynamic options instead of skipping entries', () => {
    const sources = [
      'const BINDINGS = workerSecretBindings(workload);',
      "const BINDINGS = workerSecretBindings('auto-routing', options);",
      "const BINDINGS = workerSecretBindings('auto-routing', { bindings: overrides });",
      "const BINDINGS = workerSecretBindings('auto-routing', { ...options });",
      "const BINDINGS = workerSecretBindings('auto-routing', { localOnly: { ...overrides } });",
      "const BINDINGS = workerSecretBindings('auto-routing', { bindings: { OPENROUTER_API_KEY: 'OPENROUTER_API_KEY', ...overrides } });",
    ];
    for (const source of sources) {
      expect(() => workerSecretBindingsReader(source)).toThrow(/unparseable workerSecretBindings/);
    }
  });
});
