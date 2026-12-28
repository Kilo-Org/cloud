import type { Metadata } from 'next';
import { readActiveAppShellSession } from '@/lib/app-shell/session';
import { ShellOutcome } from '../components/shell-outcome';
import { loadBillingEmail } from './actions';
import { BillingEmailPanel } from './billing-email-panel';

export const metadata: Metadata = {
  title: 'Billing email',
  robots: { index: false, follow: false },
};

function sessionEndedOutcome() {
  return (
    <ShellOutcome
      kind="failure"
      title="Start again from the Kilo App"
      description="This page's session has ended. Close this window and start again from the Kilo App."
    />
  );
}

/**
 * Billing email management inside the shell. Authentication is the shell
 * session cookie only; the editor writes through a server action that updates
 * the caller's own Stripe customer. The page exposes no navigation or purchase
 * surface.
 */
export default async function AppShellBillingEmailPage() {
  const active = await readActiveAppShellSession();
  if (!active) {
    return sessionEndedOutcome();
  }

  const loaded = await loadBillingEmail();
  if (loaded.status === 'unauthenticated') {
    return sessionEndedOutcome();
  }

  return (
    <>
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">Billing email</h1>
        <p className="text-muted-foreground text-sm">
          Update the email address where you receive billing notifications and invoices.
        </p>
      </header>
      <BillingEmailPanel initialEmail={loaded.email} />
    </>
  );
}
