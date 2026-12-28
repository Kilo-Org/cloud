'use server';

import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import { readActiveAppShellSession } from '@/lib/app-shell/session';
import { isValidEmail } from '@/lib/email-validation';

const EMAIL_MAX_LENGTH = 320;

type UpdateBillingEmailResult = { ok: true; email: string } | { ok: false; error: string };

/**
 * Updates the signed-in account's Stripe billing email. The shell session
 * cookie is the only identity, so the action re-checks the active shell
 * session before writing and refuses accounts that have no billing profile.
 */
export async function updateBillingEmail(input: {
  email: string;
}): Promise<UpdateBillingEmailResult> {
  const active = await readActiveAppShellSession();
  if (!active) {
    return {
      ok: false,
      error: "This page's session has ended. Close this window and start again from the Kilo App.",
    };
  }

  const email = typeof input?.email === 'string' ? input.email.trim() : '';
  if (!email || email.length > EMAIL_MAX_LENGTH || !isValidEmail(email)) {
    return { ok: false, error: 'Enter a valid billing email address.' };
  }

  const customerId = active.user.stripe_customer_id;
  if (!customerId) {
    return {
      ok: false,
      error: 'This account has no billing profile yet, so the billing email cannot be updated.',
    };
  }

  try {
    const stripe = await getStripeClient();
    await stripe.customers.update(customerId, {
      email,
      metadata: {
        send_billing_email: 'true',
      },
    });
    return { ok: true, email };
  } catch {
    return { ok: false, error: 'Could not update billing email. Try again.' };
  }
}
