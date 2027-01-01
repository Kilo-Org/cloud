import {
  BENCHMARK_BOT,
  BENCHMARK_BOT_SCOPES,
  BOUNCER_WATCH_BOT,
  GATEWAY_CI_BOTS,
  KILO_API_WATCH_CATALOG_SCOPE,
  KILO_CI_BOT_PAYER_ORGANIZATION_ID,
  KILO_GATEWAY_INFERENCE_SCOPE,
  KWF_INFERENCE_GRANTS,
  RETIRED_GATEWAY_CI_BOT_WORKLOADS,
} from '@kilocode/uts-contracts';

/**
 * Bundled bot-token mint policies: `BOT_TOKEN_POLICIES = "bundled:production"` in wrangler.jsonc
 * (production) and `"bundled:development"` in wrangler.dev.jsonc (local development only, admitted
 * only when `UTS_ENVIRONMENT === "development"`; it carries the benchmark policy alone).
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
  scopes: Object.values(BENCHMARK_BOT_SCOPES),
  lifetimeSeconds: BENCHMARK_BOT.maxLifetimeSeconds,
} as const;

export const DEVELOPMENT_BOT_TOKEN_POLICIES = [
  BENCHMARK_BOT_TOKEN_POLICY,
] as const satisfies readonly unknown[];

export const PRODUCTION_BOT_TOKEN_POLICIES = [
  BENCHMARK_BOT_TOKEN_POLICY,
  {
    workload: BOUNCER_WATCH_BOT.workload,
    account: BOUNCER_WATCH_BOT.userId,
    org: BOUNCER_WATCH_BOT.organizationId,
    scopes: [KILO_GATEWAY_INFERENCE_SCOPE, KILO_API_WATCH_CATALOG_SCOPE],
    lifetimeSeconds: BOUNCER_WATCH_BOT.maxLifetimeSeconds,
  },
  ...Object.entries(GATEWAY_CI_BOTS)
    .filter(
      ([workload]) => !(RETIRED_GATEWAY_CI_BOT_WORKLOADS as readonly string[]).includes(workload)
    )
    .map(([workload, bot]) => ({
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
