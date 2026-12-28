import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { referral_codes } from '@kilocode/db/schema';
import { ImpactReferralProduct } from '@kilocode/db/schema-types';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { requireAppShellUser } from '@/lib/app-shell/session';
import {
  getImpactAdvocateProgramKeyForProduct,
  getImpactAdvocateWidgetId,
  issueImpactAdvocateVerifiedAccessToken,
} from '@/lib/impact/advocate';
import {
  countryCodeFromHeaders,
  localeFromHeaders,
  queueImpactAdvocateSelfRegistration,
} from '@/lib/impact/referral';
import { KiloPassReferralWidget } from '../components/referral-widget';
import { ShellOutcome } from '../components/shell-outcome';

export const metadata: Metadata = {
  title: 'Share Kilo Pass',
  robots: { index: false, follow: false },
};

async function ensureInternalReferralCode(userId: string): Promise<void> {
  await db
    .insert(referral_codes)
    .values({ kilo_user_id: userId, code: crypto.randomUUID() })
    .onConflictDoNothing({ target: [referral_codes.kilo_user_id] });
}

function unavailableOutcome() {
  return (
    <ShellOutcome
      kind="failure"
      title="Referral sharing unavailable"
      description="Referral sharing is temporarily unavailable. Close this window and try again from the Kilo App."
    />
  );
}

/**
 * Kilo Pass referral sharing inside the shell. The full-web token endpoint
 * lives outside the shell cookie path, so the page authenticates the shell
 * session itself, mints the hosted widget's verified access token server-side,
 * and queues the idempotent self-registration with the request's locale and
 * country. The page exposes no navigation or purchase surface.
 */
export default async function AppShellKiloPassReferPage() {
  const user = await requireAppShellUser();
  if (!user) {
    return (
      <ShellOutcome
        kind="failure"
        title="Start again from the Kilo App"
        description="This page's session has ended. Close this window and start again from the Kilo App."
      />
    );
  }
  if (user.is_bot) {
    return unavailableOutcome();
  }

  const product = ImpactReferralProduct.KiloPass;
  const programKey = getImpactAdvocateProgramKeyForProduct(product);
  const widgetId = getImpactAdvocateWidgetId({ programKey });
  if (!widgetId) {
    return unavailableOutcome();
  }

  let token: string | null = null;
  try {
    const now = new Date();
    token = await issueImpactAdvocateVerifiedAccessToken(user, now, { programKey });
    if (token) {
      await ensureInternalReferralCode(user.id);
      const requestHeaders = await headers();
      await queueImpactAdvocateSelfRegistration({
        programKey,
        user,
        locale: localeFromHeaders(requestHeaders),
        countryCode: countryCodeFromHeaders(requestHeaders),
      });
    }
  } catch (error) {
    console.error('[app-shell-kilo-pass-refer] failed to prepare referral sharing', {
      userId: user.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return unavailableOutcome();
  }

  if (!token) {
    return unavailableOutcome();
  }

  return (
    <>
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">Share Kilo Pass</h1>
        <p className="text-muted-foreground text-sm">
          Invite friends to Kilo Pass and earn referral rewards when they subscribe.
        </p>
      </header>
      <KiloPassReferralWidget token={token} widgetId={widgetId} />
    </>
  );
}
