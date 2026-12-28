import type { Metadata } from 'next';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import { readActiveAppShellSession } from '@/lib/app-shell/session';
import { ShellOutcome } from '../components/shell-outcome';
import { BillingEmailPanel } from './billing-email-panel';

export const metadata: Metadata = {
  title: 'Billing email',
  robots: { index: false, follow: false },
};

async function loadBillingEmail(user: {
  id: string;
  google_user_email: string;
  stripe_customer_id: string;
}): Promise<string> {
  if (!user.stripe_customer_id) {
    return user.google_user_email;
  }

  try {
    const stripe = await getStripeClient();
    const customer = await stripe.customers.retrieve(user.stripe_customer_id);
    if (!customer.deleted && customer.email) {
      return customer.email;
    }
  } catch {
    // A failed or missing Stripe customer falls back to the account email.
  }

  return user.google_user_email;
}

/**
 * The account's billing email on its own shell page. The shell session cookie
 * is the only identity; a missing billing profile falls back to the account
 * email without creating a Stripe customer.
 */
export default async function AppShellBillingEmailPage() {
  const active = await readActiveAppShellSession();
  if (!active) {
    return (
      <ShellOutcome
        kind="failure"
        title="Start again from the Kilo App"
        description="This page's session has ended. Close this window and start again from the Kilo App."
      />
    );
  }

  const billingEmail = await loadBillingEmail(active.user);

  return (
    <>
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">Billing email</h1>
        <p className="text-muted-foreground text-sm">
          Manage the email address where billing notifications and invoices are sent.
        </p>
      </header>
      <BillingEmailPanel initialEmail={billingEmail} />
    </>
  );
}
