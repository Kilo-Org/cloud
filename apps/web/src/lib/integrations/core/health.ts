import { platform_integrations } from '@kilocode/db/schema';
import { sql, type SQL } from 'drizzle-orm';
import { INTEGRATION_STATUS } from './constants';

type PlatformIntegrationHealthState = {
  integration_status: string | null;
  suspended_at: string | null;
  auth_invalid_at: string | null;
  github_disconnected_at?: string | null;
};

type PlatformIntegrationSuspensionState = Pick<
  PlatformIntegrationHealthState,
  'integration_status' | 'suspended_at'
>;

export function isPlatformIntegrationSuspended(
  integration: PlatformIntegrationSuspensionState | null | undefined
): boolean {
  return (
    integration?.integration_status === INTEGRATION_STATUS.SUSPENDED ||
    integration?.suspended_at != null
  );
}

/**
 * Whether an integration may act for its owner. The active status is required,
 * and the integration must carry no suspension, whether it is recorded as a
 * status or as a timestamp.
 */
export function isPlatformIntegrationActive(
  integration: PlatformIntegrationSuspensionState | null | undefined
): boolean {
  return (
    integration?.integration_status === INTEGRATION_STATUS.ACTIVE &&
    !isPlatformIntegrationSuspended(integration)
  );
}

export function isPlatformIntegrationHealthy(
  integration: PlatformIntegrationHealthState | null | undefined
): boolean {
  return (
    isPlatformIntegrationActive(integration) &&
    integration?.auth_invalid_at === null &&
    integration?.github_disconnected_at == null
  );
}

type PlatformIntegrationHealthTable = Pick<
  typeof platform_integrations,
  'integration_status' | 'suspended_at' | 'auth_invalid_at' | 'github_disconnected_at'
>;

export function platformIntegrationHealthSql(
  table: PlatformIntegrationHealthTable = platform_integrations
): SQL {
  return sql`
    ${table.integration_status} = ${INTEGRATION_STATUS.ACTIVE}
    AND ${table.suspended_at} IS NULL
    AND ${table.auth_invalid_at} IS NULL
    AND ${table.github_disconnected_at} IS NULL
  `;
}
