import 'server-only';
import { createAppAuth } from '@octokit/auth-app';
import { Octokit } from '@octokit/rest';
import { inArray, isNotNull, sql, type SQL } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  github_app_installations,
  kilocode_users,
  organizations,
  platform_integrations,
} from '@kilocode/db/schema';
import { getGitHubAppCredentials } from '@/lib/integrations/platforms/github/app-selector';
import {
  GITHUB_APP_TYPES,
  type GitHubAppType,
} from '@/lib/integrations/platforms/github/github-app-type';
import * as z from 'zod';

const MAX_RECORDS = 100;
const REQUEST_TIMEOUT_MS = 8_000;

const InstallationSchema = z.object({
  id: z.number().int().positive(),
  account: z.object({
    id: z.number().int().positive(),
    login: z.string().min(1),
    type: z.string().min(1),
  }),
  suspended_at: z.string().nullable(),
  repository_selection: z.string().min(1),
});

type LookupReason =
  | 'not_found_for_app'
  | 'app_not_configured'
  | 'authentication_failed'
  | 'request_timeout'
  | 'upstream_error'
  | 'malformed_response';

export type GitHubOrganizationInstallationLookupResult = {
  organization: string;
  checkedAt: string;
  apps: Array<{
    appType: GitHubAppType;
    status: 'installed' | 'not_found' | 'unknown';
    reason?: LookupReason | 'suspended';
    installation?: {
      id: string;
      accountId: string;
      accountLogin: string;
      accountType: string;
      suspendedAt: string | null;
      repositorySelection: string;
    };
  }>;
  records: Array<{
    id: string;
    appType: string | null;
    installationId: string | null;
    accountLogin: string | null;
    accountId: string | null;
    status: string | null;
    suspendedAt: string | null;
    authInvalid: boolean;
    updatedAt: string;
    owner: { type: 'user' | 'organization'; id: string; name: string | null } | null;
    association: 'actual' | 'candidate';
  }>;
  recordsTruncated: boolean;
};

type LocalRecord = GitHubOrganizationInstallationLookupResult['records'][number];

type Dependencies = {
  getInstallation: (
    appType: GitHubAppType,
    organization: string
  ) => Promise<GitHubOrganizationInstallationLookupResult['apps'][number]>;
  findRecords: (input: {
    organization: string;
    installationIds: string[];
    accountIds: string[];
  }) => Promise<{ records: LocalRecord[]; recordsTruncated: boolean }>;
  now: () => Date;
};

function toIso(value: string | Date | null): string | null {
  return value ? new Date(value).toISOString() : null;
}

async function getGitHubAppConfig(appType: GitHubAppType) {
  const credentials = await getGitHubAppCredentials(appType);
  return credentials.appId && credentials.privateKey
    ? { appId: credentials.appId, privateKey: credentials.privateKey }
    : null;
}

function reasonForError(error: unknown): LookupReason {
  if (error instanceof DOMException && error.name === 'AbortError') return 'request_timeout';
  if (typeof error === 'object' && error !== null && 'status' in error) {
    const status = error.status;
    if (status === 401 || status === 403) return 'authentication_failed';
  }
  return 'upstream_error';
}

export async function lookupGitHubOrganizationInstallationForApp(
  appType: GitHubAppType,
  organization: string
): Promise<GitHubOrganizationInstallationLookupResult['apps'][number]> {
  const config = await getGitHubAppConfig(appType);
  if (!config) return { appType, status: 'unknown', reason: 'app_not_configured' };

  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, REQUEST_TIMEOUT_MS);
  try {
    const auth = createAppAuth(config);
    const { token } = await auth({ type: 'app' });
    const octokit = new Octokit({
      auth: token,
      log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    });
    const response = await octokit.request('GET /orgs/{org}/installation', {
      org: organization,
      request: { signal: controller.signal },
    });
    const parsed = InstallationSchema.safeParse(response.data);
    if (!parsed.success || parsed.data.account.type !== 'Organization') {
      return { appType, status: 'unknown', reason: 'malformed_response' };
    }
    const installation = parsed.data;
    return {
      appType,
      status: 'installed',
      ...(installation.suspended_at ? { reason: 'suspended' as const } : {}),
      installation: {
        id: installation.id.toString(),
        accountId: installation.account.id.toString(),
        accountLogin: installation.account.login,
        accountType: installation.account.type,
        suspendedAt: toIso(installation.suspended_at),
        repositorySelection: installation.repository_selection,
      },
    };
  } catch (error) {
    if (timedOut) return { appType, status: 'unknown', reason: 'request_timeout' };
    if (typeof error === 'object' && error !== null && 'status' in error && error.status === 404) {
      return { appType, status: 'not_found', reason: 'not_found_for_app' };
    }
    return { appType, status: 'unknown', reason: reasonForError(error) };
  } finally {
    clearTimeout(timeout);
  }
}

