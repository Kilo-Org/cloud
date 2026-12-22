import 'server-only';

import { Octokit } from '@octokit/rest';
import type { GitHubAppType } from '@/lib/integrations/platforms/github/app-selector';
import {
  checkGitHubPaginationBounds,
  GITHUB_INSTALLATION_ADMINISTRATION_LISTING,
  GitHubListingBudget,
  withListingDeadline,
} from '@/lib/integrations/platforms/github/listing-budget';

export type GitHubInstallationCandidate = {
  installationId: string;
  accountId: string;
  accountLogin: string;
  accountType: 'Organization' | 'User';
};

export type GitHubOAuthIdentity = {
  id: string;
  login: string;
};

type GitHubInstallationAuthorizationClient = {
  rest: {
    users: { getAuthenticated: () => Promise<{ data: { id: number; login: string } }> };
    orgs: {
      listMembershipsForAuthenticatedUser: (input: {
        page: number;
        per_page: number;
        state: 'active';
        request: { signal: AbortSignal };
      }) => Promise<{
        data: Array<{
          state: string;
          role: string;
          organization: { id: number; login: string };
        }>;
      }>;
      getMembershipForAuthenticatedUser: (input: {
        org: string;
        request: { signal: AbortSignal };
      }) => Promise<{
        data: {
          state: string;
          role: string;
          organization: { id: number; login: string };
        };
      }>;
    };
    apps: {
      listInstallationsForAuthenticatedUser: (input: {
        page: number;
        per_page: number;
        request: { signal: AbortSignal };
      }) => Promise<{
        data: {
          installations: Array<{
            id: number;
            app_id?: number | null;
            account?: { id?: number | null; login?: string | null; type?: string | null } | null;
          }>;
        };
      }>;
    };
  };
};

type GitHubInstallationPageItem = {
  id: number;
  appId: number | null;
  account: { id: number | null; login: string | null; type: string | null } | null;
};

function isOrganizationAccountType(value: string | null | undefined): value is 'Organization' {
  return value === 'Organization';
}

function isGitHubNotFoundError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { status?: unknown; response?: { status?: unknown } };
  return candidate.status === 404 || candidate.response?.status === 404;
}

async function findInstallationForVerification(
  client: GitHubInstallationAuthorizationClient,
  installationId: string
): Promise<GitHubInstallationPageItem | null> {
  const budget = new GitHubListingBudget(GITHUB_INSTALLATION_ADMINISTRATION_LISTING);
  try {
    let page = 1;
    let itemCount = 0;
    while (true) {
      const current = await withListingDeadline(budget, async () => {
        const { data } = await client.rest.apps.listInstallationsForAuthenticatedUser({
          page,
          per_page: 100,
          request: { signal: budget.signal },
        });
        return data.installations.map(installation => ({
          id: installation.id,
          appId: installation.app_id ?? null,
          account: installation.account
            ? {
                id: installation.account.id ?? null,
                login: installation.account.login ?? null,
                type: installation.account.type ?? null,
              }
            : null,
        }));
      });
      budget.retain(Buffer.byteLength(JSON.stringify(current)));
      if (current.length === 0) return null;
      itemCount += current.length;
      checkGitHubPaginationBounds(page, itemCount, GITHUB_INSTALLATION_ADMINISTRATION_LISTING);
      const target = current.find(value => value.id.toString() === installationId);
      if (target) return target;
      if (current.length < 100) return null;
      page += 1;
    }
  } finally {
    budget.dispose();
  }
}

async function allPages<T>(
  context: string,
  fetchPage: (page: number, signal: AbortSignal) => Promise<T[]>
): Promise<T[]> {
  const budget = new GitHubListingBudget(context);
  try {
    const values: T[] = [];
    let page = 1;
    while (true) {
      const current = await withListingDeadline(budget, () => fetchPage(page, budget.signal));
      budget.retain(Buffer.byteLength(JSON.stringify(current)));
      values.push(...current);
      if (current.length === 0) return values;
      const isLastPage = current.length < 100;
      checkGitHubPaginationBounds(page, values.length, context);
      if (isLastPage) return values;
      page += 1;
    }
  } finally {
    budget.dispose();
  }
}

