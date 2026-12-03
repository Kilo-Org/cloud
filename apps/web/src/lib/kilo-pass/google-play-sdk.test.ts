import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import type * as GooglePlaySdk from './google-play-sdk';

const mockGoogleAuth = jest.fn().mockImplementation((...args: unknown[]) => ({
  args,
  type: 'google-auth',
}));

const mockOrdersGet = jest.fn().mockImplementation(() => ({ data: { orderId: 'paid-order' } }));

const mockProductsGet = jest
  .fn()
  .mockImplementation(() => ({ data: { productId: 'credits_usd10', purchaseState: 0 } }));

const mockProductsConsume = jest
  .fn<(request: unknown) => Promise<void>>()
  .mockResolvedValue(undefined);

const mockAndroidPublisher = jest.fn().mockImplementation((...args: unknown[]) => ({
  args,
  orders: { get: mockOrdersGet },
  purchases: {
    products: { get: mockProductsGet, consume: mockProductsConsume },
  },
}));

jest.mock('google-auth-library', () => ({
  GoogleAuth: mockGoogleAuth,
}));

jest.mock('@googleapis/androidpublisher', () => ({
  androidpublisher: mockAndroidPublisher,
}));

function loadGooglePlaySdk(): typeof GooglePlaySdk {
  return jest.requireActual<typeof GooglePlaySdk>('./google-play-sdk');
}