export type GitHubOrganizationInstallationLookupRow = {
  id: string;
  appType: string | null;
  installationId: string | null;
  accountLogin: string | null;
  accountId: string | null;
  canonicalAppType: string | null;
  canonicalInstallationId: string | null;
  canonicalAccountLogin: string | null;
  canonicalAccountId: string | null;
  status: string | null;
  suspendedAt: string | Date | null;
  authInvalidAt: string | Date | null;
  updatedAt: string | Date;
  userId: string | null;
  userName: string | null;
  organizationId: string | null;
  organizationName: string | null;
};

export function mapGitHubOrganizationInstallationRows(
  rows: GitHubOrganizationInstallationLookupRow[]
): { records: LocalRecord[]; recordsTruncated: boolean } {
  return {
    records: rows.slice(0, MAX_RECORDS).map(row => ({
      id: row.id,
      appType: row.canonicalAppType ?? row.appType,
      installationId: row.canonicalInstallationId ?? row.installationId,
      accountLogin: row.canonicalAccountLogin ?? row.accountLogin,
      accountId: row.canonicalAccountId ?? row.accountId,
      status: row.status,
      suspendedAt: toIso(row.suspendedAt),
      authInvalid: row.authInvalidAt !== null,
      updatedAt: new Date(row.updatedAt).toISOString(),
      owner: row.userId
        ? { type: 'user', id: row.userId, name: row.userName }
        : row.organizationId
          ? { type: 'organization', id: row.organizationId, name: row.organizationName }
          : null,
      association: 'candidate',
    })),
    recordsTruncated: rows.length > MAX_RECORDS,
  };
}

/**
 * Collects the first 101 matching platform_integrations IDs across independent
 * index-backed branches before joining owner/canonical rows. Each branch keeps
 * its own ORDER BY id ASC LIMIT so PostgreSQL can stop after bounded index
 * entries and use a BitmapOr instead of scanning every GitHub integration.
 */
