const mockRequireAppShellUser = jest.fn();
const mockGetStripeClient = jest.fn();
const mockCustomersUpdate = jest.fn();
const mockCaptureException = jest.fn();

jest.mock('@/lib/app-shell/session', () => ({
  requireAppShellUser: () => mockRequireAppShellUser(),
}));

jest.mock('@kilocode/web-shared/lib/stripe-client', () => ({
  getStripeClient: () => mockGetStripeClient(),
}));

jest.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

import { NextRequest } from 'next/server';
import { POST } from './route';

const APP_HOST = 'app.example.com';
const APP_ORIGIN = `https://${APP_HOST}`;
const ROUTE_URL = `${APP_ORIGIN}/app-shell/billing-email/update`;

const sameOriginHeaders = {
  'Content-Type': 'application/json',
  host: APP_HOST,
  origin: APP_ORIGIN,
};

const user = {
  id: 'user-1',
  google_user_email: 'owner@example.com',
  stripe_customer_id: 'cus_123',
};

function createRequest(body?: string, headers: Record<string, string> = sameOriginHeaders) {
  return new NextRequest(ROUTE_URL, {
    method: 'POST',
    body,
    headers,
  });
}

describe('POST /app-shell/billing-email/update', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockRequireAppShellUser.mockResolvedValue(user);
    mockGetStripeClient.mockResolvedValue({
      customers: { update: mockCustomersUpdate },
    });
  });

  it('rejects requests with neither Origin nor Sec-Fetch-Site', async () => {
    const response = await POST(
      createRequest(JSON.stringify({ email: 'new@example.com' }), {
        'Content-Type': 'application/json',
        host: APP_HOST,
      })
    );

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({
      error: 'Cross-origin request is not allowed',
    });
    expect(mockRequireAppShellUser).not.toHaveBeenCalled();
    expect(mockCustomersUpdate).not.toHaveBeenCalled();
  });

  it('rejects a mismatched Origin', async () => {
    const response = await POST(
      createRequest(JSON.stringify({ email: 'new@example.com' }), {
        ...sameOriginHeaders,
        origin: 'https://other.example.com',
      })
    );

    expect(response.status).toBe(403);
    expect(mockRequireAppShellUser).not.toHaveBeenCalled();
    expect(mockCustomersUpdate).not.toHaveBeenCalled();
  });

  it('rejects an Authorization header even with same-origin headers', async () => {
    const response = await POST(
      createRequest(JSON.stringify({ email: 'new@example.com' }), {
        ...sameOriginHeaders,
        authorization: 'Bearer arbitrary-token',
      })
    );

    expect(response.status).toBe(403);
    expect(mockRequireAppShellUser).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toEqual({
      error: 'Authorization header is not allowed',
    });
    expect(mockCustomersUpdate).not.toHaveBeenCalled();
  });

  it('requires an active app-shell session', async () => {
    mockRequireAppShellUser.mockResolvedValue(null);

    const response = await POST(createRequest(JSON.stringify({ email: 'new@example.com' })));

    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' });
    expect(mockCustomersUpdate).not.toHaveBeenCalled();
  });

  it.each([
    ['malformed JSON', 'not-json{'],
    ['missing email', JSON.stringify({})],
    ['non-string email', JSON.stringify({ email: { a: 1 } })],
    ['invalid email', JSON.stringify({ email: 'not-an-email' })],
  ])('returns 400 for %s', async (_label, body) => {
    const response = await POST(createRequest(body));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Valid email is required' });
    expect(mockCustomersUpdate).not.toHaveBeenCalled();
  });

  it('requires a Stripe customer on the user', async () => {
    mockRequireAppShellUser.mockResolvedValue({ ...user, stripe_customer_id: null });

    const response = await POST(createRequest(JSON.stringify({ email: 'new@example.com' })));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Billing account not found' });
    expect(mockGetStripeClient).not.toHaveBeenCalled();
    expect(mockCustomersUpdate).not.toHaveBeenCalled();
  });

  it('updates the Stripe customer email with billing metadata', async () => {
    const response = await POST(createRequest(JSON.stringify({ email: ' new@example.com ' })));

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({
      success: true,
      message: 'Billing email updated successfully',
    });
    expect(mockCustomersUpdate).toHaveBeenCalledWith('cus_123', {
      email: 'new@example.com',
      metadata: { send_billing_email: 'true' },
    });
  });

  it('reports a Stripe failure without leaking it', async () => {
    const failure = new Error('Stripe unavailable');
    mockCustomersUpdate.mockRejectedValue(failure);

    const response = await POST(createRequest(JSON.stringify({ email: 'new@example.com' })));

    expect(response.status).toBe(500);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'Failed to update billing email',
    });
    expect(mockCaptureException).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({ tags: expect.objectContaining({ action: 'update_billing_email' }) })
    );
  });
});
