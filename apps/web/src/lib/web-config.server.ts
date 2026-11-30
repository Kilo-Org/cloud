import 'server-only';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';

export const SESSION_SYNC_WORKER_URL =
  getEnvVariable('SESSION_SYNC_WORKER_URL') ||
  (process.env.VERCEL_ENV === 'production' &&
  (!process.env.VERCEL_TARGET_ENV || process.env.VERCEL_TARGET_ENV === 'production')
    ? 'https://session-sync.kiloapps.io'
    : '');

export const TURNSTILE_SECRET_KEY = getEnvVariable('TURNSTILE_SECRET_KEY');
export const CALLBACK_TOKEN_SECRET = getEnvVariable('CALLBACK_TOKEN_SECRET');
export const USER_DELETION_AUDIT_HMAC_KEY = getEnvVariable('USER_DELETION_AUDIT_HMAC_KEY');
export const USER_DELETION_ENCRYPTION_KEY = getEnvVariable('USER_DELETION_ENCRYPTION_KEY');
