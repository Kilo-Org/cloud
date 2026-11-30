#!/usr/bin/env node
// Runner-side gates for the temporary runtime copiers (one per source Worker of the reviewed row
// table): table and tracked-source match, rendered config, the receipt parser, and the preflight,
// post-run and cleanup gates over names-only metadata. Pure functions; no Cloudflare runtime
// import, no credential, no value. Every gate takes the source Worker's batch explicitly.
//
//   node scripts/secrets-migration/runtime-copy/checks.mjs source|table      (every table Worker)
//   node scripts/secrets-migration/runtime-copy/checks.mjs <gate> <worker>  < input.json
//   gates: config | receipt | preflight | postrun | cleanup (and their -cloudflare/-infisical halves)
// stdout: one JSON verdict {gate, ok, failures, ...}; exit 0 ok, 1 failed, 2 usage or unreadable.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ACCESS_TOKEN_TTL_S,
  ACCOUNT_ID,
  ALLOWED_STORE_IDS,
  CRON,
  OUTCOMES,
  PIN_FORMAT,
  RECEIPT_SCHEMA,
  RUN_VARS,
  SHARED_TARGETS,
  VERSION_ID,
  WRITER_SECRET,
  copierName,
  newReceipt,
  validateBatch,
  windowOf,
} from './src/core.mjs';
import { TABLE } from './src/table.mjs';
import { COMPATIBILITY_DATE, REPO_ROOT, SRC_DIR, buildConfig } from './render-config.mjs';

export const MODULES = Object.freeze(['worker.mjs', 'core.mjs', 'table.mjs']);

// JSONC: drop // and /* */ comments outside strings, then trailing commas.
export function parseJsonc(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2) + 1;
      if (i === 0) throw new Error('unterminated comment');
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

const canon = v =>
  Array.isArray(v)
    ? v.map(canon)
    : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map(k => [k, canon(v[k])])
        )
      : v;
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));

// STS resolves a lookup name from the Worker's own `/workloads/<workload>` folder first, then from
// `/shared` (services/sts/src/bundle/resolve.ts `resolveWorkloadSecrets`). These lookup names are
// shared by several Workers and live in /shared; every other lookup name of a Worker lives in its
// own folder. A copy row is a names row in the own folder or an exact core.mjs SHARED_TARGETS entry
// (M142), so no copy can create one of these names in a workload folder, where it would shadow the
// /shared value for that Worker.
export const SHARED_KEYS = Object.freeze([
  'NEXTAUTH_SECRET',
  'INTERNAL_API_SECRET',
  'AI_ATTRIBUTION_ADMIN_SECRET',
  'OPENROUTER_API_KEY',
  'O11Y_CF_AE_API_TOKEN',
  'AUTO_ROUTING_DECISION_SECRET',
  'BOT_TOKEN_MINT_SECRET',
]);