describe('google-play-sdk', () => {
  beforeEach(() => {
    jest.resetModules();
    globalThis.__kilocodeServerSecretRead = undefined;
    process.env.GOOGLE_PLAY_PUBLISHER_SERVICE_ACCOUNT_JSON = JSON.stringify({
      client_email: 'publisher@example.com',
      private_key: 'private-key',
    });
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('reuses the Android Publisher client for unchanged JSON', async () => {
    const { createGooglePlayAndroidPublisherClient } = loadGooglePlaySdk();

    const first = await createGooglePlayAndroidPublisherClient();
    const second = await createGooglePlayAndroidPublisherClient();

    expect(second).toBe(first);
    expect(mockAndroidPublisher).toHaveBeenCalledTimes(1);
  });

  it('constructs GoogleAuth with the androidpublisher scope', async () => {
    const { createGooglePlayAndroidPublisherClient } = loadGooglePlaySdk();

    await createGooglePlayAndroidPublisherClient();

    expect(mockGoogleAuth).toHaveBeenCalledWith({
      credentials: expect.objectContaining({
        client_email: 'publisher@example.com',
        private_key: 'private-key',
      }),
      scopes: ['https://www.googleapis.com/auth/androidpublisher'],
    });
  });

  it('reads order fields for credit-pack refunds and propagates provider errors', async () => {
    const { getGooglePlayOrder } = loadGooglePlaySdk();
    await expect(getGooglePlayOrder('paid-order')).resolves.toEqual({
      orderId: 'paid-order',
    });
    expect(mockOrdersGet).toHaveBeenCalledWith({
      packageName: 'com.kilocode.kiloapp',
      orderId: 'paid-order',
      fields:
        'orderId,purchaseToken,state,total,tax,lineItems(productId,total,tax,subscriptionDetails(servicePeriodStartTime,servicePeriodEndTime),oneTimePurchaseDetails(quantity))',
    });
    mockOrdersGet.mockImplementationOnce(() => {
      throw new Error('provider unavailable');
    });
    await expect(getGooglePlayOrder('paid-order')).rejects.toThrow('provider unavailable');
  });

  it('calls purchases.products.get with the package name, product id and token', async () => {
    const { getGooglePlayProductPurchase } = loadGooglePlaySdk();

    const data = await getGooglePlayProductPurchase('credits_usd10', 'purchase-token');

    expect(mockProductsGet).toHaveBeenCalledWith({
      packageName: 'com.kilocode.kiloapp',
      productId: 'credits_usd10',
      token: 'purchase-token',
    });
    expect(data).toEqual({ productId: 'credits_usd10', purchaseState: 0 });
  });

  it('consumes a one-time product and tolerates an already-consumed purchase', async () => {
    const { consumeGooglePlayProductPurchase } = loadGooglePlaySdk();

    await consumeGooglePlayProductPurchase('credits_usd10', 'purchase-token');
    expect(mockProductsConsume).toHaveBeenCalledWith({
      packageName: 'com.kilocode.kiloapp',
      productId: 'credits_usd10',
      token: 'purchase-token',
    });

    // The app can consume concurrently, or the response can be lost.
    mockProductsConsume.mockRejectedValueOnce(new Error('already consumed'));
    mockProductsGet.mockReturnValueOnce({ data: { consumptionState: 1 } });
    await expect(
      consumeGooglePlayProductPurchase('credits_usd10', 'purchase-token')
    ).resolves.toBeUndefined();
  });

  it('propagates a consume failure unless the purchase is consumed', async () => {
    const { consumeGooglePlayProductPurchase } = loadGooglePlaySdk();

    mockProductsConsume.mockRejectedValueOnce(new Error('provider unavailable'));
    mockProductsGet.mockReturnValueOnce({ data: { consumptionState: 0 } });
    await expect(
      consumeGooglePlayProductPurchase('credits_usd10', 'purchase-token')
    ).rejects.toThrow('provider unavailable');
  });

  it('throws when the service account JSON is not set', async () => {
    delete process.env.GOOGLE_PLAY_PUBLISHER_SERVICE_ACCOUNT_JSON;

    const { createGooglePlayAndroidPublisherClient } = loadGooglePlaySdk();

    await expect(createGooglePlayAndroidPublisherClient()).rejects.toThrow(
      'Missing required environment variable GOOGLE_PLAY_PUBLISHER_SERVICE_ACCOUNT_JSON'
    );
  });

  it('throws when the service account JSON is invalid', async () => {
    process.env.GOOGLE_PLAY_PUBLISHER_SERVICE_ACCOUNT_JSON = JSON.stringify({
      client_email: 'publisher@example.com',
    });

    const { createGooglePlayAndroidPublisherClient } = loadGooglePlaySdk();

    await expect(createGooglePlayAndroidPublisherClient()).rejects.toThrow(
      'GOOGLE_PLAY_PUBLISHER_SERVICE_ACCOUNT_JSON is invalid'
    );
  });

  it('throws when the service account JSON is not an object', async () => {
    process.env.GOOGLE_PLAY_PUBLISHER_SERVICE_ACCOUNT_JSON = '[]';

    const { createGooglePlayAndroidPublisherClient } = loadGooglePlaySdk();

    await expect(createGooglePlayAndroidPublisherClient()).rejects.toThrow(
      'GOOGLE_PLAY_PUBLISHER_SERVICE_ACCOUNT_JSON is invalid'
    );
  });

  it('throws when a service account field is not a non-empty string', async () => {
    process.env.GOOGLE_PLAY_PUBLISHER_SERVICE_ACCOUNT_JSON = JSON.stringify({
      client_email: 'publisher@example.com',
      private_key: 12345,
    });

    const { createGooglePlayAndroidPublisherClient } = loadGooglePlaySdk();

    await expect(createGooglePlayAndroidPublisherClient()).rejects.toThrow(
      'GOOGLE_PLAY_PUBLISHER_SERVICE_ACCOUNT_JSON is invalid'
    );
  });

  it('passes unknown service account fields through to the auth client', async () => {
    process.env.GOOGLE_PLAY_PUBLISHER_SERVICE_ACCOUNT_JSON = JSON.stringify({
      client_email: 'publisher@example.com',
      private_key: 'private-key',
      project_id: 'kilo-play-project',
    });

    const { createGooglePlayAndroidPublisherClient } = loadGooglePlaySdk();

    await createGooglePlayAndroidPublisherClient();

    expect(mockGoogleAuth).toHaveBeenCalledWith({
      credentials: expect.objectContaining({
        client_email: 'publisher@example.com',
        private_key: 'private-key',
        project_id: 'kilo-play-project',
      }),
      scopes: ['https://www.googleapis.com/auth/androidpublisher'],
    });
  });

  it('throws when the service account value is not JSON', async () => {
    process.env.GOOGLE_PLAY_PUBLISHER_SERVICE_ACCOUNT_JSON = 'not-json';

    const { createGooglePlayAndroidPublisherClient } = loadGooglePlaySdk();

    await expect(createGooglePlayAndroidPublisherClient()).rejects.toThrow(
      'GOOGLE_PLAY_PUBLISHER_SERVICE_ACCOUNT_JSON is invalid'
    );
  });

  it('uses the installed secret read without reading the legacy environment value', async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      get GOOGLE_PLAY_PUBLISHER_SERVICE_ACCOUNT_JSON(): never {
        throw new Error('legacy publisher credential was read');
      },
    });
    installServerSecretRead(
      Object.assign(
        async (name: string, envValue: string) =>
          name === 'WEB_GOOGLE_PLAY_PUBLISHER_SERVICE_ACCOUNT_JSON'
            ? JSON.stringify({ client_email: 'sts@example.com', private_key: 'sts-key' })
            : envValue,
        { fromSts: (name: string) => name === 'WEB_GOOGLE_PLAY_PUBLISHER_SERVICE_ACCOUNT_JSON' }
      )
    );

    const { createGooglePlayAndroidPublisherClient } = loadGooglePlaySdk();
    await createGooglePlayAndroidPublisherClient();

    expect(mockGoogleAuth).toHaveBeenCalledWith({
      credentials: expect.objectContaining({ client_email: 'sts@example.com' }),
      scopes: ['https://www.googleapis.com/auth/androidpublisher'],
    });
  });

  it('fails closed when the installed secret read rejects', async () => {
    installServerSecretRead(
      Object.assign(
        async () => {
          throw new Error('sts unavailable');
        },
        { fromSts: (name: string) => name === 'WEB_GOOGLE_PLAY_PUBLISHER_SERVICE_ACCOUNT_JSON' }
      )
    );

    const { createGooglePlayAndroidPublisherClient } = loadGooglePlaySdk();

    // The environment still holds a JSON document; a failed read must not fall back to it.
    await expect(createGooglePlayAndroidPublisherClient()).rejects.toThrow('sts unavailable');
    expect(mockGoogleAuth).not.toHaveBeenCalled();
  });

  it('fails closed in exact Production without the STS reader instead of either raw env value', async () => {
    const credentials = JSON.stringify({
      client_email: 'publisher@example.com',
      private_key: 'private-key',
    });
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
      GOOGLE_PLAY_PUBLISHER_SERVICE_ACCOUNT_JSON: credentials,
      WEB_GOOGLE_PLAY_PUBLISHER_SERVICE_ACCOUNT_JSON: credentials,
    });

    const { createGooglePlayAndroidPublisherClient } = loadGooglePlaySdk();

    // Both raw spellings are set; a production deployment must send neither.
    await expect(createGooglePlayAndroidPublisherClient()).rejects.toThrow(
      'Missing required environment variable GOOGLE_PLAY_PUBLISHER_SERVICE_ACCOUNT_JSON'
    );
    expect(mockGoogleAuth).not.toHaveBeenCalled();
  });
});
