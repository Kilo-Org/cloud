import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { headers } from 'next/headers';
import { NextResponse } from 'next/server';
import { processStripePaymentEventHook } from '@/lib/stripe';
import { captureException } from '@sentry/nextjs';
import Stripe from 'stripe';

const SIGNATURE_FAILURE_REPORT_INTERVAL_MS = 60_000;

let lastSignatureFailureReportedAt = 0;

function reportSignatureFailure(error: Stripe.errors.StripeSignatureVerificationError): void {
  const now = Date.now();
  if (now - lastSignatureFailureReportedAt < SIGNATURE_FAILURE_REPORT_INTERVAL_MS) {
    return;
  }
  lastSignatureFailureReportedAt = now;
  captureException(error, { tags: { source: 'stripe_webhook_signature' } });
}

export async function POST(req: Request): Promise<NextResponse<unknown>> {
  const body = await req.text();
  const signature = (await headers()).get('stripe-signature');

  if (!signature) {
    return new NextResponse('Webhook Error', { status: 400 });
  }

  const webhookSecret = await readServerSecret(
    'STRIPE_WEBHOOK_SECRET',
    getEnvVariable('STRIPE_WEBHOOK_SECRET')
  ).catch(() => '');
  if (!webhookSecret) {
    const error = new Error('STRIPE_WEBHOOK_SECRET is not set');
    console.error(error.message);
    captureException(error);
    return new NextResponse('Missing STRIPE_WEBHOOK_SECRET', { status: 500 });
  }

  try {
    let event: Stripe.Event;
    try {
      // Signature verification needs only the webhook secret, not the API key, so the static
      // verifier keeps a rejected delivery from reading STRIPE_SECRET_KEY.
      event = Stripe.webhooks.constructEvent(body, signature, webhookSecret);
    } catch (err: unknown) {
      if (err instanceof Stripe.errors.StripeSignatureVerificationError) {
        reportSignatureFailure(err);
        return new NextResponse('Webhook Error', { status: 400 });
      }
      throw err;
    }
    await processStripePaymentEventHook(event);
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : 'Unknown error';
    captureException(err);
    return new NextResponse(`Webhook Error: ${errorMessage}`, { status: 400 });
  }

  return new NextResponse('OK', { status: 200 });
}