export function buildFindGitHubOrganizationInstallationRecordsQuery(input: {
  organization: string;
  installationIds: string[];
  accountIds: string[];
}): SQL {
  const branchLimit = MAX_RECORDS + 1;
  const branches: SQL[] = [
    sql`SELECT ${platform_integrations.id} AS "id"
      FROM ${platform_integrations}
      WHERE ${platform_integrations.platform} = 'github'
        AND ${isNotNull(platform_integrations.platform_account_login)}
        AND lower(${platform_integrations.platform_account_login}) = lower(${input.organization})
      ORDER BY ${platform_integrations.id} ASC
      LIMIT ${branchLimit}`,
    sql`SELECT ${platform_integrations.id} AS "id"
      FROM ${platform_integrations}
      LEFT JOIN ${github_app_installations}
        ON ${platform_integrations.github_installation_id} = ${github_app_installations.id}
      WHERE ${platform_integrations.platform} = 'github'
        AND ${isNotNull(github_app_installations.account_login)}
        AND lower(${github_app_installations.account_login}) = lower(${input.organization})
      ORDER BY ${platform_integrations.id} ASC
      LIMIT ${branchLimit}`,
  ];

  if (input.installationIds.length > 0) {
    branches.push(
      sql`SELECT ${platform_integrations.id} AS "id"
        FROM ${platform_integrations}
        WHERE ${platform_integrations.platform} = 'github'
          AND ${isNotNull(platform_integrations.platform_installation_id)}
          AND ${inArray(platform_integrations.platform_installation_id, input.installationIds)}
        ORDER BY ${platform_integrations.id} ASC
        LIMIT ${branchLimit}`,
      sql`SELECT ${platform_integrations.id} AS "id"
        FROM ${platform_integrations}
        LEFT JOIN ${github_app_installations}
          ON ${platform_integrations.github_installation_id} = ${github_app_installations.id}
        WHERE ${platform_integrations.platform} = 'github'
          AND ${inArray(github_app_installations.installation_id, input.installationIds)}
          AND ${inArray(github_app_installations.github_app_type, [...GITHUB_APP_TYPES])}
        ORDER BY ${platform_integrations.id} ASC
        LIMIT ${branchLimit}`
    );
  }

  if (input.accountIds.length > 0) {
    branches.push(
      sql`SELECT ${platform_integrations.id} AS "id"
        FROM ${platform_integrations}
        WHERE ${platform_integrations.platform} = 'github'
          AND ${isNotNull(platform_integrations.platform_account_id)}
          AND ${inArray(platform_integrations.platform_account_id, input.accountIds)}
        ORDER BY ${platform_integrations.id} ASC
        LIMIT ${branchLimit}`,
      sql`SELECT ${platform_integrations.id} AS "id"
        FROM ${platform_integrations}
        LEFT JOIN ${github_app_installations}
          ON ${platform_integrations.github_installation_id} = ${github_app_installations.id}
        WHERE ${platform_integrations.platform} = 'github'
          AND ${isNotNull(github_app_installations.account_id)}
          AND ${inArray(github_app_installations.account_id, input.accountIds)}
        ORDER BY ${platform_integrations.id} ASC
        LIMIT ${branchLimit}`
    );
  }

  const union = sql.join(
    branches.map(branch => sql`(${branch})`),
    sql` UNION `
  );

  return sql`WITH matched_ids AS (${union})
    SELECT
      ${platform_integrations.id} AS "id",
      ${platform_integrations.github_app_type} AS "appType",
      ${platform_integrations.platform_installation_id} AS "installationId",
      ${platform_integrations.platform_account_login} AS "accountLogin",
      ${platform_integrations.platform_account_id} AS "accountId",
      ${github_app_installations.github_app_type} AS "canonicalAppType",
      ${github_app_installations.installation_id} AS "canonicalInstallationId",
      ${github_app_installations.account_login} AS "canonicalAccountLogin",
      ${github_app_installations.account_id} AS "canonicalAccountId",
      ${platform_integrations.integration_status} AS "status",
      ${platform_integrations.suspended_at} AS "suspendedAt",
      ${platform_integrations.auth_invalid_at} AS "authInvalidAt",
      ${platform_integrations.updated_at} AS "updatedAt",
      ${kilocode_users.id} AS "userId",
      ${kilocode_users.google_user_name} AS "userName",
      ${organizations.id} AS "organizationId",
      ${organizations.name} AS "organizationName"
    FROM ${platform_integrations}
    LEFT JOIN ${github_app_installations}
      ON ${platform_integrations.github_installation_id} = ${github_app_installations.id}
    LEFT JOIN ${kilocode_users}
      ON ${platform_integrations.owned_by_user_id} = ${kilocode_users.id}
    LEFT JOIN ${organizations}
      ON ${platform_integrations.owned_by_organization_id} = ${organizations.id}
    WHERE ${platform_integrations.id} IN (SELECT "id" FROM matched_ids)
    ORDER BY ${platform_integrations.id} ASC
    LIMIT ${branchLimit}`;
}

export async function findGitHubOrganizationInstallationRecords(input: {
  organization: string;
  installationIds: string[];
  accountIds: string[];
}): Promise<{ records: LocalRecord[]; recordsTruncated: boolean }> {
  const query = buildFindGitHubOrganizationInstallationRecordsQuery(input);
  const { rows } = await db.execute<GitHubOrganizationInstallationLookupRow>(query);
  return mapGitHubOrganizationInstallationRows(rows);
}

const defaultDependencies: Dependencies = {
  getInstallation: lookupGitHubOrganizationInstallationForApp,
  findRecords: findGitHubOrganizationInstallationRecords,
  now: () => new Date(),
};

export async function lookupGitHubOrganizationInstallation(
  organization: string,
  dependencies: Dependencies = defaultDependencies
): Promise<GitHubOrganizationInstallationLookupResult> {
  const apps = await Promise.all(
    GITHUB_APP_TYPES.map(appType => dependencies.getInstallation(appType, organization))
  );
  const installations = apps.flatMap(app => (app.installation ? [app.installation] : []));
  const local = await dependencies.findRecords({
    organization,
    installationIds: installations.map(installation => installation.id),
    accountIds: installations.map(installation => installation.accountId),
  });
  const records: LocalRecord[] = local.records.map(record => {
    const liveInstallation = apps.find(
      app =>
        app.installation &&
        app.appType === (record.appType ?? 'standard') &&
        app.installation.id === record.installationId &&
        app.installation.accountId === record.accountId
    )?.installation;
    return {
      ...record,
      association: liveInstallation ? ('actual' as const) : ('candidate' as const),
    };
  });

  return {
    organization,
    checkedAt: dependencies.now().toISOString(),
    apps,
    records,
    recordsTruncated: local.recordsTruncated,
  };
}
