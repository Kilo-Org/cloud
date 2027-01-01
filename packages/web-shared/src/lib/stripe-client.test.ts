import type * as StripeClientModule from '@kilocode/web-shared/lib/stripe-client';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';

jest.mock('stripe', () => {
  const list = jest.fn();
  const del = jest.fn();
  return {
    __esModule: true,
    default: jest.fn(() => ({ paymentMethods: { list }, customers: { del } })),
    __mock: { list, del },
  };
});

jest.mock('@sentry/nextjs', () => ({ captureMessage: jest.fn() }));

let client: typeof StripeClientModule;
let mockList: jest.Mock;
let mockDel: jest.Mock;
let mockCaptureMessage: jest.Mock;

// The local test env turns SKIP_STRIPE_API on (apps/web/.env.test.local). Reload
// the module with the real calls enabled, so the Stripe answers below are the
// ones under test.
async function loadStripeClient() {
  process.env.SKIP_STRIPE_API = 'false';
  process.env.STRIPE_SECRET_KEY = 'sk_test_fixture_one';
  jest.resetModules();
  const stripeModule = await import('@kilocode/web-shared/lib/stripe-client');
  ({ list: mockList, del: mockDel } = (
    jest.requireMock('stripe') as { __mock: { list: jest.Mock; del: jest.Mock } }
  ).__mock);
  mockCaptureMessage = (jest.requireMock('@sentry/nextjs') as { captureMessage: jest.Mock })
    .captureMessage;
  return stripeModule;
}

beforeEach(async () => {
  client = await loadStripeClient();
});

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = undefined;
});

function stripeConstructor(): jest.Mock {
  return jest.requireMock<{ default: jest.Mock }>('stripe').default;
}

const loopbackHostname = ['local', 'host'].join('');
const ipv4LoopbackHostname = ['127', '0', '0', '1'].join('.');
const ipv6LoopbackHostname = `[${['', '', '1'].join(':')}]`;

function stripeBoundaryOriginWithCredentials(username: string, password: string): string {
  const url = new URL(`http://${loopbackHostname}:12111`);
  url.username = username;
  url.password = password;
  return url.href;
}

/** What Stripe throws for an id its account does not contain. */
function noSuchCustomer(customerId: string): Error {
  return Object.assign(new Error(`No such customer: '${customerId}'`), {
    type: 'StripeInvalidRequestError',
    code: 'resource_missing',
    statusCode: 404,
  });
}

describe('isStripeApiSkipped', () => {
  it('returns true only outside production when SKIP_STRIPE_API is true', () => {
    const originalNodeEnv = process.env.NODE_ENV;
    try {
      process.env.SKIP_STRIPE_API = 'true';
      Object.assign(process.env, { NODE_ENV: 'test' });
      expect(client.isStripeApiSkipped()).toBe(true);

      Object.assign(process.env, { NODE_ENV: 'production' });
      expect(client.isStripeApiSkipped()).toBe(false);

      Object.assign(process.env, { NODE_ENV: 'test' });
      process.env.SKIP_STRIPE_API = 'false';
      expect(client.isStripeApiSkipped()).toBe(false);
    } finally {
      Object.assign(process.env, { NODE_ENV: originalNodeEnv });
      process.env.SKIP_STRIPE_API = 'false';
    }
  });

  it('reflects SKIP_STRIPE_API changes after module load', () => {
    const originalNodeEnv = process.env.NODE_ENV;
    try {
      Object.assign(process.env, { NODE_ENV: 'test' });
      process.env.SKIP_STRIPE_API = 'false';
      expect(client.isStripeApiSkipped()).toBe(false);
      process.env.SKIP_STRIPE_API = 'true';
      expect(client.isStripeApiSkipped()).toBe(true);
    } finally {
      Object.assign(process.env, { NODE_ENV: originalNodeEnv });
      process.env.SKIP_STRIPE_API = 'false';
    }
  });
});

