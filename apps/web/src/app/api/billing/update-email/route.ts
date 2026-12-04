import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import { captureException } from '@sentry/nextjs';

export async function POST(request: NextRequest) {
  const user = await getUserFromAuthOrRedirect('/users/sign_in');
  const body: unknown = await request.json().catch(() => undefined);
  const email =
    typeof body === 'object' && body !== null && 'email' in body && typeof body.email === 'string'
      ? body.email
      : undefined;

  if (!email) {
    return NextResponse.json({ error: 'Valid email is required' }, { status: 400 });
  }

  try {
    const stripeClient = await getStripeClient();
    await stripeClient.customers.update(user.stripe_customer_id, {
      email,
      metadata: {
        send_billing_email: 'true',
      },
    });
  } catch (error) {
    captureException(error, {
      tags: {
        action: 'update_billing_email',
        userId: user.id,
      },
    });

    return NextResponse.json(
      { success: false, error: 'Failed to update billing email' },
      { status: 500 }
    );
  }

  return NextResponse.json({ success: true, message: 'Billing email updated successfully' });
}
