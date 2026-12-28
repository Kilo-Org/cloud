import { PgDialect } from 'drizzle-orm/pg-core';
import { GITHUB_APP_TYPES } from '@/lib/integrations/platforms/github/github-app-type';
import {
  buildFindGitHubOrganizationInstallationRecordsQuery,
  lookupGitHubOrganizationInstallation,
  mapGitHubOrganizationInstallationRows,
  type GitHubOrganizationInstallationLookupResult,
  type GitHubOrganizationInstallationLookupRow,
} from './github-installation-lookup';

const checkedAt = new Date('2026-09-03T15:00:00.000Z');

function record(
  overrides: Partial<GitHubOrganizationInstallationLookupResult['records'][number]> = {}
): GitHubOrganizationInstallationLookupResult['records'][number] {
  return {
    id: 'record-1',
    appType: 'standard',
    installationId: '101',
    accountLogin: 'acme',
    accountId: '501',
    status: 'active',
    suspendedAt: null,
    authInvalid: false,
    updatedAt: checkedAt.toISOString(),
    owner: { type: 'organization', id: 'owner-1', name: 'Acme' },
    association: 'candidate',
    ...overrides,
  };
}

function installed(appType: 'standard' | 'lite', id = '101', accountId = '501') {
  return {
    appType,
    status: 'installed' as const,
    installation: {
      id,
      accountId,
      accountLogin: 'acme',
      accountType: 'Organization',
      suspendedAt: null,
      repositorySelection: 'all',
    },
  };
}

describe('lookupGitHubOrganizationInstallation', () => {
  test('checks both apps, returns bounded local candidates, and marks only exact app/id/account matches actual', async () => {
    const getInstallation = jest.fn(async (appType: 'standard' | 'lite') =>
      appType === 'standard'
        ? installed('standard')
        : { appType, status: 'not_found' as const, reason: 'not_found_for_app' as const }
    );
    const findRecords = jest.fn().mockResolvedValue({
      records: [
        record(),
        record({ id: 'legacy', appType: null }),
        record({ id: 'wrong-app', appType: 'lite' }),
      ],
      recordsTruncated: true,
    });

    const result = await lookupGitHubOrganizationInstallation('acme', {
      getInstallation,
      findRecords,
      now: () => checkedAt,
    });

    expect(getInstallation).toHaveBeenCalledTimes(GITHUB_APP_TYPES.length);
    expect(getInstallation.mock.calls).toEqual(GITHUB_APP_TYPES.map(appType => [appType, 'acme']));
    expect(result.apps.map(app => app.appType)).toEqual(GITHUB_APP_TYPES);
    expect(findRecords).toHaveBeenCalledWith({
      organization: 'acme',
      installationIds: ['101'],
      accountIds: ['501'],
    });
    expect(result).toMatchObject({
      organization: 'acme',
      checkedAt: checkedAt.toISOString(),
      recordsTruncated: true,
      apps: [installed('standard'), { appType: 'lite', status: 'not_found' }],
    });
    expect(result.records.map(item => item.association)).toEqual(['actual', 'actual', 'candidate']);
  });

  test('retains an unknown app result and does not claim global absence', async () => {
    const result = await lookupGitHubOrganizationInstallation('acme', {
      getInstallation: async appType =>
        appType === 'standard'
          ? { appType, status: 'not_found', reason: 'not_found_for_app' }
          : { appType, status: 'unknown', reason: 'request_timeout' },
      findRecords: async () => ({ records: [], recordsTruncated: false }),
      now: () => checkedAt,
    });

    expect(result.apps).toEqual([
      { appType: 'standard', status: 'not_found', reason: 'not_found_for_app' },
      { appType: 'lite', status: 'unknown', reason: 'request_timeout' },
    ]);
  });

  test('returns only safe upstream reason codes', async () => {
    const upstreamMessage = 'token secret-value failed at internal-host';
    const result = await lookupGitHubOrganizationInstallation('acme', {
      getInstallation: async appType => ({ appType, status: 'unknown', reason: 'upstream_error' }),
      findRecords: async () => ({ records: [record()], recordsTruncated: false }),
      now: () => checkedAt,
    });

    expect(JSON.stringify(result)).not.toContain(upstreamMessage);
    expect(
      result.apps.every(app => app.status === 'unknown' && app.reason === 'upstream_error')
    ).toBe(true);
  });
});

function lookupRow(
  overrides: Partial<GitHubOrganizationInstallationLookupRow> = {}
): GitHubOrganizationInstallationLookupRow {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    appType: 'standard',
    installationId: 'legacy-installation',
    accountLogin: 'legacy-login',
    accountId: 'legacy-account',
    canonicalAppType: null,
    canonicalInstallationId: null,
    canonicalAccountLogin: null,
    canonicalAccountId: null,
    status: 'active',
    suspendedAt: null,
    authInvalidAt: null,
    updatedAt: '2026-09-03T15:00:00.000Z',
    userId: 'user-1',
    userName: 'Test User',
    organizationId: null,
    organizationName: null,
    ...overrides,
  };
}

function renderLookupQuery(input: {
  organization: string;
  installationIds: string[];
  accountIds: string[];
}) {
  const dialect = new PgDialect();
  return dialect.sqlToQuery(buildFindGitHubOrganizationInstallationRecordsQuery(input));
}

