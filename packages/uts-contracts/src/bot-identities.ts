import { z } from 'zod';

/** The shared synthetic email domain for managed service accounts and internal bots. */
export const BOT_EMAIL_DOMAIN = 'kilocode.internal';

/** The fixed payer organization of internal workload bots (the Kilo organization). */
export const INTERNAL_BOT_PAYER_ORGANIZATION_ID = '9d278969-5453-4ae3-a51f-a8d2274a7b56';

/** Internal bots are platform-owned workload users, not per-org product bots. */
export const INTERNAL_BOT_USER_ID_PREFIX = 'bot-internal-';
export const INTERNAL_BOT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,40}$/;
export const INTERNAL_BOT_USER_ID_PATTERN = new RegExp(
  `^${INTERNAL_BOT_USER_ID_PREFIX}[a-z0-9][a-z0-9-]{0,40}$`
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

const LOWERCASE_UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/** Managed service accounts are organization-owned bot users with a lowercase UUID suffix. */
export const SERVICE_ACCOUNT_USER_ID_PREFIX = 'bot-sa-';
export const SERVICE_ACCOUNT_EMAIL_DOMAIN = BOT_EMAIL_DOMAIN;
export const SERVICE_ACCOUNT_USER_ID_PATTERN = new RegExp(
  `^${SERVICE_ACCOUNT_USER_ID_PREFIX}${LOWERCASE_UUID_PATTERN}$`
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

/** Per-organization product bot types the web app provisions. */
export const PRODUCT_BOT_TYPES = [
  'code-review',
  'security-scan',
  'slack-bot',
  'discord-bot',
  'webhook-bot',
] as const;
export type ProductBotType = (typeof PRODUCT_BOT_TYPES)[number];

/** The Code Reviewer bot's subject/id prefix, shared with workflow grants. */
export const CODE_REVIEWER_SUBJECT_PREFIX = 'bot-code-review';

/** The per-organization webhook bot's account id prefix and email suffix. */
export const WEBHOOK_BOT_ID_PREFIX = 'bot-webhook';
export const WEBHOOK_BOT_EMAIL_SUFFIX = 'webhook-bot';
export const WEBHOOK_BOT_DISPLAY_NAME = 'Webhook Bot';

/** Reserved prefix of a per-organization CI bot account (`bot-ci-` + org UUID). */
export const CI_BOT_USER_ID_PREFIX = 'bot-ci-';

/** Every per-organization product bot's id prefix, email suffix and display name. */
export const PRODUCT_BOT_IDENTITIES = {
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
    idPrefix: WEBHOOK_BOT_ID_PREFIX,
    emailSuffix: WEBHOOK_BOT_EMAIL_SUFFIX,
    displayName: WEBHOOK_BOT_DISPLAY_NAME,
  },
} as const satisfies Record<
  ProductBotType,
  { readonly idPrefix: string; readonly emailSuffix: string; readonly displayName: string }
>;

export function productBotUserId(organizationId: string, botType: ProductBotType): string {
  return `${PRODUCT_BOT_IDENTITIES[botType].idPrefix}-${organizationId}`;
}

export function productBotUserEmail(organizationId: string, botType: ProductBotType): string {
  return `${PRODUCT_BOT_IDENTITIES[botType].emailSuffix}-${organizationId}@${BOT_EMAIL_DOMAIN}`;
}

export function productBotDisplayName(botType: ProductBotType): string {
  return PRODUCT_BOT_IDENTITIES[botType].displayName;
}

/** The per-organization webhook bot's account id, which is also its token subject. */
export function webhookBotUserId(organizationId: string): string {
  return productBotUserId(organizationId, 'webhook-bot');
}

export function webhookBotUserEmail(organizationId: string): string {
  return productBotUserEmail(organizationId, 'webhook-bot');
}

export const WEBHOOK_BOT_USER_ID_PATTERN = new RegExp(
  `^${WEBHOOK_BOT_ID_PREFIX}-${LOWERCASE_UUID_PATTERN}$`
);

/**
 * A bot account id, in either shape the product makes: an internal bot as the web app makes it,
 * `bot-internal-` and a slug of 1 to 41 lower-case letters, digits and hyphens that starts with a
 * letter or digit; or a per-organization webhook or CI bot with the organization's lower-case UUID.
 * A policy names the whole account string, never a prefix.
 */
export const UTS_BOT_ACCOUNT_PATTERN = new RegExp(
  `^(?:${INTERNAL_BOT_USER_ID_PREFIX}[a-z0-9][a-z0-9-]{0,40}|${WEBHOOK_BOT_ID_PREFIX}-${LOWERCASE_UUID_PATTERN}|${CI_BOT_USER_ID_PREFIX}${LOWERCASE_UUID_PATTERN})$`
);