describe('getStripeClient', () => {
  it('builds no client when the module loads', () => {
    expect(stripeConstructor()).not.toHaveBeenCalled();
  });

  it.each([
    ['http://localhost', 80],
    ['http://localhost:80', 80],
    ['http://localhost:12111', 12111],
  ])('uses the HTTP port for %s', async (origin, port) => {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      STRIPE_API_BASE_URL: origin,
    });
    try {
      await client.getStripeClient();
      expect(stripeConstructor()).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ host: 'localhost', port, protocol: 'http' })
      );
    } finally {
      env.restore();
    }
  });

  it.each([
    [`http://${ipv4LoopbackHostname}:12111`, ipv4LoopbackHostname],
    [`http://${ipv6LoopbackHostname}:12111`, ipv6LoopbackHostname],
  ])('uses the HTTP port for %s', async (origin, host) => {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      STRIPE_API_BASE_URL: origin,
    });
    try {
      await client.getStripeClient();
      expect(stripeConstructor()).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ host, port: 12111, protocol: 'http' })
      );
    } finally {
      env.restore();
    }
  });

  it.each([
    `https://${loopbackHostname}:12111`,
    'http://example.test:12111',
    stripeBoundaryOriginWithCredentials('user', 'pass'),
    stripeBoundaryOriginWithCredentials('user', ''),
    stripeBoundaryOriginWithCredentials('', 'pass'),
    `http://${loopbackHostname}:12111/v1`,
  ])('rejects invalid loopback boundary %s', async origin => {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      STRIPE_API_BASE_URL: origin,
    });
    try {
      await expect(client.getStripeClient()).rejects.toThrow(
        'STRIPE_API_BASE_URL must be a loopback http origin'
      );
      expect(stripeConstructor()).not.toHaveBeenCalled();
    } finally {
      env.restore();
    }
  });

  it('retries transient Stripe failures more than the SDK default, within a bound', async () => {
    await client.getStripeClient();

    expect(stripeConstructor()).toHaveBeenCalledWith(
      'sk_test_fixture_one',
      expect.objectContaining({ apiVersion: '2026-09-30.endive', maxNetworkRetries: 4 })
    );
  });

  it('reuses the client until the key changes', async () => {
    const first = await client.getStripeClient();
    expect(await client.getStripeClient()).toBe(first);
    expect(stripeConstructor()).toHaveBeenCalledTimes(1);

    process.env.STRIPE_SECRET_KEY = 'sk_test_fixture_two';
    expect(await client.getStripeClient()).not.toBe(first);
    expect(stripeConstructor()).toHaveBeenCalledTimes(2);
    expect(stripeConstructor()).toHaveBeenLastCalledWith('sk_test_fixture_two', expect.anything());
  });

  it('rejects when the key is unset, at first use', async () => {
    process.env.STRIPE_SECRET_KEY = '';

    await expect(client.getStripeClient()).rejects.toThrow(
      'STRIPE_SECRET_KEY environment variable is not set'
    );
    expect(stripeConstructor()).not.toHaveBeenCalled();
  });

  it('reads the key through the installed read and fails closed when it rejects', async () => {
    const read = jest.fn(async () => {
      throw new Error('sts unavailable');
    });
    installServerSecretRead(read);

    await expect(client.getStripeClient()).rejects.toThrow('sts unavailable');
    expect(read).toHaveBeenCalledWith('STRIPE_SECRET_KEY', 'sk_test_fixture_one');
    // The environment still holds a key; a failed read must not fall back to it.
    expect(stripeConstructor()).not.toHaveBeenCalled();
  });
});

