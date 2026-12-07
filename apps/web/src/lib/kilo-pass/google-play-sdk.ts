import { androidpublisher } from '@googleapis/androidpublisher';
import type { androidpublisher_v3 } from '@googleapis/androidpublisher';
import { GoogleAuth } from 'google-auth-library';
import type { JWTInput } from 'google-auth-library';
import * as z from 'zod';

import { getEnvVariable, requireEnv } from '@kilocode/web-shared/lib/dotenvx';
import { isConfirmedProductionRuntime } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { createVercelWifAuthClient } from '../gcp/vercel-wif-auth';

export const GOOGLE_PLAY_PACKAGE_NAME = 'com.kilocode.kiloapp';

const ANDROID_PUBLISHER_SCOPE = 'https://www.googleapis.com/auth/androidpublisher';

/**
 * The service account production impersonates through Vercel OIDC. The key is
 * the cached client's identity, so a keyless client is never confused with one
 * built from a static document.
 */
const GOOGLE_PLAY_PUBLISHER_SERVICE_ACCOUNT =
  'kilo-pass-publisher@kilo-app-expo.iam.gserviceaccount.com';
const VERCEL_WIF_CLIENT_KEY = 'vercel-wif';

const GOOGLE_PLAY_CREDENTIALS_INVALID = 'GOOGLE_PLAY_PUBLISHER_SERVICE_ACCOUNT_JSON is invalid';

const GOOGLE_PLAY_PUBLISHER_SECRET_NAME = 'WEB_GOOGLE_PLAY_PUBLISHER_SERVICE_ACCOUNT_JSON';
const GOOGLE_PLAY_PUBLISHER_ENV_NAME = 'GOOGLE_PLAY_PUBLISHER_SERVICE_ACCOUNT_JSON';

const GooglePlayServiceAccountSchema = z.looseObject({
  client_email: z.string().min(1),
  private_key: z.string().min(1),
});

type CachedValue<T> = {
  key: string;
  value: T;
};

let cachedPublisherClient: CachedValue<androidpublisher_v3.Androidpublisher> | null = null;

function parseGooglePlayServiceAccountCredentials(json: string): JWTInput {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error(GOOGLE_PLAY_CREDENTIALS_INVALID);
  }

  const parsed = GooglePlayServiceAccountSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(GOOGLE_PLAY_CREDENTIALS_INVALID);
  }
  return parsed.data;
}

export async function createGooglePlayAndroidPublisherClient(): Promise<androidpublisher_v3.Androidpublisher> {
  if (isConfirmedProductionRuntime()) {
    // Production authenticates through Vercel OIDC and never reads a static key.
    if (cachedPublisherClient?.key === VERCEL_WIF_CLIENT_KEY) {
      return cachedPublisherClient.value;
    }
    const client = androidpublisher({
      version: 'v3',
      auth: createVercelWifAuthClient({
        serviceAccountEmail: GOOGLE_PLAY_PUBLISHER_SERVICE_ACCOUNT,
        scopes: [ANDROID_PUBLISHER_SCOPE],
      }),
    });
    cachedPublisherClient = { key: VERCEL_WIF_CLIENT_KEY, value: client };
    return client;
  }

  const serviceAccountJson = await readServerSecret(GOOGLE_PLAY_PUBLISHER_SECRET_NAME, () =>
    getEnvVariable(GOOGLE_PLAY_PUBLISHER_ENV_NAME)
  );
  requireEnv(GOOGLE_PLAY_PUBLISHER_ENV_NAME, serviceAccountJson);
  if (cachedPublisherClient?.key === serviceAccountJson) {
    return cachedPublisherClient.value;
  }

  const credentials = parseGooglePlayServiceAccountCredentials(serviceAccountJson);
  const auth = new GoogleAuth({
    credentials,
    scopes: [ANDROID_PUBLISHER_SCOPE],
  });
  const client = androidpublisher({ version: 'v3', auth });
  cachedPublisherClient = { key: serviceAccountJson, value: client };
  return client;
}

export async function getGooglePlayProductPurchase(
  productId: string,
  purchaseToken: string
): Promise<androidpublisher_v3.Schema$ProductPurchase> {
  const client = await createGooglePlayAndroidPublisherClient();
  const response = await client.purchases.products.get({
    packageName: GOOGLE_PLAY_PACKAGE_NAME,
    productId,
    token: purchaseToken,
  });
  return response.data;
}

export async function consumeGooglePlayProductPurchase(
  productId: string,
  purchaseToken: string
): Promise<void> {
  const client = await createGooglePlayAndroidPublisherClient();
  try {
    await client.purchases.products.consume({
      packageName: GOOGLE_PLAY_PACKAGE_NAME,
      productId,
      token: purchaseToken,
    });
  } catch (error) {
    // The app can consume concurrently, or the response can be lost. A purchase
    // that is already consumed proves the consume took effect, so it is a success.
    const current = await getGooglePlayProductPurchase(productId, purchaseToken);
    if (current.consumptionState !== 1) throw error;
  }
}

export async function getGooglePlayOrder(
  orderId: string
): Promise<androidpublisher_v3.Schema$Order> {
  const client = await createGooglePlayAndroidPublisherClient();
  const response = await client.orders.get({
    packageName: GOOGLE_PLAY_PACKAGE_NAME,
    orderId,
    fields:
      'orderId,purchaseToken,state,total,tax,lineItems(productId,total,tax,subscriptionDetails(servicePeriodStartTime,servicePeriodEndTime),oneTimePurchaseDetails(quantity))',
  });
  return response.data;
}
