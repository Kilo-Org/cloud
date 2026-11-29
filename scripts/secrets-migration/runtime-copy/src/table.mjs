// The reviewed row table of the runtime copier (M122; M395 carries the admitted D69 rows): worker |
// binding | store/secret | Infisical target. Each row copies one production Secrets Store binding
// of one source Worker into one Create-only Infisical production target: in that Worker's own
// workload folder, or (M142) one of the exact core.mjs SHARED_TARGETS, created once by the first
// table Worker that binds it; a later Worker binding the same store entry proves parity in
// checks.mjs and creates nothing. Each change is a reviewed edit of this file plus, for a new
// Worker, its checks.mjs `WORKER_SOURCES` entry. Never a runtime parameter.
//
// One dispatch selects one Worker of this table by name; the planner and driver refuse any other
// selection. The M348 Session Ingest row stays until its batch records its result and cleanup.
// Auto Routing creates both shared targets and precedes kilo-ops: checks.mjs makes the first table
// Worker that binds a /shared key its creator. kilo-ops binds O11Y_CF_AE_API_TOKEN as
// CF_ANALYTICS_API_KEY and has no row for it. Auto Routing Benchmark creates
// `/shared/BOT_TOKEN_MINT_SECRET` only; its other reviewed names are source inventory, not copy
// rows. Both shared writers take the same copy lock.
//
// Not here (M142): /shared/OPENROUTER_API_KEY, created by a separate reviewed copy; the
// Notifications Expo token, its own one-shot run; the per-script Worker secrets, which have no
// copier route (M68). A Worker's rows can run only once its reader and STS policy are on main
// (checks.mjs `source_not_on_main`). Remove a row whose target already exists: Create-only
// refuses it.

import { tableOf } from './core.mjs';

const STORE = '342a86d9e3a94da698e82d0c6e2a36f0';
const row = (worker, binding, secretName, target) =>
  Object.freeze({ worker, binding, storeId: STORE, secretName, target });

/** The validated table: rows, problems, one batch per Worker and the Workers in table order. */
export const TABLE = tableOf(
  Object.freeze([
    row(
      'session-ingest',
      'SESSION_SHARE_JWT_SECRET_PROD',
      'SESSION_SHARE_JWT_SECRET_PROD',
      '/workloads/session-ingest/SESSION_SHARE_JWT_SECRET'
    ),
    row(
      'kilo-ai-attribution',
      'ADMIN_SECRET',
      'AI_ATTRIBUTION_ADMIN_SECRET_PROD',
      '/workloads/kilo-ai-attribution/ADMIN_SECRET'
    ),
    row(
      'session-sync',
      'SESSION_SYNC_SECRET',
      'SESSION_SYNC_SECRET_PROD',
      '/workloads/session-sync/SESSION_SYNC_SECRET'
    ),
    row(
      'cloudflare-scim-sync',
      'WORKOS_API_KEY',
      'WORKOS_API_KEY',
      '/workloads/cloudflare-scim-sync/WORKOS_API_KEY'
    ),
    row(
      'cloudflare-scim-sync',
      'WORKOS_CLIENT_ID',
      'WORKOS_CLIENT_ID',
      '/workloads/cloudflare-scim-sync/WORKOS_CLIENT_ID'
    ),
    row(
      'kilo-chat',
      'GATEWAY_TOKEN_SECRET',
      'GATEWAY_TOKEN_SECRET',
      '/workloads/kilo-chat/GATEWAY_TOKEN_SECRET'
    ),
    row(
      'kilo-chat',
      'R2_ACCESS_KEY_ID',
      'R2_ACCESS_KEY_ID_KILOCHAT_MEDIA',
      '/workloads/kilo-chat/R2_ACCESS_KEY_ID'
    ),
    row(
      'kilo-chat',
      'R2_SECRET_ACCESS_KEY',
      'R2_SECRET_ACCESS_KEY_KILOCHAT_MEDIA',
      '/workloads/kilo-chat/R2_SECRET_ACCESS_KEY'
    ),
    row(
      'auto-routing',
      'O11Y_CF_AE_API_TOKEN',
      'O11Y_CF_AE_API_TOKEN',
      '/shared/O11Y_CF_AE_API_TOKEN'
    ),
    row(
      'auto-routing',
      'AUTO_ROUTING_DECISION_SECRET',
      'AUTO_ROUTING_DECISION_SECRET_PROD',
      '/shared/AUTO_ROUTING_DECISION_SECRET'
    ),
    row('kilo-ops', 'GF_SECRET_KEY', 'GF_SECRET_KEY', '/workloads/kilo-ops/GF_SECRET_KEY'),
    row(
      'git-token-service',
      'SCM_SESSION_CAPABILITY_ENCRYPTION_KEY',
      'SCM_SESSION_CAPABILITY_ENCRYPTION_KEY_PROD',
      '/workloads/git-token-service/SCM_SESSION_CAPABILITY_ENCRYPTION_KEY'
    ),
    row(
      'git-token-service',
      'BITBUCKET_CLIENT_ID',
      'BITBUCKET_CLIENT_ID_PROD',
      '/workloads/git-token-service/BITBUCKET_CLIENT_ID'
    ),
    row(
      'git-token-service',
      'BITBUCKET_CLIENT_SECRET',
      'BITBUCKET_CLIENT_SECRET_PROD',
      '/workloads/git-token-service/BITBUCKET_CLIENT_SECRET'
    ),
    row(
      'auto-routing-benchmark',
      'BOT_TOKEN_MINT_SECRET',
      'BOT_TOKEN_MINT_SECRET',
      '/shared/BOT_TOKEN_MINT_SECRET'
    ),
  ])
);
