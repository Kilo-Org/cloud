import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import { isSecretUnavailableError } from '@kilocode/web-shared/lib/server-secret';
import { InvoicesErrorState, InvoicesPageClient } from './InvoicesPageClient';
import { captureException } from '@sentry/nextjs';
import { getStripeInvoices } from '@/lib/stripe';
import type { UnifiedInvoice } from '@/types/billing';

// Local development stacks set SKIP_STRIPE_API so fixtures never call Stripe;
// there is no local invoice fixture for the personal invoices list, so render
// the guided empty state instead of surfacing a connection error.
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

async function getInvoicesForUser(user: {
  id: string;
  stripe_customer_id: string;
}): Promise<UnifiedInvoice[]> {
  if (!user.stripe_customer_id || isLocalStripeSkipped()) {
    return [];
  }

  try {
    return await getStripeInvoices(user.stripe_customer_id);
  } catch (error) {
    if (isMissingStripeCustomerError(error)) {
      return [];
    }
    throw error;
  }
}

function isRetryableInvoicesError(error: unknown): boolean {
  if (isSecretUnavailableError(error)) {
    return true;
  }
  if (error && typeof error === 'object' && 'type' in error) {
    const type = (error as { type?: unknown }).type;
    if (typeof type === 'string') {
      return (
        type === 'StripeAPIError' ||
        type === 'StripeConnectionError' ||
        type === 'StripeRateLimitError' ||
        type === 'StripeUnknownError' ||
        type === 'StripeIdempotencyError'
      );
    }
  }
  return false;
}

async function getBillingEmail(user: {
  id: string;
  google_user_email: string;
  stripe_customer_id: string;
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
        tags: { section: 'invoices', step: 'billing-email' },
        extra: { userId: user.id },
      });
    }
  }

  return user.google_user_email;
}

export default async function InvoicesPage() {
  const user = await getUserFromAuthOrRedirect('/users/sign_in');

  try {
    const [allInvoices, billingEmail] = await Promise.all([
      getInvoicesForUser(user),
      getBillingEmail(user),
    ]);

    return <InvoicesPageClient invoices={allInvoices} billingEmail={billingEmail} />;
  } catch (error) {
    captureException(error, {
      tags: { section: 'invoices' },
      extra: { userId: user.id },
    });
    return <InvoicesErrorState retryable={isRetryableInvoicesError(error)} />;
  }
}
