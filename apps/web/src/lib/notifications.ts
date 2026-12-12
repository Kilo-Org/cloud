import { maintenance_windows, type User } from '@kilocode/db/schema';
import { and, asc, eq, gt, lte, sql } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { isMaintenanceWindowVisibleToPlans } from '@kilocode/web-shared/lib/maintenance/audience';
import { type BalanceForUser, getBalanceForUser } from '@kilocode/web-shared/lib/user/balance';
import { FIRST_TOPUP_BONUS_AMOUNT, APP_URL } from '@kilocode/web-shared/lib/constants';
import { getUserOrganizationsWithSeats } from '@kilocode/web-shared/lib/organizations/organizations';
import type { UserOrganizationWithSeats } from '@kilocode/web-shared/lib/organizations/organization-types';
import { summarizeUserPayments } from '@kilocode/web-shared/lib/creditTransactions';
import {
  hasOrganizationEverPaid,
  hasUserEverPaid,
} from '@kilocode/web-shared/lib/creditTransactions';

import { fromMicrodollars } from '@kilocode/app-shared/utils';
import { hadAutocompleteUsageInNovember2026 } from '@/lib/autocomplete-november-usage';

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
    generateMaintenanceWindowNotifications,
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
  title: 'Autocomplete is going away',
  message:
    "We're retiring autocomplete in Kilo because Mistral has deprecated Codestral and Inception is winding down its Mercury API. If you rely on autocomplete as you code, we're sorry for the disruption.",
  showIn: ['extension'],
  expiresAt: '2027-01-15T00:00:00Z',
};

async function generateAutocompleteRemovedNotification(
  user: User,
  _ctx: NotificationContext
): Promise<KiloNotification[]> {
  const { expiresAt } = AUTOCOMPLETE_REMOVED_NOTIFICATION;
  if (expiresAt && new Date(expiresAt) <= new Date()) return [];
  return (await hadAutocompleteUsageInNovember2026(user.user_numeric_id))
    ? [AUTOCOMPLETE_REMOVED_NOTIFICATION]
    : [];
}

async function generateMaintenanceWindowNotifications(
  _user: User,
  ctx: NotificationContext
): Promise<KiloNotification[]> {
  const nowIso = new Date().toISOString();
  const windows = await db
    .select({
      id: maintenance_windows.id,
      title: maintenance_windows.title,
      body: maintenance_windows.body,
      affected_services: maintenance_windows.affected_services,
      audience: maintenance_windows.audience,
      starts_at: maintenance_windows.starts_at,
      ends_at: maintenance_windows.ends_at,
    })
    .from(maintenance_windows)
    .where(
      and(
        eq(maintenance_windows.status, 'scheduled'),
        lte(
          maintenance_windows.starts_at,
          sql`${nowIso}::timestamptz + (${maintenance_windows.notice_lead_hours} * interval '1 hour')`
        ),
        gt(maintenance_windows.ends_at, nowIso)
      )
    )
    .orderBy(asc(maintenance_windows.starts_at));

  const plans = ctx.userOrganizations.map(org => org.plan);

  return windows
    .filter(window => isMaintenanceWindowVisibleToPlans(window.audience, plans))
    .map(window => {
      const upcoming = new Date(window.starts_at).getTime() > Date.now();
      return {
        id: `maintenance-${window.id}`,
        title: `${upcoming ? 'Scheduled maintenance' : 'Maintenance in progress'}: ${window.title}`,
        message: `Scheduled maintenance affecting ${window.affected_services.join(', ')} is ${upcoming ? 'planned' : 'in progress'} until ${new Date(window.ends_at).toUTCString()}.${window.body ? ` ${window.body}` : ''}`,
        showIn: ['extension', 'cli'] as ('extension' | 'cli')[],
        expiresAt: new Date(window.ends_at).toISOString(),
      };
    });
}