describe('buildFindGitHubOrganizationInstallationRecordsQuery', () => {
  test('decomposes matches into bounded index-backed UNION branches with exact lower equality', () => {
    const query = renderLookupQuery({
      organization: 'Acme-Tools',
      installationIds: ['install-1', 'install-2'],
      accountIds: ['account-1'],
    });
    const sqlText = query.sql;

    expect(sqlText).toMatch(/WITH matched_ids AS \(/);
    expect(sqlText).not.toMatch(/\bilike\b/i);
    expect(sqlText).not.toContain(' UNION ALL ');
    expect(sqlText).toContain(' UNION ');

    const branches = sqlText.match(/\(SELECT[\s\S]*?LIMIT \$\d+\)/g) ?? [];
    expect(branches).toHaveLength(6);

    for (const branch of branches) {
      expect(branch).toContain(`"platform_integrations"."platform" = 'github'`);
      expect(branch).toMatch(/ORDER BY "platform_integrations"\."id" ASC/);
      const limitMatch = branch.match(/LIMIT \$(\d+)\)$/);
      expect(limitMatch).not.toBeNull();
      expect(query.params[Number(limitMatch?.[1]) - 1]).toBe(101);
    }

    const legacyLoginParam = sqlText.match(
      /lower\("platform_integrations"\."platform_account_login"\) = lower\(\$(\d+)\)/
    );
    expect(legacyLoginParam).not.toBeNull();
    expect(query.params[Number(legacyLoginParam?.[1]) - 1]).toBe('Acme-Tools');

    const canonicalLoginParam = sqlText.match(
      /lower\("github_app_installations"\."account_login"\) = lower\(\$(\d+)\)/
    );
    expect(canonicalLoginParam).not.toBeNull();
    expect(query.params[Number(canonicalLoginParam?.[1]) - 1]).toBe('Acme-Tools');
    expect(sqlText).toContain('"platform_integrations"."platform_account_login" is not null');
    expect(sqlText).toContain('"github_app_installations"."account_login" is not null');
    expect(sqlText).toContain('"platform_integrations"."platform_installation_id" is not null');
    expect(sqlText).toContain('"platform_integrations"."platform_account_id" is not null');
    expect(sqlText).toContain('"github_app_installations"."account_id" is not null');
    const appTypeIn = sqlText.match(
      /"github_app_installations"\."github_app_type" in \((\$\d+), (\$\d+)\)/
    );
    expect(appTypeIn).not.toBeNull();
    expect([
      query.params[Number(appTypeIn?.[1].slice(1)) - 1],
      query.params[Number(appTypeIn?.[2].slice(1)) - 1],
    ]).toEqual([...GITHUB_APP_TYPES]);
    expect(sqlText).not.toContain(' OR ');

    expect(sqlText).toContain(
      'WHERE "platform_integrations"."id" IN (SELECT "id" FROM matched_ids)'
    );
    expect(sqlText).toMatch(/ORDER BY "platform_integrations"\."id" ASC\s+LIMIT \$\d+$/);
    expect(query.params.at(-1)).toBe(101);
  });

  test('keeps only the two login branches when no installation or account IDs are supplied', () => {
    const query = renderLookupQuery({
      organization: 'acme',
      installationIds: [],
      accountIds: [],
    });

    const branches = query.sql.match(/\(SELECT[\s\S]*?LIMIT \$\d+\)/g) ?? [];
    expect(branches).toHaveLength(2);
    expect(query.params).not.toContain('install-1');
    expect(query.params).not.toContain('account-1');
  });
});

describe('mapGitHubOrganizationInstallationRows', () => {
  test('prefers canonical identity and projects owner data without metadata or email', () => {
    const result = mapGitHubOrganizationInstallationRows([
      lookupRow({
        canonicalAppType: 'lite',
        canonicalInstallationId: 'canonical-installation',
        canonicalAccountLogin: 'Canonical-Account',
        canonicalAccountId: 'canonical-account',
        status: 'suspended',
        suspendedAt: '2026-09-03 15:00:00+00',
        authInvalidAt: '2026-09-04 15:00:00+00',
        organizationId: 'org-1',
        organizationName: 'Acme Org',
        userId: null,
        userName: null,
      }),
    ]);

    expect(result.recordsTruncated).toBe(false);
    expect(result.records).toEqual([
      {
        id: '00000000-0000-4000-8000-000000000001',
        appType: 'lite',
        installationId: 'canonical-installation',
        accountLogin: 'Canonical-Account',
        accountId: 'canonical-account',
        status: 'suspended',
        suspendedAt: '2026-09-03T15:00:00.000Z',
        authInvalid: true,
        updatedAt: '2026-09-03T15:00:00.000Z',
        owner: { type: 'organization', id: 'org-1', name: 'Acme Org' },
        association: 'candidate',
      },
    ]);
  });

  test('falls back to legacy fields, keeps user owner, and truncates after 100 rows', () => {
    const rows = Array.from({ length: 101 }, (_, index) =>
      lookupRow({
        id: `record-${String(index).padStart(3, '0')}`,
        appType: index === 0 ? null : 'standard',
        canonicalAppType: null,
        canonicalInstallationId: null,
        canonicalAccountLogin: null,
        canonicalAccountId: null,
      })
    );

    const result = mapGitHubOrganizationInstallationRows(rows);

    expect(result.records).toHaveLength(100);
    expect(result.recordsTruncated).toBe(true);
    expect(result.records[0]).toMatchObject({
      id: 'record-000',
      appType: null,
      installationId: 'legacy-installation',
      accountLogin: 'legacy-login',
      accountId: 'legacy-account',
      owner: { type: 'user', id: 'user-1', name: 'Test User' },
      association: 'candidate',
    });
    expect(result.records[0]).not.toHaveProperty('metadata');
    expect(result.records[0]?.owner).not.toHaveProperty('email');
  });
});
