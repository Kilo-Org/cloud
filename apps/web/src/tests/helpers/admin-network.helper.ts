import { resetAdminNetworkConfigForTest } from '@kilocode/web-shared/lib/admin/admin-network';
import { setAdminStepUpEnabledForTest } from '@kilocode/web-shared/lib/config.server';

/** A client address inside the list {@link withEnforcedAdminNetwork} sets. */
export const ALLOWED_ADMIN_ADDRESS = { 'x-vercel-forwarded-for': '203.0.113.7' };
/** A client address outside that list. */
export const OFF_NETWORK_ADDRESS = { 'x-vercel-forwarded-for': '198.51.100.1' };

/**
 * Runs `run` as a Vercel request whose admin network list is 203.0.113.0/24,
 * so the staff guard enforces the network check, then restores the
 * environment.
 */
export async function withEnforcedAdminNetwork<T>(run: () => Promise<T>): Promise<T> {
  const env: Record<string, string | undefined> = process.env;
  const original = { VERCEL: env.VERCEL, ADMIN_ALLOWED_NETWORKS: env.ADMIN_ALLOWED_NETWORKS };
  env.VERCEL = '1';
  env.ADMIN_ALLOWED_NETWORKS = '203.0.113.0/24';
  resetAdminNetworkConfigForTest();
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    resetAdminNetworkConfigForTest();
  }
}

/** Runs `run` with admin step-up enforced, then restores the test override. */
export async function withAdminStepUpEnabled<T>(run: () => Promise<T>): Promise<T> {
  setAdminStepUpEnabledForTest(true);
  try {
    return await run();
  } finally {
    setAdminStepUpEnabledForTest(undefined);
  }
}
