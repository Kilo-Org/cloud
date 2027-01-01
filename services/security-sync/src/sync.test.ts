import { afterEach, describe, expect, it, vi } from 'vitest';
import { SecurityAuditLogAction } from '@kilocode/db/schema-types';
import { gitHubEgressFetchForOrganization } from './github-egress.js';
import { gitTokenServiceWithAuth } from './git-token-rpc-auth.js';
import { GitHubApiError, redactedRepoRef } from './log-redaction.js';
import {
  MAX_DEPENDABOT_ALERT_PAGES,
  MAX_DEPENDABOT_ALERTS_PER_REPO,
  SECURITY_SYNC_OWNER_BUDGET_MS,
  fetchAllDependabotAlerts,
  getOwnerConfig,
  isFindingEligibleForAutoAnalysis,
  selectRepositoriesForSync,
  syncAutoAnalysisQueueForFinding,
  syncOwner,
} from './sync.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type FakeDbOptions = {
  authInvalidAt?: string | null;
  repositories?: string[];
  /** Agent config returned by getOwnerConfig; default `{}`. */
  config?: Record<string, unknown>;
  runtimeState?: Record<string, unknown>;
  /** Default true; false makes the claim `returning()` yield zero rows. */
  claimAcquired?: boolean;
  /** Post-image of a successful claim; default `runtimeState`. */
  claimRuntimeState?: Record<string, unknown>;
  /** Default true; false makes the progress-write `returning()` yield zero rows. */
  writeAccepted?: boolean;
  /** Default true; false makes clear/freshness/release `returning()` yield zero rows. */
  terminalAccepted?: boolean;
  /** Runtime state returned by the deny/conflict read; default null (no row). */
  conflictRuntimeState?: Record<string, unknown> | null;
  /** Default false; true makes getOwnerConfig's first select return no row. */
  configMissing?: boolean;
  /** GitHub App type returned by the integration select; default `'standard'`. */
  githubAppType?: 'standard' | 'lite';
};

function createFakeDb(options: FakeDbOptions = {}) {
  const repositories = options.repositories ?? ['acme/widgets'];
  const sets: Array<Record<string, unknown>> = [];
  const wheres: string[] = [];
  const selectWheres: string[] = [];
  const inserts: Array<Record<string, unknown>> = [];
  let selectCount = 0;
  let updateCount = 0;
  let conflictReadArmed = false;

  const selection = {
    limit: async () => {
      if (conflictReadArmed) {
        conflictReadArmed = false;
        return options.conflictRuntimeState
          ? [{ runtime_state: options.conflictRuntimeState }]
          : [];
      }
      selectCount++;
      if (selectCount === 1) {
        if (options.configMissing) return [];
        return [
          {
            id: 'agent-config',
            config: options.config ?? {},
            revision: 1,
            runtime_state: options.runtimeState ?? {},
          },
        ];
      }
      if (selectCount === 2) {
        return [
          {
            id: 'integration-1',
            platform_installation_id: 'installation-1',
            permissions: { vulnerability_alerts: 'read' },
            repositories: repositories.map((full_name, index) => ({
              id: index + 1,
              full_name,
            })),
            authInvalidAt: options.authInvalidAt ?? null,
            githubAppType: options.githubAppType ?? 'standard',
          },
        ];
      }
      return [];
    },
    orderBy: () => selection,
    for: async () => [],
  };

  const updateReturning = (
    values: Record<string, unknown>,
    isClaim: boolean
  ): Array<Record<string, unknown>> => {
    if (typeof values.auth_invalid_reason === 'string') return [{ id: 'integration-1' }];
    if (isClaim) {
      if (options.claimAcquired === false) {
        conflictReadArmed = true;
        return [];
      }
      return [{ runtimeState: options.claimRuntimeState ?? options.runtimeState ?? {} }];
    }
    if (isProgressWrite(values)) {
      if (options.writeAccepted === false) {
        conflictReadArmed = true;
        return [];
      }
      return [{}];
    }
    if (options.terminalAccepted === false) {
      conflictReadArmed = true;
      return [];
    }
    return [{}];
  };

  const db = {
    select: () => ({
      from: () => ({
        leftJoin: () => ({
          where: (condition: unknown) => {
            selectWheres.push(sqlToText(condition));
            return selection;
          },
        }),
        where: () => selection,
      }),
    }),
    update: () => {
      updateCount++;
      const isClaim = updateCount === 1;
      return {
        set: (values: Record<string, unknown>) => {
          sets.push(values);
          return {
            where: (condition: unknown) => {
              wheres.push(sqlToText(condition));
              return {
                returning: async () => updateReturning(values, isClaim),
                then: (
                  resolve: (value: undefined) => unknown,
                  reject?: (error: unknown) => unknown
                ) => Promise.resolve(undefined).then(resolve, reject),
              };
            },
          };
        },
      };
    },
    insert: () => ({
      values: (values: Record<string, unknown>) => {
        inserts.push(values);
        return { onConflictDoUpdate: async () => undefined };
      },
    }),
    delete: () => ({ where: async () => undefined }),
    execute: async (_query?: unknown): Promise<{ rows: Record<string, unknown>[] }> => ({
      rows: [],
    }),
    transaction: async (callback: (transaction: unknown) => Promise<unknown>) => callback(db),
  };

  return { db, sets, wheres, selectWheres, inserts, selectCount: () => selectCount };
}

function isProgressWrite(values: Record<string, unknown>): boolean {
  return (
    values.runtime_state != null &&
    typeof values.runtime_state === 'object' &&
    sqlToText(values.runtime_state).includes('jsonb_agg')
  );
}

/** Flattens a Drizzle SQL object into text, including bound parameter values. */
function sqlToText(node: unknown): string {
  const parts: string[] = [];
  collectSqlParts(node, parts);
  return parts.join('');
}

function collectSqlParts(node: unknown, parts: string[]): void {
  if (node == null) return;
  if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') {
    parts.push(String(node));
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectSqlParts(item, parts);
    return;
  }
  if (typeof node === 'object') {
    const record = node as {
      queryChunks?: unknown;
      value?: unknown;
      name?: unknown;
      [key: symbol]: unknown;
    };
    if (Array.isArray(record.queryChunks)) {
      collectSqlParts(record.queryChunks, parts);
      return;
    }
    if (Array.isArray(record.value)) {
      collectSqlParts(record.value, parts);
      return;
    }
    if ('value' in record && (record.value == null || typeof record.value !== 'object')) {
      parts.push(String(record.value));
      return;
    }
    if (typeof record.name === 'string') {
      parts.push(record.name);
    }
    for (const symbol of Object.getOwnPropertySymbols(record)) {
      const value = record[symbol];
      if (typeof value === 'string') parts.push(value);
    }
  }
}

function runtimeStateSqlText(entry: Record<string, unknown>): string {
  return sqlToText(entry.runtime_state);
}

function createGitTokenService() {
  return { getToken: vi.fn(async () => 'github-token') };
}

function stubFetch(response: Response | (() => Response)) {
  const fetchStub = vi.fn(async () => (typeof response === 'function' ? response() : response));
  vi.stubGlobal('fetch', fetchStub);
  return fetchStub;
}

function createFindingUpsertRow(sourceId: string) {
  return {
    eligible: true,
    matched: false,
    findingId: `00000000-0000-4000-8000-${sourceId.padStart(12, '0')}`,
    wasInserted: true,
    previousStatus: null,
    previousSeverity: null,
    effectiveStatus: 'open',
    effectiveSeverity: 'high',
    findingCreatedAt: '2026-05-18T10:00:00.000Z',
    ownedByUserId: 'user-1',
    ownedByOrganizationId: null,
    source: 'dependabot',
    sourceId,
    repoFullName: 'acme/widgets',
    title: 'Prototype pollution in lodash',
    packageName: 'lodash',
    packageEcosystem: 'npm',
    manifestPath: 'package.json',
    patchedVersion: '4.17.21',
    ghsaId: 'GHSA-1234-5678-90ab',
    cveId: null,
    cweIds: ['CWE-1321'],
    cvssScore: '7.5',
    dependabotHtmlUrl: 'https://github.com/acme/widgets/security/dependabot/23',
    firstDetectedAt: '2026-05-18T10:00:00.000Z',
    fixedAt: null,
    slaDueAt: '2026-06-17T10:00:00.000Z',
  };
}

function installFindingUpsertMocks(db: object, options: { firstSourceId?: number } = {}) {
  let nextSourceId = options.firstSourceId ?? 1;
  const upsertQueries: string[] = [];
  const mutableDb = db as unknown as {
    execute: (query: unknown) => Promise<{ rows: unknown[] }>;
    insert: () => {
      values: () => {
        onConflictDoNothing: () => { returning: () => Promise<Array<{ id: string }>> };
        onConflictDoUpdate: () => Promise<undefined>;
      };
    };
  };
  mutableDb.execute = async query => {
    const text = sqlToText(query);
    if (text.includes('legacyPresent')) {
      return { rows: [{ adopted: false, eligible: true, legacyPresent: false }] };
    }
    if (text.includes('wasInserted') && text.includes('FROM upserted')) {
      upsertQueries.push(text);
      const sourceId = String(nextSourceId++);
      return { rows: [createFindingUpsertRow(sourceId)] };
    }
    return { rows: [] };
  };
  mutableDb.insert = () => ({
    values: () => ({
      onConflictDoNothing: () => ({ returning: async () => [{ id: 'row-1' }] }),
      onConflictDoUpdate: async () => undefined,
    }),
  });
  return { upsertQueries };
}

