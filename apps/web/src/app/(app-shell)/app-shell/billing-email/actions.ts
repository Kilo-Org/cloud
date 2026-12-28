'use server';

import { captureException } from '@sentry/nextjs';
import type { User } from '@kilocode/db/schema';
import {
  getStripeClient,
  isMissingStripeCustomerError,
  isStripeApiSkipped,
} from '@kilocode/web-shared/lib/stripe-client';
import { readActiveAppShellSession } from '@/lib/app-shell/session';
import * as z from 'zod';

const billingEmailSchema = z.string().trim().min(1).email().max(254);
const updateBillingEmailInputSchema = z.object({ email: billingEmailSchema });

type BillingEmailLoadResult = { status: 'ok'; email: string } | { status: 'unauthenticated' };

type BillingEmailUpdateResult = { ok: true; email: string } | { ok: false; error: string };

async function readBillingEmail(user: User): Promise<string> {
  if (!user.stripe_customer_id || isStripeApiSkipped()) {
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
        tags: {
          action: 'load_billing_email',
          userId: user.id,
        },
      });
    }
  }

  return user.google_user_email;
}

export async function loadBillingEmail(): Promise<BillingEmailLoadResult> {
  const active = await readActiveAppShellSession();
  if (!active) {
    return { status: 'unauthenticated' };
  }
  return { status: 'ok', email: await readBillingEmail(active.user) };
}

export async function updateBillingEmail(input: {
  email: string;
}): Promise<BillingEmailUpdateResult> {
  const active = await readActiveAppShellSession();
  if (!active) {
    return {
      ok: false,
      error: "This page's session has ended. Close this window and start again from the Kilo App.",
    };
  }

  const parsed = updateBillingEmailInputSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: 'Enter a valid billing email address.' };
  }

  const { user } = active;
  if (!user.stripe_customer_id || isStripeApiSkipped()) {
    return {
      ok: false,
      error: 'Billing email updates are unavailable right now. Try again later.',
    };
  }

  try {
    const stripe = await getStripeClient();
    const customer = await stripe.customers.retrieve(user.stripe_customer_id);
    if (customer.deleted) {
      return { ok: false, error: 'Your billing account is no longer active.' };
    }
    await stripe.customers.update(user.stripe_customer_id, {
      email: parsed.data.email,
      metadata: {
        send_billing_email: 'true',
      },
    });
    return { ok: true, email: parsed.data.email };
  } catch (error) {
    if (isMissingStripeCustomerError(error)) {
      return { ok: false, error: 'We could not find your billing account. Try again later.' };
    }
    captureException(error, {
      tags: {
        action: 'update_billing_email',
        userId: user.id,
      },
    });
    return { ok: false, error: 'Could not update billing email. Try again.' };
  }
}
