import { NextRequest, NextResponse } from 'next/server';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import { POST } from './route';

const mockCustomersUpdate = jest.fn();

jest.mock('@kilocode/web-shared/lib/stripe-client', () => ({
  getStripeClient: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuance: jest.fn(),
}));

const mockedGetUserFromSession = jest.mocked(getUserFromSessionForCredentialIssuance);
const mockedGetStripeClient = jest.mocked(getStripeClient);
const user = { id: 'user-1', stripe_customer_id: 'cus_123' };

const APP_HOST = 'app.example.com';
const APP_ORIGIN = `https://${APP_HOST}`;
const ROUTE_URL = `${APP_ORIGIN}/api/billing/update-email`;
const CROSS_ORIGIN = 'https://other.example.com';

const sameOriginHeaders = {
  'Content-Type': 'application/json',
  host: APP_HOST,
  origin: APP_ORIGIN,
};

function createRequest(body?: string, headers: Record<string, string> = sameOriginHeaders) {
  return new NextRequest(ROUTE_URL, {
    method: 'POST',
    body,
    headers,
  });
}

function mockSession() {
  mockedGetUserFromSession.mockResolvedValue({
    user,
    authFailedResponse: null,
  } as never);
}

describe('POST /api/billing/update-email', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockSession();
    mockedGetStripeClient.mockResolvedValue({
      customers: { update: mockCustomersUpdate },
    } as never);
  });

  it('rejects requests with neither Origin nor Sec-Fetch-Site', async () => {
    const response = await POST(
      createRequest(JSON.stringify({ email: 'a@example.com' }), {
        'Content-Type': 'application/json',
        host: APP_HOST,
      })
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: 'Cross-origin request is not allowed',
    });
    expect(mockedGetUserFromSession).not.toHaveBeenCalled();
    expect(mockCustomersUpdate).not.toHaveBeenCalled();
  });

  it('rejects mismatched and opaque Origins', async () => {
    for (const origin of [CROSS_ORIGIN, 'null']) {
      const response = await POST(
        createRequest(JSON.stringify({ email: 'a@example.com' }), {
          ...sameOriginHeaders,
          origin,
        })
      );

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({
        error: 'Cross-origin request is not allowed',
      });
      expect(mockedGetUserFromSession).not.toHaveBeenCalled();
    }
    expect(mockCustomersUpdate).not.toHaveBeenCalled();
  });

  it('rejects requests without an addressed host', async () => {
    const response = await POST(
      createRequest(JSON.stringify({ email: 'a@example.com' }), {
        'Content-Type': 'application/json',
        origin: APP_ORIGIN,
      })
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: 'Cross-origin request is not allowed',
    });
    expect(mockedGetUserFromSession).not.toHaveBeenCalled();
    expect(mockCustomersUpdate).not.toHaveBeenCalled();
  });

  it('rejects non-same-origin Sec-Fetch-Site even with a matching Origin', async () => {
    const response = await POST(
      createRequest(JSON.stringify({ email: 'a@example.com' }), {
        ...sameOriginHeaders,
        'sec-fetch-site': 'cross-site',
      })
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: 'Cross-origin request is not allowed',
    });
    expect(mockedGetUserFromSession).not.toHaveBeenCalled();
    expect(mockCustomersUpdate).not.toHaveBeenCalled();
  });

  it.each(['Bearer org-scoped-token', 'Bearer personal-api-token', 'Bearer arbitrary-token'])(
    'rejects Authorization header %s even with same-origin headers and session cookie',
    async auth => {
      const response = await POST(
        createRequest(JSON.stringify({ email: 'a@example.com' }), {
          ...sameOriginHeaders,
          cookie: 'next-auth.session-token=session-cookie',
          authorization: auth,
        })
      );

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({
        error: 'Authorization header is not allowed',
      });
      expect(mockedGetUserFromSession).not.toHaveBeenCalled();
      expect(mockCustomersUpdate).not.toHaveBeenCalled();
    }
  );

  it.each([
    { label: 'unauthenticated', status: 401, error: 'Unauthorized' },
    { label: 'blocked or refused', status: 403, error: 'Forbidden' },
    {
      label: 'unavailable session check',
      status: 503,
      error: 'Unavailable',
      sessionCheckUnavailable: { retryAfterSeconds: null },
    },
  ])(
    'returns the auth failure response directly when $label',
    async ({ status, error, sessionCheckUnavailable }) => {
      const failure = NextResponse.json({ error }, { status });
      mockedGetUserFromSession.mockResolvedValue({
        user: null,
        authFailedResponse: failure,
        ...(sessionCheckUnavailable ? { sessionCheckUnavailable } : {}),
      } as never);

      const response = await POST(createRequest(JSON.stringify({ email: 'a@example.com' })));

      expect(response).toBe(failure);
      expect(mockCustomersUpdate).not.toHaveBeenCalled();
    }
  );

  it('updates the Stripe customer email for a valid same-origin browser session', async () => {
    const response = await POST(createRequest(JSON.stringify({ email: 'new@example.com' })));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      message: 'Billing email updated successfully',
    });
    expect(mockedGetUserFromSession).toHaveBeenCalledWith({
      requestHeaders: expect.any(Headers),
    });
    expect(mockCustomersUpdate).toHaveBeenCalledWith('cus_123', {
      email: 'new@example.com',
      metadata: { send_billing_email: 'true' },
    });
  });

  it('returns 400 for malformed JSON body', async () => {
    const response = await POST(createRequest('not-json{'));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Valid email is required' });
    expect(mockCustomersUpdate).not.toHaveBeenCalled();
  });

  it('returns 400 when email is missing or not a string', async () => {
    for (const body of [JSON.stringify({}), JSON.stringify({ email: { a: 1 } })]) {
      const response = await POST(createRequest(body));

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: 'Valid email is required' });
    }
    expect(mockCustomersUpdate).not.toHaveBeenCalled();
  });
});