export async function discoverAuthorizedGitHubInstallations(params: {
  accessToken: string;
  githubAppType: GitHubAppType;
  expectedAppId: string;
  installationId?: string;
}): Promise<{ identity: GitHubOAuthIdentity; candidates: GitHubInstallationCandidate[] }> {
  const client: GitHubInstallationAuthorizationClient = new Octokit({ auth: params.accessToken });
  const expectedAppId = Number(params.expectedAppId);
  if (!Number.isSafeInteger(expectedAppId) || expectedAppId <= 0) {
    throw new Error(`GitHub ${params.githubAppType} App credentials not configured`);
  }

  const [{ data: user }, memberships, installations] = await Promise.all([
    client.rest.users.getAuthenticated(),
    allPages(
      'GitHub organization membership listing',
      async (page, signal) =>
        (
          await client.rest.orgs.listMembershipsForAuthenticatedUser({
            page,
            per_page: 100,
            state: 'active',
            request: { signal },
          })
        ).data
    ),
    allPages<GitHubInstallationPageItem>(
      GITHUB_INSTALLATION_ADMINISTRATION_LISTING,
      async (page, signal) => {
        const { data } = await client.rest.apps.listInstallationsForAuthenticatedUser({
          page,
          per_page: 100,
          request: { signal },
        });
        return data.installations.map(installation => ({
          id: installation.id,
          appId: installation.app_id ?? null,
          account: installation.account
            ? {
                id: installation.account.id ?? null,
                login: installation.account.login ?? null,
                type: installation.account.type ?? null,
              }
            : null,
        }));
      }
    ),
  ]);

  const activeOwnerAccountIds = new Set(
    memberships
      .filter(membership => membership.state === 'active' && membership.role === 'admin')
      .map(membership => membership.organization.id.toString())
  );

  const candidates = installations.flatMap<GitHubInstallationCandidate>(installation => {
    const account = installation.account;
    if (installation.appId !== expectedAppId || !account?.id || !account.login) {
      return [];
    }
    const accountId = account.id.toString();
    if (isOrganizationAccountType(account.type) && activeOwnerAccountIds.has(accountId)) {
      return [
        {
          installationId: installation.id.toString(),
          accountId,
          accountLogin: account.login,
          accountType: 'Organization' as const,
        },
      ];
    }
    if (account.type === 'User' && accountId === user.id.toString()) {
      return [
        {
          installationId: installation.id.toString(),
          accountId,
          accountLogin: account.login,
          accountType: 'User' as const,
        },
      ];
    }
    return [];
  });

  if (params.installationId) {
    const target = installations.find(value => value.id.toString() === params.installationId);
    const membership = target?.account?.id
      ? memberships.find(value => value.organization.id === target.account?.id)
      : undefined;
    console.log(
      '[github_admin_proof:discovery]',
      JSON.stringify({
        github_app_type: params.githubAppType,
        expected_app_id: expectedAppId,
        github_user_id: user.id.toString(),
        installation_id: params.installationId,
        target: target
          ? {
              app_id: target.appId,
              app_id_matches: target.appId === expectedAppId,
              account_id: target.account?.id ?? null,
              account_type: target.account?.type ?? null,
              account_login_present: Boolean(target.account?.login),
              active_membership_visible: membership?.state === 'active',
              membership_role: membership?.role ?? null,
              personal_account_matches_user: target.account?.id === user.id,
              authorized_candidate: candidates.some(
                value => value.installationId === params.installationId
              ),
            }
          : null,
      })
    );
  }

  return { identity: { id: user.id.toString(), login: user.login }, candidates };
}

