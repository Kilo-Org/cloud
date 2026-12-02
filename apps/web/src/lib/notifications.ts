import { captureException } from '@sentry/nextjs';
import { and, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import { microdollar_usage, type User } from '@kilocode/db/schema';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { autocompleteUsedNovember2026RedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { type BalanceForUser, getBalanceForUser } from '@kilocode/web-shared/lib/user/balance';
import {
  FIRST_TOPUP_BONUS_AMOUNT,
  APP_URL,
  AUTOCOMPLETE_MODEL,
} from '@kilocode/web-shared/lib/constants';
import { getUserOrganizationsWithSeats } from '@kilocode/web-shared/lib/organizations/organizations';
import type { UserOrganizationWithSeats } from '@kilocode/web-shared/lib/organizations/organization-types';
import { summarizeUserPayments } from '@kilocode/web-shared/lib/creditTransactions';
import {
  hasOrganizationEverPaid,
  hasUserEverPaid,
} from '@kilocode/web-shared/lib/creditTransactions';

import { fromMicrodollars } from '@kilocode/app-shared/utils';

/** Pre-fetched data shared across notification generators to avoid duplicate DB queries. */
type NotificationContext = {
  userOrganizations: UserOrganizationWithSeats[];
  isInTeam: boolean;
  balance: BalanceForUser;
};

export type KiloNotification = {
  id: string;
  title: string;
  message: string;
  action?: {
    actionText: string;
    actionURL: string;
  };
  suggestModelId?: string;
  // When showIn is specified this can be used to target specific apps. When not specified all apps with notification support will show it:
  // CAUTION: use extension-native sparingly since it shows up as a native VSCode notification and is spammy
  showIn?: ('extension' | 'extension-native' | 'cli')[];
  // ISO 8601 timestamp after which this notification should no longer be shown
  expiresAt?: string;
  // When true, only show to the legacy ("Roo-based") Kilo Code extension, identified by
  // its axios User-Agent. Used to target end-of-life notices at legacy-extension users.
  showOnlyOnLegacyExtension?: boolean;
};

/**
 * Decide whether a legacy-targeted notification should be shown to a client.
 * Notifications flagged showOnlyOnLegacyExtension are shown only when the request
 * came from the legacy extension (detected via its axios User-Agent).
 */
export function passesLegacyExtensionGate(
  notification: Pick<KiloNotification, 'showOnlyOnLegacyExtension'>,
  isLegacyExtension: boolean
): boolean {
  if (!notification.showOnlyOnLegacyExtension) return true;
  return isLegacyExtension;
}

// Returned instead of a 401 so clients holding a revoked or expired credential
// tell the user to sign in again rather than silently showing nothing. Clients
// persist dismissed and read ids indefinitely, so the id rotates daily to keep
// the notice from being suppressed for good after one dismissal.
export function reauthenticateNotification(now = new Date()): KiloNotification {
  return {
    id: `reauthenticate-${now.toISOString().slice(0, 10)}`,
    title: 'Authentication failed',
    message: 'Please reauthenticate to Kilo.',
  };
}

export const normalUnconditionalNotifications: KiloNotification[] = [
  //If you need to check or personalize the notification, see examples at the bottom of this file
  //if you just want a simple straightforward global message, add it here.
  {
    id: 'kilo-cli-jan-5',
    title: 'Kilo CLI',
    message: 'Prefer the terminal? Install the Kilo CLI with npm install -g @kilocode/cli',
    action: {
      actionText: 'Learn more',
      actionURL: 'https://kilo.ai/docs/cli',
    },
    showIn: ['extension'],
  },
  {
    id: 'kilo-cloud-agents-jan-15',
    title: 'Kilo Cloud Agents',
    message: 'You can use Kilo in the browser - no local machine required. Try it here.',
    action: {
      actionText: 'Cloud Agents',
      actionURL: 'https://app.kilo.ai/cloud',
    },
    showIn: ['extension', 'cli'],
  },
];

export async function generateUserNotifications(
  user: User,
  { isLegacyExtension = false }: { isLegacyExtension?: boolean } = {}
): Promise<KiloNotification[]> {
  // Pre-fetch shared data once to avoid duplicate DB queries across generators.
  // This eliminates ~5 redundant queries per request (2× userHasOrganizations,
  // 3× getUserOrganizationsWithSeats, 2× getBalanceForUser → 1+1 queries).
  const [userOrganizations, balance] = await Promise.all([
    getUserOrganizationsWithSeats(user.id),
    getBalanceForUser(user),
  ]);
  const ctx: NotificationContext = {
    userOrganizations,
    // Replaces the old userHasOrganizations() LIMIT-1 existence check; acceptable
    // because getUserOrganizationsWithSeats is already needed by other generators.
    isInTeam: userOrganizations.length > 0,
    balance,
  };

  const conditionalNotifications: ((
    user: User,
    ctx: NotificationContext
  ) => Promise<KiloNotification[]>)[] = [
    generateTeamsTrialNotification,
    generateLowCreditNotification,
    generateAutoTopUpNotification,
    generateAutoTopUpOrgsNotification,
    generateKiloPassNotification,
    generateAutocompleteRemovedNotification,
  ];

  const resolvedConditionalNotifications = (
    await Promise.all(conditionalNotifications.map(f => f(user, ctx)))
  ).flat();

  const now = new Date();
  return [...resolvedConditionalNotifications, ...normalUnconditionalNotifications].filter(n => {
    if (n.expiresAt && new Date(n.expiresAt) <= now) return false;
    if (!passesLegacyExtensionGate(n, isLegacyExtension)) return false;
    return true;
  });
}

async function generateLowCreditNotification(
  user: User,
  ctx: NotificationContext
): Promise<KiloNotification[]> {
  // For now, let's not confuse users when they're on a team
  if (ctx.isInTeam) return [];

  const { balance } = ctx.balance;

  if (balance >= 2) return [];
  const payments = await summarizeUserPayments(user.id);

  const message =
    !payments.payments_count && FIRST_TOPUP_BONUS_AMOUNT > 0
      ? `Your credit balance is low. Top up now and get $${FIRST_TOPUP_BONUS_AMOUNT} extra on your first purchase! Add any amount of credits and we'll add $${FIRST_TOPUP_BONUS_AMOUNT} on top instantly.`
      : 'Your credit balance is low. Add credits to continue using the service without interruption.';

  return [
    {
      id: 'low-credit-warning',
      title: 'Low Credit Balance',
      message,
      action: {
        actionText:
          !payments.payments_count && FIRST_TOPUP_BONUS_AMOUNT > 0
            ? `Add Credits & Get $${FIRST_TOPUP_BONUS_AMOUNT} Free`
            : 'Add Credits',
        actionURL: `${APP_URL}/profile`,
      },
    },
  ];
}

async function generateAutoTopUpNotification(
  user: User,
  ctx: NotificationContext
): Promise<KiloNotification[]> {
  if (!(await hasUserEverPaid(user.id))) {
    return [];
  }

  for (const org of ctx.userOrganizations) {
    if (await hasOrganizationEverPaid(org.organizationId)) {
      return [];
    }
  }

  return [
    {
      id: 'auto-top-up-dec-19',
      title: 'New: Auto Top-Ups',
      message:
        "Set your top-up amount once—we'll automatically add credits when you drop below $5.",
      action: {
        actionText: 'Enable Auto Top-Ups',
        actionURL: 'https://app.kilo.ai/credits',
      },
      showIn: ['cli', 'extension'],
    },
  ];
}

async function generateAutoTopUpOrgsNotification(
  _user: User,
  ctx: NotificationContext
): Promise<KiloNotification[]> {
  const isOwnerOrAdmin = ctx.userOrganizations.some(org => org.role === 'owner');
  if (!isOwnerOrAdmin) return [];

  return [
    {
      id: 'auto-top-up-orgs-march-10',
      title: 'New: Auto Top-Ups For Organizations',
      message:
        "Set your top-up amount once—we'll automatically add credits to your organization's balance when it drops below the threshold you choose.",
      action: {
        actionText: 'Enable Auto Top-Ups',
        actionURL: 'https://app.kilo.ai/',
      },
      showIn: ['cli', 'extension'],
    },
  ];
}

async function generateTeamsTrialNotification(
  _user: User,
  ctx: NotificationContext
): Promise<KiloNotification[]> {
  // Only show teams notification if user is NOT already in a team
  if (ctx.isInTeam) return [];

  return [
    {
      id: 'teams-free-trial-oct-17',
      title: 'Try Kilo with Your Team — Free for 14 Days',
      message:
        'Get usage analytics, centralized billing, shared context, and other features you need to scale AI coding across your org.',
      action: {
        actionText: 'Get Started',
        actionURL: 'https://app.kilocode.ai/get-started/teams',
      },
      showIn: ['cli', 'extension'],
    },
  ];
}

async function generateKiloPassNotification(
  user: User,
  ctx: NotificationContext
): Promise<KiloNotification[]> {
  // Check if user belongs to an organization with balance > $5
  const hasHighBalanceOrg = ctx.userOrganizations.some(org => fromMicrodollars(org.balance) > 5);
  if (hasHighBalanceOrg) {
    return [];
  }

  return [
    {
      id: 'kilo-pass-announcement-jan-12',
      title: 'Introducing Kilo Pass',
      message: 'Subscribe to Kilo Pass and get up to 50% free bonus credits every month.',
      action: {
        actionText: 'Learn More',
        actionURL: 'https://blog.kilo.ai/p/introducing-kilo-pass',
      },
      showIn: ['cli', 'extension'],
    },
  ];
}

const AUTOCOMPLETE_REMOVED_NOTIFICATION: KiloNotification = {
  id: 'autocomplete-removed-dec-2026',
  title: 'Autocomplete Is Being Removed',
  message:
    'Autocomplete is being removed from Kilo because Mistral and Inception are ending support for the models it relies on.',
  showIn: ['extension'],
  expiresAt: '2027-01-15T00:00:00Z',
};

// The upstream model ids the FIM handler recorded in `microdollar_usage.model` for Codestral and
// Mercury Edit autocomplete. Chat models such as `mistralai/codestral-2508` or `inception/mercury-*`
// are deliberately excluded.
const AUTOCOMPLETE_USAGE_MODELS = [AUTOCOMPLETE_MODEL, 'mercury-edit-2'];
const AUTOCOMPLETE_USAGE_START = '2026-11-01T00:00:00Z';
const AUTOCOMPLETE_USAGE_END = '2026-12-01T00:00:00Z';
const AUTOCOMPLETE_USAGE_CACHE_TTL_SECONDS = 6 * 7 * 24 * 60 * 60;

async function readCachedAutocompleteUsage(userId: string): Promise<boolean | null> {
  try {
    const redis = await getRedisClient();
    const cached = await redis.get<string>(autocompleteUsedNovember2026RedisKey(userId));
    if (cached === 'true') return true;
    if (cached === 'false') return false;
    return null;
  } catch (error) {
    console.warn('Autocomplete notification cache read failed', { error });
    return null;
  }
}

async function writeCachedAutocompleteUsage(userId: string, used: boolean): Promise<void> {
  try {
    const redis = await getRedisClient();
    await redis.set(autocompleteUsedNovember2026RedisKey(userId), String(used), {
      ex: AUTOCOMPLETE_USAGE_CACHE_TTL_SECONDS,
    });
  } catch (error) {
    console.warn('Autocomplete notification cache write failed', { error });
  }
}

async function generateAutocompleteRemovedNotification(
  user: User,
  _ctx: NotificationContext
): Promise<KiloNotification[]> {
  const { expiresAt } = AUTOCOMPLETE_REMOVED_NOTIFICATION;
  if (expiresAt && new Date(expiresAt) <= new Date()) return [];

  let used = await readCachedAutocompleteUsage(user.id);
  if (used === null) {
    try {
      const rows = await readDb.transaction(async tx => {
        await tx.execute(sql`SET LOCAL statement_timeout = '5s'`);
        return tx
          .select({ id: microdollar_usage.id })
          .from(microdollar_usage)
          .where(
            and(
              eq(microdollar_usage.kilo_user_id, user.id),
              gte(microdollar_usage.created_at, AUTOCOMPLETE_USAGE_START),
              lt(microdollar_usage.created_at, AUTOCOMPLETE_USAGE_END),
              inArray(microdollar_usage.model, AUTOCOMPLETE_USAGE_MODELS),
              eq(microdollar_usage.has_error, false)
            )
          )
          .limit(1);
      });
      used = rows.length > 0;
    } catch (error) {
      captureException(error, { tags: { source: 'autocomplete_removed_notification' } });
      return [];
    }
    await writeCachedAutocompleteUsage(user.id, used);
  }

  return used ? [AUTOCOMPLETE_REMOVED_NOTIFICATION] : [];
}
