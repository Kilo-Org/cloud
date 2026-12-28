import 'server-only';
import { SESSION_SYNC_PRODUCTION_ORIGIN } from '@kilocode/sts-contracts';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';

export const POSTHOG_API_BASE = 'https://us.posthog.com';
export const POSTHOG_PROJECT_ID = '141915';

export const SESSION_SYNC_WORKER_URL =
  getEnvVariable('SESSION_SYNC_WORKER_URL') ||
  (process.env.VERCEL_ENV === 'production' &&
  (!process.env.VERCEL_TARGET_ENV || process.env.VERCEL_TARGET_ENV === 'production')
    ? SESSION_SYNC_PRODUCTION_ORIGIN
    : '');