function createDependabotAlert(overrides: Record<string, unknown> = {}) {
  return {
    number: 23,
    state: 'open',
    dependency: {
      package: { ecosystem: 'npm', name: 'lodash' },
      manifest_path: 'package.json',
      scope: 'runtime',
    },
    security_advisory: {
      ghsa_id: 'GHSA-1234-5678-90ab',
      cve_id: null,
      summary: 'Prototype pollution in lodash',
      description: 'A vulnerable lodash version allows prototype pollution.',
      severity: 'high',
      cvss: { score: 7.5, vector_string: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' },
      cwes: [{ cwe_id: 'CWE-1321', name: 'Improperly Controlled Modification' }],
    },
    security_vulnerability: {
      vulnerable_version_range: '< 4.17.21',
      first_patched_version: { identifier: '4.17.21' },
    },
    created_at: '2026-05-18T10:00:00Z',
    updated_at: '2026-05-18T10:00:00Z',
    fixed_at: null,
    dismissed_at: null,
    dismissed_by: null,
    dismissed_reason: null,
    dismissed_comment: null,
    html_url: 'https://github.com/acme/widgets/security/dependabot/23',
    url: 'https://api.github.com/repos/acme/widgets/dependabot/alerts/23',
    ...overrides,
  };
}

describe('getOwnerConfig permission SQL', () => {
  it('uses the canonical vulnerability_alerts read/write predicate for sync eligibility', async () => {
    const { db, selectWheres } = createFakeDb();

    await getOwnerConfig(db as never, { userId: 'user-1' });

    expect(
      selectWheres.some(text => text.includes("->>'vulnerability_alerts' IN ('read', 'write')"))
    ).toBe(true);
  });
});

describe('selectRepositoriesForSync', () => {
  it('allows a manual repository command to target an accessible repo outside configured sync selection', () => {
    const repositories = selectRepositoriesForSync(
      {
        repositories: ['kilo/configured'],
        repoNameToId: new Map([
          ['kilo/configured', 1],
          ['kilo/requested', 2],
        ]),
      },
      'kilo/requested'
    );

    expect(repositories).toEqual(['kilo/requested']);
  });
});

describe('Worker GitHub auth-invalid sync', () => {
  it('accepts Dependabot alerts with nullable advisory fields', async () => {
    const alert = createDependabotAlert({
      security_advisory: {
        ...createDependabotAlert().security_advisory,
        cvss: { score: 7.5, vector_string: null },
      },
      security_vulnerability: {
        vulnerable_version_range: '< 4.17.21',
        first_patched_version: null,
      },
    });
    stubFetch(new Response(JSON.stringify([alert]), { status: 200 }));

    await expect(fetchAllDependabotAlerts('github-token', 23)).resolves.toEqual({
      status: 'success',
      alerts: [alert],
    });
  });

  it('classifies a direct GitHub 401 as auth_invalid', async () => {
    stubFetch(new Response('Bad credentials', { status: 401 }));

    await expect(fetchAllDependabotAlerts('github-token', 23)).resolves.toEqual({
      status: 'auth_invalid',
    });
  });

  const permanentRefusals: Array<
    [label: string, status: number, body: string, expected: Record<string, unknown>]
  > = [
    ['404 Not Found', 404, 'Not Found', { status: 'repo_not_found' }],
    ['451 legal block', 451, 'Unavailable For Legal Reasons', { status: 'access_blocked' }],
    [
      '403 repository access blocked',
      403,
      JSON.stringify({ message: 'Repository access blocked' }),
      { status: 'access_blocked' },
    ],
    [
      '422 Dependabot alerts are disabled',
      422,
      JSON.stringify({ message: 'Dependabot alerts are disabled for this repository.' }),
      { status: 'alerts_disabled', httpStatus: 422, reason: 'dependabot_alerts_disabled' },
    ],
    [
      '403 permission denied',
      403,
      JSON.stringify({ message: 'Resource not accessible by integration' }),
      { status: 'permission_denied', httpStatus: 403 },
    ],
  ];
  it.each(permanentRefusals)(
    'classifies permanent GitHub %s without throwing',
    async (_label, status, body, expected) => {
      stubFetch(new Response(body, { status }));

      await expect(fetchAllDependabotAlerts('github-token', 23)).resolves.toEqual(expected);
    }
  );

  it.each<{ label: string; headers: Record<string, string>; body: string }>([
    {
      label: 'zero remaining rate limit header',
      headers: { 'x-ratelimit-remaining': '0' },
      body: JSON.stringify({ message: 'You have exceeded a secondary rate limit' }),
    },
    {
      label: 'retry-after header',
      headers: { 'retry-after': '60' },
      body: JSON.stringify({ message: 'Resource not accessible by integration' }),
    },
    {
      label: 'secondary rate limit body without headers',
      headers: {},
      body: JSON.stringify({ message: 'You have exceeded a secondary rate limit' }),
    },
  ])(
    'keeps retryable GitHub 403 rate limits throwing a typed error ($label)',
    async ({ headers, body }) => {
      stubFetch(new Response(body, { status: 403, headers }));

      const error = await fetchAllDependabotAlerts('github-token', 23).then(
        () => null,
        (thrown: unknown) => thrown
      );

      expect(error).toBeInstanceOf(GitHubApiError);
      expect(error).toMatchObject({
        status: 403,
        operation: 'fetch_dependabot_alerts',
      });
    }
  );

  it('throws a typed GitHub API error carrying status and operation only', async () => {
    stubFetch(new Response('Service unavailable. token=ghp_secret_token', { status: 502 }));

    const error = await fetchAllDependabotAlerts('github-token', 23).then(
      () => null,
      (thrown: unknown) => thrown
    );

    expect(error).toBeInstanceOf(GitHubApiError);
    if (!(error instanceof GitHubApiError)) throw new Error('expected GitHubApiError');
    expect(error).toMatchObject({
      name: 'GitHubApiError',
      message: 'GitHub API error 502 for repository 23',
      status: 502,
      operation: 'fetch_dependabot_alerts',
    });
    const serialized = JSON.stringify({
      name: error.name,
      message: error.message,
      status: error.status,
      operation: error.operation,
    });
    expect(serialized).not.toContain('Service unavailable');
    expect(serialized).not.toContain('ghp_secret_token');
  });

  it('reads the alerts through the egress fetch when the caller passes one', async () => {
    const alert = createDependabotAlert();
    const globalFetch = stubFetch(new Response('unexpected direct call', { status: 500 }));
    const egressFetch = vi.fn(async () => new Response(JSON.stringify([alert]), { status: 200 }));

    await expect(fetchAllDependabotAlerts('github-token', 23, egressFetch)).resolves.toEqual({
      status: 'success',
      alerts: [alert],
    });

    expect(egressFetch).toHaveBeenCalledWith(
      'https://api.github.com/repositories/23/dependabot/alerts?per_page=100',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer github-token' }),
      })
    );
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it('stops Dependabot pagination immediately when deadlineAt expires between pages', async () => {
    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValueOnce(2_000);
    const alert = createDependabotAlert();
    const fetchStub = vi.fn(async () => {
      return new Response(JSON.stringify([alert]), {
        status: 200,
        headers: {
          link: '<https://api.github.com/repositories/23/dependabot/alerts?per_page=100&after=cursor2>; rel="next"',
        },
      });
    });

    await expect(
      fetchAllDependabotAlerts('github-token', 23, fetchStub, { deadlineAt: 1_500 })
    ).resolves.toEqual({
      status: 'budget_exhausted',
      alerts: [alert],
      nextPageUrl:
        'https://api.github.com/repositories/23/dependabot/alerts?per_page=100&after=cursor2',
      pagesFetched: 1,
    });
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it('persists progress and resumes pagination cursor across budget chunks without SYNC_NO_PROGRESS', async () => {
    const page2Url =
      'https://api.github.com/repositories/1/dependabot/alerts?per_page=100&after=cursor2';
    const alert1 = createDependabotAlert({
      number: 1,
      html_url: 'https://github.com/acme/widgets/security/dependabot/1',
      url: 'https://api.github.com/repos/acme/widgets/dependabot/alerts/1',
    });
    const alert2 = createDependabotAlert({
      number: 2,
      html_url: 'https://github.com/acme/widgets/security/dependabot/2',
      url: 'https://api.github.com/repos/acme/widgets/dependabot/alerts/2',
    });

    // Chunk 0: budget expires right after page 1 returns.
    const { db: db1, sets: sets1 } = createFakeDb({ repositories: ['acme/widgets'] });
    installFindingUpsertMocks(db1, { firstSourceId: 1 });
    const service = createGitTokenService();
    const gitTokenService = gitTokenServiceWithAuth({ GIT_TOKEN_SERVICE: service as never });
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const chunk0Fetch = stubFetch(() => {
      now += 2_000;
      return new Response(JSON.stringify([alert1]), {
        status: 200,
        headers: { link: `<${page2Url}>; rel="next"` },
      });
    });

    const chunk0Result = await syncOwner({
      db: db1 as never,
      gitTokenService,
      owner: { userId: 'user-1' },
      runId: 'run-page-resume',
      budgetMs: 1_500,
    });

    expect(chunk0Fetch).toHaveBeenCalledTimes(1);
    expect(chunk0Result).toMatchObject({
      synced: 1,
      errors: 0,
      exhaustedBudget: true,
      remainingRepoCount: 1,
    });
    expect(chunk0Result.noProgress).toBeUndefined();
    const writeSql = sets1.map(runtimeStateSqlText).find(text => text.includes('nextPageUrl'));
    expect(writeSql).toContain(`"nextPageUrl":"${page2Url}"`);
    expect(writeSql).toContain('"pagesFetched":1');
    expect(writeSql).toContain('"noProgressChunks":0');

    // Chunk 1: resumes from page2Url and finishes cleanly.
    const { db: db2 } = createFakeDb({
      repositories: ['acme/widgets'],
      runtimeState: {
        sync_run: {
          runId: 'run-page-resume',
          completedRepos: [],
          staleRepos: [],
          authInvalidRepos: [],
          synced: 1,
          errors: 0,
          skipped: 0,
          authInvalid: 0,
          reauthRequired: false,
          noProgressChunks: 0,
          partialRepo: {
            repoFullName: 'acme/widgets',
            processedSourceIds: ['1'],
            errors: 0,
            nextPageUrl: page2Url,
            pagesFetched: 1,
          },
        },
      },
    });
    installFindingUpsertMocks(db2, { firstSourceId: 2 });
    const chunk1Fetch = stubFetch(new Response(JSON.stringify([alert2]), { status: 200 }));

    const chunk1Result = await syncOwner({
      db: db2 as never,
      gitTokenService,
      owner: { userId: 'user-1' },
      runId: 'run-page-resume',
      budgetMs: 60_000,
    });

    expect(chunk1Fetch).toHaveBeenCalledWith(page2Url, expect.anything());
    expect(chunk1Result).toMatchObject({
      synced: 2,
      errors: 0,
      exhaustedBudget: false,
      remainingRepoCount: 0,
    });
  });

  it('does not double-count alreadyProcessedSourceIds against MAX_DEPENDABOT_ALERTS_PER_REPO on no-cursor resume', async () => {
    const processedSourceIds = Array.from(
      { length: MAX_DEPENDABOT_ALERTS_PER_REPO - 1 },
      (_, index) => String(index + 1)
    );
    const { db } = createFakeDb({
      repositories: ['acme/widgets'],
      runtimeState: {
        sync_run: {
          runId: 'run-no-cursor-resume',
          completedRepos: [],
          staleRepos: [],
          authInvalidRepos: [],
          synced: processedSourceIds.length,
          errors: 0,
          skipped: 0,
          authInvalid: 0,
          reauthRequired: false,
          noProgressChunks: 0,
          partialRepo: {
            repoFullName: 'acme/widgets',
            processedSourceIds,
            errors: 0,
          },
        },
      },
    });
    installFindingUpsertMocks(db, { firstSourceId: MAX_DEPENDABOT_ALERTS_PER_REPO });
    const service = createGitTokenService();
    const gitTokenService = gitTokenServiceWithAuth({ GIT_TOKEN_SERVICE: service as never });
    // Refetch includes an already-processed alert (1) plus the final unique alert (10000),
    // totaling exactly MAX_DEPENDABOT_ALERTS_PER_REPO distinct alerts across both passes.
    const alerts = [1, MAX_DEPENDABOT_ALERTS_PER_REPO].map(number =>
      createDependabotAlert({
        number,
        html_url: `https://github.com/acme/widgets/security/dependabot/${number}`,
        url: `https://api.github.com/repos/acme/widgets/dependabot/alerts/${number}`,
      })
    );
    stubFetch(new Response(JSON.stringify(alerts), { status: 200 }));

    const result = await syncOwner({
      db: db as never,
      gitTokenService,
      owner: { userId: 'user-1' },
      runId: 'run-no-cursor-resume',
      budgetMs: 60_000,
    });

    expect(result).toMatchObject({
      synced: processedSourceIds.length + 1,
      errors: 0,
      exhaustedBudget: false,
      remainingRepoCount: 0,
    });
  });

  it('does not double-count re-read alerts against MAX_DEPENDABOT_ALERTS_PER_REPO on cursor resume after mid-batch stop', async () => {
    const resumeUrl =
      'https://api.github.com/repositories/1/dependabot/alerts?per_page=100&after=mid-batch-cursor';
    const processedSourceIds = Array.from(
      { length: MAX_DEPENDABOT_ALERTS_PER_REPO - 1 },
      (_, index) => String(index + 1)
    );
    const { db } = createFakeDb({
      repositories: ['acme/widgets'],
      runtimeState: {
        sync_run: {
          runId: 'run-cursor-overlap-resume',
          completedRepos: [],
          staleRepos: [],
          authInvalidRepos: [],
          synced: processedSourceIds.length,
          errors: 0,
          skipped: 0,
          authInvalid: 0,
          reauthRequired: false,
          noProgressChunks: 0,
          partialRepo: {
            repoFullName: 'acme/widgets',
            processedSourceIds,
            errors: 0,
            nextPageUrl: resumeUrl,
            pagesFetched: 10,
          },
        },
      },
    });
    installFindingUpsertMocks(db, { firstSourceId: MAX_DEPENDABOT_ALERTS_PER_REPO });
    const service = createGitTokenService();
    const gitTokenService = gitTokenServiceWithAuth({ GIT_TOKEN_SERVICE: service as never });
    // Cursor resumes at a batch containing 2 already-processed IDs plus 1 new ID (10,000 unique total).
    const alerts = [
      MAX_DEPENDABOT_ALERTS_PER_REPO - 2,
      MAX_DEPENDABOT_ALERTS_PER_REPO - 1,
      MAX_DEPENDABOT_ALERTS_PER_REPO,
    ].map(number =>
      createDependabotAlert({
        number,
        html_url: `https://github.com/acme/widgets/security/dependabot/${number}`,
        url: `https://api.github.com/repos/acme/widgets/dependabot/alerts/${number}`,
      })
    );
    stubFetch(new Response(JSON.stringify(alerts), { status: 200 }));

    const result = await syncOwner({
      db: db as never,
      gitTokenService,
      owner: { userId: 'user-1' },
      runId: 'run-cursor-overlap-resume',
      budgetMs: 60_000,
    });

    expect(result).toMatchObject({
      synced: processedSourceIds.length + 1,
      errors: 0,
      exhaustedBudget: false,
      remainingRepoCount: 0,
    });
  });

  it('persists advanced cursor and counts progress when an empty page hits budget_exhausted', async () => {
    const page2Url =
      'https://api.github.com/repositories/1/dependabot/alerts?per_page=100&after=empty-cursor2';
    const { db, sets } = createFakeDb({
      repositories: ['acme/widgets'],
      runtimeState: {
        sync_run: {
          runId: 'run-empty-page-cursor',
          completedRepos: [],
          staleRepos: [],
          authInvalidRepos: [],
          synced: 0,
          errors: 0,
          skipped: 0,
          authInvalid: 0,
          reauthRequired: false,
          noProgressChunks: 1,
        },
      },
    });
    const service = createGitTokenService();
    const gitTokenService = gitTokenServiceWithAuth({ GIT_TOKEN_SERVICE: service as never });
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    stubFetch(() => {
      now += 2_000;
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { link: `<${page2Url}>; rel="next"` },
      });
    });

    const result = await syncOwner({
      db: db as never,
      gitTokenService,
      owner: { userId: 'user-1' },
      runId: 'run-empty-page-cursor',
      budgetMs: 1_500,
    });

    expect(result).toMatchObject({
      synced: 0,
      errors: 0,
      exhaustedBudget: true,
      remainingRepoCount: 1,
    });
    expect(result.noProgress).toBeUndefined();
    const writeSql = sets.map(runtimeStateSqlText).find(text => text.includes('nextPageUrl'));
    expect(writeSql).toContain(`"nextPageUrl":"${page2Url}"`);
    expect(writeSql).toContain('"pagesFetched":1');
    expect(writeSql).toContain('"noProgressChunks":0');
  });

  it('bounds finding processing after pagination pauses and preserves cursor when stopped mid-batch', async () => {
    const page2Url =
      'https://api.github.com/repositories/1/dependabot/alerts?per_page=100&after=mid-batch-p2';
    const { db, sets } = createFakeDb({ repositories: ['acme/widgets'] });
    installFindingUpsertMocks(db, { firstSourceId: 1 });
    const service = createGitTokenService();
    const gitTokenService = gitTokenServiceWithAuth({ GIT_TOKEN_SERVICE: service as never });
    const alerts = [1, 2, 3].map(number =>
      createDependabotAlert({
        number,
        html_url: `https://github.com/acme/widgets/security/dependabot/${number}`,
        url: `https://api.github.com/repos/acme/widgets/dependabot/alerts/${number}`,
      })
    );
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    stubFetch(() => {
      now += 2_000;
      return new Response(JSON.stringify(alerts), {
        status: 200,
        headers: { link: `<${page2Url}>; rel="next"` },
      });
    });
    const originalTransaction = db.transaction;
    const clockedDb = {
      ...db,
      transaction: async (callback: (transaction: unknown) => Promise<unknown>) => {
        now += 40_000;
        return originalTransaction(callback);
      },
    };

    const result = await syncOwner({
      db: clockedDb as never,
      gitTokenService,
      owner: { userId: 'user-1' },
      runId: 'run-mid-batch-bound',
      budgetMs: 1_500,
    });

    expect(result).toMatchObject({
      synced: 1,
      errors: 0,
      exhaustedBudget: true,
      remainingRepoCount: 1,
    });
    const writeSql = sets
      .map(runtimeStateSqlText)
      .find(text => text.includes('processedSourceIds'));
    expect(writeSql).toContain('"processedSourceIds":["1"]');
    // Must NOT advance cursor past page 1 because alerts 2 and 3 were not processed yet.
    expect(writeSql).not.toContain(page2Url);
  });

  it('returns alert_limit_exceeded when pagination exceeds maxPages or maxAlerts', async () => {
    expect(MAX_DEPENDABOT_ALERT_PAGES).toBeGreaterThan(0);
    expect(MAX_DEPENDABOT_ALERTS_PER_REPO).toBeGreaterThan(0);

    const alert1 = createDependabotAlert({ number: 1 });
    const alert2 = createDependabotAlert({ number: 2 });
    const pageLimitedFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify([alert1]), {
          status: 200,
          headers: {
            link: '<https://api.github.com/repositories/23/dependabot/alerts?per_page=100&after=p2>; rel="next"',
          },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify([alert2]), {
          status: 200,
          headers: {
            link: '<https://api.github.com/repositories/23/dependabot/alerts?per_page=100&after=p3>; rel="next"',
          },
        })
      );

    await expect(
      fetchAllDependabotAlerts('github-token', 23, pageLimitedFetch, { maxPages: 2 })
    ).resolves.toEqual({
      status: 'alert_limit_exceeded',
      fetchedPages: 2,
      fetchedAlerts: 2,
    });
    expect(pageLimitedFetch).toHaveBeenCalledTimes(2);

    const alertCapFetch = vi.fn(
      async () => new Response(JSON.stringify([alert1, alert2]), { status: 200 })
    );
    await expect(
      fetchAllDependabotAlerts('github-token', 23, alertCapFetch, { maxAlerts: 1 })
    ).resolves.toEqual({
      status: 'alert_limit_exceeded',
      fetchedPages: 1,
      fetchedAlerts: 2,
    });
  });

  it('fails repo sync explicitly when pagination exceeds the maximum page cap', async () => {
    const { db } = createFakeDb({ repositories: ['acme/widgets'] });
    const service = createGitTokenService();
    const gitTokenService = gitTokenServiceWithAuth({ GIT_TOKEN_SERVICE: service as never });
    const alert = createDependabotAlert();
    let page = 0;
    const fetchStub = stubFetch(() => {
      page += 1;
      return new Response(JSON.stringify([alert]), {
        status: 200,
        headers: {
          link: `<https://api.github.com/repositories/1/dependabot/alerts?per_page=100&after=p${page + 1}>; rel="next"`,
        },
      });
    });

    const result = await syncOwner({
      db: db as never,
      gitTokenService,
      owner: { userId: 'user-1' },
      runId: 'run-limit-exceeded',
    });

    expect(fetchStub).toHaveBeenCalledTimes(MAX_DEPENDABOT_ALERT_PAGES);
    expect(result.errors).toBe(1);
    expect(result.synced).toBe(0);
  });

  it('reuses one installation token RPC across a multi-repository sync', async () => {
    const { db } = createFakeDb({ repositories: ['acme/widgets', 'acme/api'] });
    const service = createGitTokenService();
    const gitTokenService = gitTokenServiceWithAuth({ GIT_TOKEN_SERVICE: service as never });
    const fetchStub = stubFetch(() => new Response(JSON.stringify([]), { status: 200 }));

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-1',
      })
    ).resolves.toMatchObject({ errors: 0 });

    expect(fetchStub).toHaveBeenCalledTimes(2);
    expect(service.getToken).toHaveBeenCalledTimes(1);
  });

  it('invalidates the cached installation token after a GitHub 401', async () => {
    const { db } = createFakeDb({ repositories: ['acme/widgets', 'acme/api'] });
    const service = createGitTokenService();
    const gitTokenService = gitTokenServiceWithAuth({ GIT_TOKEN_SERVICE: service as never });
    const invalidate = vi.spyOn(gitTokenService, 'invalidateToken');
    stubFetch(() => new Response('Bad credentials', { status: 401 }));

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-1',
      })
    ).resolves.toMatchObject({ authInvalid: 1 });

    expect(invalidate).toHaveBeenCalledWith('installation-1', 'standard', 'integration-1', true);
    await gitTokenService.getToken('installation-1', 'standard', 'integration-1', true);
    expect(service.getToken).toHaveBeenCalledTimes(2);
  });

  it('invalidates the cached lite installation token after a GitHub 401', async () => {
    const { db } = createFakeDb({
      repositories: ['acme/widgets', 'acme/api'],
      githubAppType: 'lite',
    });
    const service = createGitTokenService();
    const gitTokenService = gitTokenServiceWithAuth({ GIT_TOKEN_SERVICE: service as never });
    const invalidate = vi.spyOn(gitTokenService, 'invalidateToken');
    stubFetch(() => new Response('Bad credentials', { status: 401 }));

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-1',
      })
    ).resolves.toMatchObject({ authInvalid: 1 });

    expect(service.getToken).toHaveBeenCalledTimes(1);
    expect(service.getToken).toHaveBeenNthCalledWith(
      1,
      'installation-1',
      'lite',
      'integration-1',
      true
    );
    expect(invalidate).toHaveBeenCalledWith('installation-1', 'lite', 'integration-1', true);
    await gitTokenService.getToken('installation-1', 'lite', 'integration-1', true);
    expect(service.getToken).toHaveBeenCalledTimes(2);
  });

  it('persists the first GitHub 401 and stops syncing remaining repos', async () => {
    const { db, sets, wheres } = createFakeDb({ repositories: ['acme/widgets', 'acme/api'] });
    const gitTokenService = createGitTokenService();
    const fetchStub = stubFetch(new Response('Bad credentials', { status: 401 }));

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-1',
      })
    ).resolves.toMatchObject({
      authInvalid: 1,
      authInvalidRepos: ['acme/widgets'],
      reauthRequired: true,
      errors: 0,
    });

    expect(fetchStub).toHaveBeenCalledTimes(1);
    expect(gitTokenService.getToken).toHaveBeenCalledWith(
      'installation-1',
      'standard',
      'integration-1',
      true
    );
    expect(sets).toContainEqual(
      expect.objectContaining({ auth_invalid_reason: 'github_dependabot_401' })
    );
    expect(sets.some(entry => runtimeStateSqlText(entry).includes('last_synced_at'))).toBe(false);
    const releaseIndex = sets.findIndex(entry =>
      runtimeStateSqlText(entry).includes("- 'sync_lease'")
    );
    expect(releaseIndex).toBeGreaterThanOrEqual(0);
    expect(wheres[releaseIndex]).toContain('sync_lease');
    expect(wheres[releaseIndex]).toContain("->>'runId'");
    expect(wheres[releaseIndex]).toContain('chunkIndex');
  });

  it('records a permanent GitHub 403 permission denial and completes the owner sync without retrying', async () => {
    const { db, inserts, sets } = createFakeDb({ repositories: ['acme/widgets'] });
    const gitTokenService = createGitTokenService();
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubFetch(
      new Response(JSON.stringify({ message: 'Resource not accessible by integration' }), {
        status: 403,
      })
    );

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-1',
      })
    ).resolves.toMatchObject({
      errors: 1,
      synced: 0,
      skipped: 0,
      staleRepos: [],
    });

    expect(inserts).toContainEqual(
      expect.objectContaining({
        repo_full_name: 'acme/widgets',
        last_failure_code: 'GITHUB_PERMISSION_DENIED',
      })
    );
    const deniedLog = warnings.mock.calls.find(
      ([message]) =>
        typeof message === 'string' &&
        message === `GitHub denied Dependabot alerts access for ${redactedRepoRef('acme/widgets')}`
    );
    expect(deniedLog?.[1]).toMatchObject({
      httpStatus: 403,
      error_code: 'GITHUB_PERMISSION_DENIED',
    });
    expect(JSON.stringify(warnings.mock.calls)).not.toContain('acme/widgets');
    expect(sets.some(entry => runtimeStateSqlText(entry).includes('last_synced_at'))).toBe(false);
  });

  it('still fails a retryable GitHub 403 rate limit so the queue can retry it', async () => {
    const { db } = createFakeDb({ repositories: ['acme/widgets'] });
    const gitTokenService = createGitTokenService();
    stubFetch(
      new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0' },
      })
    );

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-1',
      })
    ).rejects.toBeInstanceOf(GitHubApiError);
  });

  it('stops a denied token mint without retry, reauth state or grant changes', async () => {
    const { db, sets } = createFakeDb({ repositories: ['acme/widgets', 'acme/api'] });
    const denial = new Error('GitHub installation is not available through one active association');
    denial.name = 'GitHubInstallationAccessDeniedError';
    const gitTokenService = {
      getToken: vi.fn(async () => {
        throw denial;
      }),
    };
    const fetchStub = stubFetch(new Response('unexpected'));

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService: gitTokenService as never,
        owner: { userId: 'user-1' },
        runId: 'run-1',
      })
    ).resolves.toMatchObject({
      errors: 1,
      authInvalid: 0,
      authInvalidRepos: [],
      reauthRequired: false,
      commandResultCode: 'GITHUB_TOKEN_DENIED',
      exhaustedBudget: false,
      remainingRepoCount: 0,
    });

    expect(gitTokenService.getToken).toHaveBeenCalledTimes(1);
    expect(fetchStub).not.toHaveBeenCalled();
    expect(sets.some(entry => 'auth_invalid_at' in entry || 'auth_invalid_reason' in entry)).toBe(
      false
    );
  });

  it('does not prune a missing selected repository when the token mint is denied', async () => {
    const { db, sets } = createFakeDb({
      repositories: ['acme/widgets'],
      config: { repository_selection_mode: 'selected', selected_repository_ids: [1, 2] },
    });
    const denial = new Error('GitHub installation is not available through one active association');
    denial.name = 'GitHubInstallationAccessDeniedError';
    const gitTokenService = {
      getToken: vi.fn(async () => {
        throw denial;
      }),
    };
    const fetchStub = stubFetch(new Response('unexpected'));

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService: gitTokenService as never,
        owner: { userId: 'user-1' },
        runId: 'run-1',
      })
    ).resolves.toMatchObject({
      errors: 1,
      commandResultCode: 'GITHUB_TOKEN_DENIED',
    });

    expect(gitTokenService.getToken).toHaveBeenCalledTimes(1);
    expect(fetchStub).not.toHaveBeenCalled();
    expect(sets.some(entry => 'config' in entry)).toBe(false);
  });

  it('asks the owner to reconnect when GitHub reports the installation gone, without a retry', async () => {
    const { db, sets, inserts } = createFakeDb({ repositories: ['acme/widgets', 'acme/api'] });
    const gone = Object.assign(new Error('Failed to generate GitHub installation token'), {
      name: 'GitHubTokenGenerationError',
      status: 404,
      reason: 'no_installation_found',
    });
    const gitTokenService = {
      getToken: vi.fn(async () => {
        throw gone;
      }),
    };
    const fetchStub = stubFetch(new Response('unexpected'));

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService: gitTokenService as never,
        owner: { userId: 'user-1' },
        runId: 'run-1',
      })
    ).resolves.toMatchObject({
      errors: 0,
      authInvalid: 1,
      authInvalidRepos: ['acme/widgets'],
      reauthRequired: true,
      exhaustedBudget: false,
      remainingRepoCount: 0,
    });

    // One mint attempt: the run stops before the second repository and the queue message succeeds.
    expect(gitTokenService.getToken).toHaveBeenCalledTimes(1);
    expect(fetchStub).not.toHaveBeenCalled();
    expect(sets).toContainEqual(
      expect.objectContaining({ auth_invalid_reason: 'github_installation_not_found' })
    );
    expect(inserts).toContainEqual(
      expect.objectContaining({
        repo_full_name: 'acme/widgets',
        last_failure_code: 'GITHUB_AUTH_INVALID',
      })
    );
  });

  it('does not prune a missing selected repository when GitHub reports the installation gone', async () => {
    const { db, sets } = createFakeDb({
      repositories: ['acme/widgets'],
      config: { repository_selection_mode: 'selected', selected_repository_ids: [1, 2] },
    });
    const gone = Object.assign(new Error('Failed to generate GitHub installation token'), {
      name: 'GitHubTokenGenerationError',
      status: 404,
      reason: 'no_installation_found',
    });
    const gitTokenService = {
      getToken: vi.fn(async () => {
        throw gone;
      }),
    };
    const fetchStub = stubFetch(new Response('unexpected'));

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService: gitTokenService as never,
        owner: { userId: 'user-1' },
        runId: 'run-1',
      })
    ).resolves.toMatchObject({
      authInvalid: 1,
      reauthRequired: true,
      commandResultCode: 'GITHUB_AUTH_INVALID',
    });

    expect(gitTokenService.getToken).toHaveBeenCalledTimes(1);
    expect(fetchStub).not.toHaveBeenCalled();
    // The run never checked repository access, so the saved selection survives until reconnect.
    expect(sets.some(entry => 'config' in entry)).toBe(false);
  });

  it('still fails the queue message for a transient token mint failure', async () => {
    const { db, sets } = createFakeDb({ repositories: ['acme/widgets'] });
    const failure = Object.assign(new Error('Failed to generate GitHub installation token'), {
      name: 'GitHubTokenGenerationError',
      status: 500,
    });
    const gitTokenService = {
      getToken: vi.fn(async () => {
        throw failure;
      }),
    };
    const fetchStub = stubFetch(new Response('unexpected'));

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService: gitTokenService as never,
        owner: { userId: 'user-1' },
        runId: 'run-1',
      })
    ).rejects.toBe(failure);

    expect(gitTokenService.getToken).toHaveBeenCalledTimes(1);
    expect(fetchStub).not.toHaveBeenCalled();
    expect(sets.some(entry => 'auth_invalid_reason' in entry)).toBe(false);
  });

  it('short-circuits a recent invalid marker before token minting or GitHub fetch', async () => {
    const { db } = createFakeDb({
      authInvalidAt: new Date().toISOString(),
      repositories: ['acme/widgets', 'acme/api'],
    });
    const gitTokenService = createGitTokenService();
    const fetchStub = stubFetch(new Response('unexpected'));

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-1',
      })
    ).resolves.toMatchObject({
      authInvalid: 2,
      authInvalidRepos: ['acme/widgets', 'acme/api'],
      reauthRequired: true,
    });

    expect(gitTokenService.getToken).not.toHaveBeenCalled();
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('refreshes an expired marker after GitHub still returns 401', async () => {
    const { db, sets } = createFakeDb({
      authInvalidAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    });
    const gitTokenService = createGitTokenService();
    const fetchStub = stubFetch(new Response('Bad credentials', { status: 401 }));

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-1',
      })
    ).resolves.toMatchObject({ authInvalid: 1, reauthRequired: true });

    expect(fetchStub).toHaveBeenCalledTimes(1);
    expect(gitTokenService.getToken).toHaveBeenCalledWith(
      'installation-1',
      'standard',
      'integration-1',
      true
    );
    expect(sets).toContainEqual(
      expect.objectContaining({ auth_invalid_reason: 'github_dependabot_401' })
    );
  });

  it('clears invalid state after success and advances full-sync freshness', async () => {
    const { db, sets } = createFakeDb({
      authInvalidAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    });
    const gitTokenService = createGitTokenService();
    stubFetch(new Response(JSON.stringify([]), { status: 200 }));

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-1',
      })
    ).resolves.toMatchObject({ authInvalid: 0, reauthRequired: false });

    expect(sets).toContainEqual(
      expect.objectContaining({ auth_invalid_at: null, auth_invalid_reason: null })
    );
    expect(sets).toContainEqual(expect.objectContaining({ runtime_state: expect.anything() }));
  });

  it('does not advance freshness after mixed success then GitHub 401', async () => {
    const { db, sets, wheres } = createFakeDb({ repositories: ['acme/widgets', 'acme/api'] });
    const gitTokenService = createGitTokenService();
    const fetchStub = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify([]), { status: 200 }))
      .mockResolvedValueOnce(new Response('Bad credentials', { status: 401 }));
    vi.stubGlobal('fetch', fetchStub);

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-1',
      })
    ).resolves.toMatchObject({ authInvalid: 1, reauthRequired: true });

    expect(fetchStub).toHaveBeenCalledTimes(2);
    expect(sets.some(entry => runtimeStateSqlText(entry).includes('last_synced_at'))).toBe(false);
    const releaseIndex = sets.findIndex(entry =>
      runtimeStateSqlText(entry).includes("- 'sync_lease'")
    );
    expect(releaseIndex).toBeGreaterThanOrEqual(0);
    expect(wheres[releaseIndex]).toContain('sync_lease');
    expect(wheres[releaseIndex]).toContain("->>'runId'");
    expect(wheres[releaseIndex]).toContain('chunkIndex');
  });

  it('records disabled Dependabot alerts as a repository sync failure', async () => {
    const { db } = createFakeDb();
    const gitTokenService = createGitTokenService();
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const upsertUpdates: Array<Record<string, unknown>> = [];
    const originalInsert = db.insert;
    db.insert = () => ({
      values: () => ({
        onConflictDoUpdate: async (config?: { set?: Record<string, unknown> }) => {
          if (config?.set) upsertUpdates.push(config.set);
        },
      }),
    });
    const longToken = `ghp_${'A'.repeat(250)}`;
    stubFetch(
      new Response(
        `Dependabot alerts are disabled for this repository. Authorization: bearer ${longToken}`,
        { status: 422 }
      )
    );

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-1',
      })
    ).resolves.toMatchObject({ skipped: 1 });

    expect(upsertUpdates).toContainEqual(
      expect.objectContaining({ last_failure_code: 'DEPENDABOT_ALERTS_DISABLED' })
    );
    const disabledLog = info.mock.calls.find(
      ([message]) =>
        typeof message === 'string' &&
        message.includes(
          `Dependabot alerts disabled for ${redactedRepoRef('acme/widgets')}, skipping`
        )
    );
    expect(disabledLog?.[1]).toMatchObject({
      httpStatus: 422,
      reason: 'dependabot_alerts_disabled',
    });
    const emitted = JSON.stringify(info.mock.calls);
    expect(emitted).not.toContain('Dependabot alerts are disabled');
    expect(emitted).not.toContain(longToken);
    db.insert = originalInsert;
  });

  it.each([
    ['Dependabot alerts are not available for this repository.', 'dependabot_alerts_not_available'],
    ['This archived repository cannot use Dependabot alerts.', 'repository_archived'],
  ])('classifies %s without retaining its body', async (body, reason) => {
    const { db } = createFakeDb();
    const gitTokenService = createGitTokenService();
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    stubFetch(new Response(body, { status: 422 }));

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-1',
      })
    ).resolves.toMatchObject({ skipped: 1 });

    const disabledLog = info.mock.calls.find(
      ([message]) =>
        typeof message === 'string' &&
        message.includes(
          `Dependabot alerts disabled for ${redactedRepoRef('acme/widgets')}, skipping`
        )
    );
    expect(disabledLog?.[1]).toMatchObject({ httpStatus: 422, reason });
    expect(JSON.stringify(info.mock.calls)).not.toContain(body);
  });

  it('does not log a long repository name that straddles the old truncation boundary', async () => {
    const longName = `acme/${'segment-'.repeat(30)}`;
    const { db } = createFakeDb({ repositories: [longName] });
    const gitTokenService = createGitTokenService();
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    stubFetch(new Response('Dependabot alerts are disabled for this repository.', { status: 422 }));

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-1',
      })
    ).resolves.toMatchObject({ skipped: 1 });

    const emitted = JSON.stringify(info.mock.calls);
    expect(emitted).not.toContain(longName.slice(0, 64));
    expect(emitted).toContain(redactedRepoRef(longName));
  });

  it('resolves with one error and logs an allowlisted class when a finding insert fails', async () => {
    const { db } = createFakeDb({
      repositories: ['acme/widgets', 'acme/api'],
      runtimeState: {
        sync_run: {
          runId: 'run-1',
          completedRepos: ['acme/api'],
          staleRepos: [],
          authInvalidRepos: [],
          synced: 0,
          errors: 0,
          skipped: 0,
          authInvalid: 0,
          reauthRequired: false,
          noProgressChunks: 0,
          chunkIndex: 0,
        },
      },
    });
    const gitTokenService = createGitTokenService();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    db.transaction = async () => {
      throw Object.assign(new Error('insert into security_findings values acme/widgets'), {
        name: 'PostgresError',
        code: '23505',
      });
    };
    stubFetch(Response.json([createDependabotAlert()]));

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-1',
      })
    ).resolves.toMatchObject({ synced: 0, errors: 1 });

    const upsertLog = errors.mock.calls.find(
      ([message]) => message === 'Security finding upsert failed'
    );
    expect(upsertLog?.[1]).toMatchObject({
      repo_ref: redactedRepoRef('acme/widgets'),
      error_class: 'PostgresError',
      sql_state: '23505',
    });
    const emitted = JSON.stringify(errors.mock.calls);
    expect(emitted).not.toContain('acme/widgets');
    expect(emitted).not.toContain('insert into');
  });

  it('reconciles a matching unadopted legacy rename holder into the proven finding and preserves analysis', async () => {
    const { db } = createFakeDb({ repositories: ['acme/widgets'] });
    installFindingUpsertMocks(db);
    const baseExecute = db.execute;
    const seen: string[] = [];
    const auditRows: Array<{ values: Record<string, unknown>; inTransaction: boolean }> = [];
    let inTransaction = false;
    db.transaction = async callback => {
      inTransaction = true;
      try {
        return await callback(db);
      } finally {
        inTransaction = false;
      }
    };
    const dbWithInsert = db as unknown as {
      insert: () => {
        values: (values: Record<string, unknown>) => {
          onConflictDoNothing: () => {
            returning: () => Promise<Array<{ id: string }>>;
          };
          onConflictDoUpdate: () => Promise<undefined>;
        };
      };
    };
    dbWithInsert.insert = () => ({
      values: (values: Record<string, unknown>) => {
        auditRows.push({ values, inTransaction });
        return {
          onConflictDoNothing: () => ({
            returning: async (): Promise<Array<{ id: string }>> => [{ id: 'audit-row-1' }],
          }),
          onConflictDoUpdate: async () => undefined,
        };
      },
    });
    db.execute = async query => {
      const text = sqlToText(query);
      seen.push(text);
      if (text.includes('"legacyPresent"')) {
        return {
          rows: [{ adopted: false, eligible: true, legacyPresent: false, legacyHolder: true }],
        };
      }
      if (text.includes('"fieldsMatch"')) {
        return {
          rows: [
            {
              provenId: '11111111-1111-4111-8111-111111111111',
              legacyId: '22222222-2222-4222-8222-222222222222',
              fieldsMatch: true,
              legacyAnalysisStatus: 'completed',
              legacyHasAnalysisState: true,
              provenHasAnalysisState: false,
            },
          ],
        };
      }
      if (text.includes('"notificationConflict"')) {
        return {
          rows: [
            {
              notificationConflict: false,
              queueConflict: false,
              remediationConflict: false,
              attemptConflict: false,
              legacyQueueInFlight: false,
            },
          ],
        };
      }
      if (text.includes('DELETE FROM') && text.includes('RETURNING *')) {
        return {
          rows: [
            {
              id: '22222222-2222-4222-8222-222222222222',
              owned_by_user_id: 'user-1',
              owned_by_organization_id: null,
              source: 'dependabot',
              source_id: '7',
              repo_full_name: 'acme/widgets',
              title: 'Legacy finding',
              severity: 'high',
              status: 'open',
              first_detected_at: '2026-05-18T10:00:00.000Z',
              fixed_at: null,
              sla_due_at: '2026-06-17T10:00:00.000Z',
            },
          ],
        };
      }
      return baseExecute(query);
    };
    const gitTokenService = createGitTokenService();
    stubFetch(
      new Response(JSON.stringify([createDependabotAlert({ number: 7 })]), { status: 200 })
    );

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-rename-merge',
      })
    ).resolves.toMatchObject({ synced: 1, errors: 0 });

    const normalizedQueries = seen.map(text =>
      text.replace(/"/g, '').replace(/\s+/g, ' ').trim().toLowerCase()
    );
    for (const table of [
      'security_finding_notifications',
      'security_analysis_queue',
      'security_remediations',
      'security_remediation_attempts',
      'security_agent_commands',
    ]) {
      expect(
        normalizedQueries.some(text => text.startsWith('update ') && text.includes(table))
      ).toBe(true);
    }
    expect(
      normalizedQueries.some(
        text =>
          text.startsWith('update ') &&
          text.includes('security_findings') &&
          text.includes('analysis = legacy.analysis') &&
          text.includes('analysis_status = legacy.analysis_status') &&
          text.includes('analysis_started_at = legacy.analysis_started_at') &&
          text.includes('analysis_completed_at = legacy.analysis_completed_at') &&
          text.includes('analysis_error = legacy.analysis_error') &&
          text.includes('session_id = legacy.session_id') &&
          text.includes('cli_session_id = legacy.cli_session_id')
      )
    ).toBe(true);
    expect(
      normalizedQueries.some(
        text =>
          text.startsWith('delete from ') &&
          text.includes('security_findings') &&
          text.includes('provider_repository_id is null')
      )
    ).toBe(true);
    expect(
      normalizedQueries.some(
        text =>
          text.startsWith('update ') &&
          text.includes('security_findings') &&
          text.includes('acme/widgets') &&
          text.includes('/security/dependabot/')
      )
    ).toBe(true);
    const deletedAudit = auditRows.find(row => row.values.action === 'security.finding.deleted');
    expect(deletedAudit).toMatchObject({
      inTransaction: true,
      values: {
        action: 'security.finding.deleted',
        resource_type: 'security_finding',
        resource_id: '22222222-2222-4222-8222-222222222222',
        finding_id: '22222222-2222-4222-8222-222222222222',
        source_context: 'security_sync',
        actor_type: 'system',
        metadata: {
          repo_full_name: 'acme/widgets',
          merged_into_finding_id: '11111111-1111-4111-8111-111111111111',
        },
        after_state: {
          deleted: true,
          merged_into_finding_id: '11111111-1111-4111-8111-111111111111',
        },
      },
    });
  });

  it('treats a rename holder as unmergeable when both findings already have analysis state', async () => {
    const { db } = createFakeDb({ repositories: ['acme/widgets'] });
    installFindingUpsertMocks(db);
    const baseExecute = db.execute;
    const seen: string[] = [];
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    db.execute = async query => {
      const text = sqlToText(query);
      seen.push(text);
      if (text.includes('"legacyPresent"')) {
        return {
          rows: [{ adopted: false, eligible: true, legacyPresent: false, legacyHolder: true }],
        };
      }
      if (text.includes('"fieldsMatch"')) {
        return {
          rows: [
            {
              provenId: '11111111-1111-4111-8111-111111111111',
              legacyId: '22222222-2222-4222-8222-222222222222',
              fieldsMatch: true,
              legacyAnalysisStatus: 'completed',
              legacyHasAnalysisState: true,
              provenHasAnalysisState: true,
            },
          ],
        };
      }
      const result = await baseExecute(query);
      if (text.includes('wasInserted') && text.includes('FROM upserted')) {
        return { rows: result.rows.map(row => ({ ...row, repoFullName: 'acme/old' })) };
      }
      return result;
    };
    const gitTokenService = createGitTokenService();
    stubFetch(
      new Response(JSON.stringify([createDependabotAlert({ number: 7 })]), { status: 200 })
    );

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-rename-both-analysis',
      })
    ).resolves.toMatchObject({ synced: 0, errors: 1 });

    expect(seen.some(text => text.includes('"notificationConflict"'))).toBe(false);
    const normalizedQueries = seen.map(text =>
      text.replace(/"/g, '').replace(/\s+/g, ' ').trim().toLowerCase()
    );
    expect(normalizedQueries.some(text => text.startsWith('delete from '))).toBe(false);
    expect(
      normalizedQueries.some(
        text => text.startsWith('update ') && text.includes('security_finding_notifications')
      )
    ).toBe(false);
  });

  it.each([
    {
      label: 'legacy queue row is running',
      legacyAnalysisStatus: null,
      legacyAnalysisState: true,
      childQueueInFlight: true,
      expectsChildQuery: true,
    },
    {
      label: 'legacy analysis status is pending',
      legacyAnalysisStatus: 'pending',
      legacyAnalysisState: true,
      childQueueInFlight: false,
      expectsChildQuery: false,
    },
  ])(
    'does not merge while legacy analysis is in flight ($label)',
    async ({
      legacyAnalysisStatus,
      legacyAnalysisState,
      childQueueInFlight,
      expectsChildQuery,
    }) => {
      const { db } = createFakeDb({ repositories: ['acme/widgets'] });
      installFindingUpsertMocks(db);
      const baseExecute = db.execute;
      const seen: string[] = [];
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      db.execute = async query => {
        const text = sqlToText(query);
        seen.push(text);
        if (text.includes('"legacyPresent"')) {
          return {
            rows: [{ adopted: false, eligible: true, legacyPresent: false, legacyHolder: true }],
          };
        }
        if (text.includes('"fieldsMatch"')) {
          return {
            rows: [
              {
                provenId: '11111111-1111-4111-8111-111111111111',
                legacyId: '22222222-2222-4222-8222-222222222222',
                fieldsMatch: true,
                legacyAnalysisStatus,
                legacyHasAnalysisState: legacyAnalysisState,
                provenHasAnalysisState: false,
              },
            ],
          };
        }
        if (text.includes('"notificationConflict"')) {
          return {
            rows: [
              {
                notificationConflict: false,
                queueConflict: false,
                remediationConflict: false,
                attemptConflict: false,
                legacyQueueInFlight: childQueueInFlight,
              },
            ],
          };
        }
        const result = await baseExecute(query);
        if (text.includes('wasInserted') && text.includes('FROM upserted')) {
          return { rows: result.rows.map(row => ({ ...row, repoFullName: 'acme/old' })) };
        }
        return result;
      };
      const gitTokenService = createGitTokenService();
      stubFetch(
        new Response(JSON.stringify([createDependabotAlert({ number: 7 })]), { status: 200 })
      );

      await expect(
        syncOwner({
          db: db as never,
          gitTokenService,
          owner: { userId: 'user-1' },
          runId: 'run-rename-in-flight',
        })
      ).resolves.toMatchObject({ synced: 0, errors: 1 });

      const normalizedQueries = seen.map(text =>
        text.replace(/"/g, '').replace(/\s+/g, ' ').trim().toLowerCase()
      );
      expect(seen.some(text => text.includes('"notificationConflict"')) === expectsChildQuery).toBe(
        true
      );
      if (childQueueInFlight) {
        expect(
          normalizedQueries.some(text => text.includes("queue_status in ('pending', 'running')"))
        ).toBe(true);
      }
      expect(normalizedQueries.some(text => text.startsWith('delete from '))).toBe(false);
    }
  );

  it('marks an unmergeable rename conflict processed so a budget chunk still makes progress', async () => {
    const { db, sets } = createFakeDb({ repositories: ['acme/widgets'] });
    installFindingUpsertMocks(db);
    const baseExecute = db.execute;
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    db.execute = async query => {
      const text = sqlToText(query);
      if (text.includes('"legacyPresent"')) {
        return {
          rows: [{ adopted: false, eligible: true, legacyPresent: false, legacyHolder: true }],
        };
      }
      if (text.includes('"fieldsMatch"')) {
        return {
          rows: [
            {
              provenId: '11111111-1111-4111-8111-111111111111',
              legacyId: '22222222-2222-4222-8222-222222222222',
              fieldsMatch: false,
            },
          ],
        };
      }
      const result = await baseExecute(query);
      if (text.includes('wasInserted') && text.includes('FROM upserted')) {
        now += 120_000;
        return { rows: result.rows.map(row => ({ ...row, repoFullName: 'acme/old' })) };
      }
      return result;
    };
    const gitTokenService = createGitTokenService();
    const alerts = [1, 2].map(number =>
      createDependabotAlert({
        number,
        html_url: `https://github.com/acme/widgets/security/dependabot/${number}`,
        url: `https://api.github.com/repos/acme/widgets/dependabot/alerts/${number}`,
      })
    );
    stubFetch(new Response(JSON.stringify(alerts), { status: 200 }));

    const result = await syncOwner({
      db: db as never,
      gitTokenService,
      owner: { userId: 'user-1' },
      runId: 'run-rename-conflict',
      budgetMs: 60_000,
    });

    expect(result).toMatchObject({ synced: 0, errors: 1, exhaustedBudget: true });
    const progressSql = sets.map(runtimeStateSqlText).find(text => text.includes('"partialRepo"'));
    expect(progressSql).toContain('"processedSourceIds":["1"]');
    expect(progressSql).toContain('"errors":1');
    const upsertLog = errors.mock.calls.find(
      ([message]) => message === 'Security finding upsert failed'
    );
    expect(upsertLog?.[1]).toMatchObject({
      error_class: 'FindingRenameConflictError',
      error_code: 'FINDING_RENAME_CONFLICT',
      reason: 'legacy_finding_conflict',
    });
    expect(JSON.stringify(errors.mock.calls)).not.toContain('acme/old');
  });

  it('logs an allowlisted class and SQLSTATE, not the driver message, when the audit write fails', async () => {
    const { db } = createFakeDb();
    const gitTokenService = createGitTokenService();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const findingId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const mutableDb = db as unknown as {
      execute: (query: unknown) => Promise<{ rows: unknown[] }>;
      insert: () => {
        values: (values: Record<string, unknown>) => unknown;
      };
    };

    mutableDb.execute = async query => {
      const text = sqlToText(query);
      if (text.includes('legacyPresent'))
        return { rows: [{ adopted: false, eligible: true, legacyPresent: false }] };
      if (text.includes('wasInserted') && text.includes('FROM upserted')) {
        return {
          rows: [
            {
              eligible: true,
              matched: false,
              findingId,
              wasInserted: true,
              previousStatus: null,
              previousSeverity: null,
              effectiveStatus: 'open',
              effectiveSeverity: 'high',
              findingCreatedAt: '2026-05-18T10:00:00.000Z',
              ownedByUserId: 'user-1',
              ownedByOrganizationId: null,
              source: 'dependabot',
              sourceId: '23',
              repoFullName: 'acme/widgets',
              title: 'Prototype pollution in lodash',
              packageName: 'lodash',
              packageEcosystem: 'npm',
              manifestPath: 'package.json',
              patchedVersion: '4.17.21',
              ghsaId: 'GHSA-1234-5678-90ab',
              cveId: null,
              cweIds: ['CWE-1321'],
              cvssScore: '7.5',
              dependabotHtmlUrl: 'https://github.com/acme/widgets/security/dependabot/23',
              firstDetectedAt: '2026-05-18T10:00:00.000Z',
              fixedAt: null,
              slaDueAt: '2026-06-17T10:00:00.000Z',
            },
          ],
        };
      }
      return { rows: [] };
    };
    mutableDb.insert = () => ({
      values: (values: Record<string, unknown>) => {
        if (values.action === SecurityAuditLogAction.SyncCompleted) {
          throw Object.assign(new Error('insert into security_audit_log values acme/widgets'), {
            name: 'PostgresError',
            code: '23503',
          });
        }
        return {
          onConflictDoNothing: () => ({
            returning: async () => [{ id: 'audit-row-1' }],
          }),
          onConflictDoUpdate: async () => undefined,
        };
      },
    });
    stubFetch(new Response(JSON.stringify([createDependabotAlert()]), { status: 200 }));

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-1',
      })
    ).resolves.toMatchObject({ synced: 1 });

    const auditLog = errors.mock.calls.find(
      ([message]) => message === 'Security sync audit write failed'
    );
    expect(auditLog?.[1]).toMatchObject({ error_class: 'PostgresError', sql_state: '23503' });
    const emitted = JSON.stringify(errors.mock.calls);
    expect(emitted).not.toContain('acme/widgets');
    expect(emitted).not.toContain('insert into');
  });

  it('keeps the customer repository name out of every emitted log', async () => {
    const { db } = createFakeDb();
    const gitTokenService = createGitTokenService();
    const spies = [
      vi.spyOn(console, 'info').mockImplementation(() => undefined),
      vi.spyOn(console, 'warn').mockImplementation(() => undefined),
      vi.spyOn(console, 'error').mockImplementation(() => undefined),
    ];
    stubFetch(new Response('Dependabot alerts are disabled for this repository.', { status: 422 }));

    await syncOwner({
      db: db as never,
      gitTokenService,
      owner: { userId: 'user-1' },
      runId: 'run-1',
    });

    const emitted = JSON.stringify(spies.flatMap(spy => spy.mock.calls));
    expect(emitted).not.toContain('acme/widgets');
    expect(emitted).toContain(redactedRepoRef('acme/widgets'));
  });

  it('throws non-401 GitHub errors', async () => {
    const { db } = createFakeDb();
    const gitTokenService = createGitTokenService();
    stubFetch(new Response('Service unavailable', { status: 500 }));

    let thrown: unknown;
    try {
      await syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-1',
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(GitHubApiError);
    expect(thrown).toMatchObject({
      message: 'GitHub API error 500 for repository 1',
      status: 500,
      operation: 'fetch_dependabot_alerts',
    });
    expect(thrown).not.toHaveProperty('message', expect.stringContaining('Service unavailable'));
  });

  it('logs the sanitized GitHub HTTP status on a sync failure', async () => {
    const { db } = createFakeDb();
    const gitTokenService = createGitTokenService();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    stubFetch(new Response('Service unavailable. token=ghp_secret_token', { status: 502 }));

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-1',
      })
    ).rejects.toMatchObject({ status: 502, operation: 'fetch_dependabot_alerts' });

    const log = errors.mock.calls.find(
      ([message]) => typeof message === 'string' && message.startsWith('Failed to sync repo')
    );
    expect(log?.[1]).toMatchObject({
      error_class: 'GitHubApiError',
      httpStatus: 502,
      operation: 'fetch_dependabot_alerts',
    });
    const emitted = JSON.stringify(errors.mock.calls);
    expect(emitted).not.toContain('Service unavailable');
    expect(emitted).not.toContain('ghp_secret_token');
    expect(emitted).not.toContain('acme/widgets');
    expect(emitted).toContain(redactedRepoRef('acme/widgets'));
  });

  it('records a v1 finding-created audit event when importing a new alert', async () => {
    const { db } = createFakeDb();
    const gitTokenService = createGitTokenService();
    const auditRows: Array<Record<string, unknown>> = [];
    const findingId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const mutableDb = db as unknown as {
      execute: (query: unknown) => Promise<{ rows: unknown[] }>;
      insert: () => {
        values: (values: Record<string, unknown>) => {
          onConflictDoNothing: () => { returning: () => Promise<Array<{ id: string }>> };
          onConflictDoUpdate: () => Promise<undefined>;
        };
      };
    };

    mutableDb.execute = async query => {
      const text = sqlToText(query);
      if (text.includes('legacyPresent'))
        return { rows: [{ adopted: false, eligible: true, legacyPresent: false }] };
      if (text.includes('wasInserted') && text.includes('FROM upserted')) {
        return {
          rows: [
            {
              eligible: true,
              matched: false,
              findingId,
              wasInserted: true,
              previousStatus: null,
              previousSeverity: null,
              effectiveStatus: 'open',
              effectiveSeverity: 'high',
              findingCreatedAt: '2026-05-18T10:00:00.000Z',
              ownedByUserId: 'user-1',
              ownedByOrganizationId: null,
              source: 'dependabot',
              sourceId: '23',
              repoFullName: 'acme/widgets',
              title: 'Prototype pollution in lodash',
              packageName: 'lodash',
              packageEcosystem: 'npm',
              manifestPath: 'package.json',
              patchedVersion: '4.17.21',
              ghsaId: 'GHSA-1234-5678-90ab',
              cveId: null,
              cweIds: ['CWE-1321'],
              cvssScore: '7.5',
              dependabotHtmlUrl: 'https://github.com/acme/widgets/security/dependabot/23',
              firstDetectedAt: '2026-05-18T10:00:00.000Z',
              fixedAt: null,
              slaDueAt: '2026-06-17T10:00:00.000Z',
            },
          ],
        };
      }
      return { rows: [] };
    };
    mutableDb.insert = () => ({
      values: (values: Record<string, unknown>) => ({
        onConflictDoNothing: () => ({
          returning: async () => {
            auditRows.push(values);
            return [{ id: 'audit-row-1' }];
          },
        }),
        onConflictDoUpdate: async () => undefined,
      }),
    });
    stubFetch(new Response(JSON.stringify([createDependabotAlert()]), { status: 200 }));

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-1',
      })
    ).resolves.toMatchObject({ synced: 1, errors: 0 });

    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      action: 'security.finding.created',
      resource_type: 'security_finding',
      resource_id: findingId,
      finding_id: findingId,
      event_key:
        'security_finding_audit:v1:user%3Auser-1:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb:security.finding.created:2026-05-18T10%3A00%3A00Z',
      schema_version: 1,
      source_context: 'security_sync',
      finding_snapshot: expect.objectContaining({
        finding_id: findingId,
        source: 'dependabot',
        repo_full_name: 'acme/widgets',
      }),
    });
  });

  it('does not let unsafe source snapshot values block finding sync', async () => {
    const { db } = createFakeDb();
    const gitTokenService = createGitTokenService();
    const auditRows: Array<Record<string, unknown>> = [];
    const findingId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const mutableDb = db as unknown as {
      execute: (query: unknown) => Promise<{ rows: unknown[] }>;
      insert: () => {
        values: (values: Record<string, unknown>) => {
          onConflictDoNothing: () => { returning: () => Promise<Array<{ id: string }>> };
          onConflictDoUpdate: () => Promise<undefined>;
        };
      };
    };

    mutableDb.execute = async query => {
      const text = sqlToText(query);
      if (text.includes('legacyPresent'))
        return { rows: [{ adopted: false, eligible: true, legacyPresent: false }] };
      if (text.includes('wasInserted') && text.includes('FROM upserted')) {
        return {
          rows: [
            {
              eligible: true,
              matched: false,
              findingId,
              wasInserted: true,
              previousStatus: null,
              previousSeverity: null,
              effectiveStatus: 'open',
              effectiveSeverity: 'high',
              findingCreatedAt: '2026-05-18T10:00:00.000Z',
              ownedByUserId: 'user-1',
              ownedByOrganizationId: null,
              source: 'dependabot',
              sourceId: '23',
              repoFullName: 'acme/widgets',
              title: 'Contact security@example.com or support@example.com about lodash',
              packageName: 'lodash',
              packageEcosystem: 'npm',
              manifestPath: 'package.json',
              patchedVersion: '4.17.21',
              ghsaId: 'GHSA-1234-5678-90ab',
              cveId: null,
              cweIds: ['CWE-1321'],
              cvssScore: '7.5',
              dependabotHtmlUrl: 'not a valid url',
              firstDetectedAt: '2026-05-18T10:00:00.000Z',
              fixedAt: null,
              slaDueAt: '2026-06-17T10:00:00.000Z',
            },
          ],
        };
      }
      return { rows: [] };
    };
    mutableDb.insert = () => ({
      values: (values: Record<string, unknown>) => ({
        onConflictDoNothing: () => ({
          returning: async () => {
            auditRows.push(values);
            return [{ id: 'audit-row-1' }];
          },
        }),
        onConflictDoUpdate: async () => undefined,
      }),
    });
    stubFetch(
      new Response(
        JSON.stringify([
          createDependabotAlert({
            html_url: 'not a valid url',
            security_advisory: {
              ...createDependabotAlert().security_advisory,
              summary: 'Contact security@example.com or support@example.com about lodash',
            },
          }),
        ]),
        { status: 200 }
      )
    );

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-1',
      })
    ).resolves.toMatchObject({ synced: 1, errors: 0 });

    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]?.finding_snapshot).toMatchObject({
      title: 'Contact [redacted-email] or [redacted-email] about lodash',
    });
    expect(auditRows[0]?.finding_snapshot).not.toHaveProperty('dependabot_html_url');
  });

  it('chunks three slow repositories under the owner budget after two completions', async () => {
    const { db, sets } = createFakeDb({
      repositories: ['acme/widgets', 'acme/api', 'acme/web'],
    });
    const gitTokenService = createGitTokenService();
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const fetchStub = stubFetch(() => {
      now += 70_000;
      return new Response(JSON.stringify([]), { status: 200 });
    });

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-owner-budget',
        budgetMs: SECURITY_SYNC_OWNER_BUDGET_MS,
      })
    ).resolves.toMatchObject({
      exhaustedBudget: true,
      remainingRepoCount: 1,
    });

    expect(fetchStub).toHaveBeenCalledTimes(2);
    const writeIndex = sets.findIndex(entry => runtimeStateSqlText(entry).includes('jsonb_agg'));
    expect(writeIndex).toBeGreaterThanOrEqual(0);
    const writeSql = runtimeStateSqlText(sets[writeIndex] ?? {});
    expect(writeSql).toContain('"completedRepos":["acme/widgets","acme/api"]');
    expect(writeSql).not.toContain('last_synced_at');
  });

  it('stops after the first repository when the owner budget is already exhausted', async () => {
    const { db, sets, wheres } = createFakeDb({ repositories: ['acme/widgets', 'acme/api'] });
    const gitTokenService = createGitTokenService();
    const fetchStub = stubFetch(new Response(JSON.stringify([]), { status: 200 }));

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-budget-1',
        budgetMs: 0,
      })
    ).resolves.toMatchObject({
      exhaustedBudget: true,
      remainingRepoCount: 1,
    });

    expect(fetchStub).toHaveBeenCalledTimes(1);
    const writeIndex = sets.findIndex(entry => runtimeStateSqlText(entry).includes('jsonb_agg'));
    expect(writeIndex).toBeGreaterThanOrEqual(0);
    expect(runtimeStateSqlText(sets[writeIndex] ?? {}).includes('sync_run')).toBe(true);
    expect(runtimeStateSqlText(sets[writeIndex] ?? {}).includes('last_synced_at')).toBe(false);
    expect(wheres[writeIndex]).toContain("->>'runId'");
    expect(wheres[writeIndex]).toContain('chunkIndex');
    expect(wheres[writeIndex]).toContain('<=');
    expect(wheres[writeIndex]).toContain('run-budget-1');
  });

  it('stops finding processing inside a repository when the invocation deadline is reached', async () => {
    const { db, sets } = createFakeDb({ repositories: ['acme/widgets', 'acme/api'] });
    const gitTokenService = createGitTokenService();
    installFindingUpsertMocks(db);
    const alerts = [1, 2, 3].map(number =>
      createDependabotAlert({
        number,
        html_url: `https://github.com/acme/widgets/security/dependabot/${number}`,
        url: `https://api.github.com/repos/acme/widgets/dependabot/alerts/${number}`,
      })
    );
    const fetchStub = stubFetch(new Response(JSON.stringify(alerts), { status: 200 }));
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const originalTransaction = db.transaction;
    const clockedDb = {
      ...db,
      transaction: async (callback: (transaction: unknown) => Promise<unknown>) => {
        now += 600;
        return originalTransaction(callback);
      },
    };

    await expect(
      syncOwner({
        db: clockedDb as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-intra-budget',
        budgetMs: 1_500,
      })
    ).resolves.toMatchObject({
      synced: 2,
      exhaustedBudget: true,
      remainingRepoCount: 2,
    });

    expect(fetchStub).toHaveBeenCalledTimes(1);
    const writeIndex = sets.findIndex(entry => runtimeStateSqlText(entry).includes('jsonb_agg'));
    expect(writeIndex).toBeGreaterThanOrEqual(0);
    const writeSql = runtimeStateSqlText(sets[writeIndex] ?? {});
    expect(writeSql).toContain('"completedRepos":[]');
    expect(writeSql).toContain(
      '"partialRepo":{"repoFullName":"acme/widgets","processedSourceIds":["1","2"],"errors":0}'
    );
  });

  it('resumes a partially processed repository without re-upserting handled alerts', async () => {
    const { db } = createFakeDb({
      repositories: ['acme/widgets'],
      runtimeState: {
        sync_run: {
          runId: 'run-resume-repo',
          completedRepos: [],
          staleRepos: [],
          authInvalidRepos: [],
          synced: 2,
          errors: 0,
          skipped: 0,
          authInvalid: 0,
          reauthRequired: false,
          noProgressChunks: 0,
          partialRepo: {
            repoFullName: 'acme/widgets',
            processedSourceIds: ['1', '2'],
            errors: 0,
          },
        },
      },
    });
    const gitTokenService = createGitTokenService();
    const { upsertQueries } = installFindingUpsertMocks(db, { firstSourceId: 3 });
    const alerts = [1, 2, 3].map(number =>
      createDependabotAlert({
        number,
        html_url: `https://github.com/acme/widgets/security/dependabot/${number}`,
        url: `https://api.github.com/repos/acme/widgets/dependabot/alerts/${number}`,
      })
    );
    stubFetch(new Response(JSON.stringify(alerts), { status: 200 }));

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-resume-repo',
        budgetMs: 60_000,
      })
    ).resolves.toMatchObject({
      synced: 3,
      errors: 0,
      exhaustedBudget: false,
      remainingRepoCount: 0,
    });
    expect(upsertQueries).toHaveLength(1);
    expect(upsertQueries[0]).toContain('AND source_id = 3');
    expect(upsertQueries[0]).not.toMatch(/AND source_id = (?:1|2)\b/);
  });

  it('resumes the partially processed repository before other remaining repositories', async () => {
    const { db } = createFakeDb({
      repositories: ['acme/api', 'acme/widgets'],
      runtimeState: {
        sync_run: {
          runId: 'run-resume-order',
          completedRepos: [],
          staleRepos: [],
          authInvalidRepos: [],
          synced: 0,
          errors: 0,
          skipped: 0,
          authInvalid: 0,
          reauthRequired: false,
          noProgressChunks: 0,
          partialRepo: {
            repoFullName: 'acme/widgets',
            processedSourceIds: ['1'],
            errors: 0,
          },
        },
      },
    });
    const gitTokenService = createGitTokenService();
    const fetchStub = stubFetch(() => new Response(JSON.stringify([]), { status: 200 }));

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-resume-order',
      })
    ).resolves.toMatchObject({ exhaustedBudget: false, remainingRepoCount: 0 });

    expect(fetchStub).toHaveBeenCalledTimes(2);
    const calls = fetchStub.mock.calls as unknown[][];
    expect(String(calls[0]?.[0])).toContain('/repositories/2/dependabot/alerts');
    expect(String(calls[1]?.[0])).toContain('/repositories/1/dependabot/alerts');
  });

  it('counts a fresh-run GitHub failure toward the owner budget and does not mark it complete', async () => {
    const { db } = createFakeDb({ repositories: ['acme/widgets', 'acme/api'] });
    const gitTokenService = createGitTokenService();
    const fetchStub = stubFetch(new Response('Service unavailable', { status: 500 }));

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-budget-fail',
        budgetMs: 0,
      })
    ).resolves.toMatchObject({
      exhaustedBudget: true,
      remainingRepoCount: 2,
      errors: 0,
    });

    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it('does not keep an incomplete GitHub failure as an error after a successful retry', async () => {
    const { db, sets, wheres } = createFakeDb({
      repositories: ['acme/widgets', 'acme/api'],
      runtimeState: {
        sync_run: {
          runId: 'run-budget-retry',
          completedRepos: [],
          staleRepos: [],
          authInvalidRepos: [],
          synced: 0,
          errors: 0,
          skipped: 0,
          authInvalid: 0,
          reauthRequired: false,
        },
      },
    });
    const gitTokenService = createGitTokenService();
    stubFetch(() => new Response(JSON.stringify([]), { status: 200 }));

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-budget-retry',
      })
    ).resolves.toMatchObject({
      exhaustedBudget: false,
      remainingRepoCount: 0,
      errors: 0,
    });

    const freshnessIndex = sets.findIndex(entry =>
      runtimeStateSqlText(entry).includes('last_completed_run_id')
    );
    expect(freshnessIndex).toBeGreaterThanOrEqual(0);
    expect(wheres[freshnessIndex]).toContain("->>'runId'");
    expect(wheres[freshnessIndex]).toContain('chunkIndex');
    expect(wheres[freshnessIndex]).toContain('run-budget-retry');
  });

  it('skips completed repositories and finalizes freshness on the last chunk', async () => {
    const { db, sets, wheres } = createFakeDb({
      repositories: ['acme/widgets', 'acme/api'],
      runtimeState: {
        sync_run: {
          runId: 'run-budget-1',
          completedRepos: ['acme/widgets'],
          staleRepos: [],
          authInvalidRepos: [],
          synced: 0,
          errors: 0,
          skipped: 0,
          authInvalid: 0,
          reauthRequired: false,
        },
      },
    });
    const gitTokenService = createGitTokenService();
    const fetchStub = stubFetch(new Response(JSON.stringify([]), { status: 200 }));

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-budget-1',
      })
    ).resolves.toMatchObject({
      exhaustedBudget: false,
      remainingRepoCount: 0,
      authInvalid: 0,
    });

    expect(fetchStub).toHaveBeenCalledTimes(1);
    const freshnessIndex = sets.findIndex(entry =>
      runtimeStateSqlText(entry).includes('last_completed_run_id')
    );
    expect(freshnessIndex).toBeGreaterThanOrEqual(0);
    expect(wheres[freshnessIndex]).toContain("->>'runId'");
    expect(wheres[freshnessIndex]).toContain('chunkIndex');
    expect(wheres[freshnessIndex]).toContain('run-budget-1');
  });
});

