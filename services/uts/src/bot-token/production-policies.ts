/**
 * Production bot-token mint policies (`BOT_TOKEN_POLICIES = "bundled:production"` in wrangler.jsonc).
 *
 * Kept as a reviewed source module instead of an inline Worker `vars` string because Cloudflare
 * Workers caps each plain-text binding at 5,120 bytes (`[code: 10054]`). Every entry is still
 * validated through `BotTokenPoliciesSchema` and `botTokenPolicyProblems` at load time.
 */
import {
  BOUNCER_WATCH_BOT,
  GATEWAY_CI_BOTS,
  INTERNAL_BOT_PAYER_ORGANIZATION_ID,
  KILO_CI_BOT_PAYER_ORGANIZATION_ID,
  KILO_GATEWAY_INFERENCE_SCOPE,
  internalBotUserId,
} from '@kilocode/uts-contracts';

export const BUNDLED_PRODUCTION_POLICIES_SELECTOR = 'bundled:production';

export const PRODUCTION_BOT_TOKEN_POLICIES = [
  {
    workload: 'auto-routing-benchmark',
    account: internalBotUserId('benchmark'),
    org: INTERNAL_BOT_PAYER_ORGANIZATION_ID,
    scopes: [
      KILO_GATEWAY_INFERENCE_SCOPE,
      'kilo-gateway:benchmark-catalog.read',
      'kilo-api:benchmark-catalog.read',
      'kilo-api:auto-routing.read',
    ],
    lifetimeSeconds: 600,
  },
  {
    workload: BOUNCER_WATCH_BOT.workload,
    account: BOUNCER_WATCH_BOT.userId,
    org: BOUNCER_WATCH_BOT.organizationId,
    scopes: [KILO_GATEWAY_INFERENCE_SCOPE, 'kilo-api:bouncer-watch-catalog.read'],
    lifetimeSeconds: 600,
  },
  ...Object.entries(GATEWAY_CI_BOTS).map(([workload, bot]) => ({
    workload,
    account: bot.accountId,
    org: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
    scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
    lifetimeSeconds: bot.lifetimeSeconds,
  })),
  {
    workload: 'kwf-e2e-runner',
    account: 'bot-internal-kwf-scanner',
    org: INTERNAL_BOT_PAYER_ORGANIZATION_ID,
    scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
    lifetimeSeconds: 900,
  },
  {
    workload: 'kwf-scanner',
    account: 'bot-internal-kwf-scanner',
    org: INTERNAL_BOT_PAYER_ORGANIZATION_ID,
    scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
    lifetimeSeconds: 900,
  },
  {
    workload: 'kwf-fixer',
    account: 'bot-internal-kwf-fixer',
    org: INTERNAL_BOT_PAYER_ORGANIZATION_ID,
    scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
    lifetimeSeconds: 900,
  },
  {
    workload: 'kwf-publisher',
    account: 'bot-internal-kwf-publisher',
    org: INTERNAL_BOT_PAYER_ORGANIZATION_ID,
    scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
    lifetimeSeconds: 900,
  },
] as const satisfies readonly unknown[];
