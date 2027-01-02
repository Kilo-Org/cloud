import 'server-only';

import { z } from 'zod';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';

export function parseMultipleGitHubInstallationOrganizationIds(value: string): Set<string> {
  return parseGitHubOrganizationIds(value, 'GITHUB_MULTIPLE_INSTALLATION_ORGANIZATION_IDS');
}

export function canOrganizationUseMultipleGitHubInstallations(organizationId: string): boolean {
  return parseMultipleGitHubInstallationOrganizationIds(
    getEnvVariable('GITHUB_MULTIPLE_INSTALLATION_ORGANIZATION_IDS')
  ).has(organizationId);
}

export function getSharedGitHubInstallationOrganizationIds(): Set<string> {
  return parseSharedGitHubInstallationOrganizationIds(
    getEnvVariable('GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS')
  );
}

export function canOrganizationCreateSharedGitHubConnection(organizationId: string): boolean {
  return getSharedGitHubInstallationOrganizationIds().has(organizationId);
}

export const GITHUB_SHARED_CONNECTION_ADMISSION_KEY = 'github_shared_connection_admission';

export type GitHubSharedConnectionAdmission = 'allowlist' | 'review_family';

export function getGitHubSharedConnectionAdmission(
  metadata: unknown
): GitHubSharedConnectionAdmission | null {
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) return null;
  const value = (metadata as Record<string, unknown>)[GITHUB_SHARED_CONNECTION_ADMISSION_KEY];
  return value === 'allowlist' || value === 'review_family' ? value : null;
}

export function parseSharedGitHubInstallationOrganizationIds(value: string): Set<string> {
  return parseGitHubOrganizationIds(value, 'GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS');
}

function parseGitHubOrganizationIds(value: string, variableName: string): Set<string> {
  const organizationIds = value
    .split(',')
    .map(organizationId => organizationId.trim())
    .filter(Boolean);

  const result = z.array(z.uuid()).safeParse(organizationIds);
  if (!result.success) {
    throw new Error(`${variableName} must be a comma-separated list of UUIDs`);
  }

  return new Set(result.data);
}
