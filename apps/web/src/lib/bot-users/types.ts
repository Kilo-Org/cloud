import {
  BOT_EMAIL_DOMAIN,
  CODE_REVIEWER_SUBJECT_PREFIX,
  GATEWAY_CI_BOTS,
  INTERNAL_BOT_SLUG_PATTERN,
  INTERNAL_BOT_USER_ID_PREFIX,
  internalBotUserEmail,
  internalBotUserId,
  productBotDisplayName,
  productBotUserEmail,
  productBotUserId,
  type GatewayCiBot,
  type ProductBotType,
} from '@kilocode/uts-contracts';

export type BotType = ProductBotType;

export function generateBotUserId(organizationId: string, botType: BotType): string {
  return productBotUserId(organizationId, botType);
}

export function generateBotUserEmail(organizationId: string, botType: BotType): string {
  return productBotUserEmail(organizationId, botType);
}

export function getBotDisplayName(botType: BotType): string {
  return productBotDisplayName(botType);
}

/** Internal bots are platform-owned workload users, not per-org product bots. */
export {
  BOT_EMAIL_DOMAIN,
  CODE_REVIEWER_SUBJECT_PREFIX,
  INTERNAL_BOT_SLUG_PATTERN,
  INTERNAL_BOT_USER_ID_PREFIX,
  internalBotUserEmail,
  internalBotUserId,
};

/** The per-job Gateway CI bots, in registry order, for admin provisioning. */
export const CI_BOTS = Object.entries(GATEWAY_CI_BOTS).map(([workload, bot]) => ({
  workload,
  ...bot,
}));

/**
 * The daily spend cap each CI bot starts with. The reserved publish-version bot starts at $0:
 * raising it is a deliberate operator action when that job is switched on.
 */
export const CI_BOT_DEFAULT_DAILY_LIMIT_USD: Record<GatewayCiBot['slug'], number> = {
  'ci-kilocode-docs-sync': 20,
  'ci-kilocode-v2-port-tracker': 20,
  'ci-kilocode-landing-review': 20,
  'ci-kilocode-publish-version': 0,
  'ci-kilo-bench-eval': 100,
  'ci-kilo-bench-deepswe': 100,
  'ci-kilo-bench-frontier': 100,
  'ci-kilo-bench-smoke': 20,
  'ci-handbook-weekly-digest': 20,
  'ci-handbook-kilo-review': 20,
};
