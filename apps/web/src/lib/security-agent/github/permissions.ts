/**
 * Security Reviews - GitHub Permissions
 *
 * Check if a GitHub App installation has the required permissions
 * for security reviews (vulnerability_alerts).
 */

import type { PlatformIntegration } from '@kilocode/db/schema';
import { hasSecurityReviewPermission } from '@kilocode/sts-contracts';
import {
  getGitHubAppName,
  type GitHubAppType,
} from '@/lib/integrations/platforms/github/app-selector';

/**
 * Check if an integration has the required permissions for security reviews
 */
export function hasSecurityReviewPermissions(integration: PlatformIntegration): boolean {
  return hasSecurityReviewPermission(integration.permissions);
}

/**
 * Get the URL to re-authorize the GitHub App with additional permissions
 */
export function getReauthorizeUrl(
  platformInstallationId: string,
  appType: GitHubAppType = 'standard'
): string {
  return `https://github.com/apps/${getGitHubAppName(appType)}/installations/${platformInstallationId}`;
}
