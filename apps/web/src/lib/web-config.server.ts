import 'server-only';
import {
  POSTHOG_API_BASE,
  POSTHOG_PROJECT_ID,
  SESSION_SYNC_PRODUCTION_ORIGIN,
} from '@kilocode/sts-contracts';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';

export { POSTHOG_API_BASE, POSTHOG_PROJECT_ID };

export const SESSION_SYNC_WORKER_URL =
  getEnvVariable('SESSION_SYNC_WORKER_URL') ||
  (process.env.VERCEL_ENV === 'production' &&
  (!process.env.VERCEL_TARGET_ENV || process.env.VERCEL_TARGET_ENV === 'production')
    ? SESSION_SYNC_PRODUCTION_ORIGIN
    : '');
