import {
  AppStoreServerAPIClient,
  Environment,
  SignedDataVerifier,
  type JWSTransactionDecodedPayload,
} from '@apple/app-store-server-library';
import * as z from 'zod';

import { APPLE_APP_BUNDLE_ID } from '@kilocode/web-shared/lib/config.server';
import { resolveAppleAppBundleId } from '@kilocode/web-shared/lib/constants';
import { getEnvVariable, requireEnv } from '@kilocode/web-shared/lib/dotenvx';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';

import { APPLE_OFFICIAL_ROOT_CERTIFICATES_PEM } from './apple-root-certificates';

export const APPLE_STORE_BUNDLE_ID = resolveAppleAppBundleId(APPLE_APP_BUNDLE_ID);

type CachedValue<T> = {
  key: string;
  value: T;
};

let cachedRootCertificates: CachedValue<Buffer[]> | null = null;
let cachedSignedDataVerifier: CachedValue<SignedDataVerifier> | null = null;
let cachedApiClient: CachedValue<AppStoreServerAPIClient> | null = null;

const AppleIapEnvironmentSchema = z.enum([Environment.PRODUCTION, Environment.SANDBOX]);

const APPLE_APP_APPLE_ID_INVALID = 'APPLE_APP_APPLE_ID must be a positive integer';

const AppleAppAppleIdSchema = z
  .string()
  .trim()
  .regex(/^[1-9]\d*$/, 'must be a positive integer')
  .transform(Number);

function getAppleEnvironment(): Environment {
  const value = requireEnv('APPLE_IAP_ENVIRONMENT', getEnvVariable('APPLE_IAP_ENVIRONMENT'));
  const parsed = AppleIapEnvironmentSchema.safeParse(value.trim());
  if (!parsed.success) {
    throw new Error(
      `APPLE_IAP_ENVIRONMENT must be one of ${AppleIapEnvironmentSchema.options.join(', ')}`
    );
  }
  switch (parsed.data) {
    case Environment.PRODUCTION:
      return Environment.PRODUCTION;
    case Environment.SANDBOX:
      return Environment.SANDBOX;
  }
}

function getAppleAppAppleId(): number | undefined {
  const value = getEnvVariable('APPLE_APP_APPLE_ID');
  if (!value.trim()) return undefined;
  const parsed = AppleAppAppleIdSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(APPLE_APP_APPLE_ID_INVALID);
  }
  return parsed.data;
}

function parseAppleRootCertificates(pemBundle: string): Buffer[] {
  return pemBundle
    .split('-----END CERTIFICATE-----')
    .map(part => part.trim())
    .filter(Boolean)
    .map(part => Buffer.from(`${part}\n-----END CERTIFICATE-----\n`));
}

function getAppleRootCertificates(pemBundle: string): Buffer[] {
  if (cachedRootCertificates?.key === pemBundle) {
    return cachedRootCertificates.value;
  }

  const certificates = parseAppleRootCertificates(pemBundle);
  cachedRootCertificates = { key: pemBundle, value: certificates };
  return certificates;
}

export function createAppleStoreSignedDataVerifier(): SignedDataVerifier {
  const pemBundle =
    getEnvVariable('APPLE_ROOT_CERTIFICATES_PEM').trim() || APPLE_OFFICIAL_ROOT_CERTIFICATES_PEM;
  const environment = getAppleEnvironment();
  const appAppleId = getAppleAppAppleId();
  const key = JSON.stringify([pemBundle, environment, APPLE_STORE_BUNDLE_ID, appAppleId ?? null]);
  if (cachedSignedDataVerifier?.key === key) {
    return cachedSignedDataVerifier.value;
  }

  const verifier = new SignedDataVerifier(
    getAppleRootCertificates(pemBundle),
    true,
    environment,
    APPLE_STORE_BUNDLE_ID,
    appAppleId
  );
  cachedSignedDataVerifier = { key, value: verifier };
  return verifier;
}

