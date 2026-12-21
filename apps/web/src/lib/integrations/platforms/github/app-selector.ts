import { getOrganizationById } from '@kilocode/web-shared/lib/organizations/organizations';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';

/**
 * Type of GitHub App to use
 * - 'standard': Full-featured KiloConnect app with read/write permissions
 * - 'lite': Read-only KiloConnect-Lite app
 */
export type GitHubAppType = 'standard' | 'lite';

export type GitHubAppCredentials = {
  appId: string;
  privateKey: string;
  clientId: string;
  clientSecret: string;
  appName: string;
  webhookSecret: string;
};

/**
 * Determines which GitHub App to use based on organization settings.
 *
 * @param organizationId - The organization ID to check, or null for user-level integrations
 * @returns The app type to use ('standard' or 'lite')
 */
export async function getGitHubAppTypeForOrganization(
  organizationId: string | null
): Promise<GitHubAppType> {
  if (!organizationId) {
    return 'standard';
  }

  const organization = await getOrganizationById(organizationId);
  if (!organization) {
    return 'standard';
  }

  return organization.settings?.github_app_type ?? 'standard';
}

/** The configured numeric app id; empty when the deployment has none. */
export function getGitHubAppId(appType: GitHubAppType): string {
  return (appType === 'lite' ? process.env.GITHUB_LITE_APP_ID : process.env.GITHUB_APP_ID) || '';
}

export async function getGitHubAppCredentials(
  appType: GitHubAppType
): Promise<GitHubAppCredentials> {
  const lite = appType === 'lite';
  const [privateKey, clientSecret, webhookSecret] = await Promise.all([
    readServerSecret(lite ? 'GITHUB_LITE_APP_PRIVATE_KEY' : 'GITHUB_APP_PRIVATE_KEY'),
    readServerSecret(lite ? 'GITHUB_LITE_APP_CLIENT_SECRET' : 'GITHUB_APP_CLIENT_SECRET'),
    getGitHubAppWebhookSecret(appType),
  ]);
  return {
    appId: getGitHubAppId(appType),
    privateKey,
    clientId:
      (lite ? process.env.GITHUB_LITE_APP_CLIENT_ID : process.env.GITHUB_APP_CLIENT_ID) || '',
    clientSecret,
    appName: getGitHubAppName(appType),
    webhookSecret,
  };
}

export function getGitHubAppWebhookSecret(appType: GitHubAppType): Promise<string> {
  return readServerSecret(
    appType === 'lite' ? 'GITHUB_LITE_APP_WEBHOOK_SECRET' : 'GITHUB_APP_WEBHOOK_SECRET'
  );
}

/**
 * The optional secret retired by an in-flight webhook secret rotation; empty when no
 * rotation is in progress.
 */
export function getGitHubAppPreviousWebhookSecret(appType: GitHubAppType): Promise<string> {
  return readServerSecret(
    appType === 'lite'
      ? 'GITHUB_LITE_APP_WEBHOOK_SECRET_PREVIOUS'
      : 'GITHUB_APP_WEBHOOK_SECRET_PREVIOUS'
  ).catch((error: unknown) => {
    if (
      error instanceof Error &&
      error.name === 'SecretUnavailableError' &&
      'reason' in error &&
      error.reason === 'missing'
    )
      return '';
    throw error;
  });
}

/**
 * Gets the GitHub App name for the specified app type.
 * This is a lightweight function that only reads the app name without loading other credentials.
 *
 * @param appType - The type of app to get the name for
 * @returns The app name
 */
export function getGitHubAppName(appType: GitHubAppType): string {
  if (appType === 'lite') {
    return process.env.NEXT_PUBLIC_GITHUB_LITE_APP_NAME || 'KiloConnect-Lite';
  }
  return process.env.NEXT_PUBLIC_GITHUB_APP_NAME || 'KiloConnect';
}
