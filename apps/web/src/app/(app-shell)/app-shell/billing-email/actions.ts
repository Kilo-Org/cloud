'use server';

import { headers } from 'next/headers';
import { captureException } from '@sentry/nextjs';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import {
  getStripeClient,
  isMissingStripeCustomerError,
  isStripeApiSkipped,
} from '@kilocode/web-shared/lib/stripe-client';
import { readActiveAppShellSession } from '@/lib/app-shell/session';
import * as z from 'zod';

const UpdateBillingEmailInput = z.object({
  email: z.string().trim().min(1).email().max(320),
});

type BillingEmailUser = {
  id: string;
  google_user_email: string;
  stripe_customer_id: string;
};

type BillingSessionCheck =
  | { status: 'ok'; user: BillingEmailUser }
  | { status: 'signed-out' }
  | { status: 'unavailable'; retryAfterSeconds: number | null };

async function checkBillingSession(): Promise<BillingSessionCheck> {
  const requestHeaders = await headers();
  if (requestHeaders.has('authorization')) {
    return { status: 'signed-out' };
  }

  const active = await readActiveAppShellSession();
  if (!active) {
    return { status: 'signed-out' };
  }

  const auth = await getUserFromSessionForCredentialIssuance({ requestHeaders });
  if (auth.sessionCheckUnavailable) {
    return {
      status: 'unavailable',
      retryAfterSeconds: auth.sessionCheckUnavailable.retryAfterSeconds,
    };
  }
  if (!auth.user || auth.user.id !== active.user.id || auth.browserSessionFamily !== 'uts') {
    return { status: 'signed-out' };
  }

  return { status: 'ok', user: auth.user };
}

async function readStripeBillingEmail(
  user: BillingEmailUser
): Promise<{ email: string; canEdit: boolean }> {
  const canEdit = Boolean(user.stripe_customer_id) && !isStripeApiSkipped();
  if (!canEdit) {
    return { email: user.google_user_email, canEdit: false };
  }

  try {
    const stripe = await getStripeClient();
    const customer = await stripe.customers.retrieve(user.stripe_customer_id);
    if (!customer.deleted && customer.email) {
      return { email: customer.email, canEdit: true };
    }
  } catch (error) {
    if (!isMissingStripeCustomerError(error)) {
      captureException(error, {
        tags: { section: 'billing-email', step: 'read' },
        extra: { userId: user.id },
      });
    }
  }

  return { email: user.google_user_email, canEdit: true };
}

export async function loadBillingEmail() {
  const session = await checkBillingSession();
  if (session.status !== 'ok') {
    return session;
  }

  const billingEmail = await readStripeBillingEmail(session.user);
  return { status: 'ready' as const, ...billingEmail };
}

export async function updateBillingEmail(input: { email: string }) {
  const parsed = UpdateBillingEmailInput.safeParse(input);
  if (!parsed.success) {
    return { ok: false as const, error: 'Enter a valid billing email address.' };
  }

  const session = await checkBillingSession();
  if (session.status === 'unavailable') {
    return {
      ok: false as const,
      error:
        session.retryAfterSeconds === null
          ? 'Could not check your session. Try again in a moment.'
          : `Could not check your session. Try again in ${session.retryAfterSeconds} seconds.`,
    };
  }
  if (session.status !== 'ok') {
    return {
      ok: false as const,
      error: "This page's session has ended. Close this window and start again from the Kilo App.",
    };
  }

  if (!session.user.stripe_customer_id) {
    return { ok: false as const, error: 'This account has no billing profile to update.' };
  }

  const email = parsed.data.email;
  try {
    const stripe = await getStripeClient();
    await stripe.customers.update(session.user.stripe_customer_id, {
      email,
      metadata: {
        send_billing_email: 'true',
      },
    });
    return { ok: true as const, email };
  } catch (error) {
    captureException(error, {
      tags: { section: 'billing-email', step: 'update' },
      extra: { userId: session.user.id },
    });
    return { ok: false as const, error: 'Could not update billing email. Try again.' };
  }
}
