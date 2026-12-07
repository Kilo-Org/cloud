import {
  CODE_REVIEWER_SUBJECT_PREFIX,
  GATEWAY_CI_BOTS,
  type GatewayCiBot,
} from '@kilocode/uts-contracts';

export type BotType = 'code-review' | 'security-scan' | 'slack-bot' | 'discord-bot' | 'webhook-bot';

/**
 * Bot user naming patterns
 */
const BOT_USER_PATTERNS = {
  'code-review': {
    idPrefix: CODE_REVIEWER_SUBJECT_PREFIX,
    emailSuffix: 'code-review-bot',
    displayName: 'Code Review Bot',
  },
  'security-scan': {
    idPrefix: 'bot-security-scan',
    emailSuffix: 'security-scan-bot',
    displayName: 'Security Scan Bot',
  },
  'slack-bot': {
    idPrefix: 'bot-slack',
    emailSuffix: 'slack-bot',
    displayName: 'Slack Bot',
  },
  'discord-bot': {
    idPrefix: 'bot-discord',
    emailSuffix: 'discord-bot',
    displayName: 'Discord Bot',
  },
  'webhook-bot': {
    idPrefix: 'bot-webhook',
    emailSuffix: 'webhook-bot',
    displayName: 'Webhook Bot',
  },
} as const;

export function generateBotUserId(organizationId: string, botType: BotType): string {
  const pattern = BOT_USER_PATTERNS[botType];
  return `${pattern.idPrefix}-${organizationId}`;
}

export function generateBotUserEmail(organizationId: string, botType: BotType): string {
  const pattern = BOT_USER_PATTERNS[botType];
  return `${pattern.emailSuffix}-${organizationId}@kilocode.internal`;
}

export function getBotDisplayName(botType: BotType): string {
  return BOT_USER_PATTERNS[botType].displayName;
}

/** Internal bots are platform-owned workload users, not per-org product bots. */
export const INTERNAL_BOT_USER_ID_PREFIX = 'bot-internal-';
const INTERNAL_BOT_EMAIL_DOMAIN = 'kilocode.internal';
export const INTERNAL_BOT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,40}$/;

export function internalBotUserId(slug: string): string {
  return `${INTERNAL_BOT_USER_ID_PREFIX}${slug}`;
}

export function internalBotUserEmail(slug: string): string {
  return `${slug}-internal-bot@${INTERNAL_BOT_EMAIL_DOMAIN}`;
}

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
