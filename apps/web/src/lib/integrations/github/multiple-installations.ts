import 'server-only';

import { z } from 'zod';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { parseSharedGitHubInstallationOrganizationIds as parseSharedOrganizationIds } from '@kilocode/db';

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

export function parseSharedGitHubInstallationOrganizationIds(value: string): Set<string> {
  return parseSharedOrganizationIds(value);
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
