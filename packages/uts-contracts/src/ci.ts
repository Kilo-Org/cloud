import {
  INTERNAL_BOT_PAYER_ORGANIZATION_ID,
  internalBotUserEmail,
  internalBotUserId,
} from './bot-identities';
import { UTS_ACCESS_TOKEN_LIFETIME_SECONDS, UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS } from './token';

/** Design 5.3: the longest lifetime a CI bot token may carry: 1 hour, for the bench jobs. */
export const UTS_CI_TOKEN_MAX_LIFETIME_SECONDS = UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS;

/** The one fixed payer organization of every per-job Gateway CI bot: the Kilo organization. */
export const KILO_CI_BOT_PAYER_ORGANIZATION_ID = INTERNAL_BOT_PAYER_ORGANIZATION_ID;

function ciBot<Slug extends string, Lifetime extends number>(
  slug: Slug,
  lifetimeSeconds: Lifetime
) {
  return {
    slug,
    accountId: internalBotUserId(slug),
    email: internalBotUserEmail(slug),
    lifetimeSeconds,
  } as const;
}

/**
 * The one authoritative registry of per-job Gateway CI bots: each CI workload runs as its own
 * `bot-internal-<slug>` account in the Kilo organization, so each job's spend limit and
 * revocation are independent. Bench jobs may spend the CI token's full hour; every other CI job
 * keeps the Gateway's ten minutes.
 */
export const GATEWAY_CI_BOTS = {
  'ci-kilocode-docs-sync': ciBot('ci-kilocode-docs-sync', UTS_ACCESS_TOKEN_LIFETIME_SECONDS),
  'ci-kilocode-v2-port-tracker': ciBot(
    'ci-kilocode-v2-port-tracker',
    UTS_ACCESS_TOKEN_LIFETIME_SECONDS
  ),
  'ci-kilocode-landing-review-bot': ciBot(
    'ci-kilocode-landing-review',
    UTS_ACCESS_TOKEN_LIFETIME_SECONDS
  ),
  'ci-kilocode-publish-version': ciBot(
    'ci-kilocode-publish-version',
    UTS_ACCESS_TOKEN_LIFETIME_SECONDS
  ),
  'ci-kilo-bench-eval': ciBot('ci-kilo-bench-eval', UTS_CI_TOKEN_MAX_LIFETIME_SECONDS),
  'ci-kilo-bench-deepswe': ciBot('ci-kilo-bench-deepswe', UTS_CI_TOKEN_MAX_LIFETIME_SECONDS),
  'ci-kilo-bench-frontier': ciBot('ci-kilo-bench-frontier', UTS_CI_TOKEN_MAX_LIFETIME_SECONDS),
  'ci-kilo-bench-smoke': ciBot('ci-kilo-bench-smoke', UTS_CI_TOKEN_MAX_LIFETIME_SECONDS),
  'ci-handbook-weekly-digest': ciBot(
    'ci-handbook-weekly-digest',
    UTS_ACCESS_TOKEN_LIFETIME_SECONDS
  ),
  'ci-handbook-kilo-review': ciBot('ci-handbook-kilo-review', UTS_ACCESS_TOKEN_LIFETIME_SECONDS),
  'ci-bouncer-review': ciBot('ci-bouncer-review', UTS_ACCESS_TOKEN_LIFETIME_SECONDS),
} as const;

export type GatewayCiBotWorkload = keyof typeof GATEWAY_CI_BOTS;
export type GatewayCiBot = (typeof GATEWAY_CI_BOTS)[GatewayCiBotWorkload];

/** The provisioning selectors of the per-job CI bots: their internal-bot slugs. */
export const GATEWAY_CI_BOT_SLUGS = Object.values(GATEWAY_CI_BOTS).map(bot => bot.slug);

export const GATEWAY_CI_BOT_ACCOUNT_IDS = Object.values(GATEWAY_CI_BOTS).map(bot => bot.accountId);

export function isGatewayCiBotWorkload(value: string): value is GatewayCiBotWorkload {
  return Object.hasOwn(GATEWAY_CI_BOTS, value);
}

export function gatewayCiBot(workload: string): GatewayCiBot | undefined {
  return isGatewayCiBotWorkload(workload) ? GATEWAY_CI_BOTS[workload] : undefined;
}

export function isGatewayCiBotAccountId(accountId: string): boolean {
  return GATEWAY_CI_BOT_ACCOUNT_IDS.some(id => id === accountId);
}

export function gatewayCiBotMaxLifetimeSeconds(workload: string): number {
  return gatewayCiBot(workload)?.lifetimeSeconds ?? 0;
}

/** The exact bot account of a CI workload, or undefined for any other workload. */
export function gatewayCiBotAccountId(workload: string): string | undefined {
  return gatewayCiBot(workload)?.accountId;
}