// Minimal reader for the policy file's flat shape: scalars, block lists of scalars, flow lists of
// plain names (`secrets: [A, B]`, `secrets: []`) and identity.kind. Anything else throws, and so
// does a scalar under a list key, so a list it cannot read is never taken as empty.
const FLOW_ITEM = /^[A-Za-z0-9_.-]+$/;
const LIST_KEYS = new Set(['secrets', 'environments']);
export function parsePolicy(text) {
  const p = { lists: {} };
  let list = null;
  let block = null;
  for (const line of text.split('\n')) {
    if (/^\s*(#|$)/.test(line)) continue;
    let m;
    if ((m = /^([a-z_]+):\s*(\S.*)?$/.exec(line))) {
      list = block = null;
      const value = m[2]?.trim();
      if (value === undefined) {
        list = block = m[1];
        p.lists[list] = [];
      } else if (value.startsWith('[')) {
        const flow = /^\[(.*)\]$/.exec(value);
        if (!flow) throw new Error('policy flow list not recognized');
        const items = flow[1].trim() === '' ? [] : flow[1].split(',').map(s => s.trim());
        if (!items.every(s => FLOW_ITEM.test(s)))
          throw new Error('policy flow list not recognized');
        p.lists[m[1]] = items;
      } else if (LIST_KEYS.has(m[1])) throw new Error('policy list not recognized');
      else p[m[1]] = value;
    } else if ((m = /^\s+-\s+(\S+)\s*$/.exec(line)) && list) p.lists[list].push(m[1]);
    else if ((m = /^\s+([a-z_]+):\s*(\S+)\s*$/.exec(line)) && block) {
      p[`${block}.${m[1]}`] = m[2];
      list = null;
    } else throw new Error('policy shape not recognized');
  }
  return p;
}

const storeRows = bindings =>
  (bindings ?? [])
    .filter(b => b.type === 'secrets_store_secret')
    .map(b => ({ binding: b.name, storeId: b.store_id, secretName: b.secret_name }));
const bindingRows = rows =>
  rows.map(r => ({ binding: r.binding, storeId: r.storeId, secretName: r.secretName }));
const byBinding = rows =>
  [...rows].sort((a, b) => (a.binding < b.binding ? -1 : a.binding > b.binding ? 1 : 0));
/** Every Secrets Store binding a Worker's production config holds: its names plus legacy rows. */
const sourceStoreRows = src => [
  ...bindingRows(src?.names ?? []),
  ...bindingRows(src?.legacyStoreBindings ?? []),
];
/** Store binding rows (binding, storeId, secretName) equal as sets, in any order. */
const sameStoreRows = (a, b) => same(byBinding(a), byBinding(b));
const nameRow = r => ({
  binding: r.binding,
  storeId: r.storeId,
  secretName: r.secretName,
  secretPath: r.secretPath,
  secretKey: r.secretKey,
});
const STORE = ALLOWED_STORE_IDS[0];
const names = rows =>
  Object.freeze(
    rows.map(([binding, secretName, secretPath, secretKey]) =>
      Object.freeze({ binding, storeId: STORE, secretName, secretPath, secretKey })
    )
  );
const legacy = rows =>
  Object.freeze(
    rows.map(([binding, secretName]) => Object.freeze({ binding, storeId: STORE, secretName }))
  );
const NONE = Object.freeze([]);
const NO_ALIASES = Object.freeze({});

/**
 * M89b per source Worker, from its tracked files: `names` is every Secrets Store binding of its
 * production config that its reader routes, with the STS lookup name (= Infisical target key) and
 * folder; `legacyStoreBindings` the store bindings its reader does not route (they stay on the
 * binding); `plainSecrets` the reader keys bound to plain Worker secrets (no copier route, M68); the
 * reader module, its map and read function; the STS policy; the reviewed aliases (reader key ->
 * binding where they differ). `checkSource` holds each entry to the tracked files; a copy batch's
 * rows must be rows of its Worker's `names` in its own folder or in the shared copy allowlist.
 * A table Worker without an entry here is refused (`worker_source_unreviewed`). Notifications
 * stays as the reviewed source of the separate one-shot Expo run and the test fixture; it has no
 * row in this table.
 */
export const WORKER_SOURCES = Object.freeze({
  notifications: Object.freeze({
    wrangler: 'services/notifications/wrangler.jsonc',
    reader: 'services/notifications/src/secrets.ts',
    readerMap: 'SECRETS_STORE_BINDINGS',
    readerFn: 'readNotificationsSecret',
    policy: 'services/sts/policy/notifications.yaml',
    workload: 'notifications',
    folder: '/workloads/notifications',
    productionVars: Object.freeze({ WORKER_ENV: 'production' }),
    stagingStoreBindings: NONE,
    aliases: Object.freeze({
      NOTIFICATIONS_APNS_PRIVATE_KEY: 'APNS_PRIVATE_KEY',
      NOTIFICATIONS_EXPO_ACCESS_TOKEN: 'EXPO_ACCESS_TOKEN',
    }),
    names: names([
      [
        'APNS_PRIVATE_KEY',
        'APNS_PRIVATE_KEY_PROD',
        '/workloads/notifications',
        'NOTIFICATIONS_APNS_PRIVATE_KEY',
      ],
      [
        'EXPO_ACCESS_TOKEN',
        'EXPO_ACCESS_TOKEN',
        '/workloads/notifications',
        'NOTIFICATIONS_EXPO_ACCESS_TOKEN',
      ],
      ['NEXTAUTH_SECRET', 'NEXTAUTH_SECRET_PROD', '/shared', 'NEXTAUTH_SECRET'],
      ['INTERNAL_API_SECRET', 'INTERNAL_API_SECRET_PROD', '/shared', 'INTERNAL_API_SECRET'],
    ]),
    legacyStoreBindings: NONE,
    plainSecrets: NONE,
  }),
  // Batch B (#13047).
  'session-sync': Object.freeze({
    wrangler: 'services/session-sync/wrangler.jsonc',
    reader: 'services/session-sync/src/secrets.ts',
    readerMap: 'BINDINGS',
    readerFn: 'readSessionSyncSecret',
    policy: 'services/sts/policy/session-sync.yaml',
    workload: 'session-sync',
    folder: '/workloads/session-sync',
    productionVars: Object.freeze({ ENVIRONMENT: 'production' }),
    stagingStoreBindings: NONE,
    aliases: Object.freeze({ INTERNAL_API_SECRET: 'INTERNAL_API_SECRET_PROD' }),
    names: names([
      ['NEXTAUTH_SECRET', 'NEXTAUTH_SECRET_PROD', '/shared', 'NEXTAUTH_SECRET'],
      [
        'SESSION_SYNC_SECRET',
        'SESSION_SYNC_SECRET_PROD',
        '/workloads/session-sync',
        'SESSION_SYNC_SECRET',
      ],
      ['INTERNAL_API_SECRET_PROD', 'INTERNAL_API_SECRET_PROD', '/shared', 'INTERNAL_API_SECRET'],
    ]),
    legacyStoreBindings: NONE,
    plainSecrets: NONE,
  }),
  // Batch D (#13059).
  'session-ingest': Object.freeze({
    wrangler: 'services/session-ingest/wrangler.jsonc',
    reader: 'services/session-ingest/src/secrets.ts',
    readerMap: 'BINDINGS',
    readerFn: 'readSessionIngestSecret',
    policy: 'services/sts/policy/session-ingest.yaml',
    workload: 'session-ingest',
    folder: '/workloads/session-ingest',
    productionVars: NO_ALIASES,
    stagingStoreBindings: NONE,
    aliases: Object.freeze({
      NEXTAUTH_SECRET: 'NEXTAUTH_SECRET_PROD',
      INTERNAL_API_SECRET: 'INTERNAL_API_SECRET_PROD',
      SESSION_SHARE_JWT_SECRET: 'SESSION_SHARE_JWT_SECRET_PROD',
    }),
    names: names([
      ['NEXTAUTH_SECRET_PROD', 'NEXTAUTH_SECRET_PROD', '/shared', 'NEXTAUTH_SECRET'],
      ['INTERNAL_API_SECRET_PROD', 'INTERNAL_API_SECRET_PROD', '/shared', 'INTERNAL_API_SECRET'],
      [
        'SESSION_SHARE_JWT_SECRET_PROD',
        'SESSION_SHARE_JWT_SECRET_PROD',
        '/workloads/session-ingest',
        'SESSION_SHARE_JWT_SECRET',
      ],
    ]),
    legacyStoreBindings: NONE,
    plainSecrets: NONE,
  }),
  // Batch C (#13061).
  'kilo-ai-attribution': Object.freeze({
    wrangler: 'services/ai-attribution/wrangler.jsonc',
    reader: 'services/ai-attribution/src/secrets.ts',
    readerMap: 'BINDINGS',
    readerFn: 'readAiAttributionSecret',
    policy: 'services/sts/policy/kilo-ai-attribution.yaml',
    workload: 'kilo-ai-attribution',
    folder: '/workloads/kilo-ai-attribution',
    productionVars: Object.freeze({ ENVIRONMENT: 'production' }),
    stagingStoreBindings: NONE,
    aliases: Object.freeze({ AI_ATTRIBUTION_ADMIN_SECRET: 'ADMIN_SECRET' }),
    names: names([
      ['NEXTAUTH_SECRET', 'NEXTAUTH_SECRET_PROD', '/shared', 'NEXTAUTH_SECRET'],
      [
        'ADMIN_SECRET',
        'AI_ATTRIBUTION_ADMIN_SECRET_PROD',
        '/shared',
        'AI_ATTRIBUTION_ADMIN_SECRET',
      ],
    ]),
    legacyStoreBindings: NONE,
    plainSecrets: NONE,
  }),
  // Batch C (#13061). Creates both shared targets (M142): AUTO_ROUTING_DECISION_SECRET and
  // O11Y_CF_AE_API_TOKEN; it is the first table Worker that binds either.
  'auto-routing': Object.freeze({
    wrangler: 'services/auto-routing/wrangler.jsonc',
    reader: 'services/auto-routing/src/secrets.ts',
    readerMap: 'BINDINGS',
    readerFn: 'readAutoRoutingSecret',
    policy: 'services/sts/policy/auto-routing.yaml',
    workload: 'auto-routing',
    folder: '/workloads/auto-routing',
    productionVars: NO_ALIASES,
    stagingStoreBindings: NONE,
    aliases: Object.freeze({ INTERNAL_API_SECRET: 'INTERNAL_API_SECRET_PROD' }),
    names: names([
      ['INTERNAL_API_SECRET_PROD', 'INTERNAL_API_SECRET_PROD', '/shared', 'INTERNAL_API_SECRET'],
      ['OPENROUTER_API_KEY', 'OPENROUTER_API_KEY', '/shared', 'OPENROUTER_API_KEY'],
      ['O11Y_CF_AE_API_TOKEN', 'O11Y_CF_AE_API_TOKEN', '/shared', 'O11Y_CF_AE_API_TOKEN'],
      ['NEXTAUTH_SECRET', 'NEXTAUTH_SECRET_PROD', '/shared', 'NEXTAUTH_SECRET'],
      [
        'AUTO_ROUTING_DECISION_SECRET',
        'AUTO_ROUTING_DECISION_SECRET_PROD',
        '/shared',
        'AUTO_ROUTING_DECISION_SECRET',
      ],
    ]),
    legacyStoreBindings: NONE,
    plainSecrets: NONE,
  }),
  // Only BOT_TOKEN_MINT_SECRET is a copy row. The other names prove the complete binding inventory.
  'auto-routing-benchmark': Object.freeze({
    wrangler: 'services/auto-routing-benchmark/wrangler.jsonc',
    reader: 'services/auto-routing-benchmark/src/secrets.ts',
    readerMap: 'BINDINGS',
    readerFn: 'readAutoRoutingBenchmarkSecret',
    policy: 'services/sts/policy/auto-routing-benchmark.yaml',
    workload: 'auto-routing-benchmark',
    folder: '/workloads/auto-routing-benchmark',
    productionVars: Object.freeze({ SECRETS_SOURCE: Object.freeze(['sts', 'secrets-store']) }),
    stagingStoreBindings: NONE,
    aliases: Object.freeze({ INTERNAL_API_SECRET: 'INTERNAL_API_SECRET_PROD' }),
    names: names([
      ['INTERNAL_API_SECRET_PROD', 'INTERNAL_API_SECRET_PROD', '/shared', 'INTERNAL_API_SECRET'],
      ['BOT_TOKEN_MINT_SECRET', 'BOT_TOKEN_MINT_SECRET', '/shared', 'BOT_TOKEN_MINT_SECRET'],
      ['OPENROUTER_API_KEY', 'OPENROUTER_API_KEY', '/shared', 'OPENROUTER_API_KEY'],
    ]),
    legacyStoreBindings: NONE,
    plainSecrets: NONE,
  }),
  // Batch C (#13061).
  'cloudflare-scim-sync': Object.freeze({
    wrangler: 'services/scim-sync/wrangler.jsonc',
    reader: 'services/scim-sync/src/secrets.ts',
    readerMap: 'BINDINGS',
    readerFn: 'readScimSyncSecret',
    policy: 'services/sts/policy/cloudflare-scim-sync.yaml',
    workload: 'cloudflare-scim-sync',
    folder: '/workloads/cloudflare-scim-sync',
    productionVars: Object.freeze({ ENVIRONMENT: 'production' }),
    // The staging deployment binds its own _STAGING entries, never a production one.
    stagingStoreBindings: Object.freeze(
      [
        ['WORKOS_API_KEY', 'WORKOS_API_KEY_STAGING'],
        ['WORKOS_CLIENT_ID', 'WORKOS_CLIENT_ID_STAGING'],
        ['INTERNAL_API_SECRET', 'INTERNAL_API_SECRET_STAGING'],
      ].map(([binding, secretName]) =>
        Object.freeze({ binding, store_id: STORE, secret_name: secretName })
      )
    ),
    aliases: NO_ALIASES,
    names: names([
      ['WORKOS_API_KEY', 'WORKOS_API_KEY', '/workloads/cloudflare-scim-sync', 'WORKOS_API_KEY'],
      ['INTERNAL_API_SECRET', 'INTERNAL_API_SECRET_PROD', '/shared', 'INTERNAL_API_SECRET'],
      [
        'WORKOS_CLIENT_ID',
        'WORKOS_CLIENT_ID',
        '/workloads/cloudflare-scim-sync',
        'WORKOS_CLIENT_ID',
      ],
    ]),
    legacyStoreBindings: NONE,
    plainSecrets: NONE,
  }),
  // Batch D (#13059). The media pair is the kilo-chat-media bucket's own key, not the Web title.
  'kilo-chat': Object.freeze({
    wrangler: 'services/kilo-chat/wrangler.jsonc',
    reader: 'services/kilo-chat/src/secrets.ts',
    readerMap: 'BINDINGS',
    readerFn: 'readKiloChatSecret',
    policy: 'services/sts/policy/kilo-chat.yaml',
    workload: 'kilo-chat',
    folder: '/workloads/kilo-chat',
    productionVars: Object.freeze({ WORKER_ENV: 'production' }),
    stagingStoreBindings: NONE,
    aliases: NO_ALIASES,
    names: names([
      ['NEXTAUTH_SECRET', 'NEXTAUTH_SECRET_PROD', '/shared', 'NEXTAUTH_SECRET'],
      [
        'GATEWAY_TOKEN_SECRET',
        'GATEWAY_TOKEN_SECRET',
        '/workloads/kilo-chat',
        'GATEWAY_TOKEN_SECRET',
      ],
      [
        'R2_ACCESS_KEY_ID',
        'R2_ACCESS_KEY_ID_KILOCHAT_MEDIA',
        '/workloads/kilo-chat',
        'R2_ACCESS_KEY_ID',
      ],
      [
        'R2_SECRET_ACCESS_KEY',
        'R2_SECRET_ACCESS_KEY_KILOCHAT_MEDIA',
        '/workloads/kilo-chat',
        'R2_SECRET_ACCESS_KEY',
      ],
      ['INTERNAL_API_SECRET', 'INTERNAL_API_SECRET_PROD', '/shared', 'INTERNAL_API_SECRET'],
    ]),
    legacyStoreBindings: NONE,
    plainSecrets: NONE,
  }),
  // Batch D (#13059). Six reader keys are plain Worker secrets (M68, no copier route); the active
  // OAuth key id stays a direct store binding outside the reader.
  'git-token-service': Object.freeze({
    wrangler: 'services/git-token-service/wrangler.jsonc',
    reader: 'services/git-token-service/src/secrets.ts',
    readerMap: 'BINDINGS',
    readerFn: 'readGitTokenServiceSecret',
    policy: 'services/sts/policy/git-token-service.yaml',
    workload: 'git-token-service',
    folder: '/workloads/git-token-service',
    productionVars: NO_ALIASES,
    stagingStoreBindings: NONE,
    aliases: NO_ALIASES,
    names: names([
      ['NEXTAUTH_SECRET', 'NEXTAUTH_SECRET_PROD', '/shared', 'NEXTAUTH_SECRET'],
      [
        'SCM_SESSION_CAPABILITY_ENCRYPTION_KEY',
        'SCM_SESSION_CAPABILITY_ENCRYPTION_KEY_PROD',
        '/workloads/git-token-service',
        'SCM_SESSION_CAPABILITY_ENCRYPTION_KEY',
      ],
      [
        'BITBUCKET_CLIENT_ID',
        'BITBUCKET_CLIENT_ID_PROD',
        '/workloads/git-token-service',
        'BITBUCKET_CLIENT_ID',
      ],
      [
        'BITBUCKET_CLIENT_SECRET',
        'BITBUCKET_CLIENT_SECRET_PROD',
        '/workloads/git-token-service',
        'BITBUCKET_CLIENT_SECRET',
      ],
    ]),
    legacyStoreBindings: legacy([
      ['BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID', 'BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID_PROD'],
    ]),
    plainSecrets: Object.freeze([
      'GITHUB_APP_PRIVATE_KEY',
      'GITHUB_LITE_APP_PRIVATE_KEY',
      'GITHUB_APP_CLIENT_SECRET',
      'GITLAB_CLIENT_SECRET',
      'BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY',
      'USER_GITHUB_APP_TOKEN_ACTIVE_PRIVATE_KEY',
    ]),
  }),
  // Batch F (#13068). CF_ANALYTICS_API_KEY reads the shared O11Y_CF_AE_API_TOKEN: auto-routing
  // creates it, kilo-ops binds the same store entry and only proves parity.
  'kilo-ops': Object.freeze({
    wrangler: 'services/kilo-ops/wrangler.jsonc',
    reader: 'services/kilo-ops/src/secrets.ts',
    readerMap: 'BINDINGS',
    readerFn: 'readKiloOpsSecret',
    policy: 'services/sts/policy/kilo-ops.yaml',
    workload: 'kilo-ops',
    folder: '/workloads/kilo-ops',
    productionVars: Object.freeze({ ENVIRONMENT: 'production' }),
    stagingStoreBindings: NONE,
    aliases: Object.freeze({ O11Y_CF_AE_API_TOKEN: 'CF_ANALYTICS_API_KEY' }),
    names: names([
      ['CF_ANALYTICS_API_KEY', 'O11Y_CF_AE_API_TOKEN', '/shared', 'O11Y_CF_AE_API_TOKEN'],
      ['GF_SECRET_KEY', 'GF_SECRET_KEY', '/workloads/kilo-ops', 'GF_SECRET_KEY'],
    ]),
    legacyStoreBindings: NONE,
    plainSecrets: NONE,
  }),
});

/** Every reader key of a Worker: its store-bound lookup names and its plain-secret names. */
export const readerKeysOf = src => [...src.names.map(r => r.secretKey), ...src.plainSecrets];

export const sourceOf = batch =>
  Object.hasOwn(WORKER_SOURCES, String(batch?.sourceScript))
    ? WORKER_SOURCES[batch.sourceScript]
    : null;

/**
 * A Worker's reader map in its secrets module: `const <readerMap> = { LOOKUP: 'BINDING', ... } as
 * const;` -> STS lookup name (the name the code passes to its reader) -> legacy binding.
 */
export function parseReaderBindings(readerText, readerMap = 'SECRETS_STORE_BINDINGS') {
  if (!/^[A-Z][A-Z0-9_]*$/.test(readerMap)) throw new Error('reader map name not recognized');
  const m = new RegExp(`const ${readerMap} = \\{([^}]*)\\} as const;`).exec(readerText);
  if (!m) throw new Error('reader map not found');
  const map = {};
  for (const line of m[1].split('\n')) {
    if (line.trim() === '') continue;
    const e = /^\s*([A-Z][A-Z0-9_]*): '([A-Z][A-Z0-9_]*)',\s*$/.exec(line);
    if (!e || e[1] in map) throw new Error('reader map shape not recognized');
    map[e[1]] = e[2];
  }
  return map;
}

const sharedBindingOf = (sources, w, key) =>
  (Object.hasOwn(sources, w) ? sources[w].names : []).find(
    n => n.secretPath === '/shared' && n.secretKey === key
  );

/**
 * The other table Workers that bind one of `batch`'s shared targets, each with the binding it reads
 * it through and the creator's store entry it must equal. The creating entry's preflight reads
 * each one's serving version (`shared_parity_live_differs_<KEY>`).
 */
export function sharedBinders(batch, table = TABLE, sources = WORKER_SOURCES) {
  const out = [];
  for (const r of Array.isArray(batch?.rows) ? batch.rows : []) {
    if (!SHARED_TARGETS.includes(`${r.secretPath}/${r.secretKey}`)) continue;
    for (const worker of table.workers) {
      if (worker === batch.sourceScript) continue;
      const n = sharedBindingOf(sources, worker, r.secretKey);
      if (n) {
        out.push({
          worker,
          key: r.secretKey,
          binding: n.binding,
          storeId: r.storeId,
          secretName: r.secretName,
        });
      }
    }
  }
  return out;
}

/**
 * M142, for one Worker of `table`: a shared target's creating row must belong to the first table
 * Worker whose reviewed source binds that /shared key, and every table Worker that binds it must
 * bind the creator's very store entry (parity). Only the creator has a row; the others create
 * nothing (a second row for the same target is a table duplicate).
 */
export function sharedTargetProblems(worker, table = TABLE, sources = WORKER_SOURCES) {
  const f = [];
  const bindingOf = (w, key) => sharedBindingOf(sources, w, key);
  for (const r of table.rows) {
    if (!SHARED_TARGETS.includes(r.target)) continue;
    const key = r.target.slice('/shared/'.length);
    const binders = table.workers.filter(w => bindingOf(w, key));
    if (r.worker === worker && binders[0] !== worker) {
      f.push(`shared_target_not_first_binder_${key}`);
    }
    const n = bindingOf(worker, key);
    if (n && (n.storeId !== r.storeId || n.secretName !== r.secretName)) {
      f.push(`shared_parity_differs_${key}`);
    }
  }
  return f;
}

/**
 * One Worker against the reviewed table and its tracked sources. The batch must be exactly the
 * table's batch for that Worker. Its WORKER_SOURCES entry must equal the production Wrangler config
 * (every store binding -> store name: `names` plus `legacyStoreBindings`), the reader map (each
 * names row's target key = the STS lookup name that indexes its binding; the plain-secret keys
 * index their own binding) and the STS policy (exactly the reader keys). A target lives in /shared
 * exactly when it is a SHARED_KEYS name, is never another row's store name (its own may equal it)
 * and never carries an environment suffix; the only key/binding differences are the reviewed
 * aliases. Every copy batch row must be exactly one names row, in the Worker's own workload folder
 * or an exact SHARED_TARGETS entry, and the shared rules hold (`sharedTargetProblems`). `table` is
 * the checked-in table and `sources` the reviewed entries; tests pass fixtures.
 */
export function checkSource(
  wranglerText,
  policyText,
  readerText,
  batch,
  src = sourceOf(batch),
  table = TABLE,
  sources = WORKER_SOURCES
) {
  const f = [];
  if (table.problems.length > 0) f.push('table_invalid');
  const worker = String(batch?.sourceScript);
  if (!Object.hasOwn(table.batches, worker) || !same(batch, table.batches[worker])) {
    f.push('batch_not_in_table');
  }
  const bv = validateBatch(batch);
  if (bv) f.push(`batch_${bv}`);
  if (!src) return [...f, 'worker_source_unreviewed'];
  const rows = Array.isArray(batch?.rows) ? batch.rows : [];
  for (const r of rows) {
    if (src.names.filter(n => same(nameRow(n), nameRow(r ?? {}))).length !== 1) {
      f.push(`batch_row_not_in_name_map_${r?.secretKey}`);
    }
    const shared = SHARED_TARGETS.includes(`${r?.secretPath}/${r?.secretKey}`);
    if (r?.secretPath !== src.folder && !shared) f.push(`batch_row_folder_${r?.secretKey}`);
  }
  f.push(...sharedTargetProblems(worker, table, sources));
  if (src.folder !== `/workloads/${src.workload}`) f.push('source_folder');
  const cfg = parseJsonc(wranglerText);
  if (
    cfg.name !== worker ||
    cfg.account_id !== ACCOUNT_ID ||
    Object.entries(src.productionVars).some(([k, expected]) =>
      Array.isArray(expected) ? !expected.includes(cfg.vars?.[k]) : cfg.vars?.[k] !== expected
    )
  ) {
    f.push('source_script_identity');
  }
  const live = (cfg.secrets_store_secrets ?? []).map(s => ({
    binding: s.binding,
    storeId: s.store_id,
    secretName: s.secret_name,
  }));
  if (!sameStoreRows(live, sourceStoreRows(src))) f.push('source_bindings_differ');
  if (!same(cfg.env?.staging?.secrets_store_secrets ?? [], src.stagingStoreBindings)) {
    f.push('source_staging_binds_store');
  }
  for (const p of src.plainSecrets) {
    if (live.some(b => b.binding === p)) f.push(`plain_secret_is_store_binding_${p}`);
  }
  const keys = readerKeysOf(src);
  let reader = null;
  try {
    reader = parseReaderBindings(readerText, src.readerMap);
  } catch {
    f.push('reader_map_unreadable');
  }
  if (reader) {
    if (!same(Object.keys(reader).sort(), [...keys].sort())) f.push('reader_keys_differ');
    for (const r of src.names) {
      if (reader[r.secretKey] !== r.binding) f.push(`reader_lookup_differs_${r.secretKey}`);
    }
    for (const p of src.plainSecrets) {
      if (reader[p] !== p) f.push(`reader_lookup_differs_${p}`);
    }
    const aliases = Object.fromEntries(Object.entries(reader).filter(([k, b]) => k !== b));
    if (!same(aliases, src.aliases)) f.push('reader_aliases_differ');
  }
  let pol;
  try {
    pol = parsePolicy(policyText);
  } catch {
    return [...f, 'policy_unreadable'];
  }
  if (
    pol.workload !== src.workload ||
    !same(pol.lists.environments, ['production']) ||
    pol['identity.kind'] !== 'worker-binding'
  ) {
    f.push('policy_identity');
  }
  if (!same([...(pol.lists.secrets ?? [])].sort(), [...keys].sort())) {
    f.push('policy_targets_differ');
  }
  const storeNamed = sourceStoreRows(src);
  for (const r of src.names) {
    if (r.secretPath !== (SHARED_KEYS.includes(r.secretKey) ? '/shared' : src.folder)) {
      f.push(`target_folder_${r.secretKey}`);
    }
    // Another row's store name as a target is refused; a row whose store name is its own lookup
    // name (WORKOS_API_KEY -> WORKOS_API_KEY) is allowed: the reader proof binds target = lookup.
    if (storeNamed.some(x => x.binding !== r.binding && x.secretName === r.secretKey))
      f.push(`target_is_store_name_${r.secretKey}`);
    if (/_(PROD|DEV|STAGING)$/.test(r.secretKey))
      f.push(`target_environment_suffix_${r.secretKey}`);
  }
  return f;
}

export function readTrackedSource(src, root = REPO_ROOT) {
  return {
    wranglerText: readFileSync(join(root, src.wrangler), 'utf8'),
    policyText: readFileSync(join(root, src.policy), 'utf8'),
    readerText: readFileSync(join(root, src.reader), 'utf8'),
  };
}

/**
 * One row per names row of a Worker, each column read from its own tracked source: the old binding
 * and its backing store name from the production Wrangler config, the STS lookup name from the
 * reader map (the key whose binding it is), and the matching policy entry. `checkSource` proves
 * they agree.
 */
export function mappingRows({ wranglerText, policyText, readerText }, src) {
  const store = Object.fromEntries(
    (parseJsonc(wranglerText).secrets_store_secrets ?? []).map(s => [s.binding, s.secret_name])
  );
  const reader = parseReaderBindings(readerText, src.readerMap);
  const policy = parsePolicy(policyText).lists.secrets ?? [];
  return src.names.map(r => {
    const lookups = Object.keys(reader).filter(k => reader[k] === r.binding);
    const lookup = lookups.length === 1 ? lookups[0] : null;
    return {
      binding: r.binding,
      storeSecretName: store[r.binding] ?? null,
      lookup,
      target: `${r.secretPath}/${r.secretKey}`,
      policyEntry: lookup !== null && policy.filter(p => p === lookup).length === 1 ? lookup : null,
    };
  });
}

/** Names-only four-column table from `mappingRows`. */
export function mappingTable(rows) {
  const header = [
    'old binding name',
    'store secret_name (if any)',
    'STS lookup name (= Infisical target)',
    'policy entry',
  ];
  const body = rows.map(r => [
    r.binding,
    r.storeSecretName ?? '(none)',
    r.lookup === null ? '(missing)' : `${r.lookup} (${r.target})`,
    r.policyEntry ?? '(missing)',
  ]);
  return [header, ...body].map(cols => cols.join(' | ')).join('\n');
}

/**
 * Reads one Worker's tracked sources under `root`, validates them (`checkSource`) and returns the
 * names-only table of all its lookup names: {gate:"table", worker, ok, failures, rows:[{binding,
 * storeSecretName, lookup, target, policyEntry}], table}. Callers must refuse when `ok` is false.
 * A Worker whose reader module is absent or whose policy grants nothing yet (its batch PR is not on
 * main) is refused with the single failure `source_not_on_main: <worker>`.
 */
export function validatedNameTable(batch, root = REPO_ROOT, table = TABLE) {
  const src = sourceOf(batch);
  const worker = typeof batch?.sourceScript === 'string' ? batch.sourceScript : null;
  const refused = failures => ({ gate: 'table', worker, ok: false, failures, rows: [], table: '' });
  if (!src) return refused(checkSource('', '', '', batch, null, table));
  if (![src.wrangler, src.reader, src.policy].every(p => existsSync(join(root, p)))) {
    return refused([`source_not_on_main: ${worker}`]);
  }
  const sources = readTrackedSource(src, root);
  let granted;
  try {
    granted = parsePolicy(sources.policyText).lists.secrets ?? [];
  } catch {
    return refused([`policy_unreadable: ${worker}`]);
  }
  if (granted.length === 0) {
    return refused([`source_not_on_main: ${worker}`]);
  }
  const failures = checkSource(
    sources.wranglerText,
    sources.policyText,
    sources.readerText,
    batch,
    src,
    table
  );
  let rows = [];
  try {
    rows = mappingRows(sources, src);
  } catch {
    failures.push('mapping_rows_unreadable');
  }
  if (rows.some(r => r.storeSecretName === null || r.lookup === null || r.policyEntry === null)) {
    failures.push('mapping_row_missing');
  }
  if (
    rows.some(
      r => r.target !== `${src.names.find(x => x.binding === r.binding)?.secretPath}/${r.lookup}`
    )
  ) {
    failures.push('mapping_target_not_lookup');
  }
  return {
    gate: 'table',
    worker,
    ok: failures.length === 0,
    failures,
    rows,
    table: mappingTable(rows),
  };
}

/** A rendered config file must equal `buildConfig(pins)` exactly. */
export function checkRenderedConfig(text, pins, srcDir = SRC_DIR, table = TABLE) {
  let cfg;
  try {
    cfg = JSON.parse(text);
  } catch {
    return ['config_unparsable'];
  }
  return same(cfg, buildConfig(pins, srcDir, table)) ? [] : ['config_not_closed'];
}

export function moduleHashes(srcDir = SRC_DIR) {
  return Object.fromEntries(
    MODULES.map(m => [
      m,
      createHash('sha256')
        .update(readFileSync(join(srcDir, m)))
        .digest('hex'),
    ])
  );
}

// ---------- receipts ----------

const ROW_BASE = ['binding', 'sourceSecretName', 'secretPath', 'secretKey', 'read', 'reason'];
const ROW_STEP = [
  'storable',
  'referenceFree',
  'bytesParity',
  'serializationParity',
  'created',
  'echo',
];
const ENUM = {
  outcome: ['refused', 'unarmed', 'idle', ...OUTCOMES],
  window: ['invalid', 'before', 'open', 'closed'],
  gate: ['not_attempted', 'consumed_now', 'already_consumed', 'ambiguous'],
  created: ['not_attempted', 'unknown', 'no', 'pending', 'yes'],
  echo: [null, 'equal', 'differs', 'absent'],
};
const READY_KEYS = ['bindings', 'cron', 'envClosed', 'gate', 'pins'];
const isBool = v => typeof v === 'boolean';
const isCount = (v, max) => Number.isInteger(v) && v >= 0 && v <= max;
const isReason = v => v === null || (typeof v === 'string' && /^[a-z0-9_]{1,64}$/.test(v));

/**
 * Parses one logged receipt line (the JSON text the Worker wrote). Accepts exactly the receipt
 * fields with their fixed types and enums; anything else is refused, so nothing extra can pass.
 * Returns {ok, failures, receipt}.
 */
export function parseReceipt(text, batch) {
  let r;
  try {
    r = typeof text === 'string' ? JSON.parse(text) : text;
  } catch {
    return { ok: false, failures: ['receipt_unparsable'], receipt: null };
  }
  const f = [];
  const want = Object.keys(newReceipt(batch.id)).sort();
  if (!r || typeof r !== 'object' || Array.isArray(r) || !same(Object.keys(r).sort(), want)) {
    return { ok: false, failures: ['receipt_keys'], receipt: null };
  }
  if (r.schema !== RECEIPT_SCHEMA || r.batch !== batch.id) f.push('receipt_schema');
  if (r.runId !== null && !PIN_FORMAT.M65_RUN_ID.test(String(r.runId))) f.push('receipt_run_id');
  if (r.versionId !== null && !VERSION_ID.test(String(r.versionId))) f.push('receipt_version_id');
  for (const k of ['outcome', 'window', 'gate'])
    if (!ENUM[k].includes(r[k])) f.push(`receipt_${k}`);
  if (!isReason(r.reason)) f.push('receipt_reason');
  if (r.prior !== null && !OUTCOMES.includes(r.prior)) f.push('receipt_prior');
  if (![r.armed, r.revoked, r.denialProved].every(isBool)) f.push('receipt_flags');
  if (
    r.ready !== null &&
    (typeof r.ready !== 'object' ||
      !same(Object.keys(r.ready).sort(), READY_KEYS) ||
      !Object.values(r.ready).every(isBool))
  ) {
    f.push('receipt_ready');
  }
  if (!isCount(r.reads, batch.rows.length) || !isCount(r.posts, batch.rows.length)) {
    f.push('receipt_counts');
  }
  if (!Array.isArray(r.rows) || r.rows.length > batch.rows.length) f.push('receipt_rows');
  else {
    r.rows.forEach((row, i) => {
      const keys = Object.keys(row ?? {});
      const want = batch.rows[i];
      const allowed = [...ROW_BASE, ...ROW_STEP];
      if (
        !ROW_BASE.every(k => keys.includes(k)) ||
        !keys.every(k => allowed.includes(k)) ||
        row.binding !== want.binding ||
        row.sourceSecretName !== want.secretName ||
        row.secretPath !== want.secretPath ||
        row.secretKey !== want.secretKey ||
        !isBool(row.read) ||
        ['storable', 'referenceFree', 'bytesParity', 'serializationParity'].some(
          k => k in row && !isBool(row[k])
        ) ||
        ('created' in row && !ENUM.created.includes(row.created)) ||
        ('echo' in row && !ENUM.echo.includes(row.echo)) ||
        !isReason(row.reason)
      ) {
        f.push(`receipt_row_${i}`);
      }
    });
  }
  return { ok: f.length === 0, failures: f, receipt: f.length === 0 ? r : null };
}

// ---------- preflight ----------

const isRecord = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const list = v => (Array.isArray(v) ? v : []);
const absent = v => v === undefined || v === null;
const emptyList = v => absent(v) || (Array.isArray(v) && v.length === 0);
const fullSampling = v => absent(v) || v === 1;
const onlyKeys = (o, keys) => Object.keys(o).every(k => keys.includes(k));
const informational = () => true;

/**
 * Observability as `GET /settings` returns it: enabled, every invocation sampled, logs on and
 * persisted without invocation logs, and no log, trace or agent export. Unknown keys refuse.
 */
function observabilitySafe(o) {
  if (
    !isRecord(o) ||
    !onlyKeys(o, [
      'agents',
      'enabled',
      'head_sampling_rate',
      'issues',
      'logs',
      'redact_query_string',
      'traces',
    ])
  ) {
    return false;
  }
  const { logs: l, traces: t, agents: a, issues: i } = o;
  return (
    o.enabled === true &&
    fullSampling(o.head_sampling_rate) &&
    isRecord(l) &&
    onlyKeys(l, ['destinations', 'enabled', 'head_sampling_rate', 'invocation_logs', 'persist']) &&
    l.enabled === true &&
    l.invocation_logs === false &&
    fullSampling(l.head_sampling_rate) &&
    emptyList(l.destinations) &&
    (absent(l.persist) || l.persist === true) &&
    (absent(t) ||
      (isRecord(t) &&
        onlyKeys(t, [
          'destinations',
          'enabled',
          'head_sampling_rate',
          'persist',
          'propagation_policy',
        ]) &&
        t.enabled === false &&
        emptyList(t.destinations))) &&
    (absent(a) || (isRecord(a) && a.enabled !== true)) &&
    (absent(i) || isRecord(i)) &&
    (absent(o.redact_query_string) || typeof o.redact_query_string === 'boolean')
  );
}

// Every documented field of the settings result, each held to a value that opens no ingress,
// export, cache zone, extra runtime feature or placement. Bindings are judged only from the
// serving version's readback, never from settings.
const COPIER_SETTING_RULES = Object.freeze({
  annotations: informational,
  bindings: informational,
  cache_options: v => absent(v) || (isRecord(v) && v.enabled === false),
  compatibility_date: v => v === COMPATIBILITY_DATE,
  compatibility_flags: emptyList,
  exports: v =>
    absent(v) ||
    (isRecord(v) &&
      Object.entries(v).every(
        ([name, e]) =>
          isRecord(e) &&
          (e.type === 'worker'
            ? absent(e.cache) || (isRecord(e.cache) && e.cache.enabled === false)
            : e.type === 'durable-object' && name === 'M65Gate' && absent(e.container))
      )),
  exports_reconciliation: informational,
  limits: informational,
  logpush: v => absent(v) || v === false,
  migrations: informational,
  observability: observabilitySafe,
  placement: v => absent(v) || (isRecord(v) && Object.keys(v).length === 0),
  tags: informational,
  tail_consumers: emptyList,
  usage_model: informational,
});

/**
 * Problems in the copier's raw `GET /workers/scripts/<copier>/settings` result. The uploaded
 * config is never compared to it; an undocumented field refuses.
 */
function copierSettingsProblems(settings) {
  if (!isRecord(settings)) return ['copier_settings_unread'];
  const keys = new Set([...Object.keys(settings), ...Object.keys(COPIER_SETTING_RULES)]);
  const f = [];
  for (const k of [...keys].sort()) {
    if (!Object.hasOwn(COPIER_SETTING_RULES, k)) f.push('copier_setting_unknown');
    else if (!COPIER_SETTING_RULES[k](settings[k])) f.push(`copier_setting_${k}`);
  }
  return [...new Set(f)];
}

/**
 * The one version serving 100% of a script, with the bindings read back from that exact version
 * (`GET /workers/scripts/<name>/versions/<id>`, `resources.bindings`), never from script settings
 * or the latest upload. input: {deployments: [{version_id, percentage}], version: {id, bindings}}.
 * Null unless the shape is exact, one deployment entry carries 100% and the readback names it.
 */
function servingVersion(script) {
  const d = script?.deployments;
  const v = script?.version;
  const ok =
    Array.isArray(d) &&
    d.length === 1 &&
    isRecord(d[0]) &&
    same(Object.keys(d[0]).sort(), ['percentage', 'version_id']) &&
    d[0].percentage === 100 &&
    typeof d[0].version_id === 'string' &&
    VERSION_ID.test(d[0].version_id) &&
    isRecord(v) &&
    same(Object.keys(v).sort(), ['bindings', 'id']) &&
    v.id === d[0].version_id &&
    Array.isArray(v.bindings) &&
    v.bindings.every(b => isRecord(b) && typeof b.name === 'string' && typeof b.type === 'string');
  return ok ? { id: v.id, bindings: v.bindings } : null;
}

const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
const WRITER_BINDING = Object.freeze({ name: WRITER_SECRET, type: 'secret_text' });

// GitHub uses the environment subject form for the copy job. Keep the branch, direct workflow,
// SHA and exact approved run as separate Infisical claim constraints.
export const OIDC_ISSUER = 'https://token.actions.githubusercontent.com';
export const copyEnvironment = worker => `runtime-copy-${worker}`;
export const OIDC_AUDIENCE = 'urn:kilo:cloud:runtime-copy';
export const OIDC_WORKFLOW_REF =
  'Kilo-Org/cloud/.github/workflows/runtime-copy.yml@refs/heads/main';
export const OIDC_CLAIMS = Object.freeze({
  repository: 'Kilo-Org/cloud',
  repository_id: '1145038391',
  repository_owner_id: '201822503',
  ref: 'refs/heads/main',
  ref_type: 'branch',
  workflow_ref: OIDC_WORKFLOW_REF,
  event_name: 'workflow_dispatch',
  runner_environment: 'github-hosted',
  actor_id: '4062236',
  run_attempt: '1',
});

export function oidcBinding(worker, workflowSha, runId) {
  const environment = copyEnvironment(worker);
  return {
    issuer: OIDC_ISSUER,
    discoveryUrl: OIDC_ISSUER,
    subject: `repo:Kilo-Org@201822503/cloud@1145038391:environment:${environment}`,
    audiences: [OIDC_AUDIENCE],
    claims: { ...OIDC_CLAIMS, environment, workflow_sha: workflowSha, run_id: runId },
  };
}

/** Names-only policy readback checked before exchanging a JWT and again before arming. */
export function writerProblems(writer, batch, { identityId, workflowSha, runId }) {
  const w = isRecord(writer) ? writer : {};
  const f = [];
  const wantPerms = batch.rows.map(r => ({
    action: 'create',
    environment: batch.environment,
    secretPath: r.secretPath,
    secretName: r.secretKey,
  }));
  // Order is immaterial. Do not coerce permission fields or ignore extra condition/action keys.
  if (
    !Array.isArray(w.permissions) ||
    w.permissions.length !== wantPerms.length ||
    !wantPerms.every(perm => w.permissions.some(p => same(p, perm)))
  ) {
    f.push('writer_permissions_not_exact');
  }
  if (
    !/^[0-9a-f]{40}$/.test(workflowSha ?? '') ||
    !/^[0-9]{1,20}$/.test(runId ?? '') ||
    !/^[0-9a-f-]{36}$/.test(identityId ?? '') ||
    w.identityId !== identityId ||
    w.authMethod !== 'oidc-auth' ||
    w.universalAuthPresent !== false ||
    !same(w.oidc, oidcBinding(batch.sourceScript, workflowSha, runId))
  ) {
    f.push('writer_identity_not_bound');
  }
  if (
    !same(w.auth, {
      accessTokenTTL: ACCESS_TOKEN_TTL_S,
      accessTokenMaxTTL: ACCESS_TOKEN_TTL_S,
      accessTokenNumUsesLimit: batch.rows.length + 1,
    })
  ) {
    f.push('writer_auth_not_bounded');
  }
  return f;
}

/** The unarmed copier's exact bindings for `pins`: everything except the writer secret. */
const unarmedCopierBindings = (pins, batch) =>
  [
    ...bindingRows(batch.rows).map(m => ({
      name: m.binding,
      type: 'secrets_store_secret',
      store_id: m.storeId,
      secret_name: m.secretName,
    })),
    { name: 'M65_GATE', type: 'durable_object_namespace', class_name: 'M65Gate' },
    { name: 'CF_VERSION_METADATA', type: 'version_metadata' },
    ...RUN_VARS.map(v => ({ name: v, type: 'plain_text', text: pins[v] })),
  ].sort(byName);

// Full binding objects: only a self-reference to the copier's own gate namespace is dropped.
const comparableCopierBindings = (bindings, gateNsId, copier) =>
  bindings
    .map(b => {
      const o = { ...b };
      if (o.type === 'durable_object_namespace') {
        if (o.script_name === copier) delete o.script_name;
        if (gateNsId !== null && o.namespace_id === gateNsId) delete o.namespace_id;
      }
      return o;
    })
    .sort(byName);

// True when an Infisical folder or permission path covers `target`. Understood exactly: literal
// paths, "/x/**", "/**", "**", "/". Any other glob (picomatch syntax) or unreadable value counts
// as covering, so the gate fails closed.
const GLOB = /[*?[\]{}!()+@]/;
export function pathCovers(path, target) {
  if (typeof path !== 'string' || path === '') return true;
  const p = path.length > 1 ? path.replace(/\/+$/, '') : path;
  if (p === '' || p === '/' || p === '**' || p === '/**') return true;
  const base = p.endsWith('/**') ? p.slice(0, -3) : p;
  if (GLOB.test(base)) return true;
  return target === base || target.startsWith(`${base}/`);
}

// Only a scalar naming a known non-production environment is excluded.
const NON_PRODUCTION = new Set(['staging', 'development', 'dev', 'test']);
const isProd = env => !(typeof env === 'string' && NON_PRODUCTION.has(env));

// Proof that a preflight verdict came from `evaluatePreflight` in this process and passed: the
// pins it returned and the unarmed bindings it verified. `bindArmedPreflight` accepts nothing else.
const VERIFIED = new WeakMap();
const NO_PINS = Object.freeze({
  runId: null,
  versionId: null,
  storeIds: {},
  sourceDeployments: [],
});

/**
 * Preflight on the UNARMED copier, before `wrangler secret put` adds the writer secret.
 * input: {meta, pins, deployedVersionId, allowedReaders, readinessReceipt, nowMs?}
 * - meta.notifications and meta.copier carry `deployments` and the serving `version` readback
 *   (`servingVersion`); meta.copier.settings is the raw settings result.
 * - pins: the four rendered run vars; deployedVersionId: the unarmed version `wrangler deploy`
 *   created, serving 100%.
 * - readinessReceipt: one parsed receipt from that version showing the cron fires before the
 *   window (outcome unarmed, reason writer_not_installed, window before, every ready flag true,
 *   no gate, login, read or post).
 * Malformed input fails closed. Returns {gate:"preflight", ok, failures, pins:{runId, versionId,
 * storeIds, sourceDeployments}}: names and ids only, never a value or a principal. versionId is the
 * unarmed version; `bindArmedPreflight` moves it to the armed version after the put.
 */
export function evaluatePreflight(input, batch, sources = WORKER_SOURCES, table = TABLE) {
  try {
    return preflightOf(input, batch, sources, table);
  } catch {
    return {
      gate: 'preflight',
      ok: false,
      failures: ['preflight_input_malformed'],
      pins: structuredClone(NO_PINS),
    };
  }
}

/** Validate the live source and store before deploy and again before arm. */
export function evaluateSourcePreflight(meta, batch, sources = WORKER_SOURCES, table = TABLE) {
  const failures = [];
  const src = Object.hasOwn(sources, String(batch.sourceScript))
    ? sources[batch.sourceScript]
    : null;
  if (!src) failures.push('worker_source_unreviewed');
  const source = servingVersion(meta.source);
  if (!source) failures.push('source_serving_version_not_single');
  else if (!sameStoreRows(storeRows(source.bindings), sourceStoreRows(src))) {
    failures.push('source_live_bindings_differ');
  }
  const binders = isRecord(meta.sharedBinders) ? meta.sharedBinders : {};
  for (const b of sharedBinders(batch, table, sources)) {
    const live = servingVersion(Object.hasOwn(binders, b.worker) ? binders[b.worker] : null);
    const hits = live ? storeRows(live.bindings).filter(x => x.binding === b.binding) : [];
    if (hits.length !== 1 || hits[0].storeId !== b.storeId || hits[0].secretName !== b.secretName) {
      failures.push(`shared_parity_live_differs_${b.key}`);
    }
  }
  const store = isRecord(meta.store) ? meta.store : {};
  const storeIds = {};
  if (!ALLOWED_STORE_IDS.includes(store.id) || batch.rows.some(r => r.storeId !== store.id)) {
    failures.push('store_id');
  }
  for (const r of batch.rows) {
    const hits = list(store.secrets).filter(s => isRecord(s) && s.name === r.secretName);
    const ok =
      hits.length === 1 &&
      hits[0].status === 'active' &&
      Array.isArray(hits[0].scopes) &&
      hits[0].scopes.includes('workers') &&
      typeof hits[0].id === 'string' &&
      /^[0-9a-f]{32}$/.test(hits[0].id);
    if (ok) storeIds[r.secretName] = hits[0].id;
    else failures.push(`store_secret_${r.secretName}`);
  }
  return { ...verdict('source-preflight', failures), versionId: source?.id ?? null, storeIds };
}

function preflightOf(input, batch, sources, table) {
  const meta = isRecord(input?.meta) ? input.meta : {};
  const pins = isRecord(input?.pins) ? input.pins : {};
  const { deployedVersionId, allowedReaders, readinessReceipt } = isRecord(input) ? input : {};
  const nowMs = input?.nowMs === undefined ? Date.now() : input.nowMs;
  const f = [];
  // The batch comes from the reviewed table (the driver checks equality offline before any call);
  // here it must still be closed, and its Worker must have reviewed sources.
  const problem = validateBatch(batch);
  if (problem) f.push(`batch_${problem}`);
  const copier = copierName(batch.sourceScript);
  const win = RUN_VARS.every(k => PIN_FORMAT[k].test(String(pins[k]))) ? windowOf(pins) : null;
  if (!win) f.push('pins_invalid');
  else if (!Number.isFinite(nowMs) || !(nowMs < win.notBefore)) {
    f.push('preflight_after_window_open');
  }
  if (pins.M65_BATCH !== batch.sourceScript) f.push('pins_batch_differs');

  const source = evaluateSourcePreflight(meta, batch, sources, table);
  f.push(...source.failures);

  const c = isRecord(meta.copier) ? meta.copier : {};
  const gateNs = list(c.doNamespaces).filter(
    d => isRecord(d) && d.script === copier && d.class === 'M65Gate'
  );
  if (gateNs.length !== 1) f.push('copier_gate_namespace_not_single');
  const gateNsId = gateNs.length === 1 && typeof gateNs[0].id === 'string' ? gateNs[0].id : null;
  const serving = servingVersion(c);
  const versionId =
    typeof deployedVersionId === 'string' &&
    VERSION_ID.test(deployedVersionId) &&
    serving?.id === deployedVersionId
      ? deployedVersionId
      : null;
  if (!versionId) f.push('copier_deployment_not_the_unarmed_version');
  const wantCopier = unarmedCopierBindings(pins, batch);
  const gotCopier = serving ? comparableCopierBindings(serving.bindings, gateNsId, copier) : null;
  if (gotCopier?.some(b => b.name === WRITER_SECRET)) f.push('copier_already_armed');
  if (!gotCopier || !same(gotCopier, wantCopier)) f.push('copier_bindings_not_closed');
  f.push(...copierSettingsProblems(c.settings));
  if (
    !isRecord(c.subdomain) ||
    c.subdomain.enabled !== false ||
    c.subdomain.previews_enabled !== false
  ) {
    f.push('copier_workers_dev_or_preview_on');
  }
  for (const k of ['routes', 'domains', 'queueConsumers', 'workflows']) {
    if (!same(c[k], [])) f.push(`copier_${k}_present`);
  }
  if (!same(c.schedules, [CRON])) f.push('copier_schedule_differs');
  if (!same(c.modules, moduleHashes())) f.push('copier_modules_differ');

  const ready = parseReceipt(readinessReceipt ?? null, batch).receipt;
  if (
    !ready ||
    versionId === null ||
    ready.runId !== pins.M65_RUN_ID ||
    ready.versionId !== versionId ||
    ready.outcome !== 'unarmed' ||
    ready.reason !== 'writer_not_installed' ||
    ready.armed !== false ||
    ready.window !== 'before' ||
    ready.ready === null ||
    !Object.values(ready.ready).every(v => v === true) ||
    ready.gate !== 'not_attempted' ||
    ready.prior !== null ||
    ready.reads !== 0 ||
    ready.posts !== 0 ||
    ready.rows.length !== 0 ||
    ready.revoked !== false ||
    ready.denialProved !== false
  ) {
    f.push('readiness_receipt_missing');
  }

  const inf = isRecord(meta.infisical) ? meta.infisical : {};
  const names = isRecord(inf.names) ? inf.names : {};
  for (const r of batch.rows) {
    const here = names[r.secretPath];
    if (!Array.isArray(here) || here.includes(r.secretKey)) {
      f.push(`target_present_or_unread_${r.secretKey}`);
    }
  }
  const targets = batch.rows.map(r => `${r.secretPath}/${r.secretKey}`);
  const coversAny = p => targets.some(t => pathCovers(p, t));
  for (const k of ['syncs', 'imports', 'readers', 'approvalPolicies']) {
    if (!Array.isArray(inf[k])) f.push(`infisical_${k}_unread`);
  }
  const covering = (k, pathKey) =>
    list(inf[k]).some(s => !isRecord(s) || (isProd(s.environment) && coversAny(s[pathKey])));
  if (covering('syncs', 'path')) f.push('infisical_sync_covers_target');
  if (covering('imports', 'importPath')) f.push('infisical_import_covers_target');
  if (covering('approvalPolicies', 'path')) f.push('infisical_approval_policy_covers_target');
  const allowed =
    Array.isArray(allowedReaders) &&
    allowedReaders.length > 0 &&
    allowedReaders.every(r => typeof r === 'string' && r !== '')
      ? allowedReaders
      : null;
  if (!allowed) f.push('allowed_readers_unset');
  // One code for every reader outside the allowed list: a verdict never names a principal.
  const readerNotAllowed = list(inf.readers).some(rd => {
    if (!isRecord(rd)) return true;
    const ps = Array.isArray(rd.paths) && rd.paths.length > 0 ? rd.paths : [undefined];
    return isProd(rd.environment) && ps.some(coversAny) && !(allowed ?? []).includes(rd.principal);
  });
  if (readerNotAllowed) f.push('infisical_reader_not_allowed');

  f.push(
    ...writerProblems(meta.writer, batch, {
      identityId: pins.M65_INFISICAL_IDENTITY_ID,
      workflowSha: input?.oidcClaims?.workflow_sha,
      runId: input?.oidcClaims?.run_id,
    })
  );
  const tokenExpiresAt = Number(pins.M65_TOKEN_EXPIRES_AT);
  if (!win || !(Number.isFinite(tokenExpiresAt) && tokenExpiresAt >= win.notAfter)) {
    f.push('writer_auth_not_bounded');
  }
  const result = {
    gate: 'preflight',
    ok: f.length === 0,
    failures: f,
    pins: {
      runId: win ? pins.M65_RUN_ID : null,
      versionId,
      storeIds: source.storeIds,
      sourceDeployments: source.versionId
        ? [{ version_id: source.versionId, percentage: 100 }]
        : [],
    },
  };
  if (result.ok) {
    VERIFIED.set(result, {
      pins: structuredClone(result.pins),
      bindings: wantCopier,
      gateNsId,
      copier,
    });
  }
  return result;
}

/**
 * Moves a passed preflight to the armed version after `wrangler secret put`, for the post-run
 * gate's version pin only. It re-checks none of the preflight and never stands in for it.
 * - preflight: the exact passed verdict `evaluatePreflight` returned in this process, pins unchanged.
 * - armedVersionId: the version the put created, a UUID other than the unarmed version.
 * - observed: the caller's post-put copier readback {deployments, version: {id, bindings}}
 *   (`servingVersion`): the armed version serves 100% and its bindings are the verified unarmed
 *   bindings plus exactly the writer secret binding.
 * Returns {gate:"preflight-armed", ok, failures, pins:{runId, unarmedVersionId, versionId,
 * storeIds, sourceDeployments}}; versionId is null unless ok.
 */
export function bindArmedPreflight(preflight, armedVersionId, observed) {
  const f = [];
  const v = isRecord(preflight) ? VERIFIED.get(preflight) : undefined;
  if (
    !v ||
    preflight.ok !== true ||
    !same(preflight.failures, []) ||
    !same(preflight.pins, v.pins)
  ) {
    f.push('preflight_not_verified');
  }
  const unarmedVersionId = v?.pins.versionId ?? null;
  if (
    typeof armedVersionId !== 'string' ||
    !VERSION_ID.test(armedVersionId) ||
    armedVersionId === unarmedVersionId
  ) {
    f.push('armed_version_invalid');
  }
  const serving = servingVersion(observed);
  if (!serving || serving.id !== armedVersionId) f.push('armed_version_not_serving');
  else if (
    !v ||
    !same(
      comparableCopierBindings(serving.bindings, v.gateNsId, v.copier),
      [...v.bindings, WRITER_BINDING].sort(byName)
    )
  ) {
    f.push('armed_bindings_not_writer_only');
  }
  const ok = f.length === 0;
  return {
    gate: 'preflight-armed',
    ok,
    failures: f,
    pins: {
      ...structuredClone(v?.pins ?? NO_PINS),
      unarmedVersionId,
      versionId: ok ? armedVersionId : null,
    },
  };
}

const verdict = (gate, f) => ({ gate, ok: f.length === 0, failures: f });

/**
 * Post-run, Cloudflare half. input: {pre (the `bindArmedPreflight` verdict),
 * meta{source{deployments, version}, store}, receipt}
 * The copy-tick receipt is complete for this run and the armed version; the source is unchanged.
 */
export function evaluatePostRunCloudflare(input, batch, sources = WORKER_SOURCES) {
  const { pre, meta } = input ?? {};
  const f = [];
  const { receipt: r, failures } = parseReceipt(input?.receipt ?? null, batch);
  f.push(...failures);
  if (
    !r ||
    r.outcome !== 'complete' ||
    r.reason !== null ||
    r.gate !== 'consumed_now' ||
    r.runId !== pre?.pins?.runId ||
    r.versionId !== pre?.pins?.versionId ||
    !r.revoked ||
    !r.denialProved ||
    r.reads !== batch.rows.length ||
    r.posts !== batch.rows.length
  ) {
    f.push('receipt_not_complete');
  }
  if (
    !r ||
    r.rows.length !== batch.rows.length ||
    !r.rows.every(
      x =>
        x.read &&
        x.reason === null &&
        x.created === 'yes' &&
        x.storable &&
        x.referenceFree &&
        x.bytesParity &&
        x.serializationParity &&
        (x.echo === 'equal' || x.echo === 'absent')
    )
  ) {
    f.push('receipt_rows');
  }
  const source = servingVersion(meta?.source);
  if (
    !source ||
    !sameStoreRows(storeRows(source.bindings), sourceStoreRows(sources[batch.sourceScript])) ||
    !same(meta.source.deployments, pre?.pins?.sourceDeployments)
  ) {
    f.push('source_changed_during_run');
  }
  for (const row of batch.rows) {
    const id = pre?.pins?.storeIds?.[row.secretName];
    const hits = (meta?.store?.secrets ?? []).filter(s => s.name === row.secretName && s.id === id);
    if (hits.length !== 1) f.push(`store_secret_replaced_${row.secretName}`);
  }
  return verdict('postrun-cloudflare', f);
}

/** Post-run, Infisical half. input: {meta{infisical{names}}}. Every target is now present. */
export function evaluatePostRunInfisical(input, batch) {
  const names = input?.meta?.infisical?.names;
  const f = batch.rows
    .filter(row => !(names?.[row.secretPath] ?? []).includes(row.secretKey))
    .map(row => `target_absent_${row.secretKey}`);
  return verdict('postrun-infisical', f);
}

/** Post-run: both halves. input: {pre, meta{source, store, infisical{names}}, receipt} */
export function evaluatePostRun(input, batch, sources = WORKER_SOURCES) {
  return verdict('postrun', [
    ...evaluatePostRunCloudflare(input, batch, sources).failures,
    ...evaluatePostRunInfisical(input, batch).failures,
  ]);
}

/**
 * Cleanup, Cloudflare half: the temporary copier is gone and the deployments monitored for
 * this matrix are unchanged. input: {meta{copier{scriptStatus, gateNamespacePresent},
 * sourceUnchanged, existingDeploymentsUnchanged}}
 */
export function evaluateCleanupCloudflare(input) {
  const meta = input?.meta;
  const f = [];
  if (meta?.copier?.scriptStatus !== 404) f.push('copier_script_present');
  if (meta?.copier?.gateNamespacePresent !== false) f.push('copier_gate_namespace_present');
  if (meta?.sourceUnchanged !== true) f.push('source_binding_changed');
  if (meta?.existingDeploymentsUnchanged !== true) f.push('existing_deployments_changed');
  return verdict('cleanup-cloudflare', f);
}

/**
 * Cleanup, Infisical half: the temporary writer is disabled (OIDC Auth and project membership
 * gone), it has no open approvals and the issued token is denied. Identity and role deletion
 * are separate operations, not required or authorized by this gate.
 * input: {meta{infisical{oidcAuthPresent, projectMembershipPresent,
 * openApprovalRequestsByWriter}, writerTokenStatus}}
 */
export function evaluateCleanupInfisical(input) {
  const { meta } = input ?? {};
  const f = [];
  if (meta?.infisical?.projectMembershipPresent !== false) f.push('infisical_writer_still_member');
  if (meta?.infisical?.oidcAuthPresent !== false) f.push('infisical_oidc_auth_not_proved_absent');
  if (meta?.infisical?.openApprovalRequestsByWriter !== 0)
    f.push('infisical_open_approval_requests');
  if (meta?.writerTokenStatus !== 401) f.push('writer_token_not_denied');
  return verdict('cleanup-infisical', f);
}

/** Cleanup: both halves. */
export function evaluateCleanup(input) {
  return verdict('cleanup', [
    ...evaluateCleanupCloudflare(input).failures,
    ...evaluateCleanupInfisical(input).failures,
  ]);
}

// ---------- CLI ----------

const STDIN_GATES = {
  preflight: evaluatePreflight,
  postrun: evaluatePostRun,
  'postrun-cloudflare': evaluatePostRunCloudflare,
  'postrun-infisical': evaluatePostRunInfisical,
  cleanup: evaluateCleanup,
  'cleanup-cloudflare': evaluateCleanupCloudflare,
  'cleanup-infisical': evaluateCleanupInfisical,
};
export const GATES = Object.freeze([
  'source',
  'table',
  'config',
  'receipt',
  ...Object.keys(STDIN_GATES),
]);
const ALL_WORKER_GATES = ['source', 'table'];

/**
 * One gate verdict. `source` and `table` cover the whole table and every Worker; every other gate
 * judges `worker`'s batch (a Worker of the valid table). Null for usage errors. `table` is the
 * checked-in table; tests pass a fixture table.
 */
export function runGate(gate, stdinText, worker, table = TABLE) {
  if (ALL_WORKER_GATES.includes(gate)) {
    const per = table.workers.map(w => {
      const v = validatedNameTable(table.batches[w], REPO_ROOT, table);
      return gate === 'table' ? v : { worker: w, ...verdict('source', v.failures) };
    });
    const failures = [...table.problems.map(p => `table_${p}`), ...per.flatMap(v => v.failures)];
    return { gate, ok: failures.length === 0, failures, workers: per, modules: moduleHashes() };
  }
  const batch = Object.hasOwn(table.batches, String(worker)) ? table.batches[worker] : null;
  if (!batch) return null;
  if (gate === 'receipt') {
    const { ok, failures, receipt } = parseReceipt(String(stdinText).trim(), batch);
    return { gate, ok, failures, receipt };
  }
  let input;
  try {
    input = JSON.parse(stdinText);
  } catch {
    return null;
  }
  if (gate === 'config') {
    return verdict(gate, checkRenderedConfig(input?.configText, input?.pins, SRC_DIR, table));
  }
  return STDIN_GATES[gate]?.(input, batch) ?? null;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [gate, worker] = process.argv.slice(2);
  const allWorkers = ALL_WORKER_GATES.includes(gate);
  let result = null;
  if (GATES.includes(gate) && process.argv.length === (allWorkers ? 3 : 4)) {
    try {
      result = runGate(gate, allWorkers ? '' : readFileSync(0, 'utf8'), worker);
    } catch {
      result = null;
    }
  }
  if (!result) {
    process.stderr.write('checks: usage or unreadable input\n');
    process.exitCode = 2;
  } else {
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = result.ok ? 0 : 1;
  }
}