describe('owner sync lease', () => {
  it('denies a claim held by another run without fetching or minting a token', async () => {
    const { db, sets, selectCount } = createFakeDb({
      repositories: ['acme/widgets'],
      claimAcquired: false,
      conflictRuntimeState: {
        sync_lease: {
          runId: 'other-run',
          chunkIndex: 0,
          expiresAt: '2999-01-01T00:00:00.000Z',
        },
      },
    });
    const gitTokenService = createGitTokenService();
    const fetchStub = stubFetch(new Response('unexpected'));

    const result = await syncOwner({
      db: db as never,
      gitTokenService,
      owner: { userId: 'user-1' },
      runId: 'run-1',
    });

    expect(result).toMatchObject({
      claimDenied: true,
      exhaustedBudget: false,
      holderRunId: 'other-run',
      commandResultCode: 'SYNC_ALREADY_RUNNING',
    });
    expect(result).not.toHaveProperty('staleChunk');
    expect(gitTokenService.getToken).not.toHaveBeenCalled();
    expect(fetchStub).not.toHaveBeenCalled();
    expect(selectCount()).toBe(0);
    expect(sets.some(entry => runtimeStateSqlText(entry).includes('last_synced_at'))).toBe(false);
  });

  it('returns staleChunk when an older chunk of this run already holds the lease', async () => {
    const { db } = createFakeDb({
      claimAcquired: false,
      conflictRuntimeState: {
        sync_lease: {
          runId: 'run-1',
          chunkIndex: 2,
          expiresAt: '2999-01-01T00:00:00.000Z',
        },
      },
    });
    const gitTokenService = createGitTokenService();
    const fetchStub = stubFetch(new Response('unexpected'));
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);

    const result = await syncOwner({
      db: db as never,
      gitTokenService,
      owner: { userId: 'user-1' },
      runId: 'run-1',
      chunkIndex: 1,
    });

    expect(result).toMatchObject({
      staleChunk: true,
      exhaustedBudget: false,
      holderRunId: 'run-1',
    });
    expect(result).not.toHaveProperty('claimDenied');
    expect(result).not.toHaveProperty('checkpointRejected');
    expect(gitTokenService.getToken).not.toHaveBeenCalled();
    expect(fetchStub).not.toHaveBeenCalled();
    expect(
      info.mock.calls.some(
        ([, meta]) =>
          typeof meta === 'object' &&
          meta !== null &&
          (meta as { reason?: string }).reason === 'stale_chunk'
      )
    ).toBe(true);
    info.mockRestore();
  });

  it('treats a completed redelivery as a normal non-exhausted result', async () => {
    const { db, selectCount } = createFakeDb({
      repositories: ['acme/widgets'],
      claimAcquired: false,
      conflictRuntimeState: {
        last_completed_run_id: 'run-1',
        sync_lease: { runId: 'run-1', chunkIndex: 5 },
      },
    });
    const gitTokenService = createGitTokenService();
    const fetchStub = stubFetch(new Response('unexpected'));

    const result = await syncOwner({
      db: db as never,
      gitTokenService,
      owner: { userId: 'user-1' },
      runId: 'run-1',
    });

    expect(result).not.toHaveProperty('claimDenied');
    expect(result).not.toHaveProperty('staleChunk');
    expect(result.exhaustedBudget).toBe(false);
    expect(gitTokenService.getToken).not.toHaveBeenCalled();
    expect(fetchStub).not.toHaveBeenCalled();
    expect(selectCount()).toBe(0);
  });

  it('returns CONFIG_DISABLED without teardown when the claim finds no owner row', async () => {
    const { db, sets } = createFakeDb({
      claimAcquired: false,
      conflictRuntimeState: null,
      configMissing: true,
    });
    const gitTokenService = createGitTokenService();

    const githubEgress = vi.fn(() => {
      throw new Error('egress must not resolve for a disabled config');
    });
    const result = await syncOwner({
      db: db as never,
      gitTokenService,
      owner: { userId: 'user-1' },
      runId: 'run-1',
      githubEgress,
    });

    expect(result).toMatchObject({ commandResultCode: 'CONFIG_DISABLED' });
    expect(githubEgress).not.toHaveBeenCalled();
    expect(result).not.toHaveProperty('claimDenied');
    expect(sets.some(entry => runtimeStateSqlText(entry).includes("- 'sync_lease'"))).toBe(false);
    expect(sets.some(entry => runtimeStateSqlText(entry).includes("- 'sync_run'"))).toBe(false);
  });

  it('fails closed at the GitHub read when an enrolled organization has no egress configuration', async () => {
    const { db } = createFakeDb();
    const gitTokenService = createGitTokenService();
    const fetchStub = stubFetch(new Response('unexpected'));

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { organizationId: 'org-egress' },
        runId: 'run-egress-missing',
        githubEgress: () =>
          gitHubEgressFetchForOrganization(
            {},
            {
              select: () => ({
                from: () => ({
                  where: () => ({ limit: async () => [{ enabled: true }] }),
                }),
              }),
            } as unknown as Parameters<typeof gitHubEgressFetchForOrganization>[1],
            'org-egress'
          ),
      })
    ).rejects.toThrow('STS');

    expect(gitTokenService.getToken).toHaveBeenCalled();
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('clears then releases when a successful claim finds no enabled config', async () => {
    const { db, sets } = createFakeDb({
      repositories: ['acme/widgets'],
      configMissing: true,
    });
    const gitTokenService = createGitTokenService();

    const result = await syncOwner({
      db: db as never,
      gitTokenService,
      owner: { userId: 'user-1' },
      runId: 'run-config-disabled',
    });

    expect(result).toMatchObject({ commandResultCode: 'CONFIG_DISABLED' });
    const clearIndex = sets.findIndex(entry => runtimeStateSqlText(entry).includes("- 'sync_run'"));
    const releaseIndex = sets.findIndex(entry =>
      runtimeStateSqlText(entry).includes("- 'sync_lease'")
    );
    expect(clearIndex).toBeGreaterThanOrEqual(0);
    expect(releaseIndex).toBeGreaterThan(clearIndex);
    expect(sets.some(entry => runtimeStateSqlText(entry).includes('last_synced_at'))).toBe(false);
  });

  it('clears then releases on the auth-invalid short-circuit after a successful claim', async () => {
    const { db, sets } = createFakeDb({
      authInvalidAt: new Date().toISOString(),
      repositories: ['acme/widgets', 'acme/api'],
    });
    const gitTokenService = createGitTokenService();
    const fetchStub = stubFetch(new Response('unexpected'));

    const result = await syncOwner({
      db: db as never,
      gitTokenService,
      owner: { userId: 'user-1' },
      runId: 'run-auth-invalid',
    });

    expect(result).toMatchObject({ authInvalid: 2, reauthRequired: true });
    expect(fetchStub).not.toHaveBeenCalled();
    const clearIndex = sets.findIndex(entry => runtimeStateSqlText(entry).includes("- 'sync_run'"));
    const releaseIndex = sets.findIndex(entry =>
      runtimeStateSqlText(entry).includes("- 'sync_lease'")
    );
    expect(clearIndex).toBeGreaterThanOrEqual(0);
    expect(releaseIndex).toBeGreaterThan(clearIndex);
    expect(sets.some(entry => runtimeStateSqlText(entry).includes('last_synced_at'))).toBe(false);
  });

  it('re-claims once and throws when a vanish-race deny leaves no visible holder', async () => {
    const { db, selectCount } = createFakeDb({
      claimAcquired: false,
      conflictRuntimeState: {},
    });
    const gitTokenService = createGitTokenService();
    const fetchStub = stubFetch(new Response('unexpected'));

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId: 'run-1',
      })
    ).rejects.toThrow('lost its lease holder and could not re-claim');

    expect(gitTokenService.getToken).not.toHaveBeenCalled();
    expect(fetchStub).not.toHaveBeenCalled();
    expect(selectCount()).toBe(0);
  });

  it('reports staleChunk without releasing when the terminal clear is owned by a newer chunk', async () => {
    const { db, sets } = createFakeDb({
      authInvalidAt: new Date().toISOString(),
      terminalAccepted: false,
      conflictRuntimeState: { sync_lease: { runId: 'run-auth-invalid', chunkIndex: 5 } },
    });
    const gitTokenService = createGitTokenService();

    const githubEgress = vi.fn(() => {
      throw new Error('egress must not resolve for a stale chunk');
    });
    const result = await syncOwner({
      db: db as never,
      gitTokenService,
      owner: { userId: 'user-1' },
      runId: 'run-auth-invalid',
      githubEgress,
    });

    expect(result).toMatchObject({ staleChunk: true, exhaustedBudget: false });
    expect(githubEgress).not.toHaveBeenCalled();
    expect(result).not.toHaveProperty('checkpointRejected');
    expect(sets.some(entry => runtimeStateSqlText(entry).includes("- 'sync_lease'"))).toBe(false);
  });

  it('reports checkpointRejected and releases when the terminal clear is superseded', async () => {
    const { db, sets } = createFakeDb({
      authInvalidAt: new Date().toISOString(),
      terminalAccepted: false,
      conflictRuntimeState: { sync_lease: { runId: 'other-run', chunkIndex: 0 } },
    });
    const gitTokenService = createGitTokenService();

    const result = await syncOwner({
      db: db as never,
      gitTokenService,
      owner: { userId: 'user-1' },
      runId: 'run-auth-invalid',
    });

    expect(result).toMatchObject({ checkpointRejected: true, exhaustedBudget: false });
    expect(result).not.toHaveProperty('staleChunk');
    const releaseIndex = sets.findIndex(entry =>
      runtimeStateSqlText(entry).includes("- 'sync_lease'")
    );
    expect(releaseIndex).toBeGreaterThanOrEqual(0);
  });

  it('returns the completed result and releases when the terminal clear finds this run completed', async () => {
    const runId = 'run-completed-teardown';
    const { db, sets } = createFakeDb({
      authInvalidAt: new Date().toISOString(),
      terminalAccepted: false,
      conflictRuntimeState: { last_completed_run_id: runId },
    });
    const gitTokenService = createGitTokenService();

    const result = await syncOwner({
      db: db as never,
      gitTokenService,
      owner: { userId: 'user-1' },
      runId,
    });

    // Exact empty result: dropping the completed-override would instead return the
    // auth-invalid result for 'acme/widgets' (authInvalid 1, reauthRequired true).
    expect(result).toEqual({
      synced: 0,
      errors: 0,
      skipped: 0,
      authInvalid: 0,
      authInvalidRepos: [],
      reauthRequired: false,
      staleRepos: [],
      exhaustedBudget: false,
      remainingRepoCount: 0,
    });
    const releaseIndex = sets.findIndex(entry =>
      runtimeStateSqlText(entry).includes("- 'sync_lease'")
    );
    expect(releaseIndex).toBeGreaterThanOrEqual(0);
  });

  it('clears and releases without a fetch when the acquired claim already completed this run', async () => {
    const runId = 'run-completed-redelivery';
    const { db, sets } = createFakeDb({
      repositories: ['acme/widgets'],
      claimRuntimeState: {
        last_completed_run_id: runId,
        sync_run: {
          runId,
          completedRepos: [],
          staleRepos: [],
          authInvalidRepos: [],
          synced: 0,
          errors: 0,
          skipped: 0,
          authInvalid: 0,
          reauthRequired: false,
          noProgressChunks: 0,
        },
      },
    });
    const gitTokenService = createGitTokenService();
    const fetchStub = stubFetch(new Response('unexpected'));

    const result = await syncOwner({
      db: db as never,
      gitTokenService,
      owner: { userId: 'user-1' },
      runId,
    });

    expect(result).not.toHaveProperty('claimDenied');
    expect(result).not.toHaveProperty('staleChunk');
    expect(result.exhaustedBudget).toBe(false);
    expect(gitTokenService.getToken).not.toHaveBeenCalled();
    expect(fetchStub).not.toHaveBeenCalled();
    const clearIndex = sets.findIndex(entry => runtimeStateSqlText(entry).includes("- 'sync_run'"));
    const releaseIndex = sets.findIndex(entry =>
      runtimeStateSqlText(entry).includes("- 'sync_lease'")
    );
    expect(clearIndex).toBeGreaterThanOrEqual(0);
    expect(releaseIndex).toBeGreaterThan(clearIndex);
  });

  it('throws a first-repo failure on a fresh skeleton claim that ignores a snapshot cursor', async () => {
    const runId = 'run-fresh-throw';
    const { db } = createFakeDb({
      repositories: ['acme/widgets', 'acme/api'],
      claimRuntimeState: {
        sync_run: {
          runId,
          completedRepos: [],
          staleRepos: [],
          authInvalidRepos: [],
          synced: 0,
          errors: 0,
          skipped: 0,
          authInvalid: 0,
          reauthRequired: false,
          noProgressChunks: 0,
        },
      },
      runtimeState: {
        sync_run: {
          runId,
          completedRepos: ['acme/widgets'],
          staleRepos: [],
          authInvalidRepos: [],
          synced: 0,
          errors: 0,
          skipped: 0,
          authInvalid: 0,
          reauthRequired: false,
        },
      },
    });
    const gitTokenService = createGitTokenService();
    const fetchStub = stubFetch(() => new Response('Service unavailable', { status: 500 }));

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId,
      })
    ).rejects.toThrow('GitHub API error 500 for repository 1');

    // A snapshot cursor would skip acme/widgets and fetch once; a skeleton fetches both.
    expect(fetchStub).toHaveBeenCalledTimes(2);
  });

  it('resumes only from the claim RETURNING and never from the returned skeleton', async () => {
    const runId = 'run-skeleton';
    const { db } = createFakeDb({
      repositories: ['acme/widgets', 'acme/api'],
      claimRuntimeState: {
        sync_run: {
          runId,
          completedRepos: [],
          staleRepos: [],
          authInvalidRepos: [],
          synced: 0,
          errors: 0,
          skipped: 0,
          authInvalid: 0,
          reauthRequired: false,
          noProgressChunks: 0,
        },
      },
      runtimeState: {
        sync_run: {
          runId,
          completedRepos: ['acme/widgets'],
          staleRepos: [],
          authInvalidRepos: [],
          synced: 0,
          errors: 0,
          skipped: 0,
          authInvalid: 0,
          reauthRequired: false,
        },
      },
    });
    const gitTokenService = createGitTokenService();
    const fetchStub = stubFetch(() => new Response(JSON.stringify([]), { status: 200 }));

    await expect(
      syncOwner({
        db: db as never,
        gitTokenService,
        owner: { userId: 'user-1' },
        runId,
      })
    ).resolves.toMatchObject({ exhaustedBudget: false, remainingRepoCount: 0, errors: 0 });

    // The same-runId cursor lives only on the getOwnerConfig snapshot; the claim
    // RETURNING is a skeleton. Resuming from the snapshot would skip acme/widgets
    // and fetch once. Reading only the RETURNING fetches both repos.
    expect(fetchStub).toHaveBeenCalledTimes(2);
  });

  it('rejects a checkpoint write superseded by another run', async () => {
    const { db, selectCount } = createFakeDb({
      repositories: ['acme/widgets', 'acme/api'],
      writeAccepted: false,
      conflictRuntimeState: { sync_lease: { runId: 'other-run', chunkIndex: 0 } },
    });
    const gitTokenService = createGitTokenService();
    stubFetch(new Response(JSON.stringify([]), { status: 200 }));

    const result = await syncOwner({
      db: db as never,
      gitTokenService,
      owner: { userId: 'user-1' },
      runId: 'run-budget-1',
      budgetMs: 0,
    });

    expect(result).toMatchObject({ checkpointRejected: true, exhaustedBudget: false });
    expect(result).not.toHaveProperty('staleChunk');
    expect(selectCount()).toBe(3);
  });

  it('reports staleChunk when a newer chunk of this run rejects a checkpoint write', async () => {
    const { db, sets } = createFakeDb({
      repositories: ['acme/widgets', 'acme/api'],
      writeAccepted: false,
      conflictRuntimeState: { sync_lease: { runId: 'run-budget-1', chunkIndex: 1 } },
    });
    const gitTokenService = createGitTokenService();
    stubFetch(new Response(JSON.stringify([]), { status: 200 }));

    const result = await syncOwner({
      db: db as never,
      gitTokenService,
      owner: { userId: 'user-1' },
      runId: 'run-budget-1',
      budgetMs: 0,
    });

    expect(result).toMatchObject({ staleChunk: true, exhaustedBudget: false });
    expect(result).not.toHaveProperty('checkpointRejected');
    expect(sets.some(entry => runtimeStateSqlText(entry).includes("- 'sync_lease'"))).toBe(false);
  });

  it('releases the lease and returns the empty result when a checkpoint write finds this run completed', async () => {
    const runId = 'run-budget-1';
    const { db, sets } = createFakeDb({
      repositories: ['acme/widgets', 'acme/api'],
      writeAccepted: false,
      conflictRuntimeState: { last_completed_run_id: runId },
    });
    const gitTokenService = createGitTokenService();
    stubFetch(new Response(JSON.stringify([]), { status: 200 }));

    const result = await syncOwner({
      db: db as never,
      gitTokenService,
      owner: { userId: 'user-1' },
      runId,
      budgetMs: 0,
    });

    // The completed arm always releases and overrides the partial chunk result.
    expect(result).toEqual({
      synced: 0,
      errors: 0,
      skipped: 0,
      authInvalid: 0,
      authInvalidRepos: [],
      reauthRequired: false,
      staleRepos: [],
      exhaustedBudget: false,
      remainingRepoCount: 0,
    });
    const releaseIndex = sets.findIndex(entry =>
      runtimeStateSqlText(entry).includes("- 'sync_lease'")
    );
    expect(releaseIndex).toBeGreaterThanOrEqual(0);
  });

  it('reports staleChunk without releasing when freshness is rejected by a newer chunk', async () => {
    const { db, sets } = createFakeDb({
      repositories: ['acme/widgets'],
      terminalAccepted: false,
      conflictRuntimeState: { sync_lease: { runId: 'run-fresh', chunkIndex: 1 } },
    });
    const gitTokenService = createGitTokenService();
    stubFetch(new Response(JSON.stringify([]), { status: 200 }));

    const result = await syncOwner({
      db: db as never,
      gitTokenService,
      owner: { userId: 'user-1' },
      runId: 'run-fresh',
    });

    expect(result).toMatchObject({ staleChunk: true, remainingRepoCount: 0 });
    expect(sets.some(entry => runtimeStateSqlText(entry).includes("- 'sync_lease'"))).toBe(false);
  });

  it('stops with SYNC_NO_PROGRESS at the no-progress chunk limit', async () => {
    const runId = 'run-noprogress';
    const { db, sets } = createFakeDb({
      repositories: ['acme/widgets', 'acme/api'],
      runtimeState: {
        sync_run: {
          runId,
          completedRepos: [],
          staleRepos: [],
          authInvalidRepos: [],
          synced: 0,
          errors: 0,
          skipped: 0,
          authInvalid: 0,
          reauthRequired: false,
          noProgressChunks: 1,
        },
      },
    });
    const gitTokenService = createGitTokenService();
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    stubFetch(new Response('Service unavailable', { status: 500 }));

    const result = await syncOwner({
      db: db as never,
      gitTokenService,
      owner: { userId: 'user-1' },
      runId,
      budgetMs: 0,
    });

    expect(result).toMatchObject({
      noProgress: true,
      exhaustedBudget: false,
      commandResultCode: 'SYNC_NO_PROGRESS',
    });

    const clearIndex = sets.findIndex(entry => runtimeStateSqlText(entry).includes("- 'sync_run'"));
    const releaseIndex = sets.findIndex(entry =>
      runtimeStateSqlText(entry).includes("- 'sync_lease'")
    );
    expect(clearIndex).toBeGreaterThanOrEqual(0);
    expect(releaseIndex).toBeGreaterThan(clearIndex);
    expect(
      info.mock.calls.some(
        ([message, meta]) =>
          message === 'Security sync lease released' &&
          (meta as { reason?: string } | undefined)?.reason === 'no_progress'
      )
    ).toBe(true);
    expect(
      info.mock.calls.some(
        ([message]) => message === 'Security sync owner budget exhausted; continuation required'
      )
    ).toBe(false);
    info.mockRestore();
  });

  it('releases the lease and returns the empty result when the no-progress clear finds this run completed', async () => {
    const runId = 'run-noprogress-completed';
    const { db, sets } = createFakeDb({
      repositories: ['acme/widgets', 'acme/api'],
      runtimeState: {
        sync_run: {
          runId,
          completedRepos: [],
          staleRepos: [],
          authInvalidRepos: [],
          synced: 0,
          errors: 0,
          skipped: 0,
          authInvalid: 0,
          reauthRequired: false,
          noProgressChunks: 1,
        },
      },
      terminalAccepted: false,
      conflictRuntimeState: { last_completed_run_id: runId },
    });
    const gitTokenService = createGitTokenService();
    stubFetch(new Response('Service unavailable', { status: 500 }));

    const result = await syncOwner({
      db: db as never,
      gitTokenService,
      owner: { userId: 'user-1' },
      runId,
      budgetMs: 0,
    });

    // Without the completed release this arm would leave the lease held.
    expect(result).toEqual({
      synced: 0,
      errors: 0,
      skipped: 0,
      authInvalid: 0,
      authInvalidRepos: [],
      reauthRequired: false,
      staleRepos: [],
      exhaustedBudget: false,
      remainingRepoCount: 0,
    });
    const releaseIndex = sets.findIndex(entry =>
      runtimeStateSqlText(entry).includes("- 'sync_lease'")
    );
    expect(releaseIndex).toBeGreaterThanOrEqual(0);
  });

  it('binds the claim fence and skeleton in the SQL text', async () => {
    const { db, sets, wheres } = createFakeDb({ repositories: ['acme/widgets'] });
    const gitTokenService = createGitTokenService();
    stubFetch(new Response(JSON.stringify([]), { status: 200 }));

    await syncOwner({
      db: db as never,
      gitTokenService,
      owner: { userId: 'user-1' },
      runId: 'run-1',
      chunkIndex: 0,
    });

    const claimWhere = wheres[0] ?? '';
    const claimSet = runtimeStateSqlText(sets[0] ?? {});
    expect(claimWhere).toContain('jsonb_exists');
    expect(claimWhere).toContain('expiresAt');
    expect(claimWhere).toContain('sync_lease');
    expect(claimWhere).toContain('chunkIndex');
    expect(claimWhere).toContain('<=');
    expect(claimWhere).toContain('IS DISTINCT FROM');
    expect(claimSet).toContain("'chunkIndex'");
    expect(claimSet).not.toContain('"chunkIndex"');
    expect(claimSet).toContain('noProgressChunks');

    const releaseIndex = sets.findIndex(entry =>
      runtimeStateSqlText(entry).includes("- 'sync_lease'")
    );
    expect(releaseIndex).toBeGreaterThanOrEqual(0);
    expect(wheres[releaseIndex]).toContain("->>'runId'");
    expect(wheres[releaseIndex]).toContain('<=');
    expect(wheres[releaseIndex]).not.toContain(' OR ');
  });
});

