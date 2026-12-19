import 'server-only';
import {
  createGcpKmsDecrypter,
  createGcpKmsEncrypter,
  createVercelWifAccessTokenSource,
  parseGcpKmsEnvelope,
  type GcpKmsDecrypter,
  type GcpKmsEncrypter,
  type GcpKmsEnvelope,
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
 * still runs in Web; Web can never open an SCM, BYOC, or agent-env envelope
 * through this module.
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

/** Seals one secret under its row-identity AAD and returns the parsed envelope. */
export type WebKmsEnvelopeSealer = {
  seal(plaintext: string, aad: string): Promise<GcpKmsEnvelope>;
};

/**
 * The Cloud KMS sealer of one key, or `undefined` where Web holds no Cloud KMS identity (local,
 * preview), so the caller keeps its legacy RSA writer. `encrypter` is a test seam; a sealer it
 * builds never falls back to RSA.
 */
export function createWebKmsEnvelopeSealer(
  key: WebKmsKeyName,
  encrypter?: Pick<GcpKmsEncrypter, 'encrypt'>
): WebKmsEnvelopeSealer | undefined {
  if (!encrypter && !isWebGcpKmsEnabled()) return undefined;
  const kms = encrypter ?? createWebKmsEncrypter(key);
  return {
    async seal(plaintext, aad) {
      return parseGcpKmsEnvelope(await kms.encrypt(plaintext, aad));
    },
  };
}

/** The encrypt surface a writer needs; tests inject a fake-backed client. */
export type WebKmsEncrypter = Pick<GcpKmsEncrypter, 'encrypt'>;

/**
 * Selects the writer for `key`: the injected encrypter, else a Cloud KMS encrypter in
 * Vercel production. Null selects the legacy RSA writer (local dev, preview, tests).
 * A caller that receives an encrypter must never fall back to RSA when it fails.
 */
export function resolveWebKmsEncrypter(
  key: WebKmsKeyName,
  override?: WebKmsEncrypter
): WebKmsEncrypter | null {
  if (override) return override;
  return isWebGcpKmsEnabled() ? createWebKmsEncrypter(key) : null;
}

/**
 * A credential sealed before a lock names a row id or version that a concurrent writer
 * replaced before the lock was taken. Writers throw it instead of calling Cloud KMS
 * under the lock; `retryStaleCredentialSeal` seals again outside it.
 */
export class StaleCredentialSealError extends Error {
  constructor() {
    super('Credential changed while it was being sealed');
    this.name = 'StaleCredentialSealError';
  }
}

const STALE_SEAL_ATTEMPTS = 2;

/** Runs a seal-then-lock write again when its seal went stale, up to two attempts. */
export async function retryStaleCredentialSeal<T>(write: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await write();
    } catch (error) {
      if (!(error instanceof StaleCredentialSealError) || attempt >= STALE_SEAL_ATTEMPTS) {
        throw error;
      }
    }
  }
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