export async function createAppleStoreServerApiClient(): Promise<AppStoreServerAPIClient> {
  const privateKey = requireEnv(
    'APPLE_IAP_PRIVATE_KEY',
    await readServerSecret('APPLE_IAP_PRIVATE_KEY')
  ).replace(/\\n/g, '\n');
  const keyId = requireEnv('APPLE_IAP_KEY_ID', getEnvVariable('APPLE_IAP_KEY_ID'));
  const issuerId = requireEnv('APPLE_IAP_ISSUER_ID', getEnvVariable('APPLE_IAP_ISSUER_ID'));
  const environment = getAppleEnvironment();
  const key = JSON.stringify([privateKey, keyId, issuerId, APPLE_STORE_BUNDLE_ID, environment]);
  if (cachedApiClient?.key === key) {
    return cachedApiClient.value;
  }

  const client = new AppStoreServerAPIClient(
    privateKey,
    keyId,
    issuerId,
    APPLE_STORE_BUNDLE_ID,
    environment
  );
  cachedApiClient = { key, value: client };
  return client;
}

export type AppleStoreEnvironment = 'Sandbox' | 'Production';

export type AppleStoreDecodedTransaction = {
  transactionId: string;
  originalTransactionId: string;
  bundleId: string;
  productId: string;
  purchaseDate: number;
  expiresDate?: number;
  appAccountToken?: string;
  revocationDate?: number;
  revocationType?: string;
  /** Refunded share of the transaction in milliunits (100000 = 100%). */
  revocationPercentage?: number;
  /** `RevocationReason.REFUNDED_DUE_TO_ISSUE` (1) or `REFUNDED_FOR_OTHER_REASON` (0). */
  revocationReason?: number;
  currency?: string;
  price?: number;
  environment: AppleStoreEnvironment;
  rawPayload: Record<string, unknown>;
};

const AppleStoreTransactionPayloadSchema = z
  .object({
    transactionId: z.string().min(1),
    originalTransactionId: z.string().min(1),
    bundleId: z.string().min(1),
    productId: z.string().min(1),
    purchaseDate: z.number(),
    expiresDate: z.number().optional(),
    appAccountToken: z.string().uuid().optional(),
    revocationDate: z.number().optional(),
    revocationType: z.string().optional(),
    revocationPercentage: z.number().optional(),
    revocationReason: z.number().optional(),
    currency: z.string().optional(),
    price: z.number().optional(),
    environment: z.string().optional(),
  })
  .passthrough();

export function normalizeEnvironment(environment: string | undefined): AppleStoreEnvironment {
  if (environment === 'Production') return 'Production';
  return 'Sandbox';
}

function formatPayloadIssues(error: z.ZodError): string {
  return error.issues
    .map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('; ');
}

function decodeAppleStoreTransactionPayload(
  decoded: JWSTransactionDecodedPayload
): AppleStoreDecodedTransaction {
  const parsed = AppleStoreTransactionPayloadSchema.safeParse(decoded);
  if (!parsed.success) {
    throw new Error(
      `Apple transaction payload failed validation: ${formatPayloadIssues(parsed.error)}`
    );
  }
  const payload = parsed.data;

  return {
    transactionId: payload.transactionId,
    originalTransactionId: payload.originalTransactionId,
    bundleId: payload.bundleId,
    productId: payload.productId,
    purchaseDate: payload.purchaseDate,
    expiresDate: payload.expiresDate,
    appAccountToken: payload.appAccountToken,
    revocationDate: payload.revocationDate,
    revocationType: payload.revocationType,
    revocationPercentage: payload.revocationPercentage,
    revocationReason: payload.revocationReason,
    currency: payload.currency,
    price: payload.price,
    environment: normalizeEnvironment(payload.environment),
    rawPayload: payload,
  };
}

export async function decodeAppleStoreTransactionJws(
  signedTransactionJws: string
): Promise<AppleStoreDecodedTransaction> {
  const decoded = (await createAppleStoreSignedDataVerifier().verifyAndDecodeTransaction(
    signedTransactionJws
  )) as JWSTransactionDecodedPayload;
  return decodeAppleStoreTransactionPayload(decoded);
}
