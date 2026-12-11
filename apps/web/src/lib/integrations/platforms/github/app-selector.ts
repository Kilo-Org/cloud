import { getOrganizationById } from '@kilocode/web-shared/lib/organizations/organizations';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { Octokit } from '@octokit/rest';
import {
  checkGitHubPaginationBounds,
  GITHUB_INSTALLATION_ADMINISTRATION_LISTING,
  GitHubListingBudget,
  withListingDeadline,
} from './listing-budget';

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

/**
 * Asserts that the GitHub user administers the given installation.
 *
 * Calls GET /user/installations with the user access token through Octokit.
 * Paginates through all results. Returns true when installationId appears.
 *
 * @param params.accessToken - A user-scoped OAuth access token.
 * @param params.installationId - The GitHub App installation ID to check.
 * @returns true when the user administers the installation.
 * @throws Error for network or API failures — never returns false for those.
 */
export async function assertUserAdministersInstallation(params: {
  accessToken: string;
  installationId: number | string;
}): Promise<boolean> {
  const { accessToken, installationId } = params;
  const targetId =
    typeof installationId === 'string' ? parseInt(installationId, 10) : installationId;

  const octokit = new Octokit({ auth: accessToken });

  const perPage = 100;
  const context = GITHUB_INSTALLATION_ADMINISTRATION_LISTING;
  const budget = new GitHubListingBudget(context);

  try {
    let page = 1;
    let itemCount = 0;

    while (true) {
      const { data } = await withListingDeadline(budget, () =>
        octokit.rest.apps.listInstallationsForAuthenticatedUser({
          per_page: perPage,
          page,
          request: { signal: budget.signal },
        })
      );
      budget.retain(Buffer.byteLength(JSON.stringify(data)));

      for (const installation of data.installations) {
        if (installation.id === targetId) {
          return true;
        }
      }

      itemCount += data.installations.length;
      if (data.installations.length === 0) break;
      const isLastPage = data.installations.length < perPage;
      checkGitHubPaginationBounds(page, itemCount, context);
      if (isLastPage) break;
      page++;
    }

    return false;
  } finally {
    budget.dispose();
  }
}
