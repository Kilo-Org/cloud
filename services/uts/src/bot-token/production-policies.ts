/**
 * Production bot-token mint policies (`BOT_TOKEN_POLICIES = "bundled:production"` in wrangler.jsonc).
 *
 * Kept as a reviewed source module instead of an inline Worker `vars` string because Cloudflare
 * Workers caps each plain-text binding at 5,120 bytes (`[code: 10054]`). Every entry is still
 * validated through `BotTokenPoliciesSchema` and `botTokenPolicyProblems` at load time.
 *
 * Accounts, payer organizations, scopes and token lifetimes are derived from the canonical
 * `@kilocode/uts-contracts` registries so the mint's allowed policies cannot drift from the
 * gateway's acceptance rules.
 */
import {
  BOUNCER_WATCH_BOT,
  ensurableInternalBotAccount,
  GATEWAY_CI_BOTS,
  INTERNAL_BOT_PAYER_ORGANIZATION_ID,
  KILO_API_AUTO_ROUTING_READ_SCOPE,
  KILO_API_BENCHMARK_CATALOG_SCOPE,
  KILO_API_WATCH_CATALOG_SCOPE,
  KILO_CI_BOT_PAYER_ORGANIZATION_ID,
  KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  KWF_INFERENCE_GRANTS,
  UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
} from '@kilocode/uts-contracts';

export const BUNDLED_PRODUCTION_POLICIES_SELECTOR = 'bundled:production';

/** The benchmark workload runs as the fixed `benchmark` internal bot in the Kilo organization. */
const benchmarkPolicy = {
  workload: 'auto-routing-benchmark',
  account: ensurableInternalBotAccount('benchmark').userId,
  org: INTERNAL_BOT_PAYER_ORGANIZATION_ID,
  scopes: [
    KILO_GATEWAY_INFERENCE_SCOPE,
    KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE,
    KILO_API_BENCHMARK_CATALOG_SCOPE,
    KILO_API_AUTO_ROUTING_READ_SCOPE,
  ],
  lifetimeSeconds: UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
};

const bouncerWatchPolicy = {
  workload: BOUNCER_WATCH_BOT.workload,
  account: BOUNCER_WATCH_BOT.userId,
  org: BOUNCER_WATCH_BOT.organizationId,
  scopes: [KILO_GATEWAY_INFERENCE_SCOPE, KILO_API_WATCH_CATALOG_SCOPE],
  lifetimeSeconds: UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
};

const gatewayCiBotPolicies = Object.entries(GATEWAY_CI_BOTS).map(([workload, bot]) => ({
  workload,
  account: bot.accountId,
  org: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
  scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
  lifetimeSeconds: bot.lifetimeSeconds,
}));

const kwfInferencePolicies = KWF_INFERENCE_GRANTS.map(grant => ({
  workload: grant.workload,
  account: grant.subjects[0],
  org: grant.organizationId,
  scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
  lifetimeSeconds: grant.maxLifetimeSeconds,
}));

export const PRODUCTION_BOT_TOKEN_POLICIES = [
  benchmarkPolicy,
  bouncerWatchPolicy,
  ...gatewayCiBotPolicies,
  ...kwfInferencePolicies,
] as const satisfies readonly unknown[];