describe('Worker auto-analysis queue sync', () => {
  it('matches automatic-analysis eligibility boundaries for newly synced findings', () => {
    expect(
      isFindingEligibleForAutoAnalysis({
        findingCreatedAt: '2026-05-18T10:00:00.000Z',
        findingStatus: 'open',
        severity: 'high',
        ownerAutoAnalysisEnabledAt: '2026-05-18T09:00:00.000Z',
        isAgentEnabled: true,
        autoAnalysisEnabled: true,
        autoAnalysisMinSeverity: 'high',
      })
    ).toEqual({ eligible: true, severityRank: 1 });

    expect(
      isFindingEligibleForAutoAnalysis({
        findingCreatedAt: '2026-05-18T08:00:00.000Z',
        findingStatus: 'open',
        severity: 'high',
        ownerAutoAnalysisEnabledAt: '2026-05-18T09:00:00.000Z',
        isAgentEnabled: true,
        autoAnalysisEnabled: true,
        autoAnalysisMinSeverity: 'high',
      })
    ).toEqual({ eligible: false, severityRank: 1 });

    expect(
      isFindingEligibleForAutoAnalysis({
        findingCreatedAt: '2026-05-18T10:00:00.000Z',
        findingStatus: 'open',
        severity: 'unexpected',
        ownerAutoAnalysisEnabledAt: '2026-05-18T09:00:00.000Z',
        isAgentEnabled: true,
        autoAnalysisEnabled: true,
        autoAnalysisMinSeverity: 'all',
      })
    ).toEqual({ eligible: true, severityRank: 3 });
  });

  it('enqueues eligible findings for Worker-owned automatic analysis', async () => {
    const inserted: unknown[] = [];
    const tx = {
      update: () => ({
        set: () => ({
          where: async () => undefined,
        }),
      }),
      insert: () => ({
        values: (values: unknown) => ({
          onConflictDoNothing: () => ({
            returning: async () => {
              inserted.push(values);
              return [{ id: 'queue-row' }];
            },
          }),
        }),
      }),
    };
    const db = {
      transaction: async (callback: (transaction: typeof tx) => Promise<void>) => callback(tx),
    };

    await expect(
      syncAutoAnalysisQueueForFinding(db as never, {
        owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        findingCreatedAt: '2026-05-18T10:00:00.000Z',
        previousStatus: null,
        currentStatus: 'open',
        severity: 'critical',
        isAgentEnabled: true,
        autoAnalysisEnabled: true,
        autoAnalysisMinSeverity: 'high',
        ownerAutoAnalysisEnabledAt: '2026-05-18T09:00:00.000Z',
      })
    ).resolves.toEqual({
      enqueueCount: 1,
      eligibleCount: 1,
      boundarySkipCount: 0,
      unknownSeverityCount: 0,
    });
    expect(inserted[0]).toMatchObject({
      finding_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      owned_by_organization_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      queue_status: 'queued',
      severity_rank: 0,
    });
  });

  it('enqueues unknown severity at the all threshold using the durable low queue rank', async () => {
    const inserted: unknown[] = [];
    const tx = {
      update: () => ({
        set: () => ({
          where: async () => undefined,
        }),
      }),
      insert: () => ({
        values: (values: unknown) => ({
          onConflictDoNothing: () => ({
            returning: async () => {
              inserted.push(values);
              return [{ id: 'queue-row' }];
            },
          }),
        }),
      }),
    };
    const db = {
      transaction: async (callback: (transaction: typeof tx) => Promise<void>) => callback(tx),
    };

    await expect(
      syncAutoAnalysisQueueForFinding(db as never, {
        owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        findingId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        findingCreatedAt: '2026-05-18T10:00:00.000Z',
        previousStatus: null,
        currentStatus: 'open',
        severity: 'unexpected',
        isAgentEnabled: true,
        autoAnalysisEnabled: true,
        autoAnalysisMinSeverity: 'all',
        ownerAutoAnalysisEnabledAt: '2026-05-18T09:00:00.000Z',
      })
    ).resolves.toEqual({
      enqueueCount: 1,
      eligibleCount: 1,
      boundarySkipCount: 0,
      unknownSeverityCount: 1,
    });
    expect(inserted[0]).toMatchObject({
      finding_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      owned_by_organization_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      queue_status: 'queued',
      severity_rank: 3,
    });
  });
});