export async function verifyGitHubInstallationAuthorization(params: {
  accessToken: string;
  githubAppType: GitHubAppType;
  expectedAppId: string;
  installationId: string;
  accountId?: string;
  accountType?: 'Organization' | 'User';
}): Promise<{ identity: GitHubOAuthIdentity; candidate: GitHubInstallationCandidate } | null> {
  const client: GitHubInstallationAuthorizationClient = new Octokit({ auth: params.accessToken });
  const expectedAppId = Number(params.expectedAppId);
  if (!Number.isSafeInteger(expectedAppId) || expectedAppId <= 0) {
    throw new Error(`GitHub ${params.githubAppType} App credentials not configured`);
  }

  const [{ data: user }, target] = await Promise.all([
    client.rest.users.getAuthenticated(),
    findInstallationForVerification(client, params.installationId),
  ]);

  const account = target?.account;
  const appIdMatches = target?.appId === expectedAppId;
  const accountIdNumber = account?.id ?? null;
  const accountLogin = account?.login ?? null;
  let membership: {
    state: string;
    role: string;
    organization: { id: number; login: string };
  } | null = null;
  if (
    target &&
    appIdMatches &&
    accountIdNumber &&
    accountLogin &&
    isOrganizationAccountType(account?.type)
  ) {
    const budget = new GitHubListingBudget('GitHub organization membership lookup');
    try {
      membership = await withListingDeadline(budget, async () => {
        const { data } = await client.rest.orgs.getMembershipForAuthenticatedUser({
          org: accountLogin,
          request: { signal: budget.signal },
        });
        return data;
      });
    } catch (error) {
      if (!isGitHubNotFoundError(error)) throw error;
    } finally {
      budget.dispose();
    }
  }

  const candidates: GitHubInstallationCandidate[] = [];
  if (target && appIdMatches && accountIdNumber && accountLogin) {
    const accountId = accountIdNumber.toString();
    if (
      isOrganizationAccountType(account?.type) &&
      membership?.state === 'active' &&
      membership.role === 'admin' &&
      membership.organization.id === accountIdNumber
    ) {
      candidates.push({
        installationId: target.id.toString(),
        accountId,
        accountLogin,
        accountType: 'Organization',
      });
    } else if (account?.type === 'User' && accountIdNumber === user.id) {
      candidates.push({
        installationId: target.id.toString(),
        accountId,
        accountLogin,
        accountType: 'User',
      });
    }
  }

  console.log(
    '[github_admin_proof:discovery]',
    JSON.stringify({
      github_app_type: params.githubAppType,
      expected_app_id: expectedAppId,
      github_user_id: user.id.toString(),
      installation_id: params.installationId,
      target: target
        ? {
            app_id: target.appId,
            app_id_matches: appIdMatches,
            account_id: account?.id ?? null,
            account_type: account?.type ?? null,
            account_login_present: Boolean(account?.login),
            active_membership_visible: membership?.state === 'active',
            membership_role: membership?.role ?? null,
            personal_account_matches_user: account?.id === user.id,
            authorized_candidate: candidates.some(
              value => value.installationId === params.installationId
            ),
          }
        : null,
    })
  );

  const candidate = candidates.find(
    value =>
      value.installationId === params.installationId &&
      (!params.accountId || value.accountId === params.accountId) &&
      (!params.accountType || value.accountType === params.accountType)
  );
  const installationCandidate = candidates.find(
    value => value.installationId === params.installationId
  );
  console.log(
    '[github_admin_proof:verification]',
    JSON.stringify({
      github_app_type: params.githubAppType,
      installation_id: params.installationId,
      expected_account_id: params.accountId ?? null,
      expected_account_type: params.accountType ?? null,
      result: candidate
        ? 'authorized'
        : !installationCandidate
          ? 'installation_not_authorized'
          : params.accountId && installationCandidate.accountId !== params.accountId
            ? 'account_id_mismatch'
            : 'account_type_mismatch',
    })
  );
  return candidate ? { identity: { id: user.id.toString(), login: user.login }, candidate } : null;
}
