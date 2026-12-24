import { isSecretUnavailableError, readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { headers } from 'next/headers';
import { NextResponse } from 'next/server';
import { readBoundedRequestBytes } from '@/lib/auth/bounded-json';
import { processStripePaymentEventHook } from '@/lib/stripe';
import { captureException } from '@sentry/nextjs';
import Stripe from 'stripe';

/** Matches the platform's own request ceiling, so no signed event is refused here first. */
const MAX_WEBHOOK_BODY_BYTES = 4 * 1024 * 1024;
const SIGNATURE_FAILURE_REPORT_INTERVAL_MS = 60_000;
const WEBHOOK_SECRET_RETRY_AFTER_SECONDS = '5';
const WEBHOOK_SECRET_MISSING_MESSAGE = 'STRIPE_WEBHOOK_SECRET is not set';

let lastSignatureFailureReportedAt = 0;

/**
 * A transient STS read failure is retryable, so Stripe must receive a 503 instead of
 * a configuration error. A truly missing or ungranted secret stays a 500.
 */
function isRetryableSecretUnavailable(error: unknown): boolean {
  if (!isSecretUnavailableError(error)) return false;
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
    if (current.name === 'SecretUnavailableError') {
      const secret = current as { retryable?: unknown; reason?: unknown };
      if (secret.retryable === false) return false;
      if (
        secret.reason === 'missing' ||
        secret.reason === 'not_granted' ||
        secret.reason === 'denied'
      ) {
        return false;
      }
      return true;
    }
    current = current.cause;
  }
  return false;
}

function missingWebhookSecretResponse(cause?: unknown): NextResponse<unknown> {
  const error = new Error(WEBHOOK_SECRET_MISSING_MESSAGE);
  console.error(error.message);
  captureException(cause ?? error);
  return new NextResponse('Missing STRIPE_WEBHOOK_SECRET', { status: 500 });
}

function reportSignatureFailure(error: Stripe.errors.StripeSignatureVerificationError): void {
  const now = Date.now();
  if (now - lastSignatureFailureReportedAt < SIGNATURE_FAILURE_REPORT_INTERVAL_MS) {
    return;
  }
  lastSignatureFailureReportedAt = now;
  captureException(error, { tags: { source: 'stripe_webhook_signature' } });
}

export async function POST(req: Request): Promise<NextResponse<unknown>> {
  const signature = (await headers()).get('stripe-signature');

  if (!signature) {
    return new NextResponse('Webhook Error', { status: 400 });
  }

  const read = await readBoundedRequestBytes(req, MAX_WEBHOOK_BODY_BYTES);
  if (!read.ok) {
    return read.reason === 'too_large'
      ? new NextResponse('Payload too large', { status: 413 })
      : new NextResponse('Webhook Error', { status: 400 });
  }
  const body = new TextDecoder().decode(read.bytes);

  let webhookSecret: string;
  try {
    webhookSecret = await readServerSecret('STRIPE_WEBHOOK_SECRET');
  } catch (error: unknown) {
    if (isRetryableSecretUnavailable(error)) {
      return NextResponse.json(
        { error: 'TEMPORARILY_UNAVAILABLE' },
        {
          status: 503,
          headers: {
            'Cache-Control': 'no-store',
            'Retry-After': WEBHOOK_SECRET_RETRY_AFTER_SECONDS,
          },
        }
      );
    }
    return missingWebhookSecretResponse(error);
  }
  if (!webhookSecret) {
    return missingWebhookSecretResponse();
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
