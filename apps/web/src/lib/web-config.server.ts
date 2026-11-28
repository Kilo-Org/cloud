import 'server-only';
import { getEnvVariable, requireEnv } from '@kilocode/web-shared/lib/dotenvx';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import type { WebSecretName } from '@kilocode/web-shared/lib/server-secret-names';

export const SESSION_SYNC_WORKER_URL =
  getEnvVariable('SESSION_SYNC_WORKER_URL') ||
  (process.env.VERCEL_ENV === 'production' &&
  (!process.env.VERCEL_TARGET_ENV || process.env.VERCEL_TARGET_ENV === 'production')
    ? 'https://session-sync.kiloapps.io'
    : '');

/**
 * Required here rather than in `@kilocode/web-shared/lib/config.server`, so
 * apps/ai-gateway, which does not read browser sessions, can boot without it.
 * NextAuth (`lib/user/next-auth-options`) loads this module.
 */
export const NEXTAUTH_SECRET = requireEnv('NEXTAUTH_SECRET', getEnvVariable('NEXTAUTH_SECRET'));

/**
 * Each getter reads its secret for one request and keeps the boot-time message when it is unset.
 * Under `SECRETS_SOURCE=sts` an STS failure, a missing name included, rejects.
 */
async function readRequiredSecret(name: WebSecretName): Promise<string> {
  return requireEnv(name, await readServerSecret(name));
}

export function readTurnstileSecretKey(): Promise<string> {
  return readRequiredSecret('TURNSTILE_SECRET_KEY');
}

export function readCallbackTokenSecret(): Promise<string> {
  return readRequiredSecret('CALLBACK_TOKEN_SECRET');
}

/**
 * User-deletion HMAC key. Required because the sign-in/sign-up identity
 * fence HMACs the email on every account creation and provider link, so a
 * missing value fails authentication rather than only deletion.
 */
export function readUserDeletionAuditHmacKey(): Promise<string> {
  return readRequiredSecret('USER_DELETION_AUDIT_HMAC_KEY');
}

/**
 * AES-256 key for user-deletion checkpoints and provider credentials.
 * Must be a base64-encoded 32-byte key.
 */
export function readUserDeletionEncryptionKey(): Promise<string> {
  return readRequiredSecret('USER_DELETION_ENCRYPTION_KEY');
}
