import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import { isSameOriginSubmission } from '@/lib/auth/same-origin';
import { requireAppShellUser } from '@/lib/app-shell/session';
import { emailSchema } from '@/lib/schemas/email';

function jsonResponse(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

/**
 * Updates the signed-in shell user's Stripe billing email. The route is
 * same-origin only, refuses Authorization headers, and requires the shell
 * cookie session, because the shell credential is the only identity that may
 * reach it.
 */
export async function POST(request: NextRequest) {
  if (!isSameOriginSubmission(request)) {
    return jsonResponse({ error: 'Cross-origin request is not allowed' }, 403);
  }

  if (request.headers.has('authorization')) {
    return jsonResponse({ error: 'Authorization header is not allowed' }, 403);
  }

  const user = await requireAppShellUser();
  if (!user) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }

  const body: unknown = await request.json().catch(() => undefined);
  const email =
    typeof body === 'object' && body !== null && 'email' in body && typeof body.email === 'string'
      ? body.email.trim()
      : undefined;

  if (!email || !emailSchema.safeParse({ email }).success) {
    return jsonResponse({ error: 'Valid email is required' }, 400);
  }

  if (!user.stripe_customer_id) {
    return jsonResponse({ error: 'Billing account not found' }, 400);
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

    return jsonResponse({ success: false, error: 'Failed to update billing email' }, 500);
  }

  return jsonResponse({ success: true, message: 'Billing email updated successfully' });
}
