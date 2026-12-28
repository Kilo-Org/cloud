import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import { readActiveAppShellSession } from '@/lib/app-shell/session';
import { ShellOutcome } from '../components/shell-outcome';
import { loadBillingEmail } from './actions';
import { BillingEmailPanel } from './billing-email-panel';

export const metadata: Metadata = {
  title: 'Billing email',
  robots: { index: false, follow: false },
};

function sessionOutcome() {
  return (
    <ShellOutcome
      kind="failure"
      title="Start again from the Kilo App"
      description="This page's session has ended. Close this window and start again from the Kilo App."
    />
  );
}

function sessionUnavailableOutcome(retryAfterSeconds: number | null) {
  return (
    <div role="status" className="flex flex-col items-center gap-4 text-center">
      <h1 className="text-2xl font-semibold">Kilo could not check this browser</h1>
      <p className="text-muted-foreground">
        {retryAfterSeconds === null
          ? 'Could not check your session. Try again in a moment.'
          : `Could not check your session. Try again in ${retryAfterSeconds} seconds.`}
      </p>
    </div>
  );
}

/**
 * Billing email management inside the shell. The read and update actions are
 * bound to the browser's live UTS session, so the page verifies the shell
 * session and browser session belong to the same account before loading the
 * Stripe billing email.
 */
export default async function AppShellBillingEmailPage() {
  const requestHeaders = await headers();
  const active = await readActiveAppShellSession();
  if (!active) {
    return sessionOutcome();
  }

  const auth = await getUserFromSessionForCredentialIssuance({ requestHeaders });
  if (auth.sessionCheckUnavailable) {
    return sessionUnavailableOutcome(auth.sessionCheckUnavailable.retryAfterSeconds);
  }
  if (!auth.user || auth.user.id !== active.user.id || auth.browserSessionFamily !== 'uts') {
    return sessionOutcome();
  }

  const loaded = await loadBillingEmail();
  if (loaded.status === 'unavailable') {
    return sessionUnavailableOutcome(loaded.retryAfterSeconds);
  }
  if (loaded.status !== 'ready') {
    return sessionOutcome();
  }

  return (
    <>
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">Billing email</h1>
        <p className="text-muted-foreground text-sm">
          View or change the email address for billing notifications and invoices.
        </p>
      </header>
      <BillingEmailPanel initialEmail={loaded.email} canEdit={loaded.canEdit} />
    </>
  );
}
