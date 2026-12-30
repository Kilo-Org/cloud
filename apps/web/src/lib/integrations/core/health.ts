import { platform_integrations } from '@kilocode/db/schema';
import { sql, type SQL } from 'drizzle-orm';
import { INTEGRATION_STATUS, type GitHubIntegrationUnavailableReason } from './constants';

export type { GitHubIntegrationUnavailableReason };

type PlatformIntegrationHealthState = {
  integration_status: string | null;
  suspended_at: string | null;
  auth_invalid_at: string | null;
  github_disconnected_at?: string | null;
};

export function isPlatformIntegrationHealthy(
  integration: PlatformIntegrationHealthState | null | undefined
): boolean {
  return (
    integration?.integration_status === INTEGRATION_STATUS.ACTIVE &&
    integration.suspended_at === null &&
    integration.auth_invalid_at === null &&
    integration.github_disconnected_at == null
  );
}

type PlatformIntegrationSuspensionState = Pick<
  PlatformIntegrationHealthState,
  'integration_status'
> &
  Partial<Pick<PlatformIntegrationHealthState, 'suspended_at'>>;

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

export const GITHUB_INTEGRATION_UNAVAILABLE_REASON_MESSAGES: Record<
  GitHubIntegrationUnavailableReason,
  string
> = {
  suspended: 'GitHub integration is suspended',
  disconnected: 'GitHub integration is disconnected',
  reauth_required: 'GitHub integration requires reauthorization',
  not_configured: 'GitHub integration is not properly configured',
};

/**
 * Why a stored GitHub installation cannot serve repositories or workflows. A
 * locally disconnected row is reported before a suspension because
 * disconnecting sets both, and the person who disconnected needs the reconnect
 * step, not a suspension notice.
 */
export function getGitHubIntegrationUnavailableReason(integration: {
  integration_status: string | null;
  suspended_at: string | null;
  auth_invalid_at: string | null;
  github_disconnected_at?: string | null;
}): GitHubIntegrationUnavailableReason {
  if (integration.github_disconnected_at) return 'disconnected';
  if (isPlatformIntegrationSuspended(integration)) return 'suspended';
  if (integration.auth_invalid_at) return 'reauth_required';
  return 'not_configured';
}

export function platformIntegrationHealthSql(): SQL {
  return sql`
    ${platform_integrations.integration_status} = ${INTEGRATION_STATUS.ACTIVE}
    AND ${platform_integrations.suspended_at} IS NULL
    AND ${platform_integrations.auth_invalid_at} IS NULL
    AND ${platform_integrations.github_disconnected_at} IS NULL
  `;
}