describe('hasPaymentMethodInStripe', () => {
  it('reports a payment method on file', async () => {
    mockList.mockResolvedValue({ data: [{ id: 'pm_1' }] });

    await expect(client.hasPaymentMethodInStripe({ stripeCustomerId: 'cus_live' })).resolves.toBe(
      true
    );
    expect(mockList).toHaveBeenCalledWith({ customer: 'cus_live', type: 'card' });
  });

  it('reports no payment method when Stripe returns none', async () => {
    mockList.mockResolvedValue({ data: [] });

    await expect(client.hasPaymentMethodInStripe({ stripeCustomerId: 'cus_live' })).resolves.toBe(
      false
    );
  });

  // Regression: the profile page reads this on every request, so a stored id
  // Stripe no longer knows (deleted customer, or a database pointing at a
  // different Stripe account) threw out of the server render and replaced the
  // whole profile with "Something went wrong".
  it('treats a customer Stripe does not know as no payment method', async () => {
    mockList.mockRejectedValue(noSuchCustomer('cus_setup_smoke_abc'));

    await expect(
      client.hasPaymentMethodInStripe({ stripeCustomerId: 'cus_setup_smoke_abc' })
    ).resolves.toBe(false);
    expect(mockCaptureMessage).toHaveBeenCalled();
  });

  it('reports an unknown customer once per cached answer', async () => {
    mockList.mockRejectedValue(noSuchCustomer('cus_setup_smoke_abc'));

    await client.hasPaymentMethodInStripe({ stripeCustomerId: 'cus_setup_smoke_abc' });
    await client.hasPaymentMethodInStripe({ stripeCustomerId: 'cus_setup_smoke_abc' });

    expect(mockList).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
  });

  it('still surfaces every other Stripe failure', async () => {
    mockList.mockRejectedValue(new Error('Invalid API Key provided'));

    await expect(client.hasPaymentMethodInStripe({ stripeCustomerId: 'cus_live' })).rejects.toThrow(
      'Invalid API Key provided'
    );
  });

  it('answers the second lookup for a customer without a Stripe call', async () => {
    mockList.mockResolvedValue({ data: [{ id: 'pm_1' }] });

    await expect(client.hasPaymentMethodInStripe({ stripeCustomerId: 'cus_warm' })).resolves.toBe(
      true
    );
    await expect(client.hasPaymentMethodInStripe({ stripeCustomerId: 'cus_warm' })).resolves.toBe(
      true
    );
    expect(mockList).toHaveBeenCalledTimes(1);

    // The cache is per customer: another id still goes to Stripe.
    mockList.mockResolvedValue({ data: [] });
    await expect(client.hasPaymentMethodInStripe({ stripeCustomerId: 'cus_other' })).resolves.toBe(
      false
    );
    expect(mockList).toHaveBeenCalledTimes(2);
  });

  it('does not cache a rejected lookup', async () => {
    mockList
      .mockRejectedValueOnce(new Error('Invalid API Key provided'))
      .mockResolvedValueOnce({ data: [{ id: 'pm_1' }] });

    await expect(
      client.hasPaymentMethodInStripe({ stripeCustomerId: 'cus_flaky' })
    ).rejects.toThrow('Invalid API Key provided');
    await expect(client.hasPaymentMethodInStripe({ stripeCustomerId: 'cus_flaky' })).resolves.toBe(
      true
    );
    expect(mockList).toHaveBeenCalledTimes(2);
  });

  it('serves a changed answer after the customer is invalidated', async () => {
    mockList.mockResolvedValue({ data: [{ id: 'pm_1' }] });
    await client.hasPaymentMethodInStripe({ stripeCustomerId: 'cus_changing' });

    mockList.mockResolvedValue({ data: [] });
    client.invalidateStripePaymentMethodCache('cus_changing');

    await expect(
      client.hasPaymentMethodInStripe({ stripeCustomerId: 'cus_changing' })
    ).resolves.toBe(false);
    expect(mockList).toHaveBeenCalledTimes(2);
  });

  it('asks Stripe again once the cached answer expires', async () => {
    const now = jest.spyOn(Date, 'now');
    try {
      now.mockReturnValue(new Date('2026-01-01T00:00:00Z').getTime());
      mockList.mockResolvedValue({ data: [{ id: 'pm_1' }] });
      await client.hasPaymentMethodInStripe({ stripeCustomerId: 'cus_expiring' });

      mockList.mockResolvedValue({ data: [] });
      now.mockReturnValue(new Date('2026-01-01T00:05:00Z').getTime());

      await expect(
        client.hasPaymentMethodInStripe({ stripeCustomerId: 'cus_expiring' })
      ).resolves.toBe(false);
      expect(mockList).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });
});

describe('isMissingStripeCustomerError', () => {
  it('matches a resource_missing error code even without the standard message', () => {
    expect(
      client.isMissingStripeCustomerError(
        Object.assign(new Error('Customer does not exist'), {
          type: 'StripeInvalidRequestError',
          code: 'resource_missing',
        })
      )
    ).toBe(true);
  });

  it('matches a StripeInvalidRequestError mentioning no such customer case-insensitively', () => {
    expect(
      client.isMissingStripeCustomerError(
        Object.assign(new Error('NO SUCH CUSTOMER: cus_123'), {
          type: 'StripeInvalidRequestError',
        })
      )
    ).toBe(true);
  });

  it('rejects null, primitives, and unrelated errors', () => {
    expect(client.isMissingStripeCustomerError(null)).toBe(false);
    expect(client.isMissingStripeCustomerError('No such customer')).toBe(false);
    expect(client.isMissingStripeCustomerError(new Error('Invalid API Key provided'))).toBe(false);
    expect(
      client.isMissingStripeCustomerError(
        Object.assign(new Error('No such customer: cus_123'), {
          type: 'StripeAPIError',
          code: 'api_error',
        })
      )
    ).toBe(false);
  });
});

describe('safeDeleteStripeCustomer', () => {
  it('continues when the customer is already gone', async () => {
    mockDel.mockRejectedValue(noSuchCustomer('cus_gone'));

    await expect(client.safeDeleteStripeCustomer('cus_gone')).resolves.toBeUndefined();
  });

  it('still surfaces every other Stripe failure', async () => {
    mockDel.mockRejectedValue(new Error('Invalid API Key provided'));

    await expect(client.safeDeleteStripeCustomer('cus_gone')).rejects.toThrow(
      'Invalid API Key provided'
    );
  });
});
