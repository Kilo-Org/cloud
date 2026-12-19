import 'server-only';
import {
  createGcpKmsDecrypter,
  createGcpKmsEncrypter,
  createVercelWifAccessTokenSource,
  type GcpKmsDecrypter,
  type GcpKmsEncrypter,
  type GcpKmsTokenSourceAuth,
  type VercelWifTokenMinter,
} from '@kilocode/encryption';
import { isConfirmedProductionRuntime } from '@kilocode/web-shared/lib/config.server';
import { mintVercelWifAccessToken } from './vercel-wif-auth';

/**
 * Cloud KMS envelope clients for the Web deployment (`IMP-19`).
 *
 * Web authenticates keylessly through Vercel OIDC -> GCP WIF as
 * `kilo-kms-web`, which holds `cryptoKeyEncrypter` on its keys. The only
 * decrypter here is scoped to `slack-oauth`, because the Slack Web API client
 * still runs in Web; Web can never open an SCM, BYOC, agent-env, or KiloClaw
 * envelope through this module.
 */

export const KILO_KMS_WEB_SERVICE_ACCOUNT = 'kilo-kms-web@kilocode.iam.gserviceaccount.com';

const KEY_RING = 'projects/kilocode/locations/europe-west3/keyRings/kilo-envelopes';

export const WEB_KMS_KEY_NAMES = {
  'scm-oauth': `${KEY_RING}/cryptoKeys/scm-oauth`,
  'slack-oauth': `${KEY_RING}/cryptoKeys/slack-oauth`,
  'byoc-credentials': `${KEY_RING}/cryptoKeys/byoc-credentials`,
  'cloud-agent-env': `${KEY_RING}/cryptoKeys/cloud-agent-env`,
  'kiloclaw-env': `${KEY_RING}/cryptoKeys/kiloclaw-env`,
} as const;

export type WebKmsKeyName = keyof typeof WEB_KMS_KEY_NAMES;

export type WebKmsClientOptions = {
  /** Test seam; production mints through `mintVercelWifAccessToken`. */
  mint?: VercelWifTokenMinter;
  fetch?: typeof fetch;
};

/** Only a confirmed Vercel production deployment holds the WIF identity for `kilo-kms-web`. */
export function isWebGcpKmsEnabled(): boolean {
  return isConfirmedProductionRuntime();
}

function webKmsAuth(options: WebKmsClientOptions = {}): GcpKmsTokenSourceAuth {
  return {
    getAccessToken: createVercelWifAccessTokenSource({
      serviceAccountEmail: KILO_KMS_WEB_SERVICE_ACCOUNT,
      mint: options.mint ?? mintVercelWifAccessToken,
    }),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  };
}

/** Encrypt-only: the returned client has no unwrap path. */
export function createWebKmsEncrypter(
  key: WebKmsKeyName,
  options?: WebKmsClientOptions
): GcpKmsEncrypter {
  return createGcpKmsEncrypter({ keyName: WEB_KMS_KEY_NAMES[key], ...webKmsAuth(options) });
}

/**
 * The single Web decrypter, pinned to `slack-oauth`. It takes no key name, so
 * no caller can widen it to another CryptoKey; an envelope wrapped under any
 * other key fails before a Cloud KMS call.
 */
export function createWebSlackKmsDecrypter(options?: WebKmsClientOptions): GcpKmsDecrypter {
  return createGcpKmsDecrypter({
    keyName: WEB_KMS_KEY_NAMES['slack-oauth'],
    ...webKmsAuth(options),
  });
}
