import Stripe from 'stripe';
import { headers } from 'next/headers';
import { captureException } from '@sentry/nextjs';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { processStripePaymentEventHook } from '@/lib/stripe';
import { POST } from './route';

jest.mock('next/headers', () => ({ headers: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/stripe', () => ({ processStripePaymentEventHook: jest.fn() }));

const secret = 'whsec_local_fixture';
const body = JSON.stringify({
  id: 'evt_local_fixture',
  object: 'event',
  type: 'checkout.session.completed',
  data: { object: { id: 'cs_local_fixture' } },
});

function signatureError(): Stripe.errors.StripeSignatureVerificationError {
  try {
    Stripe.webhooks.constructEvent(body, 'fixture', secret);
  } catch (error) {
    if (error instanceof Stripe.errors.StripeSignatureVerificationError) {
      return error;
    }
    throw error;
  }
  throw new Error('Expected SDK verification error');
}

async function deliver(
  payload = body,
  signature: string | null = Stripe.webhooks.generateTestHeaderString({ payload, secret })
) {
  jest
    .mocked(headers)
    .mockResolvedValue(new Headers(signature === null ? {} : { 'stripe-signature': signature }));
  return POST(
    new Request('http://localhost/api/stripe/webhook', { method: 'POST', body: payload })
  );
}

describe('Stripe webhook responses', () => {
  let now = Date.UTC(2026, 0, 1);

  beforeEach(() => {
    jest.clearAllMocks();
    now += 60_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    jest.mocked(processStripePaymentEventHook).mockResolvedValue(undefined);
    jest.replaceProperty(process, 'env', { ...process.env, STRIPE_WEBHOOK_SECRET: secret });
  });

  afterEach(() => {
    globalThis.__kilocodeServerSecretRead = undefined;
    jest.restoreAllMocks();
  });

  test('refuses an oversized body with 413 and never processes it, however it is signed', async () => {
    const oversized = JSON.stringify({ pad: 'x'.repeat(4 * 1024 * 1024) });

    const response = await deliver(oversized);

    expect(response.status).toBe(413);
    expect(processStripePaymentEventHook).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  test('refuses a request without a signature header', async () => {
    const response = await deliver(body, null);
    expect(response.status).toBe(400);
    expect(await response.text()).toBe('Webhook Error');
    expect(processStripePaymentEventHook).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  test.each([
    () => 'fixture',
    () =>
      Stripe.webhooks.generateTestHeaderString({ payload: body, secret: 'whsec_other_fixture' }),
    () =>
      Stripe.webhooks.generateTestHeaderString({
        payload: body,
        secret,
        timestamp: Math.floor(Date.now() / 1000) - 3600,
      }),
  ])('refuses and reports a failed signature verification %#', async buildSignature => {
    const response = await deliver(body, buildSignature());
    expect(response.status).toBe(400);
    expect(await response.text()).toBe('Webhook Error');
    expect(processStripePaymentEventHook).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledTimes(1);

    const [reported, options] = jest.mocked(captureException).mock.calls[0];
    expect(reported).toBeInstanceOf(Stripe.errors.StripeSignatureVerificationError);
    expect(options).toEqual({ tags: { source: 'stripe_webhook_signature' } });
  });

  test('limits verification reports across failure causes', async () => {
    await deliver(body, 'fixture');
    await deliver(
      body,
      Stripe.webhooks.generateTestHeaderString({ payload: body, secret: 'whsec_other_fixture' })
    );

    expect(captureException).toHaveBeenCalledTimes(1);

    now += 60_000;
    await deliver(
      body,
      Stripe.webhooks.generateTestHeaderString({
        payload: body,
        secret,
        timestamp: Math.floor(Date.now() / 1000) - 3600,
      })
    );

    expect(captureException).toHaveBeenCalledTimes(2);
  });

  test('refuses delivery when the signing secret is not configured', async () => {
    delete process.env.STRIPE_WEBHOOK_SECRET;
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

    const response = await deliver();

    expect(response.status).toBe(500);
    expect(await response.text()).toBe('Missing STRIPE_WEBHOOK_SECRET');
    expect(processStripePaymentEventHook).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(new Error('STRIPE_WEBHOOK_SECRET is not set'));
    expect(consoleError).toHaveBeenCalledWith('STRIPE_WEBHOOK_SECRET is not set');
  });

  test('answers 503 when the enrolled signing-secret read is transiently unavailable', async () => {
    const failure = Object.assign(new Error('STS did not return a usable bundle'), {
      name: 'SecretUnavailableError',
      reason: 'unavailable',
      retryable: true,
    });
    installServerSecretRead(
      Object.assign(
        async () => {
          throw failure;
        },
        { fromSts: (name: string) => name === 'STRIPE_WEBHOOK_SECRET' }
      )
    );
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

    const response = await deliver();

    // The environment fixture still holds a secret; a failed enrolled read
    // must refuse delivery rather than verify against it.
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'TEMPORARILY_UNAVAILABLE' });
    expect(response.headers.get('Retry-After')).toBe('5');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(processStripePaymentEventHook).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  test('refuses delivery when the enrolled signing-secret read reports it missing', async () => {
    const failure = Object.assign(
      new Error('Secret "STRIPE_WEBHOOK_SECRET" is missing from the bundle'),
      { name: 'SecretUnavailableError', reason: 'missing', retryable: false }
    );
    installServerSecretRead(
      Object.assign(
        async () => {
          throw failure;
        },
        { fromSts: (name: string) => name === 'STRIPE_WEBHOOK_SECRET' }
      )
    );
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

    const response = await deliver();

    expect(response.status).toBe(500);
    expect(await response.text()).toBe('Missing STRIPE_WEBHOOK_SECRET');
    expect(processStripePaymentEventHook).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith('STRIPE_WEBHOOK_SECRET is not set');
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(failure);
  });

  test('acknowledges event delivery', async () => {
    const response = await deliver();
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('OK');
    expect(processStripePaymentEventHook).toHaveBeenCalledWith(JSON.parse(body));
    expect(captureException).not.toHaveBeenCalled();
  });

  test.each([new Error('local processing failure'), signatureError()])(
    'retains processing diagnostics %#',
    async error => {
      jest.mocked(processStripePaymentEventHook).mockRejectedValueOnce(error);
      const response = await deliver();
      expect(response.status).toBe(400);
      expect(await response.text()).toBe(`Webhook Error: ${error.message}`);
      expect(captureException).toHaveBeenCalledTimes(1);
      expect(captureException).toHaveBeenCalledWith(error);
    }
  );

  test('retains unexpected diagnostics', async () => {
    const error = new Error('local verification failure');
    jest.spyOn(Stripe.webhooks, 'constructEvent').mockImplementationOnce(() => {
      throw error;
    });
    const response = await deliver();
    expect(response.status).toBe(400);
    expect(await response.text()).toBe('Webhook Error: local verification failure');
    expect(captureException).toHaveBeenCalledWith(error);
    expect(processStripePaymentEventHook).not.toHaveBeenCalled();
  });
});
