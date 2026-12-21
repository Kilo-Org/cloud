import type { Metadata } from 'next';
import { captureException } from '@sentry/nextjs';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import { requireAppShellUser } from '@/lib/app-shell/session';
import { BillingEmailForm } from '../components/billing-email-form';
import { ShellOutcome } from '../components/shell-outcome';

export const metadata: Metadata = {
  title: 'Billing email',
  robots: { index: false, follow: false },
};

// Local development stacks set SKIP_STRIPE_API so fixtures never call Stripe.
function isLocalStripeSkipped(): boolean {
  return process.env.NODE_ENV !== 'production' && process.env.SKIP_STRIPE_API === 'true';
}

function isMissingStripeCustomerError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const { type, code, message } = error as {
    type?: unknown;
    code?: unknown;
    message?: unknown;
  };
  if (code === 'resource_missing') {
    return true;
  }
  return (
    type === 'StripeInvalidRequestError' &&
    typeof message === 'string' &&
    message.toLowerCase().includes('no such customer')
  );
}

async function getBillingEmail(user: {
  id: string;
  google_user_email: string;
  stripe_customer_id: string | null;
}): Promise<string> {
  if (!user.stripe_customer_id || isLocalStripeSkipped()) {
    return user.google_user_email;
  }

  try {
    const stripe = await getStripeClient();
    const customer = await stripe.customers.retrieve(user.stripe_customer_id);
    if (!customer.deleted && customer.email) {
      return customer.email;
    }
  } catch (error) {
    if (!isMissingStripeCustomerError(error)) {
      captureException(error, {
        tags: { section: 'billing-email', step: 'read' },
        extra: { userId: user.id },
      });
    }
  }

  return user.google_user_email;
}

/** The account's billing email, read from the same source the app shell owns. */
export default async function AppShellBillingEmailPage() {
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

  const billingEmail = await getBillingEmail(user);

  return (
    <>
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">Billing email</h1>
        <p className="text-muted-foreground text-sm">
          Update the email address where you receive billing notifications.
        </p>
      </header>
      <BillingEmailForm currentEmail={billingEmail} />
    </>
  );
}
