import 'server-only';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';

export const SESSION_SYNC_WORKER_URL =
  getEnvVariable('SESSION_SYNC_WORKER_URL') ||
  (process.env.VERCEL_ENV === 'production' &&
  (!process.env.VERCEL_TARGET_ENV || process.env.VERCEL_TARGET_ENV === 'production')
    ? 'https://session-sync.kiloapps.io'
    : '');
