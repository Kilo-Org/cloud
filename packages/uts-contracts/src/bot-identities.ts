import { z } from 'zod';

/** The shared synthetic email domain for managed service accounts and internal bots. */
export const BOT_EMAIL_DOMAIN = 'kilocode.internal';

/** The Code Reviewer bot account id prefix. */
export const CODE_REVIEWER_SUBJECT_PREFIX = 'bot-code-review';

/**
 * The product bots an organization owns: every per-organization account id, email local part and
 * display name is derived from this one table.
 */
export const PRODUCT_BOT_PATTERNS = {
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

export type BotType = keyof typeof PRODUCT_BOT_PATTERNS;

export function generateBotUserId(organizationId: string, botType: BotType): string {
  return `${PRODUCT_BOT_PATTERNS[botType].idPrefix}-${organizationId}`;
}

export function generateBotUserEmail(organizationId: string, botType: BotType): string {
  return `${PRODUCT_BOT_PATTERNS[botType].emailSuffix}-${organizationId}@${BOT_EMAIL_DOMAIN}`;
}

export function getBotDisplayName(botType: BotType): string {
  return PRODUCT_BOT_PATTERNS[botType].displayName;
}

/** The per-organization Webhook bot's account id and email. */
export function webhookBotUserId(organizationId: string): string {
  return generateBotUserId(organizationId, 'webhook-bot');
}

export function webhookBotUserEmail(organizationId: string): string {
  return generateBotUserEmail(organizationId, 'webhook-bot');
}

/** The fixed payer organization of internal workload bots (the Kilo organization). */
export const INTERNAL_BOT_PAYER_ORGANIZATION_ID = '9d278969-5453-4ae3-a51f-a8d2274a7b56';

/** Internal bots are platform-owned workload users, not per-org product bots. */
export const INTERNAL_BOT_USER_ID_PREFIX = 'bot-internal-';
const INTERNAL_BOT_SLUG_SOURCE = '[a-z0-9][a-z0-9-]{0,40}';
export const INTERNAL_BOT_SLUG_PATTERN = new RegExp(`^${INTERNAL_BOT_SLUG_SOURCE}$`);
export const INTERNAL_BOT_USER_ID_PATTERN = new RegExp(
  `^${INTERNAL_BOT_USER_ID_PREFIX}${INTERNAL_BOT_SLUG_SOURCE}$`
);

export const InternalBotUserIdSchema = z.string().regex(INTERNAL_BOT_USER_ID_PATTERN);

export function internalBotUserId<Slug extends string>(slug: Slug): `bot-internal-${Slug}` {
  return `${INTERNAL_BOT_USER_ID_PREFIX}${slug}`;
}

export function internalBotUserEmail<Slug extends string>(
  slug: Slug
): `${Slug}-internal-bot@${typeof BOT_EMAIL_DOMAIN}` {
  return `${slug}-internal-bot@${BOT_EMAIL_DOMAIN}`;
}

/** Managed service accounts are organization-owned bot users with a lowercase UUID suffix. */
export const SERVICE_ACCOUNT_USER_ID_PREFIX = 'bot-sa-';
export const SERVICE_ACCOUNT_EMAIL_DOMAIN = BOT_EMAIL_DOMAIN;
const SERVICE_ACCOUNT_UUID_SOURCE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
export const SERVICE_ACCOUNT_USER_ID_PATTERN = new RegExp(
  `^${SERVICE_ACCOUNT_USER_ID_PREFIX}${SERVICE_ACCOUNT_UUID_SOURCE}$`
);

export const ServiceAccountUserIdSchema = z.string().regex(SERVICE_ACCOUNT_USER_ID_PATTERN);

export function serviceAccountUserId(serviceAccountId: string): string {
  return `${SERVICE_ACCOUNT_USER_ID_PREFIX}${serviceAccountId}`;
}

export function serviceAccountEmail(serviceAccountId: string): string {
  return `sa-${serviceAccountId}@${SERVICE_ACCOUNT_EMAIL_DOMAIN}`;
}

export function isServiceAccountUserId(userId: string): boolean {
  return SERVICE_ACCOUNT_USER_ID_PATTERN.test(userId);
}

/**
 * A bot account id, in either shape the product makes: an internal bot as the web app makes it,
 * `bot-internal-` and a slug of 1 to 41 lower-case letters, digits and hyphens that starts with a
 * letter or digit; or a per-organization webhook or CI bot with the organization's lower-case UUID.
 * A policy names the whole account string, never a prefix.
 */
const WEBHOOK_BOT_ID_PREFIX = PRODUCT_BOT_PATTERNS['webhook-bot'].idPrefix;
const CI_BOT_ID_PREFIX = 'bot-ci';
export const UTS_BOT_ACCOUNT_PATTERN = new RegExp(
  `^(?:${INTERNAL_BOT_USER_ID_PREFIX}${INTERNAL_BOT_SLUG_SOURCE}|${WEBHOOK_BOT_ID_PREFIX}-${SERVICE_ACCOUNT_UUID_SOURCE}|${CI_BOT_ID_PREFIX}-${SERVICE_ACCOUNT_UUID_SOURCE})$`
);

/** The reserved CI bot account id prefix used by bot-token policy validation. */
export const CI_BOT_USER_ID_PREFIX = `${CI_BOT_ID_PREFIX}-`;

/** The default benchmark bot identity: its slug, account and fixed payer organization. */
export const DEFAULT_BENCHMARK_BOT_SLUG = 'benchmark';
export const DEFAULT_BENCHMARK_USER_ID = internalBotUserId(DEFAULT_BENCHMARK_BOT_SLUG);
export const DEFAULT_BENCHMARK_ORG_ID = INTERNAL_BOT_PAYER_ORGANIZATION_ID;
