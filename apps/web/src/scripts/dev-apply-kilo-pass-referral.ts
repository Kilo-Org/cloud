import '../lib/load-env';

import process from 'node:process';
import { desc, eq } from 'drizzle-orm';
import { forceImmediateExpirationRecomputation } from '@kilocode/web-shared/lib/balanceCache';
import { closeAllDrizzleConnections, db } from '@kilocode/web-shared/lib/drizzle';
import { KILO_PASS_TIER_CONFIG } from '@kilocode/web-shared/lib/kilo-pass/constants';
import { dayjs } from '@kilocode/web-shared/lib/kilo-pass/dayjs';
import { KiloPassCadence, KiloPassIssuanceSource } from '@kilocode/web-shared/lib/kilo-pass/enums';
import {
  applyPendingKiloPassReferralBonusForIssuance,
  createOrGetIssuanceHeader,
  issueBaseCreditsForIssuance,
} from '@kilocode/web-shared/lib/kilo-pass/issuance';
import { computeIssueMonth } from '@kilocode/web-shared/lib/kilo-pass/issue-month';
import { getKiloPassStateForUser } from '@kilocode/web-shared/lib/kilo-pass/state';
import { kilo_pass_issuances, kilocode_users } from '@kilocode/db/schema';

type ScriptOptions = {
  email: string;
  issueMonth?: string;
  invoiceId: string;
  includeBaseCredits: boolean;
};

function printUsage(): void {
  console.log(`Usage:
  pnpm --filter web script src/scripts/dev-apply-kilo-pass-referral.ts <email> [--issue-month YYYY-MM-01] [--invoice-id in_local_...] [--include-base]

Examples:
  pnpm --filter web script src/scripts/dev-apply-kilo-pass-referral.ts kilopass-referee1@example.com
  pnpm --filter web script src/scripts/dev-apply-kilo-pass-referral.ts kilopass-referrer@example.com --include-base
`);
}

function parseArgs(argv: string[]): ScriptOptions {
  const email = argv.find(arg => !arg.startsWith('--'));
  if (!email) {
    printUsage();
    throw new Error('Missing email argument');
  }

  const getFlagValue = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    if (index === -1) return undefined;
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) {
      throw new Error(`${flag} requires a value`);
    }
    return value;
  };

  return {
    email,
    issueMonth: getFlagValue('--issue-month'),
    invoiceId: getFlagValue('--invoice-id') ?? `in_local_referral_bonus_${Date.now()}`,
    includeBaseCredits: argv.includes('--include-base'),
  };
}

function assertIssueMonth(issueMonth: string): void {
  if (!/^\d{4}-\d{2}-01$/.test(issueMonth)) {
    throw new Error(`Invalid --issue-month ${issueMonth}; expected YYYY-MM-01`);
  }
}

async function main(): Promise<void> {
  try {
    const options = parseArgs(process.argv.slice(2));
    const user = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.google_user_email, options.email),
    });

    if (!user) {
      throw new Error(`User not found: ${options.email}`);
    }

    const subscription = await getKiloPassStateForUser(db, user.id);
    if (!subscription) {
      throw new Error(`No Kilo Pass subscription for ${options.email}`);
    }
    if (subscription.cadence !== KiloPassCadence.Monthly) {
      throw new Error(`Referral bonus application is monthly-only; got ${subscription.cadence}`);
    }
    if (subscription.status !== 'active') {
      throw new Error(`Kilo Pass subscription must be active; got ${subscription.status}`);
    }

    const getDefaultNextIssueMonth = async (): Promise<string> => {
      const latestIssuance = await db.query.kilo_pass_issuances.findFirst({
        where: eq(kilo_pass_issuances.kilo_pass_subscription_id, subscription.subscriptionId),
        orderBy: desc(kilo_pass_issuances.issue_month),
      });

      const baseMonth = latestIssuance?.issue_month
        ? dayjs(`${latestIssuance.issue_month}T00:00:00.000Z`).utc()
        : dayjs(subscription.startedAt ?? new Date().toISOString()).utc();

      return computeIssueMonth(baseMonth.add(1, 'month'));
    };

    const issueMonth = options.issueMonth ?? (await getDefaultNextIssueMonth());
    assertIssueMonth(issueMonth);

    const result = await db.transaction(async tx => {
      const createdIssuance = await createOrGetIssuanceHeader(tx, {
        subscriptionId: subscription.subscriptionId,
        issueMonth,
        source: KiloPassIssuanceSource.StripeInvoice,
        stripeInvoiceId: options.invoiceId,
      });

      const baseCreditsResult = options.includeBaseCredits
        ? await issueBaseCreditsForIssuance(tx, {
            issuanceId: createdIssuance.issuanceId,
            subscriptionId: subscription.subscriptionId,
            kiloUserId: user.id,
            amountUsd: KILO_PASS_TIER_CONFIG[subscription.tier].monthlyPriceUsd,
            stripeInvoiceId: options.invoiceId,
            description: `Local Kilo Pass base credits (${subscription.tier}, ${subscription.cadence})`,
          })
        : null;

      const referralBonusResult = await applyPendingKiloPassReferralBonusForIssuance(tx, {
        issuanceId: createdIssuance.issuanceId,
        subscriptionId: subscription.subscriptionId,
        kiloUserId: user.id,
        stripeInvoiceId: options.invoiceId,
      });

      return {
        issuance: createdIssuance,
        baseCreditsResult,
        referralBonusResult,
      };
    });

    await forceImmediateExpirationRecomputation(user.id);

    console.log(
      JSON.stringify(
        {
          email: options.email,
          userId: user.id,
          subscriptionId: subscription.subscriptionId,
          issueMonth,
          invoiceId: options.invoiceId,
          includeBaseCredits: options.includeBaseCredits,
          result,
        },
        null,
        2
      )
    );
  } finally {
    await closeAllDrizzleConnections();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
