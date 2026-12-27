import {
  BENCHMARK_BOT,
  BOUNCER_WATCH_BOT,
  GATEWAY_CI_BOTS,
  KILO_API_AUTO_ROUTING_READ_SCOPE,
  KILO_API_BENCHMARK_CATALOG_SCOPE,
  KILO_API_WATCH_CATALOG_SCOPE,
  KILO_CI_BOT_PAYER_ORGANIZATION_ID,
  KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  KWF_INFERENCE_GRANTS,
} from '@kilocode/uts-contracts';

/**
 * Production bot-token mint policies (`BOT_TOKEN_POLICIES = "bundled:production"` in wrangler.jsonc).
 *
 * Kept as a reviewed source module instead of an inline Worker `vars` string because Cloudflare
 * Workers caps each plain-text binding at 5,120 bytes (`[code: 10054]`). Every entry is still
 * validated through `BotTokenPoliciesSchema` and `botTokenPolicyProblems` at load time.
 *
 * Benchmark, watch, CI, and KWF bot entries are derived from `@kilocode/uts-contracts`, and shared
 * payer organization and scope constants are reused across the allow-list.
 */
export const BUNDLED_PRODUCTION_POLICIES_SELECTOR = 'bundled:production';
export const BUNDLED_DEVELOPMENT_POLICIES_SELECTOR = 'bundled:development';

export const BENCHMARK_BOT_TOKEN_POLICY = {
  workload: BENCHMARK_BOT.workload,
  account: BENCHMARK_BOT.userId,
  org: BENCHMARK_BOT.organizationId,
  scopes: [
    KILO_GATEWAY_INFERENCE_SCOPE,
    KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE,
    KILO_API_BENCHMARK_CATALOG_SCOPE,
    KILO_API_AUTO_ROUTING_READ_SCOPE,
  ],
  lifetimeSeconds: BENCHMARK_BOT.maxLifetimeSeconds,
} as const;

/** Local development only needs the benchmark bot policy. */
export const DEVELOPMENT_BOT_TOKEN_POLICIES = [BENCHMARK_BOT_TOKEN_POLICY] as const;

export const PRODUCTION_BOT_TOKEN_POLICIES = [
  BENCHMARK_BOT_TOKEN_POLICY,
  {
    workload: BOUNCER_WATCH_BOT.workload,
    account: BOUNCER_WATCH_BOT.userId,
    org: BOUNCER_WATCH_BOT.organizationId,
    scopes: [KILO_GATEWAY_INFERENCE_SCOPE, KILO_API_WATCH_CATALOG_SCOPE],
    lifetimeSeconds: BOUNCER_WATCH_BOT.maxLifetimeSeconds,
  },
  ...Object.entries(GATEWAY_CI_BOTS).map(([workload, bot]) => ({
    workload,
    account: bot.accountId,
    org: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
    scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
    lifetimeSeconds: bot.lifetimeSeconds,
  })),
  ...KWF_INFERENCE_GRANTS.flatMap(grant =>
    grant.subjects.map(account => ({
      workload: grant.workload,
      account,
      org: grant.organizationId,
      scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
      lifetimeSeconds: grant.maxLifetimeSeconds,
    }))
  ),
] as const satisfies readonly unknown[];
