import { KILO_ORGANIZATION_ID } from '@kilocode/app-shared/organizations';
import { z } from 'zod';

/** The shared synthetic email domain for managed service accounts and internal bots. */
export const BOT_EMAIL_DOMAIN = 'kilocode.internal';

/** The fixed payer organization of internal workload bots (the Kilo organization). */
export const INTERNAL_BOT_PAYER_ORGANIZATION_ID = KILO_ORGANIZATION_ID;

/** The Watch workload bot slug, bound by its issuer and receivers. */
export const BOUNCER_WATCH_SLUG = 'bouncer-watch';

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

/**
 * The per-organization product bots the web app provisions: each gets a prefixed id, a synthetic
 * email and a display name derived from this one registry. Existing stored identities depend on
 * every prefix and suffix staying exact.
 */
export const PRODUCT_BOT_TYPES = [
  'code-review',
  'security-scan',
  'slack-bot',
  'discord-bot',
  'webhook-bot',
] as const;
export type ProductBotType = (typeof PRODUCT_BOT_TYPES)[number];

export const PRODUCT_BOTS = {
  'code-review': {
    idPrefix: 'bot-code-review',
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
} as const satisfies Record<
  ProductBotType,
  { idPrefix: string; emailSuffix: string; displayName: string }
>;

/** The Code Reviewer product bot id prefix, also used as its workflow subject prefix. */
export const CODE_REVIEWER_SUBJECT_PREFIX = PRODUCT_BOTS['code-review'].idPrefix;

/** The webhook product bot identity. */
export const WEBHOOK_BOT_TYPE = 'webhook-bot' as const satisfies ProductBotType;
export const WEBHOOK_BOT_ID_PREFIX = PRODUCT_BOTS[WEBHOOK_BOT_TYPE].idPrefix;
export const WEBHOOK_BOT_EMAIL_SUFFIX = PRODUCT_BOTS[WEBHOOK_BOT_TYPE].emailSuffix;
export const WEBHOOK_BOT_DISPLAY_NAME = PRODUCT_BOTS[WEBHOOK_BOT_TYPE].displayName;

/** The per-organization CI bot account prefix (not the internal-bot Gateway CI slugs). */
export const CI_BOT_ID_PREFIX = 'bot-ci';

export function productBotUserId(organizationId: string, botType: ProductBotType): string {
  return `${PRODUCT_BOTS[botType].idPrefix}-${organizationId}`;
}

export function productBotUserEmail(organizationId: string, botType: ProductBotType): string {
  return `${PRODUCT_BOTS[botType].emailSuffix}-${organizationId}@${BOT_EMAIL_DOMAIN}`;
}

export function productBotDisplayName(botType: ProductBotType): string {
  return PRODUCT_BOTS[botType].displayName;
}

/** The Webhook bot account an organization's inbound triggers act as. */
export function webhookBotUserId<Org extends string>(
  organizationId: Org
): `${typeof WEBHOOK_BOT_ID_PREFIX}-${Org}` {
  return `${WEBHOOK_BOT_ID_PREFIX}-${organizationId}`;
}

/** Managed service accounts are organization-owned bot users with a lowercase UUID suffix. */
export const SERVICE_ACCOUNT_USER_ID_PREFIX = 'bot-sa-';
export const SERVICE_ACCOUNT_EMAIL_DOMAIN = BOT_EMAIL_DOMAIN;
const SERVICE_ACCOUNT_UUID_SOURCE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
export const SERVICE_ACCOUNT_USER_ID_PATTERN = new RegExp(
  `^${SERVICE_ACCOUNT_USER_ID_PREFIX}${SERVICE_ACCOUNT_UUID_SOURCE}$`
);

export const ServiceAccountUserIdSchema = z.string().regex(SERVICE_ACCOUNT_USER_ID_PATTERN);

/**
 * A stored or returned bot user id, including legacy non-service-account bot users such as
 * `bot-user-1`. Write contracts for service accounts stay strict; read and persistence
 * boundaries must not reject ids already stored before the canonical `bot-sa-<uuid>` shape.
 */
export const StoredServiceAccountUserIdSchema = z.string().min(1).max(128);

export function serviceAccountUserId(serviceAccountId: string): string {
  return `${SERVICE_ACCOUNT_USER_ID_PREFIX}${serviceAccountId}`;
}

export function serviceAccountEmail(serviceAccountId: string): string {
  return `sa-${serviceAccountId}@${SERVICE_ACCOUNT_EMAIL_DOMAIN}`;
}

export function isServiceAccountUserId(userId: string): boolean {
  return SERVICE_ACCOUNT_USER_ID_PATTERN.test(userId);
}

const ORGANIZATION_BOT_ID_PREFIXES = [WEBHOOK_BOT_ID_PREFIX, CI_BOT_ID_PREFIX] as const;
const ORGANIZATION_BOT_ID_PREFIX_SOURCE = `bot-(?:${ORGANIZATION_BOT_ID_PREFIXES.map(prefix =>
  prefix.slice('bot-'.length)
).join('|')})`;

/**
 * A bot account id, in either shape the product makes: an internal bot as the web app makes it,
 * `bot-internal-` and a slug of 1 to 41 lower-case letters, digits and hyphens that starts with a
 * letter or digit; or a per-organization webhook or CI bot with the organization's lower-case UUID.
 * A policy names the whole account string, never a prefix.
 */
export const UTS_BOT_ACCOUNT_PATTERN = new RegExp(
  `^(?:${INTERNAL_BOT_USER_ID_PREFIX}${INTERNAL_BOT_SLUG_SOURCE}|${ORGANIZATION_BOT_ID_PREFIX_SOURCE}-${SERVICE_ACCOUNT_UUID_SOURCE})$`
);

/** The default benchmark bot identity: its slug, account and fixed payer organization. */
export const DEFAULT_BENCHMARK_BOT_SLUG = 'benchmark';
export const DEFAULT_BENCHMARK_USER_ID = internalBotUserId(DEFAULT_BENCHMARK_BOT_SLUG);
export const DEFAULT_BENCHMARK_ORG_ID = INTERNAL_BOT_PAYER_ORGANIZATION_ID;
