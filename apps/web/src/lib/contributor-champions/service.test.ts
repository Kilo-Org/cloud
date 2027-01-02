import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  contributor_champion_contributors,
  contributor_champion_events,
  contributor_champion_memberships,
  contributor_champion_sync_state,
} from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { KILO_ORGANIZATION_ID } from '@kilocode/app-shared/organizations';
import type { fetchWithBackoff as fetchWithBackoffType } from '@kilocode/web-shared/lib/fetchWithBackoff';
import type { grantCreditForCategory as grantCreditForCategoryType } from '@kilocode/web-shared/lib/promotionalCredits';
import type * as serviceModule from './service';

const mockedFetchWithBackoff = jest.fn() as jest.MockedFunction<typeof fetchWithBackoffType>;
const mockedGrantCredit = jest.fn() as jest.MockedFunction<typeof grantCreditForCategoryType>;
const mockCreateGitHubEgressFetch = jest.fn();

const originalEnv = process.env;
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  STS_URL: '',
  isConfirmedProductionRuntime: () => false,
}));

jest.mock('@kilocode/github-egress-client', () => ({
  ...jest.requireActual<object>('@kilocode/github-egress-client'),
  createGitHubEgressFetch: mockCreateGitHubEgressFetch,
}));

jest.mock('@kilocode/web-shared/lib/sts-deployment', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/sts-deployment'),
  stsIssuerOfDeployment: () => 'https://sts.example.test',
}));

jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsServiceTokenFrom: async () => 'test-sts-token',
}));

jest.mock('@kilocode/web-shared/lib/fetchWithBackoff', () => ({
  fetchWithBackoff: mockedFetchWithBackoff,
}));

jest.mock('@kilocode/web-shared/lib/promotionalCredits', () => ({
  grantCreditForCategory: mockedGrantCredit,
}));

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));

let enrollContributorChampion: typeof serviceModule.enrollContributorChampion;
let getContributorChampionLeaderboard: typeof serviceModule.getContributorChampionLeaderboard;
let getContributorChampionProfileBadgeForUser: typeof serviceModule.getContributorChampionProfileBadgeForUser;
let getContributorChampionReviewQueue: typeof serviceModule.getContributorChampionReviewQueue;
let getEnrolledContributorChampions: typeof serviceModule.getEnrolledContributorChampions;
let manualEnrollContributor: typeof serviceModule.manualEnrollContributor;
let processAutoTierUpgrades: typeof serviceModule.processAutoTierUpgrades;
let refreshContributorChampionCredits: typeof serviceModule.refreshContributorChampionCredits;
let searchKiloUsersByEmail: typeof serviceModule.searchKiloUsersByEmail;
let syncContributorChampionData: typeof serviceModule.syncContributorChampionData;
let upgradeContributorChampionTier: typeof serviceModule.upgradeContributorChampionTier;
let upsertContributorSelectedTier: typeof serviceModule.upsertContributorSelectedTier;

beforeAll(async () => {
  ({
    enrollContributorChampion,
    getContributorChampionLeaderboard,
    getContributorChampionProfileBadgeForUser,
    getContributorChampionReviewQueue,
    getEnrolledContributorChampions,
    manualEnrollContributor,
    processAutoTierUpgrades,
    refreshContributorChampionCredits,
    searchKiloUsersByEmail,
    syncContributorChampionData,
    upgradeContributorChampionTier,
    upsertContributorSelectedTier,
  } = await import('./service'));
});

function toUrl(input: string | URL | Request): URL {
  if (typeof input === 'string' || input instanceof URL) {
    return new URL(input);
  }
  return new URL(input.url);
}

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status, statusText: status === 200 ? 'OK' : 'ERROR' });
}

function rejectingBodyResponse(status: number): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('synthetic-body-stream-failure'));
      },
    }),
    { status }
  );
}

type GraphqlPullRequestAlias = { alias: string; prNumber: number };

function parseGraphqlBody(init: RequestInit | undefined): {
  query: string;
  aliases: GraphqlPullRequestAlias[];
} {
  const rawBody = typeof init?.body === 'string' ? init.body : '';
  const body = rawBody ? (JSON.parse(rawBody) as { query?: string }) : { query: undefined };
  const query = body.query ?? '';
  const aliases = Array.from(query.matchAll(/(\w+): pullRequest\(number: (\d+)\)/g), match => ({
    alias: match[1] ?? '',
    prNumber: Number(match[2]),
  }));
  return { query, aliases };
}

function graphqlCommit(email: string | null, login: string | null) {
  return {
    commit: {
      author: {
        email,
        user: login === null ? null : { login },
      },
    },
  };
}

function graphqlCommitsResponse(
  init: RequestInit | undefined,
  commitsByPrNumber: Record<number, Array<ReturnType<typeof graphqlCommit>>>
): Response {
  const repository: Record<string, unknown> = {};
  for (const { alias, prNumber } of parseGraphqlBody(init).aliases) {
    repository[alias] = {
      commits: { nodes: commitsByPrNumber[prNumber] ?? [] },
    };
  }
  return jsonResponse({ data: { repository } });
}

function sqlTemplateText(query: unknown): string {
  const chunks = (query as { queryChunks?: unknown[] }).queryChunks ?? [];
  return chunks
    .map(chunk => {
      if (typeof chunk === 'string') return chunk;
      if (chunk && typeof chunk === 'object') {
        if ('queryChunks' in chunk) return sqlTemplateText(chunk);
        if ('value' in chunk) {
          const value = (chunk as { value: unknown }).value;
          if (Array.isArray(value)) return value.map(String).join('');
          return typeof value === 'string' ? value : '?';
        }
      }
      return '?';
    })
    .join('');
}

async function runWithTransactionOperationCounts<T>(
  run: () => Promise<T>
): Promise<{ result: T; insertCalls: number; executeCalls: number }> {
  const originalTransaction = db.transaction.bind(db);
  let insertCalls = 0;
  let executeCalls = 0;
  const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation(((
    callback: (tx: unknown) => Promise<unknown>
  ) =>
    originalTransaction(async tx => {
      const wrapped = new Proxy(tx, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver);
          if (typeof value !== 'function') return value;
          if (property === 'insert') {
            return (...args: unknown[]) => {
              insertCalls += 1;
              return value.apply(target, args);
            };
          }
          if (property === 'execute') {
            return (...args: unknown[]) => {
              executeCalls += 1;
              return value.apply(target, args);
            };
          }
          return value.bind(target);
        },
      });
      return await callback(wrapped);
    })) as unknown as typeof db.transaction);
  try {
    const result = await run();
    return { result, insertCalls, executeCalls };
  } finally {
    transactionSpy.mockRestore();
  }
}

async function insertContributor(input: {
  login: string;
  allTimeContributions: number;
  githubUserId?: number | null;
  manualEmail?: string | null;
}) {
  const rows = await db
    .insert(contributor_champion_contributors)
    .values({
      github_login: input.login,
      github_profile_url: `https://github.com/${input.login}`,
      github_user_id: input.githubUserId ?? null,
      manual_email: input.manualEmail ?? null,
      all_time_contributions: input.allTimeContributions,
      first_contribution_at: daysAgo(200),
      last_contribution_at: daysAgo(1),
    })
    .returning({ id: contributor_champion_contributors.id });

  return rows[0].id;
}

async function insertEvent(input: {
  contributorId: string;
  prNumber: number;
  mergedAt: string;
  login: string;
  email?: string | null;
}) {
  await db.insert(contributor_champion_events).values({
    contributor_id: input.contributorId,
    repo_full_name: 'Kilo-Org/kilocode',
    github_pr_number: input.prNumber,
    github_pr_url: `https://github.com/Kilo-Org/kilocode/pull/${input.prNumber}`,
    github_pr_title: `PR ${input.prNumber}`,
    github_author_login: input.login,
    github_author_email: input.email ?? null,
    merged_at: input.mergedAt,
  });
}

let nextEventPrNumber = 12_000;

async function insertLinkedContributor(input: { login: string; email: string }) {
  const contributorId = await insertContributor({ login: input.login, allTimeContributions: 20 });
  nextEventPrNumber += 1;
  await insertEvent({
    contributorId,
    prNumber: nextEventPrNumber,
    mergedAt: daysAgo(5),
    login: input.login,
    email: input.email,
  });
  return contributorId;
}

async function readMembership(contributorId: string) {
  return db.query.contributor_champion_memberships.findFirst({
    where: eq(contributor_champion_memberships.contributor_id, contributorId),
  });
}

async function insertDisplacedManualContributor(input: {
  handle: string;
  manualEmail: string | null;
  allTimeContributions?: number;
  tier?: 'contributor' | 'ambassador' | 'champion';
  linkedKiloUserId?: string | null;
}) {
  const id = await insertContributor({
    login: input.handle,
    allTimeContributions: input.allTimeContributions ?? 3,
    manualEmail: input.manualEmail,
  });
  await db
    .update(contributor_champion_contributors)
    .set({ github_login: `${input.handle}#${id}`, github_profile_url: '#' })
    .where(eq(contributor_champion_contributors.id, id));
  const tier = input.tier ?? 'ambassador';
  const creditAmountMicrodollars = tier === 'ambassador' ? 50_000_000 : 0;
  await db.insert(contributor_champion_memberships).values({
    contributor_id: id,
    selected_tier: tier,
    enrolled_tier: tier,
    enrolled_at: daysAgo(1),
    credit_amount_microdollars: creditAmountMicrodollars,
    linked_kilo_user_id: input.linkedKiloUserId ?? null,
    credits_last_granted_at: daysAgo(10),
    credits_window_granted_microdollars: creditAmountMicrodollars,
  });
  return id;
}

function mockSyncResponses(
  pullRequests: Array<{
    number: number;
    login: string;
    userId: number;
    mergedAt: string;
    profileUrl?: string;
  }>
): void {
  const pullRequestByNumber = new Map(
    pullRequests.map(pullRequest => [pullRequest.number, pullRequest])
  );
  mockedFetchWithBackoff.mockImplementation(async (url, init) => {
    const parsedUrl = toUrl(url);
    if (parsedUrl.pathname.endsWith('/search/issues')) {
      if (parsedUrl.searchParams.get('page') !== '1') {
        return jsonResponse({ total_count: pullRequests.length, items: [] });
      }
      return jsonResponse({
        total_count: pullRequests.length,
        items: pullRequests.map(pullRequest => ({
          number: pullRequest.number,
          html_url: `https://github.com/Kilo-Org/kilocode/pull/${pullRequest.number}`,
          title: `PR ${pullRequest.number}`,
          pull_request: { merged_at: pullRequest.mergedAt },
          user: {
            login: pullRequest.login,
            id: pullRequest.userId,
            type: 'User',
            html_url: pullRequest.profileUrl ?? `https://github.com/${pullRequest.login}`,
          },
        })),
      });
    }
    if (parsedUrl.pathname === '/graphql') {
      const commitsByPrNumber: Record<number, Array<ReturnType<typeof graphqlCommit>>> = {};
      for (const { prNumber } of parseGraphqlBody(init).aliases) {
        const pullRequest = pullRequestByNumber.get(prNumber);
        if (!pullRequest) throw new Error(`Unknown PR in GraphQL query: ${prNumber}`);
        commitsByPrNumber[prNumber] = [
          graphqlCommit(`${pullRequest.login}@example.com`, pullRequest.login),
        ];
      }
      return graphqlCommitsResponse(init, commitsByPrNumber);
    }
    throw new Error(`Unexpected GitHub request in test: ${url}`);
  });
}

describe('contributor champions service', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    mockCreateGitHubEgressFetch.mockReset();
    process.env = {
      ...originalEnv,
      GITHUB_ADMIN_STATS_TOKEN: 'test-github-token',
      CONTRIBUTOR_CHAMPION_TEAM_EMAILS: '',
    };
    // The egress route is chosen from the environment, so every test starts on the direct path.
    delete process.env.GITHUB_EGRESS_ORIGIN;
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(contributor_champion_memberships);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(contributor_champion_events);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(contributor_champion_sync_state);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(contributor_champion_contributors);
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('computes suggested tier boundaries for contributor, ambassador, and champion', async () => {
    const belowContributorId = await insertContributor({
      login: 'below-contributor',
      allTimeContributions: 14,
    });
    const contributorBoundaryId = await insertContributor({
      login: 'contributor-boundary',
      allTimeContributions: 14,
    });
    const ambassadorBoundaryId = await insertContributor({
      login: 'ambassador-boundary',
      allTimeContributions: 14,
    });
    const championBoundaryId = await insertContributor({
      login: 'champion-boundary',
      allTimeContributions: 15,
    });

    for (let index = 0; index < 4; index += 1) {
      await insertEvent({
        contributorId: belowContributorId,
        prNumber: 1_000 + index,
        mergedAt: daysAgo(10),
        login: 'below-contributor',
      });
    }

    await insertEvent({
      contributorId: contributorBoundaryId,
      prNumber: 2_000,
      mergedAt: daysAgo(89),
      login: 'contributor-boundary',
    });

    for (let index = 0; index < 5; index += 1) {
      await insertEvent({
        contributorId: ambassadorBoundaryId,
        prNumber: 3_000 + index,
        mergedAt: daysAgo(2),
        login: 'ambassador-boundary',
      });
    }

    await insertEvent({
      contributorId: championBoundaryId,
      prNumber: 4_000,
      mergedAt: daysAgo(200),
      login: 'champion-boundary',
    });

    const leaderboard = await getContributorChampionLeaderboard();
    const byLogin = new Map(leaderboard.map(row => [row.githubLogin, row]));

    expect(byLogin.get('below-contributor')?.suggestedTier).toBe('contributor');
    expect(byLogin.get('contributor-boundary')?.contributions90d).toBe(1);
    expect(byLogin.get('contributor-boundary')?.suggestedTier).toBe('contributor');
    expect(byLogin.get('ambassador-boundary')?.contributions90d).toBe(5);
    expect(byLogin.get('ambassador-boundary')?.suggestedTier).toBe('ambassador');
    expect(byLogin.get('champion-boundary')?.contributionsAllTime).toBe(15);
    expect(byLogin.get('champion-boundary')?.suggestedTier).toBe('champion');
  });

  it('supports selected tier and enrollment workflow transitions', async () => {
    const contributorId = await insertContributor({
      login: 'review-candidate',
      allTimeContributions: 5,
    });

    for (let index = 0; index < 5; index += 1) {
      await insertEvent({
        contributorId,
        prNumber: 5_000 + index,
        mergedAt: daysAgo(7),
        login: 'review-candidate',
      });
    }

    const reviewQueueBefore = await getContributorChampionReviewQueue();
    expect(reviewQueueBefore.map(row => row.contributorId)).toContain(contributorId);

    await upsertContributorSelectedTier({
      contributorId,
      selectedTier: 'champion',
    });

    const leaderboardAfterSelection = await getContributorChampionLeaderboard();
    const selectedRow = leaderboardAfterSelection.find(row => row.contributorId === contributorId);
    expect(selectedRow?.selectedTier).toBe('champion');

    const enrollmentResult = await enrollContributorChampion({ contributorId, tier: null });
    expect(enrollmentResult.enrolledTier).toBe('champion');

    const membership = await db.query.contributor_champion_memberships.findFirst({
      where: eq(contributor_champion_memberships.contributor_id, contributorId),
    });
    expect(membership?.selected_tier).toBe('champion');
    expect(membership?.enrolled_tier).toBe('champion');
    expect(membership?.enrolled_at).not.toBeNull();

    const enrolled = await getEnrolledContributorChampions();
    expect(enrolled.map(row => row.contributorId)).toContain(contributorId);

    const reviewQueueAfter = await getContributorChampionReviewQueue();
    expect(reviewQueueAfter.map(row => row.contributorId)).not.toContain(contributorId);
  });

  it('resolves the latest non-null event email and counts events across window boundaries', async () => {
    const contributorId = await insertContributor({
      login: 'boundary-contributor',
      allTimeContributions: 6,
      manualEmail: 'manual-fallback@example.com',
    });

    await insertEvent({
      contributorId,
      prNumber: 9_001,
      mergedAt: daysAgo(120),
      login: 'boundary-contributor',
      email: 'older@example.com',
    });
    await insertEvent({
      contributorId,
      prNumber: 9_002,
      mergedAt: daysAgo(95),
      login: 'boundary-contributor',
      email: 'latest-non-null@example.com',
    });
    await insertEvent({
      contributorId,
      prNumber: 9_003,
      mergedAt: daysAgo(60),
      login: 'boundary-contributor',
      email: null,
    });
    await insertEvent({
      contributorId,
      prNumber: 9_004,
      mergedAt: daysAgo(31),
      login: 'boundary-contributor',
      email: null,
    });
    await insertEvent({
      contributorId,
      prNumber: 9_005,
      mergedAt: daysAgo(29),
      login: 'boundary-contributor',
      email: null,
    });
    await insertEvent({
      contributorId,
      prNumber: 9_006,
      mergedAt: daysAgo(5),
      login: 'boundary-contributor',
      email: null,
    });

    const nullOnlyContributorId = await insertContributor({
      login: 'null-email-contributor',
      allTimeContributions: 1,
      manualEmail: 'manual-only@example.com',
    });
    await insertEvent({
      contributorId: nullOnlyContributorId,
      prNumber: 9_007,
      mergedAt: daysAgo(3),
      login: 'null-email-contributor',
      email: null,
    });

    const leaderboard = await getContributorChampionLeaderboard();
    const byLogin = new Map(leaderboard.map(row => [row.githubLogin, row]));

    expect(byLogin.get('boundary-contributor')?.email).toBe('latest-non-null@example.com');
    expect(byLogin.get('boundary-contributor')?.contributions30d).toBe(2);
    expect(byLogin.get('boundary-contributor')?.contributions90d).toBe(4);
    expect(byLogin.get('boundary-contributor')?.contributionsAllTime).toBe(6);

    expect(byLogin.get('null-email-contributor')?.email).toBe('manual-only@example.com');
    expect(byLogin.get('null-email-contributor')?.contributions30d).toBe(1);
    expect(byLogin.get('null-email-contributor')?.contributions90d).toBe(1);
  });

  it('includes zero-event manual contributors in leaderboard and enrolled results but not the review queue', async () => {
    const manualEnrolledId = await insertContributor({
      login: 'manual-enrolled',
      allTimeContributions: 12,
      manualEmail: 'manual-enrolled@example.com',
    });
    await db.insert(contributor_champion_memberships).values({
      contributor_id: manualEnrolledId,
      selected_tier: 'ambassador',
      enrolled_tier: 'ambassador',
      enrolled_at: daysAgo(2),
    });

    const manualUnenrolledId = await insertContributor({
      login: 'manual-unenrolled',
      allTimeContributions: 3,
      manualEmail: 'manual-unenrolled@example.com',
    });

    const leaderboard = await getContributorChampionLeaderboard();
    const leaderboardById = new Map(leaderboard.map(row => [row.contributorId, row]));
    expect(leaderboardById.get(manualEnrolledId)?.contributions30d).toBe(0);
    expect(leaderboardById.get(manualEnrolledId)?.contributions90d).toBe(0);
    expect(leaderboardById.get(manualEnrolledId)?.email).toBe('manual-enrolled@example.com');
    expect(leaderboardById.get(manualUnenrolledId)?.contributions90d).toBe(0);

    const enrolled = await getEnrolledContributorChampions();
    expect(enrolled.map(row => row.contributorId)).toEqual([manualEnrolledId]);

    const reviewQueue = await getContributorChampionReviewQueue();
    expect(reviewQueue.map(row => row.contributorId)).not.toContain(manualEnrolledId);
    expect(reviewQueue.map(row => row.contributorId)).not.toContain(manualUnenrolledId);
  });

  it('keeps selected-but-unenrolled contributors in the review queue only when they have recent contributions', async () => {
    const selectedWithEventsId = await insertContributor({
      login: 'selected-with-events',
      allTimeContributions: 5,
    });
    await insertEvent({
      contributorId: selectedWithEventsId,
      prNumber: 9_101,
      mergedAt: daysAgo(10),
      login: 'selected-with-events',
    });
    await db.insert(contributor_champion_memberships).values({
      contributor_id: selectedWithEventsId,
      selected_tier: 'champion',
      enrolled_tier: null,
      enrolled_at: null,
    });

    const selectedWithoutEventsId = await insertContributor({
      login: 'selected-without-events',
      allTimeContributions: 0,
    });
    await db.insert(contributor_champion_memberships).values({
      contributor_id: selectedWithoutEventsId,
      selected_tier: 'contributor',
      enrolled_tier: null,
      enrolled_at: null,
    });

    const reviewQueue = await getContributorChampionReviewQueue();
    const queued = reviewQueue.find(row => row.contributorId === selectedWithEventsId);
    expect(queued?.selectedTier).toBe('champion');
    expect(reviewQueue.map(row => row.contributorId)).not.toContain(selectedWithoutEventsId);

    const enrolled = await getEnrolledContributorChampions();
    expect(enrolled.map(row => row.contributorId)).not.toContain(selectedWithEventsId);
  });

  it('scans contributor_champion_events once and pushes leaderboard scope filters into SQL', async () => {
    const executeSpy = jest.spyOn(db, 'execute');
    try {
      await getContributorChampionLeaderboard();
      const leaderboardQueries = executeSpy.mock.calls.map(call => sqlTemplateText(call[0]));
      expect(leaderboardQueries).toHaveLength(1);
      const leaderboardQuery = leaderboardQueries[0] ?? '';
      expect(leaderboardQuery).not.toMatch(/last_email|counts_30d|counts_90d/);
      expect(leaderboardQuery.match(/FROM contributor_champion_events/g)).toHaveLength(1);

      executeSpy.mockClear();
      await getContributorChampionReviewQueue();
      const reviewQueueQueries = executeSpy.mock.calls.map(call => sqlTemplateText(call[0]));
      expect(reviewQueueQueries).toHaveLength(1);
      const reviewQueueQuery = reviewQueueQueries[0] ?? '';
      expect(reviewQueueQuery.match(/FROM contributor_champion_events/g)).toHaveLength(1);
      expect(reviewQueueQuery).toMatch(/WHERE NOT EXISTS/);
      expect(reviewQueueQuery).toContain('m.enrolled_tier IS NULL');
      expect(reviewQueueQuery).toContain('m.enrolled_at IS NULL');
      expect(reviewQueueQuery).toContain('COALESCE(es.contributions_90d, 0) > 0');

      executeSpy.mockClear();
      await getEnrolledContributorChampions();
      const enrolledQueries = executeSpy.mock.calls.map(call => sqlTemplateText(call[0]));
      expect(enrolledQueries).toHaveLength(1);
      const enrolledQuery = enrolledQueries[0] ?? '';
      expect(enrolledQuery.match(/FROM contributor_champion_events/g)).toHaveLength(1);
      expect(enrolledQuery).toMatch(/WHERE EXISTS/);
      expect(enrolledQuery).not.toMatch(/WHERE NOT EXISTS/);
      expect(enrolledQuery).toContain(
        'WHERE m.enrolled_tier IS NOT NULL OR m.enrolled_at IS NOT NULL'
      );
    } finally {
      executeSpy.mockRestore();
    }
  });

  it.each([
    [
      'HTTP search failure',
      () =>
        new Response('synthetic-provider-body', {
          status: 503,
          statusText: 'synthetic-provider-status',
        }),
      'GitHub search PRs failed: 503',
    ],
    [
      'malformed search JSON',
      () => new Response('synthetic-provider-body'),
      'GitHub search PRs returned an invalid response',
    ],
    [
      'invalid search schema',
      () => Response.json('synthetic-provider-body'),
      'GitHub search PRs returned an invalid response',
    ],
  ] as const)(
    'does not expose %s or advance the checkpoint',
    async (_case, makeResponse, message) => {
      mockedFetchWithBackoff.mockResolvedValueOnce(makeResponse());
      const sync = syncContributorChampionData();
      await expect(sync).rejects.toHaveProperty('message', message);
      await expect(sync).rejects.not.toHaveProperty('cause');
      expect(await db.select().from(contributor_champion_sync_state)).toEqual([]);
    }
  );

  it('fails the sync without advancing the checkpoint if the commit response is malformed', async () => {
    mockedFetchWithBackoff
      .mockResolvedValueOnce(
        Response.json({
          total_count: 1,
          items: [
            {
              number: 7101,
              html_url: 'https://github.com/Kilo-Org/kilocode/pull/7101',
              title: 'Synthetic contributor PR',
              pull_request: { merged_at: daysAgo(1) },
              user: { login: 'fixture-external-contributor', id: 999001, type: 'User' },
            },
          ],
        })
      )
      .mockResolvedValueOnce(new Response('synthetic-provider-body'));

    const sync = syncContributorChampionData();
    await expect(sync).rejects.toHaveProperty(
      'message',
      'GitHub list PR commits returned an invalid response'
    );
    await expect(sync).rejects.not.toHaveProperty('cause');
    expect(await db.select().from(contributor_champion_sync_state)).toEqual([]);
    expect(await db.select().from(contributor_champion_events)).toEqual([]);
  });

  it('logs the sanitized GitHub error reason on a non-2xx search response', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockedFetchWithBackoff.mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'Bad credentials\u0007' }), {
        status: 403,
        headers: { 'x-github-request-id': 'ABCD:1234:5678' },
      })
    );
    try {
      await expect(syncContributorChampionData()).rejects.toHaveProperty(
        'message',
        'GitHub search PRs failed: 403'
      );
      expect(warnSpy).toHaveBeenCalledWith(
        'GitHub admin request failed',
        expect.objectContaining({
          status: 403,
          operation: 'search PRs',
          githubErrorReason: 'bad_credentials',
          requestId: 'ABCD:1234:5678',
        })
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('keeps the null email fallback when the commit error body stream rejects', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockedFetchWithBackoff
      .mockResolvedValueOnce(
        Response.json({
          total_count: 1,
          items: [
            {
              number: 7301,
              html_url: 'https://github.com/Kilo-Org/kilocode/pull/7301',
              title: 'Synthetic stream failure PR',
              pull_request: { merged_at: daysAgo(1) },
              user: { login: 'stream-failure-author', id: 999004, type: 'User' },
            },
          ],
        })
      )
      .mockResolvedValueOnce(rejectingBodyResponse(403));
    try {
      const sync = await syncContributorChampionData();
      expect(sync.fetchedMergedPullRequests).toBe(1);
      const events = await db.select().from(contributor_champion_events);
      expect(events).toHaveLength(1);
      expect(events[0]?.github_author_login).toBe('stream-failure-author');
      expect(events[0]?.github_author_email).toBeNull();
      expect(warnSpy).toHaveBeenCalledWith(
        'GitHub admin request failed',
        expect.objectContaining({
          status: 403,
          operation: 'list PR commits',
          githubErrorReason: 'body_read_failed',
        })
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('sync is idempotent, excludes team members, and updates rolling/all-time counts', async () => {
    mockedFetchWithBackoff.mockImplementation(async (url, init) => {
      const parsedUrl = toUrl(url);
      if (
        parsedUrl.pathname.endsWith('/search/issues') &&
        parsedUrl.searchParams.get('page') === '1'
      ) {
        return jsonResponse({
          total_count: 2,
          items: [
            {
              number: 7101,
              html_url: 'https://github.com/Kilo-Org/kilocode/pull/7101',
              title: 'External contribution 1',
              pull_request: {
                merged_at: daysAgo(30),
              },
              user: {
                login: 'external-contributor',
                id: 999001,
                type: 'User',
                html_url: 'https://github.com/external-contributor',
              },
            },
            {
              number: 7102,
              html_url: 'https://github.com/Kilo-Org/kilocode/pull/7102',
              title: 'Internal team PR',
              pull_request: {
                merged_at: daysAgo(29),
              },
              user: {
                login: 'brianturcotte',
                id: 999002,
                type: 'User',
                html_url: 'https://github.com/brianturcotte',
              },
            },
          ],
        });
      }

      if (parsedUrl.pathname === '/graphql') {
        return graphqlCommitsResponse(init, {
          7101: [graphqlCommit('external-contributor@example.com', 'external-contributor')],
        });
      }

      if (
        parsedUrl.pathname.endsWith('/search/issues') &&
        parsedUrl.searchParams.get('page') === '2'
      ) {
        return jsonResponse({
          total_count: 2,
          items: [],
        });
      }

      throw new Error(`Unexpected GitHub request in test: ${url}`);
    });

    const firstSync = await syncContributorChampionData();
    expect(firstSync.insertedContributionEvents).toBe(1);
    expect(firstSync.fetchedMergedPullRequests).toBe(1);
    expect(mockedFetchWithBackoff).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('/search/issues'),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer test-github-token',
          'User-Agent': 'kilo-cloud-web',
        }),
      }),
      expect.objectContaining({
        requestErrorMessage: 'GitHub contributor champions request failed',
      })
    );

    const firstEvents = await db.select().from(contributor_champion_events);
    expect(firstEvents).toHaveLength(1);
    expect(firstEvents[0]?.github_author_login).toBe('external-contributor');

    mockedFetchWithBackoff.mockImplementation(async (url, init) => {
      const parsedUrl = toUrl(url);
      if (
        parsedUrl.pathname.endsWith('/search/issues') &&
        parsedUrl.searchParams.get('page') === '1'
      ) {
        return jsonResponse({
          total_count: 1,
          items: [
            {
              number: 7103,
              html_url: 'https://github.com/Kilo-Org/kilocode/pull/7103',
              title: 'External contribution 2',
              pull_request: {
                merged_at: daysAgo(5),
              },
              user: {
                login: 'external-contributor',
                id: 999001,
                type: 'User',
                html_url: 'https://github.com/external-contributor',
              },
            },
          ],
        });
      }

      if (parsedUrl.pathname === '/graphql') {
        return graphqlCommitsResponse(init, {
          7103: [graphqlCommit('external-contributor@example.com', 'external-contributor')],
        });
      }

      throw new Error(`Unexpected GitHub request in test: ${url}`);
    });

    const secondSync = await syncContributorChampionData();
    expect(secondSync.insertedContributionEvents).toBe(1);

    const leaderboardAfterSecondSync = await getContributorChampionLeaderboard();
    const contributorRow = leaderboardAfterSecondSync.find(
      row => row.githubLogin === 'external-contributor'
    );
    expect(contributorRow?.contributionsAllTime).toBe(2);
    expect(contributorRow?.contributions90d).toBe(2);

    mockedFetchWithBackoff.mockImplementation(async (url, init) => {
      const parsedUrl = toUrl(url);
      if (
        parsedUrl.pathname.endsWith('/search/issues') &&
        parsedUrl.searchParams.get('page') === '1'
      ) {
        return jsonResponse({
          total_count: 1,
          items: [
            {
              number: 7103,
              html_url: 'https://github.com/Kilo-Org/kilocode/pull/7103',
              title: 'External contribution 2',
              pull_request: {
                merged_at: daysAgo(5),
              },
              user: {
                login: 'external-contributor',
                id: 999001,
                type: 'User',
                html_url: 'https://github.com/external-contributor',
              },
            },
          ],
        });
      }

      if (parsedUrl.pathname === '/graphql') {
        return graphqlCommitsResponse(init, {
          7103: [graphqlCommit('external-contributor@example.com', 'external-contributor')],
        });
      }

      throw new Error(`Unexpected GitHub request in test: ${url}`);
    });

    const thirdSync = await syncContributorChampionData();
    expect(thirdSync.insertedContributionEvents).toBe(0);

    const allEvents = await db.select().from(contributor_champion_events);
    expect(allEvents).toHaveLength(2);
  });

  it('sync stores no email and links no Kilo account when no commit is attributed to the PR author', async () => {
    await insertTestUser({ google_user_email: 'redirected@example.com' });
    mockedGrantCredit.mockResolvedValue({
      success: true,
      message: 'ok',
      amount_usd: 50,
      credit_transaction_id: 'test-tx',
    });

    mockedFetchWithBackoff.mockImplementation(async (url, init) => {
      const parsedUrl = toUrl(url);
      if (parsedUrl.pathname === '/graphql') {
        return graphqlCommitsResponse(init, {
          7201: [
            graphqlCommit('redirected@example.com', 'unrelated-maintainer'),
            graphqlCommit('redirected@example.com', null),
          ],
        });
      }

      if (
        parsedUrl.pathname.endsWith('/search/issues') &&
        parsedUrl.searchParams.get('page') === '1'
      ) {
        return jsonResponse({
          total_count: 1,
          items: [
            {
              number: 7201,
              html_url: 'https://github.com/Kilo-Org/kilocode/pull/7201',
              title: 'Foreign commit email',
              pull_request: { merged_at: daysAgo(3) },
              user: {
                login: 'unattributed-committer',
                id: 999201,
                type: 'User',
                html_url: 'https://github.com/unattributed-committer',
              },
            },
          ],
        });
      }

      if (parsedUrl.pathname.endsWith('/search/issues')) {
        return jsonResponse({ total_count: 1, items: [] });
      }

      throw new Error(`Unexpected GitHub request in test: ${url}`);
    });

    const syncResult = await syncContributorChampionData();
    expect(syncResult.insertedContributionEvents).toBe(1);

    const events = await db.select().from(contributor_champion_events);
    expect(events).toHaveLength(1);
    expect(events[0]?.github_author_email).toBeNull();

    const leaderboard = await getContributorChampionLeaderboard();
    const row = leaderboard.find(value => value.githubLogin === 'unattributed-committer');
    const contributorId = row?.contributorId;
    if (!contributorId) throw new Error('Contributor missing from leaderboard');

    expect(row?.email).toBeNull();
    expect(row?.linkedUserId).toBeNull();

    const enrollment = await enrollContributorChampion({ contributorId, tier: 'ambassador' });
    expect(enrollment.creditGranted).toBe(false);
    expect(mockedGrantCredit).not.toHaveBeenCalled();
  });

  it('sync batches GraphQL commit author lookups and bulk-writes contributors and events', async () => {
    const pullRequests = Array.from({ length: 26 }, (_, index) => ({
      number: 7_900 + index,
      login: index % 2 === 0 ? 'bulk-contributor-a' : 'bulk-contributor-b',
    }));
    const githubUserIdByLogin: Record<string, number> = {
      'bulk-contributor-a': 999_300,
      'bulk-contributor-b': 999_301,
    };
    const graphqlCalls: Array<{ url: string; init: RequestInit | undefined }> = [];

    mockedFetchWithBackoff.mockImplementation(async (url, init) => {
      const parsedUrl = toUrl(url);
      if (parsedUrl.pathname.endsWith('/search/issues')) {
        return jsonResponse({
          total_count: pullRequests.length,
          items: pullRequests.map(pullRequest => ({
            number: pullRequest.number,
            html_url: `https://github.com/Kilo-Org/kilocode/pull/${pullRequest.number}`,
            title: `PR ${pullRequest.number}`,
            pull_request: { merged_at: daysAgo(2) },
            user: {
              login: pullRequest.login,
              id: githubUserIdByLogin[pullRequest.login],
              type: 'User',
              html_url: `https://github.com/${pullRequest.login}`,
            },
          })),
        });
      }

      if (parsedUrl.pathname === '/graphql') {
        graphqlCalls.push({ url: parsedUrl.toString(), init });
        const commitsByPrNumber: Record<number, Array<ReturnType<typeof graphqlCommit>>> = {};
        for (const { prNumber } of parseGraphqlBody(init).aliases) {
          const pullRequest = pullRequests.find(value => value.number === prNumber);
          if (!pullRequest) throw new Error(`Unknown PR in GraphQL query: ${prNumber}`);
          commitsByPrNumber[prNumber] = [
            graphqlCommit(`${pullRequest.login}@example.com`, pullRequest.login),
          ];
        }
        return graphqlCommitsResponse(init, commitsByPrNumber);
      }

      throw new Error(`Unexpected GitHub request in test: ${url}`);
    });

    const { result, insertCalls } = await runWithTransactionOperationCounts(() =>
      syncContributorChampionData()
    );

    expect(result.insertedContributionEvents).toBe(26);
    expect(result.fetchedMergedPullRequests).toBe(26);
    expect(result.upsertedContributors).toBe(2);
    expect(graphqlCalls).toHaveLength(2);
    for (const call of graphqlCalls) {
      expect(call.url).toBe('https://api.github.com/graphql');
      expect(call.init?.method).toBe('POST');
    }
    expect(
      graphqlCalls.flatMap(call => parseGraphqlBody(call.init).aliases.map(alias => alias.prNumber))
    ).toHaveLength(26);
    expect(
      mockedFetchWithBackoff.mock.calls.some(call => toUrl(call[0]).pathname.includes('/pulls/'))
    ).toBe(false);

    // One team delete, one bulk contributor upsert, one bulk event insert, and sync state.
    expect(insertCalls).toBe(3);
    const contributors = await db.select().from(contributor_champion_contributors);
    expect(contributors).toHaveLength(2);
    expect(new Map(contributors.map(row => [row.github_login, row.github_user_id]))).toEqual(
      new Map([
        ['bulk-contributor-a', 999_300],
        ['bulk-contributor-b', 999_301],
      ])
    );
    expect(await db.select().from(contributor_champion_events)).toHaveLength(26);
  });

  it('sync keeps an existing contributor isolated when another GitHub user claims their old handle', async () => {
    const originalId = await insertContributor({
      login: 'renamed-away',
      allTimeContributions: 3,
      githubUserId: 1_001,
    });
    await insertEvent({
      contributorId: originalId,
      prNumber: 8_001,
      mergedAt: daysAgo(20),
      login: 'renamed-away',
      email: 'original@example.com',
    });
    await enrollContributorChampion({ contributorId: originalId, tier: 'contributor' });

    mockSyncResponses([
      { number: 8_002, login: 'renamed-away', userId: 2_002, mergedAt: daysAgo(1) },
    ]);

    const sync = await syncContributorChampionData();
    expect(sync.insertedContributionEvents).toBe(1);
    expect(sync.upsertedContributors).toBe(1);

    const original = await db.query.contributor_champion_contributors.findFirst({
      where: eq(contributor_champion_contributors.id, originalId),
    });
    expect(original?.github_user_id).toBe(1_001);
    expect(original?.github_login).toBe(`renamed-away#${originalId}`);
    expect(original?.github_profile_url).toBe('#');
    expect(original?.all_time_contributions).toBe(3);
    expect((await readMembership(originalId))?.enrolled_tier).toBe('contributor');

    const newOwner = await db.query.contributor_champion_contributors.findFirst({
      where: eq(contributor_champion_contributors.github_login, 'renamed-away'),
    });
    expect(newOwner?.id).not.toBe(originalId);
    expect(newOwner?.github_user_id).toBe(2_002);
    expect(newOwner?.all_time_contributions).toBe(1);

    const events = await db.select().from(contributor_champion_events);
    expect(events.find(event => event.github_pr_number === 8_001)?.contributor_id).toBe(originalId);
    expect(events.find(event => event.github_pr_number === 8_002)?.contributor_id).toBe(
      newOwner?.id
    );
  });

  it('sync never claims a manually enrolled contributor row by handle', async () => {
    const user = await insertTestUser({ google_user_email: 'manual-owner@example.com' });
    mockedGrantCredit.mockResolvedValue({
      success: true,
      message: 'ok',
      amount_usd: 0,
      credit_transaction_id: 'test-tx',
    });
    await manualEnrollContributor({
      email: 'manual-owner@example.com',
      githubLogin: 'manual-handle',
      tier: 'contributor',
      kiloUserId: user.id,
    });
    const manual = await db.query.contributor_champion_contributors.findFirst({
      where: eq(contributor_champion_contributors.github_login, 'manual-handle'),
    });
    if (!manual) throw new Error('Manual contributor missing');
    expect(manual.github_user_id).toBeNull();

    mockSyncResponses([
      { number: 8_051, login: 'manual-handle', userId: 3_003, mergedAt: daysAgo(1) },
    ]);

    await syncContributorChampionData();

    const displaced = await db.query.contributor_champion_contributors.findFirst({
      where: eq(contributor_champion_contributors.id, manual.id),
    });
    expect(displaced?.github_user_id).toBeNull();
    expect(displaced?.manual_email).toBe('manual-owner@example.com');
    expect(displaced?.github_login).toBe(`manual-handle#${manual.id}`);
    expect(displaced?.github_profile_url).toBe('#');
    expect((await readMembership(manual.id))?.enrolled_tier).toBe('contributor');

    const newOwner = await db.query.contributor_champion_contributors.findFirst({
      where: eq(contributor_champion_contributors.github_login, 'manual-handle'),
    });
    expect(newOwner?.id).not.toBe(manual.id);
    expect(newOwner?.github_user_id).toBe(3_003);
  });

  it('manual re-enrollment after sync displaces a manual row updates the original row', async () => {
    const user = await insertTestUser({
      google_user_email: 'manual-reenroll@example.com',
    });
    mockedGrantCredit.mockResolvedValue({
      success: true,
      message: 'ok',
      amount_usd: 50,
      credit_transaction_id: 'test-tx',
    });
    await manualEnrollContributor({
      email: 'manual-reenroll@example.com',
      githubLogin: 'manual-reenroll',
      tier: 'ambassador',
      kiloUserId: user.id,
    });
    const manual = await db.query.contributor_champion_contributors.findFirst({
      where: eq(contributor_champion_contributors.github_login, 'manual-reenroll'),
    });
    if (!manual) throw new Error('Manual contributor missing');

    mockSyncResponses([
      { number: 8_061, login: 'manual-reenroll', userId: 3_005, mergedAt: daysAgo(1) },
    ]);
    await syncContributorChampionData();

    const synced = await db.query.contributor_champion_contributors.findFirst({
      where: eq(contributor_champion_contributors.github_login, 'manual-reenroll'),
    });
    if (!synced) throw new Error('Synced contributor missing');
    expect(synced.id).not.toBe(manual.id);
    expect(synced.manual_email).toBeNull();

    const result = await manualEnrollContributor({
      email: 'manual-reenroll@example.com',
      githubLogin: 'manual-reenroll',
      tier: 'ambassador',
      kiloUserId: user.id,
    });

    expect(result.enrolledTier).toBe('ambassador');
    expect(result.creditGranted).toBe(false);
    expect(mockedGrantCredit).toHaveBeenCalledTimes(1);
    expect(await db.select().from(contributor_champion_contributors)).toHaveLength(2);

    const displaced = await db.query.contributor_champion_contributors.findFirst({
      where: eq(contributor_champion_contributors.id, manual.id),
    });
    expect(displaced?.github_login).toBe(`manual-reenroll#${manual.id}`);
    expect(displaced?.manual_email).toBe('manual-reenroll@example.com');
    expect((await readMembership(manual.id))?.enrolled_tier).toBe('ambassador');

    const syncedAfter = await db.query.contributor_champion_contributors.findFirst({
      where: eq(contributor_champion_contributors.id, synced.id),
    });
    expect(syncedAfter?.manual_email).toBeNull();
    expect(await readMembership(synced.id)).toBeUndefined();
  });

  it('manual enrollment with a different email and account keeps a displaced manual row unchanged', async () => {
    const originalUser = await insertTestUser({ google_user_email: 'original-owner@example.com' });
    const newUser = await insertTestUser({ google_user_email: 'new-owner@example.com' });
    const displacedId = await insertDisplacedManualContributor({
      handle: 'contested-handle',
      manualEmail: 'original-owner@example.com',
      linkedKiloUserId: originalUser.id,
      tier: 'ambassador',
    });
    const activeId = await insertContributor({
      login: 'contested-handle',
      allTimeContributions: 2,
      githubUserId: 9_109,
    });

    mockedGrantCredit.mockResolvedValue({
      success: true,
      message: 'ok',
      amount_usd: 50,
      credit_transaction_id: 'test-tx',
    });

    const result = await manualEnrollContributor({
      email: 'new-owner@example.com',
      githubLogin: 'contested-handle',
      tier: 'ambassador',
      kiloUserId: newUser.id,
    });

    expect(result.creditedKiloUserId).toBe(newUser.id);
    expect(await db.select().from(contributor_champion_contributors)).toHaveLength(2);

    const displaced = await db.query.contributor_champion_contributors.findFirst({
      where: eq(contributor_champion_contributors.id, displacedId),
    });
    expect(displaced?.manual_email).toBe('original-owner@example.com');
    const displacedMembership = await readMembership(displacedId);
    expect(displacedMembership?.enrolled_tier).toBe('ambassador');
    expect(displacedMembership?.linked_kilo_user_id).toBe(originalUser.id);

    const activeMembership = await readMembership(activeId);
    expect(activeMembership?.enrolled_tier).toBe('ambassador');
    expect(activeMembership?.linked_kilo_user_id).toBe(newUser.id);
  });

  it('manual enrollment rejects an active manual row with a different email or account', async () => {
    const originalUser = await insertTestUser({
      google_user_email: 'active-owner@example.com',
    });
    const newUser = await insertTestUser({ google_user_email: 'active-new@example.com' });
    const manualId = await insertContributor({
      login: 'active-manual-handle',
      allTimeContributions: 3,
      manualEmail: 'active-owner@example.com',
    });
    await db.insert(contributor_champion_memberships).values({
      contributor_id: manualId,
      selected_tier: 'ambassador',
      enrolled_tier: 'ambassador',
      enrolled_at: daysAgo(1),
      credit_amount_microdollars: 50_000_000,
      linked_kilo_user_id: originalUser.id,
      credits_last_granted_at: daysAgo(10),
      credits_window_granted_microdollars: 50_000_000,
    });
    mockedGrantCredit.mockResolvedValue({
      success: true,
      message: 'ok',
      amount_usd: 50,
      credit_transaction_id: 'test-tx',
    });

    await expect(
      manualEnrollContributor({
        email: 'active-new@example.com',
        githubLogin: 'active-manual-handle',
        tier: 'ambassador',
        kiloUserId: newUser.id,
      })
    ).rejects.toThrow(
      'Contributor handle is already enrolled with a different email or Kilo account'
    );

    const rows = await db.select().from(contributor_champion_contributors);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.manual_email).toBe('active-owner@example.com');
    const membership = await readMembership(manualId);
    expect(membership?.linked_kilo_user_id).toBe(originalUser.id);
    expect(membership?.enrolled_tier).toBe('ambassador');
    expect(mockedGrantCredit).not.toHaveBeenCalled();
  });

  it('manual enrollment with a different email inserts a new row instead of reclaiming a displaced manual row', async () => {
    const originalUser = await insertTestUser({ google_user_email: 'insert-original@example.com' });
    const newUser = await insertTestUser({ google_user_email: 'insert-new@example.com' });
    const displacedId = await insertDisplacedManualContributor({
      handle: 'unowned-handle',
      manualEmail: 'insert-original@example.com',
      linkedKiloUserId: originalUser.id,
      tier: 'ambassador',
    });

    mockedGrantCredit.mockResolvedValue({
      success: true,
      message: 'ok',
      amount_usd: 50,
      credit_transaction_id: 'test-tx',
    });

    const result = await manualEnrollContributor({
      email: 'insert-new@example.com',
      githubLogin: 'unowned-handle',
      tier: 'ambassador',
      kiloUserId: newUser.id,
    });

    expect(result.creditedKiloUserId).toBe(newUser.id);
    const rows = await db.select().from(contributor_champion_contributors);
    expect(rows).toHaveLength(2);
    const created = rows.find(row => row.id !== displacedId);
    expect(created?.github_login).toBe('unowned-handle');
    expect(created?.manual_email).toBe('insert-new@example.com');

    const displaced = rows.find(row => row.id === displacedId);
    expect(displaced?.manual_email).toBe('insert-original@example.com');
    const displacedMembership = await readMembership(displacedId);
    expect(displacedMembership?.enrolled_tier).toBe('ambassador');
    expect(displacedMembership?.linked_kilo_user_id).toBe(originalUser.id);

    const createdMembership = created ? await readMembership(created.id) : undefined;
    expect(createdMembership?.linked_kilo_user_id).toBe(newUser.id);
  });

  it('manual enrollment cannot match a displaced manual row linked to another Kilo account', async () => {
    const linkedOwner = await insertTestUser({ google_user_email: 'linked-owner@example.com' });
    const requestingUser = await insertTestUser({
      google_user_email: 'linked-request@example.com',
    });
    const unlinkedCaseId = await insertDisplacedManualContributor({
      handle: 'null-account-handle',
      manualEmail: 'linked-request@example.com',
      linkedKiloUserId: linkedOwner.id,
      tier: 'ambassador',
    });
    const mismatchedCaseId = await insertDisplacedManualContributor({
      handle: 'mismatch-account-handle',
      manualEmail: 'linked-request@example.com',
      linkedKiloUserId: linkedOwner.id,
      tier: 'ambassador',
    });

    mockedGrantCredit.mockResolvedValue({
      success: true,
      message: 'ok',
      amount_usd: 0,
      credit_transaction_id: 'test-tx',
    });

    // Omitting the Kilo account must not match or unlink the linked displaced row.
    const unlinkedResult = await manualEnrollContributor({
      email: 'linked-request@example.com',
      githubLogin: 'null-account-handle',
      tier: 'contributor',
      kiloUserId: null,
    });
    expect(unlinkedResult.creditedKiloUserId).toBeNull();
    expect((await readMembership(unlinkedCaseId))?.linked_kilo_user_id).toBe(linkedOwner.id);
    expect((await readMembership(unlinkedCaseId))?.enrolled_tier).toBe('ambassador');

    // A different Kilo account with the same email must also not reassign the linked row.
    const mismatchedResult = await manualEnrollContributor({
      email: 'linked-request@example.com',
      githubLogin: 'mismatch-account-handle',
      tier: 'contributor',
      kiloUserId: requestingUser.id,
    });
    expect(mismatchedResult.creditedKiloUserId).toBe(requestingUser.id);
    expect((await readMembership(mismatchedCaseId))?.linked_kilo_user_id).toBe(linkedOwner.id);
    expect((await readMembership(mismatchedCaseId))?.enrolled_tier).toBe('ambassador');
    const rows = await db.select().from(contributor_champion_contributors);
    expect(rows).toHaveLength(4);
  });

  it('manual enrollment never matches a displaced manual row with a null manual email', async () => {
    const displacedId = await insertDisplacedManualContributor({
      handle: 'anonymized-handle',
      manualEmail: null,
      tier: 'ambassador',
    });

    mockedGrantCredit.mockResolvedValue({
      success: true,
      message: 'ok',
      amount_usd: 0,
      credit_transaction_id: 'test-tx',
    });

    await manualEnrollContributor({
      email: 'reclaim@example.com',
      githubLogin: 'anonymized-handle',
      tier: 'contributor',
      kiloUserId: null,
    });

    const displaced = await db.query.contributor_champion_contributors.findFirst({
      where: eq(contributor_champion_contributors.id, displacedId),
    });
    expect(displaced?.manual_email).toBeNull();
    expect((await readMembership(displacedId))?.enrolled_tier).toBe('ambassador');
    const rows = await db.select().from(contributor_champion_contributors);
    expect(rows).toHaveLength(2);
    const created = rows.find(row => row.id !== displacedId);
    expect(created?.github_login).toBe('anonymized-handle');
  });

  it('manual enrollment matches a displaced manual row by normalized email and linked account', async () => {
    const user = await insertTestUser({ google_user_email: 'normalized-owner@example.com' });
    const displacedId = await insertDisplacedManualContributor({
      handle: 'normalized-handle',
      manualEmail: '  Normalized-Owner@Example.COM ',
      linkedKiloUserId: user.id,
      tier: 'ambassador',
    });

    mockedGrantCredit.mockResolvedValue({
      success: true,
      message: 'ok',
      amount_usd: 50,
      credit_transaction_id: 'test-tx',
    });

    const result = await manualEnrollContributor({
      email: ' normalized-owner@example.com ',
      githubLogin: 'normalized-handle',
      tier: 'ambassador',
      kiloUserId: user.id,
    });

    expect(result.creditedKiloUserId).toBe(user.id);
    expect(result.creditGranted).toBe(false);
    expect(await db.select().from(contributor_champion_contributors)).toHaveLength(1);
    const membership = await readMembership(displacedId);
    expect(membership?.linked_kilo_user_id).toBe(user.id);
    expect(membership?.enrolled_tier).toBe('ambassador');
  });

  it('sync updates a renamed contributor in place and heals a displaced handle row', async () => {
    const renamingId = await insertContributor({
      login: 'old-handle',
      allTimeContributions: 4,
      githubUserId: 4_004,
    });
    await enrollContributorChampion({ contributorId: renamingId, tier: 'contributor' });
    const displacedId = await insertContributor({
      login: 'new-handle',
      allTimeContributions: 2,
      githubUserId: 5_005,
    });

    mockSyncResponses([
      { number: 8_101, login: 'new-handle', userId: 4_004, mergedAt: daysAgo(3) },
    ]);

    await syncContributorChampionData();

    const renamed = await db.query.contributor_champion_contributors.findFirst({
      where: eq(contributor_champion_contributors.id, renamingId),
    });
    expect(renamed?.github_login).toBe('new-handle');
    expect(renamed?.github_user_id).toBe(4_004);
    expect(renamed?.github_profile_url).toBe('https://github.com/new-handle');
    expect((await readMembership(renamingId))?.enrolled_tier).toBe('contributor');

    const displaced = await db.query.contributor_champion_contributors.findFirst({
      where: eq(contributor_champion_contributors.id, displacedId),
    });
    expect(displaced?.github_login).toBe(`new-handle#${displacedId}`);
    expect(displaced?.github_profile_url).toBe('#');
    expect(displaced?.github_user_id).toBe(5_005);
    expect(await db.select().from(contributor_champion_contributors)).toHaveLength(2);

    mockSyncResponses([
      { number: 8_102, login: 'NEW-HANDLE', userId: 4_004, mergedAt: daysAgo(1) },
    ]);

    await syncContributorChampionData();

    const caseOnlyRenamed = await db.query.contributor_champion_contributors.findFirst({
      where: eq(contributor_champion_contributors.id, renamingId),
    });
    expect(caseOnlyRenamed?.github_login).toBe('NEW-HANDLE');
    expect(await db.select().from(contributor_champion_contributors)).toHaveLength(2);
  });

  it('sync swaps handles between two GitHub users without cross-contaminating rows', async () => {
    const alphaId = await insertContributor({
      login: 'swap-alpha',
      allTimeContributions: 3,
      githubUserId: 6_006,
    });
    const betaId = await insertContributor({
      login: 'swap-beta',
      allTimeContributions: 4,
      githubUserId: 7_007,
    });

    mockSyncResponses([
      { number: 8_201, login: 'swap-beta', userId: 6_006, mergedAt: daysAgo(2) },
      { number: 8_202, login: 'swap-alpha', userId: 7_007, mergedAt: daysAgo(2) },
    ]);

    const sync = await syncContributorChampionData();
    expect(sync.insertedContributionEvents).toBe(2);
    expect(sync.upsertedContributors).toBe(2);

    const alpha = await db.query.contributor_champion_contributors.findFirst({
      where: eq(contributor_champion_contributors.id, alphaId),
    });
    const beta = await db.query.contributor_champion_contributors.findFirst({
      where: eq(contributor_champion_contributors.id, betaId),
    });
    expect(alpha?.github_user_id).toBe(6_006);
    expect(alpha?.github_login).toBe('swap-beta');
    expect(beta?.github_user_id).toBe(7_007);
    expect(beta?.github_login).toBe('swap-alpha');
    expect(await db.select().from(contributor_champion_contributors)).toHaveLength(2);

    const events = await db.select().from(contributor_champion_events);
    expect(events.find(event => event.github_pr_number === 8_201)?.contributor_id).toBe(alphaId);
    expect(events.find(event => event.github_pr_number === 8_202)?.contributor_id).toBe(betaId);
  });

  it('sync disambiguates an in-batch case-insensitive login collision between GitHub users', async () => {
    mockSyncResponses([
      { number: 8_301, login: 'shared-handle', userId: 8_008, mergedAt: daysAgo(5) },
      { number: 8_302, login: 'Shared-Handle', userId: 9_009, mergedAt: daysAgo(1) },
    ]);

    await syncContributorChampionData();

    const rows = await db.select().from(contributor_champion_contributors);
    expect(rows).toHaveLength(2);
    const owner = rows.find(row => row.github_user_id === 9_009);
    const displaced = rows.find(row => row.github_user_id === 8_008);
    expect(owner?.github_login).toBe('Shared-Handle');
    expect(displaced?.github_login).toBe('Shared-Handle#8008');
    expect(displaced?.github_profile_url).toBe('#');
  });

  it('sync rejects PRs whose author has no numeric GitHub user id without advancing the checkpoint', async () => {
    mockedFetchWithBackoff.mockResolvedValueOnce(
      jsonResponse({
        total_count: 1,
        items: [
          {
            number: 8_401,
            html_url: 'https://github.com/Kilo-Org/kilocode/pull/8401',
            title: 'Missing user id',
            pull_request: { merged_at: daysAgo(1) },
            user: { login: 'missing-id', type: 'User' },
          },
        ],
      })
    );

    await expect(syncContributorChampionData()).rejects.toHaveProperty(
      'message',
      'GitHub search PRs returned an invalid response'
    );
    expect(await db.select().from(contributor_champion_sync_state)).toHaveLength(0);
  });

  it('sync recomputes aggregates only for contributors touched by newly inserted events', async () => {
    const untouchedId = await insertContributor({
      login: 'untouched-contributor',
      allTimeContributions: 42,
    });
    await insertEvent({
      contributorId: untouchedId,
      prNumber: 7_950,
      mergedAt: daysAgo(8),
      login: 'untouched-contributor',
    });

    const syncedLogin = 'touched-contributor';
    const prNumber = 7_951;
    mockedFetchWithBackoff.mockImplementation(async (url, init) => {
      const parsedUrl = toUrl(url);
      if (
        parsedUrl.pathname.endsWith('/search/issues') &&
        parsedUrl.searchParams.get('page') === '1'
      ) {
        return jsonResponse({
          total_count: 1,
          items: [
            {
              number: prNumber,
              html_url: `https://github.com/Kilo-Org/kilocode/pull/${prNumber}`,
              title: 'Touched contribution',
              pull_request: { merged_at: daysAgo(2) },
              user: {
                login: syncedLogin,
                id: 999_400,
                type: 'User',
                html_url: `https://github.com/${syncedLogin}`,
              },
            },
          ],
        });
      }
      if (parsedUrl.pathname === '/graphql') {
        return graphqlCommitsResponse(init, {
          [prNumber]: [graphqlCommit('touched@example.com', syncedLogin)],
        });
      }
      throw new Error(`Unexpected GitHub request in test: ${url}`);
    });

    const firstSync = await syncContributorChampionData();
    expect(firstSync.insertedContributionEvents).toBe(1);

    const untouchedAfterFirstSync = await db.query.contributor_champion_contributors.findFirst({
      where: eq(contributor_champion_contributors.id, untouchedId),
    });
    expect(untouchedAfterFirstSync?.all_time_contributions).toBe(42);

    await db
      .update(contributor_champion_contributors)
      .set({ all_time_contributions: 99 })
      .where(eq(contributor_champion_contributors.github_login, syncedLogin));
    // Re-read the same PR: the event conflicts, so no aggregate recomputation should run.
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(contributor_champion_sync_state);

    const secondSync = await syncContributorChampionData();
    expect(secondSync.insertedContributionEvents).toBe(0);

    const touchedAfterSecondSync = await db.query.contributor_champion_contributors.findFirst({
      where: eq(contributor_champion_contributors.github_login, syncedLogin),
    });
    expect(touchedAfterSecondSync?.all_time_contributions).toBe(99);
    const untouchedAfterSecondSync = await db.query.contributor_champion_contributors.findFirst({
      where: eq(contributor_champion_contributors.id, untouchedId),
    });
    expect(untouchedAfterSecondSync?.all_time_contributions).toBe(42);
  });

  it('keeps the profile badge query scoped to the current user without scanning all events', async () => {
    const user = await insertTestUser({ google_user_email: 'scoped-badge@example.com' });
    const contributorId = await insertContributor({
      login: 'scoped-badge-contributor',
      allTimeContributions: 1,
    });
    await insertEvent({
      contributorId,
      prNumber: 7_960,
      mergedAt: daysAgo(1),
      login: 'scoped-badge-contributor',
      email: 'scoped-badge@example.com',
    });
    await db.insert(contributor_champion_memberships).values({
      contributor_id: contributorId,
      selected_tier: 'ambassador',
      enrolled_tier: 'ambassador',
      enrolled_at: daysAgo(1),
    });

    const executeSpy = jest.spyOn(db, 'execute');
    try {
      const badge = await getContributorChampionProfileBadgeForUser({ userId: user.id });
      expect(badge?.tier).toBe('ambassador');
      const queryText = executeSpy.mock.calls.map(call => sqlTemplateText(call[0])).join('\n');
      expect(queryText).not.toMatch(/DISTINCT ON/i);
      expect(queryText).toMatch(/CROSS JOIN LATERAL/i);
      expect(queryText).toContain('linked_kilo_user_id');
      expect(queryText).toContain('e.contributor_id = m.contributor_id');
      expect(queryText).toContain('m.linked_kilo_user_id IS NULL');
    } finally {
      executeSpy.mockRestore();
    }
  });

  it('sync keeps the email of a commit the PR author is attributed for', async () => {
    await insertTestUser({ google_user_email: 'attributed@example.com' });

    mockedFetchWithBackoff.mockImplementation(async (url, init) => {
      const parsedUrl = toUrl(url);
      if (parsedUrl.pathname === '/graphql') {
        return graphqlCommitsResponse(init, {
          7202: [
            graphqlCommit('redirected@example.com', 'unrelated-maintainer'),
            graphqlCommit('attributed@example.com', 'attributed-committer'),
          ],
        });
      }

      if (
        parsedUrl.pathname.endsWith('/search/issues') &&
        parsedUrl.searchParams.get('page') === '1'
      ) {
        return jsonResponse({
          total_count: 1,
          items: [
            {
              number: 7202,
              html_url: 'https://github.com/Kilo-Org/kilocode/pull/7202',
              title: 'Attributed commit email',
              pull_request: { merged_at: daysAgo(3) },
              user: {
                login: 'attributed-committer',
                id: 999202,
                type: 'User',
                html_url: 'https://github.com/attributed-committer',
              },
            },
          ],
        });
      }

      if (parsedUrl.pathname.endsWith('/search/issues')) {
        return jsonResponse({ total_count: 1, items: [] });
      }

      throw new Error(`Unexpected GitHub request in test: ${url}`);
    });

    await syncContributorChampionData();

    const events = await db.select().from(contributor_champion_events);
    expect(events).toHaveLength(1);
    expect(events[0]?.github_author_email).toBe('attributed@example.com');

    const leaderboard = await getContributorChampionLeaderboard();
    const row = leaderboard.find(value => value.githubLogin === 'attributed-committer');
    expect(row?.email).toBe('attributed@example.com');
    expect(row?.linkedUserId).toBeTruthy();
  });

  it('returns profile badge only for enrolled memberships', async () => {
    const user = await insertTestUser({ google_user_email: 'badge-user@example.com' });
    const contributorId = await insertContributor({
      login: 'badge-user',
      allTimeContributions: 10,
    });

    await insertEvent({
      contributorId,
      prNumber: 8_001,
      mergedAt: daysAgo(1),
      login: 'badge-user',
      email: 'badge-user@example.com',
    });

    await db.insert(contributor_champion_memberships).values({
      contributor_id: contributorId,
      selected_tier: 'ambassador',
      enrolled_tier: null,
      enrolled_at: null,
    });

    const beforeEnrollment = await getContributorChampionProfileBadgeForUser({ userId: user.id });
    expect(beforeEnrollment).toBeNull();

    await db
      .update(contributor_champion_memberships)
      .set({
        enrolled_tier: 'ambassador',
        enrolled_at: new Date().toISOString(),
      })
      .where(eq(contributor_champion_memberships.contributor_id, contributorId));

    const afterEnrollment = await getContributorChampionProfileBadgeForUser({ userId: user.id });
    expect(afterEnrollment?.tier).toBe('ambassador');
    expect(afterEnrollment?.enrolledAt).toBeTruthy();
  });

  it('requires the contributor resolved link for the profile badge', async () => {
    const earlierEventUser = await insertTestUser({
      google_user_email: 'earlier-event@example.com',
    });
    const latestEventUser = await insertTestUser({
      google_user_email: 'latest-event@example.com',
    });

    const contributorId = await insertContributor({
      login: 'resolved-link-contributor',
      allTimeContributions: 10,
    });
    await insertEvent({
      contributorId,
      prNumber: 8_101,
      mergedAt: daysAgo(40),
      login: 'resolved-link-contributor',
      email: 'earlier-event@example.com',
    });
    await insertEvent({
      contributorId,
      prNumber: 8_102,
      mergedAt: daysAgo(2),
      login: 'resolved-link-contributor',
      email: 'latest-event@example.com',
    });

    await db.insert(contributor_champion_memberships).values({
      contributor_id: contributorId,
      selected_tier: 'ambassador',
      enrolled_tier: 'ambassador',
      enrolled_at: daysAgo(1),
      credit_amount_microdollars: 0,
    });

    const latest = await getContributorChampionProfileBadgeForUser({ userId: latestEventUser.id });
    expect(latest?.tier).toBe('ambassador');

    const earlier = await getContributorChampionProfileBadgeForUser({
      userId: earlierEventUser.id,
    });
    expect(earlier).toBeNull();

    const membershipUser = await insertTestUser({
      google_user_email: 'membership-link@example.com',
    });
    const eventEmailUser = await insertTestUser({
      google_user_email: 'event-email@example.com',
    });
    const linkedContributorId = await insertContributor({
      login: 'membership-link-contributor',
      allTimeContributions: 10,
    });
    await insertEvent({
      contributorId: linkedContributorId,
      prNumber: 8_103,
      mergedAt: daysAgo(2),
      login: 'membership-link-contributor',
      email: 'event-email@example.com',
    });
    await db.insert(contributor_champion_memberships).values({
      contributor_id: linkedContributorId,
      selected_tier: 'ambassador',
      enrolled_tier: 'ambassador',
      enrolled_at: daysAgo(1),
      credit_amount_microdollars: 0,
      linked_kilo_user_id: membershipUser.id,
    });

    const linked = await getContributorChampionProfileBadgeForUser({ userId: membershipUser.id });
    expect(linked?.tier).toBe('ambassador');

    const replaced = await getContributorChampionProfileBadgeForUser({
      userId: eventEmailUser.id,
    });
    expect(replaced).toBeNull();
  });

  it('processAutoTierUpgrades upgrades contributor to ambassador at 5 PRs and ambassador to champion at 15 PRs', async () => {
    const contributorId = await insertContributor({
      login: 'upgrade-candidate',
      allTimeContributions: 5,
    });
    const alreadyChampionId = await insertContributor({
      login: 'already-champion',
      allTimeContributions: 20,
    });
    const staysContributorId = await insertContributor({
      login: 'stays-contributor',
      allTimeContributions: 3,
    });

    await insertEvent({
      contributorId,
      prNumber: 9_000,
      mergedAt: daysAgo(10),
      login: 'upgrade-candidate',
    });
    await insertEvent({
      contributorId: alreadyChampionId,
      prNumber: 9_001,
      mergedAt: daysAgo(10),
      login: 'already-champion',
    });
    await insertEvent({
      contributorId: staysContributorId,
      prNumber: 9_002,
      mergedAt: daysAgo(10),
      login: 'stays-contributor',
    });

    await db.insert(contributor_champion_memberships).values([
      {
        contributor_id: contributorId,
        enrolled_tier: 'contributor',
        enrolled_at: daysAgo(60),
        credit_amount_microdollars: 0,
      },
      {
        contributor_id: alreadyChampionId,
        enrolled_tier: 'champion',
        enrolled_at: daysAgo(60),
        credit_amount_microdollars: 150_000_000,
      },
      {
        contributor_id: staysContributorId,
        enrolled_tier: 'contributor',
        enrolled_at: daysAgo(60),
        credit_amount_microdollars: 0,
      },
    ]);

    const result = await processAutoTierUpgrades();

    expect(result.upgraded).toBe(1);
    expect(result.upgrades).toHaveLength(1);
    expect(result.upgrades[0]?.fromTier).toBe('contributor');
    expect(result.upgrades[0]?.toTier).toBe('ambassador');

    const membership = await db.query.contributor_champion_memberships.findFirst({
      where: eq(contributor_champion_memberships.contributor_id, contributorId),
    });
    expect(membership?.enrolled_tier).toBe('ambassador');

    const championMembership = await db.query.contributor_champion_memberships.findFirst({
      where: eq(contributor_champion_memberships.contributor_id, alreadyChampionId),
    });
    expect(championMembership?.enrolled_tier).toBe('champion');

    const staysMembership = await db.query.contributor_champion_memberships.findFirst({
      where: eq(contributor_champion_memberships.contributor_id, staysContributorId),
    });
    expect(staysMembership?.enrolled_tier).toBe('contributor');
  });

  it('refreshContributorChampionCredits grants credits for enrolled members with linked users', async () => {
    const user = await insertTestUser({ google_user_email: 'credit-user@example.com' });
    const contributorId = await insertContributor({
      login: 'credit-contributor',
      allTimeContributions: 10,
    });
    await insertEvent({
      contributorId,
      prNumber: 10_000,
      mergedAt: daysAgo(10),
      login: 'credit-contributor',
      email: 'credit-user@example.com',
    });

    await db.insert(contributor_champion_memberships).values({
      contributor_id: contributorId,
      enrolled_tier: 'ambassador',
      enrolled_at: daysAgo(60),
      credit_amount_microdollars: 50_000_000,
      linked_kilo_user_id: user.id,
      credits_last_granted_at: null,
    });

    mockedGrantCredit.mockResolvedValue({
      success: true,
      message: 'ok',
      amount_usd: 50,
      credit_transaction_id: 'test-tx',
    });

    const result = await refreshContributorChampionCredits();

    expect(result.processed).toBe(1);
    expect(result.granted).toBe(1);
    expect(result.skippedNoUser).toBe(0);
    expect(result.errored).toBe(0);

    expect(mockedGrantCredit).toHaveBeenCalledWith(
      expect.objectContaining({ id: user.id }),
      expect.objectContaining({
        credit_category: 'contributor-champion-credits',
        amount_usd: 50,
      })
    );

    const membership = await db.query.contributor_champion_memberships.findFirst({
      where: eq(contributor_champion_memberships.contributor_id, contributorId),
    });
    expect(membership?.credits_last_granted_at).not.toBeNull();
  });

  it('refreshContributorChampionCredits skips members whose credits were granted less than 30 days ago', async () => {
    const user = await insertTestUser({ google_user_email: 'recent-credit@example.com' });
    const contributorId = await insertContributor({
      login: 'recent-credit-contributor',
      allTimeContributions: 10,
    });
    await insertEvent({
      contributorId,
      prNumber: 10_100,
      mergedAt: daysAgo(10),
      login: 'recent-credit-contributor',
      email: 'recent-credit@example.com',
    });

    await db.insert(contributor_champion_memberships).values({
      contributor_id: contributorId,
      enrolled_tier: 'ambassador',
      enrolled_at: daysAgo(60),
      credit_amount_microdollars: 50_000_000,
      linked_kilo_user_id: user.id,
      credits_last_granted_at: daysAgo(15),
    });

    mockedGrantCredit.mockResolvedValue({
      success: true,
      message: 'ok',
      amount_usd: 50,
      credit_transaction_id: 'test-tx',
    });

    const result = await refreshContributorChampionCredits();

    expect(result.processed).toBe(0);
    expect(result.granted).toBe(0);
    expect(mockedGrantCredit).not.toHaveBeenCalled();
  });

  it('manualEnrollContributor creates contributor and membership, grants credits when linked', async () => {
    const user = await insertTestUser({ google_user_email: 'manual@example.com' });

    mockedGrantCredit.mockResolvedValue({
      success: true,
      message: 'ok',
      amount_usd: 50,
      credit_transaction_id: 'test-tx',
    });

    const result = await manualEnrollContributor({
      email: 'manual@example.com',
      githubLogin: 'manual-user',
      tier: 'ambassador',
      kiloUserId: user.id,
    });

    expect(result.enrolledTier).toBe('ambassador');
    expect(result.creditAmountUsd).toBe(50);
    expect(result.creditGranted).toBe(true);

    expect(mockedGrantCredit).toHaveBeenCalledWith(
      expect.objectContaining({ id: user.id }),
      expect.objectContaining({
        credit_category: 'contributor-champion-credits',
        amount_usd: 50,
      })
    );

    const contributor = await db.query.contributor_champion_contributors.findFirst({
      where: eq(contributor_champion_contributors.github_login, 'manual-user'),
    });
    expect(contributor).toBeTruthy();
    expect(contributor?.manual_email).toBe('manual@example.com');
  });

  it('manualEnrollContributor preserves credits_last_granted_at on re-enrollment', async () => {
    const user = await insertTestUser({ google_user_email: 'remanual@example.com' });

    mockedGrantCredit.mockResolvedValue({
      success: true,
      message: 'ok',
      amount_usd: 50,
      credit_transaction_id: 'test-tx',
    });

    await manualEnrollContributor({
      email: 'remanual@example.com',
      githubLogin: 'remanual-user',
      tier: 'contributor',
      kiloUserId: user.id,
    });

    const contributor = await db.query.contributor_champion_contributors.findFirst({
      where: eq(contributor_champion_contributors.github_login, 'remanual-user'),
    });
    const grantedAt = daysAgo(10);
    await db
      .update(contributor_champion_memberships)
      .set({ credits_last_granted_at: grantedAt })
      .where(eq(contributor_champion_memberships.contributor_id, contributor!.id));

    // Re-enroll as contributor ($0 credits, no grant) so credits_last_granted_at
    // is only affected by the onConflictDoUpdate upsert, not by a new credit grant.
    await manualEnrollContributor({
      email: 'remanual@example.com',
      githubLogin: 'remanual-user',
      tier: 'contributor',
      kiloUserId: user.id,
    });

    const membership = await db.query.contributor_champion_memberships.findFirst({
      where: eq(contributor_champion_memberships.contributor_id, contributor!.id),
    });
    expect(membership?.enrolled_tier).toBe('contributor');
    // Verify credits_last_granted_at was preserved (not reset to null) after re-enrollment.
    expect(membership?.credits_last_granted_at).not.toBeNull();
  });

  it('applies the 30-day credit window to enrollment', async () => {
    const user = await insertTestUser({ google_user_email: 'window-user@example.com' });
    const contributorId = await insertLinkedContributor({
      login: 'window-user',
      email: 'window-user@example.com',
    });
    expect(user.id).toBeTruthy();

    mockedGrantCredit.mockResolvedValue({
      success: true,
      message: 'ok',
      amount_usd: 50,
      credit_transaction_id: 'test-tx',
    });

    const first = await enrollContributorChampion({ contributorId, tier: 'ambassador' });
    const repeat = await enrollContributorChampion({ contributorId, tier: 'ambassador' });

    expect(first.creditGranted).toBe(true);
    expect(repeat.creditGranted).toBe(false);
    expect(mockedGrantCredit).toHaveBeenCalledTimes(1);
    expect(mockedGrantCredit).toHaveBeenCalledWith(
      expect.objectContaining({ id: user.id }),
      expect.objectContaining({ amount_usd: 50 })
    );

    const afterEnroll = await readMembership(contributorId);
    expect(afterEnroll?.credits_last_granted_at).not.toBeNull();
    expect(afterEnroll?.credits_window_granted_microdollars).toBe(50_000_000);

    await db
      .update(contributor_champion_memberships)
      .set({ credits_last_granted_at: daysAgo(31) })
      .where(eq(contributor_champion_memberships.contributor_id, contributorId));

    const afterWindow = await enrollContributorChampion({ contributorId, tier: 'ambassador' });

    expect(afterWindow.creditGranted).toBe(true);
    expect(mockedGrantCredit).toHaveBeenCalledTimes(2);

    const afterRenewal = await readMembership(contributorId);
    expect(afterRenewal?.credits_window_granted_microdollars).toBe(50_000_000);
  });

  it('scopes enroll and upgrade lookups to the targeted contributor', async () => {
    const user = await insertTestUser({ google_user_email: 'scoped-enroll@example.com' });
    const contributorId = await insertLinkedContributor({
      login: 'scoped-enroll',
      email: 'scoped-enroll@example.com',
    });
    await insertContributor({ login: 'other-contributor', allTimeContributions: 30 });
    expect(user.id).toBeTruthy();
    mockedGrantCredit.mockResolvedValue({
      success: true,
      message: 'ok',
      amount_usd: 100,
      credit_transaction_id: 'test-tx',
    });

    const executeSpy = jest.spyOn(db, 'execute');
    try {
      await enrollContributorChampion({ contributorId, tier: 'contributor' });
      const enrollQuery = executeSpy.mock.calls.map(call => sqlTemplateText(call[0])).join('\n');
      expect(enrollQuery).toContain('WHERE c.id =');
      expect(enrollQuery).toMatch(/LEFT JOIN LATERAL/i);
      expect(enrollQuery).not.toMatch(/DISTINCT ON/i);
      expect(enrollQuery).not.toMatch(/counts_30d|counts_90d/);

      executeSpy.mockClear();

      await upgradeContributorChampionTier({ contributorId, newTier: 'ambassador' });
      const upgradeQuery = executeSpy.mock.calls.map(call => sqlTemplateText(call[0])).join('\n');
      expect(upgradeQuery).toContain('WHERE c.id =');
      expect(upgradeQuery).not.toMatch(/DISTINCT ON/i);
      expect(upgradeQuery).not.toMatch(/counts_30d|counts_90d/);
      expect(upgradeQuery).not.toContain("interval '90 days'");
    } finally {
      executeSpy.mockRestore();
    }
  });

  it('rejects team and missing contributors for enroll and upgrade', async () => {
    process.env.CONTRIBUTOR_CHAMPION_TEAM_EMAILS = 'engineer@example.test,teammate@example.test';
    const eventTeamContributorId = await insertContributor({
      login: 'team-event-email',
      allTimeContributions: 5,
    });
    await insertEvent({
      contributorId: eventTeamContributorId,
      prNumber: 11_001,
      mergedAt: daysAgo(1),
      login: 'team-event-email',
      email: 'engineer@example.test',
    });
    await db.insert(contributor_champion_memberships).values({
      contributor_id: eventTeamContributorId,
      enrolled_tier: 'contributor',
      enrolled_at: daysAgo(1),
    });

    const manualTeamContributorId = await insertContributor({
      login: 'team-manual-email',
      allTimeContributions: 5,
      manualEmail: 'teammate@example.test',
    });

    for (const contributorId of [eventTeamContributorId, manualTeamContributorId]) {
      await expect(
        enrollContributorChampion({ contributorId, tier: 'ambassador' })
      ).rejects.toThrow('Contributor not found');
      await expect(
        upgradeContributorChampionTier({ contributorId, newTier: 'ambassador' })
      ).rejects.toThrow('Contributor not found');
    }

    await expect(
      enrollContributorChampion({
        contributorId: '00000000-0000-4000-8000-000000000001',
        tier: 'ambassador',
      })
    ).rejects.toThrow('Contributor not found');
    await expect(
      upgradeContributorChampionTier({
        contributorId: '00000000-0000-4000-8000-000000000001',
        newTier: 'ambassador',
      })
    ).rejects.toThrow('Contributor not found');
  });

  it('does not resolve a linked Kilo user from manual_email', async () => {
    const user = await insertTestUser({ google_user_email: 'manual-only@example.com' });
    const contributorId = await insertContributor({
      login: 'manual-only-link',
      allTimeContributions: 5,
      manualEmail: 'manual-only@example.com',
    });

    const result = await enrollContributorChampion({ contributorId, tier: 'ambassador' });

    expect(result.creditedKiloUserId).toBeNull();
    expect(result.creditGranted).toBe(false);
    expect(mockedGrantCredit).not.toHaveBeenCalled();
    expect(user.id).toBeTruthy();
  });

  it('prefers the membership linked Kilo user over the latest event email match', async () => {
    const membershipUser = await insertTestUser({
      google_user_email: 'membership-priority@example.com',
    });
    const eventEmailUser = await insertTestUser({
      google_user_email: 'event-priority@example.com',
    });
    const contributorId = await insertContributor({
      login: 'linked-priority',
      allTimeContributions: 5,
    });
    await insertEvent({
      contributorId,
      prNumber: 11_002,
      mergedAt: daysAgo(1),
      login: 'linked-priority',
      email: 'event-priority@example.com',
    });
    await db.insert(contributor_champion_memberships).values({
      contributor_id: contributorId,
      linked_kilo_user_id: membershipUser.id,
    });
    mockedGrantCredit.mockResolvedValue({
      success: true,
      message: 'ok',
      amount_usd: 50,
      credit_transaction_id: 'test-tx',
    });

    const enrollment = await enrollContributorChampion({ contributorId, tier: 'ambassador' });
    expect(enrollment.creditedKiloUserId).toBe(membershipUser.id);
    expect(mockedGrantCredit).toHaveBeenCalledWith(
      expect.objectContaining({ id: membershipUser.id }),
      expect.objectContaining({ amount_usd: 50 })
    );

    mockedGrantCredit.mockClear();
    const upgrade = await upgradeContributorChampionTier({
      contributorId,
      newTier: 'champion',
    });
    expect(upgrade.creditedKiloUserId).toBe(membershipUser.id);
    expect(mockedGrantCredit).toHaveBeenCalledWith(
      expect.objectContaining({ id: membershipUser.id }),
      expect.objectContaining({ amount_usd: 100 })
    );
    expect(eventEmailUser.id).not.toBe(membershipUser.id);
  });

  it('keeps explicit and selected tier precedence when enrolling without a tier', async () => {
    const selectedContributorId = await insertContributor({
      login: 'selected-tier-enroll',
      allTimeContributions: 20,
    });
    await db.insert(contributor_champion_memberships).values({
      contributor_id: selectedContributorId,
      selected_tier: 'ambassador',
    });

    const selected = await enrollContributorChampion({
      contributorId: selectedContributorId,
      tier: null,
    });
    expect(selected.enrolledTier).toBe('ambassador');

    const suggestedContributorId = await insertContributor({
      login: 'suggested-tier-enroll',
      allTimeContributions: 0,
    });
    await insertEvent({
      contributorId: suggestedContributorId,
      prNumber: 11_003,
      mergedAt: daysAgo(1),
      login: 'suggested-tier-enroll',
    });

    const suggested = await enrollContributorChampion({
      contributorId: suggestedContributorId,
      tier: null,
    });
    expect(suggested.enrolledTier).toBe('contributor');

    const explicit = await enrollContributorChampion({
      contributorId: selectedContributorId,
      tier: 'champion',
    });
    expect(explicit.enrolledTier).toBe('champion');
  });

  it('tops up a mid-window tier change to the target tier amount', async () => {
    const user = await insertTestUser({ google_user_email: 'top-up-user@example.com' });
    const contributorId = await insertLinkedContributor({
      login: 'top-up-user',
      email: 'top-up-user@example.com',
    });
    expect(user.id).toBeTruthy();

    mockedGrantCredit.mockResolvedValue({
      success: true,
      message: 'ok',
      amount_usd: 50,
      credit_transaction_id: 'test-tx',
    });

    await enrollContributorChampion({ contributorId, tier: 'ambassador' });
    const raised = await enrollContributorChampion({ contributorId, tier: 'champion' });

    expect(raised.creditGranted).toBe(true);
    expect(mockedGrantCredit).toHaveBeenCalledTimes(2);
    const grantedAmounts = mockedGrantCredit.mock.calls.map(call => call[1].amount_usd);
    expect(grantedAmounts).toEqual([50, 100]);

    const membership = await readMembership(contributorId);
    expect(membership?.credits_window_granted_microdollars).toBe(150_000_000);
  });

  it('keeps one credit window across a downgrade and upgrade cycle', async () => {
    await insertTestUser({ google_user_email: 'cycle-user@example.com' });
    const contributorId = await insertLinkedContributor({
      login: 'cycle-user',
      email: 'cycle-user@example.com',
    });

    mockedGrantCredit.mockResolvedValue({
      success: true,
      message: 'ok',
      amount_usd: 150,
      credit_transaction_id: 'test-tx',
    });

    const champion = await enrollContributorChampion({ contributorId, tier: 'champion' });
    const downgraded = await enrollContributorChampion({ contributorId, tier: 'contributor' });
    const upgraded = await upgradeContributorChampionTier({
      contributorId,
      newTier: 'champion',
    });

    expect(champion.creditGranted).toBe(true);
    expect(downgraded.creditGranted).toBe(false);
    expect(upgraded.creditGrantedUsd).toBe(0);
    expect(upgraded.creditPendingUsd).toBe(0);
    expect(mockedGrantCredit).toHaveBeenCalledTimes(1);
    expect(mockedGrantCredit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ amount_usd: 150 })
    );

    const membership = await readMembership(contributorId);
    expect(membership?.enrolled_tier).toBe('champion');
    expect(membership?.credits_window_granted_microdollars).toBe(150_000_000);
  });

  it('manual enrollment applies the credit window and the same-email rule', async () => {
    const user = await insertTestUser({ google_user_email: 'manual-window@example.com' });

    mockedGrantCredit.mockResolvedValue({
      success: true,
      message: 'ok',
      amount_usd: 50,
      credit_transaction_id: 'test-tx',
    });

    const first = await manualEnrollContributor({
      email: 'manual-window@example.com',
      githubLogin: 'manual-window-user',
      tier: 'ambassador',
      kiloUserId: user.id,
    });
    const repeat = await manualEnrollContributor({
      email: 'manual-window@example.com',
      githubLogin: 'manual-window-user',
      tier: 'ambassador',
      kiloUserId: user.id,
    });

    expect(first.creditGranted).toBe(true);
    expect(repeat.creditGranted).toBe(false);
    expect(mockedGrantCredit).toHaveBeenCalledTimes(1);

    const contributor = await db.query.contributor_champion_contributors.findFirst({
      where: eq(contributor_champion_contributors.github_login, 'manual-window-user'),
    });
    await expect(
      manualEnrollContributor({
        email: 'different-address@example.com',
        githubLogin: 'manual-mismatch-user',
        tier: 'ambassador',
        kiloUserId: user.id,
      })
    ).rejects.toThrow('Enrollment email does not match the linked Kilo account');

    expect(mockedGrantCredit).toHaveBeenCalledTimes(1);
    const rejectedContributor = await db.query.contributor_champion_contributors.findFirst({
      where: eq(contributor_champion_contributors.github_login, 'manual-mismatch-user'),
    });
    expect(rejectedContributor).toBeUndefined();
    expect(contributor).toBeTruthy();
  });

  it('refreshContributorChampionCredits opens the next credit window', async () => {
    const user = await insertTestUser({ google_user_email: 'refresh-window@example.com' });
    const contributorId = await insertLinkedContributor({
      login: 'refresh-window',
      email: 'refresh-window@example.com',
    });

    await db.insert(contributor_champion_memberships).values({
      contributor_id: contributorId,
      enrolled_tier: 'ambassador',
      enrolled_at: daysAgo(60),
      credit_amount_microdollars: 50_000_000,
      linked_kilo_user_id: user.id,
      credits_last_granted_at: daysAgo(31),
    });

    mockedGrantCredit.mockResolvedValue({
      success: true,
      message: 'ok',
      amount_usd: 50,
      credit_transaction_id: 'test-tx',
    });

    const refresh = await refreshContributorChampionCredits();
    expect(refresh.granted).toBe(1);

    const afterRefresh = await readMembership(contributorId);
    expect(afterRefresh?.credits_window_granted_microdollars).toBe(50_000_000);
    expect(afterRefresh?.credits_last_granted_at).not.toBeNull();

    const enroll = await enrollContributorChampion({ contributorId, tier: 'ambassador' });

    expect(enroll.creditGranted).toBe(false);
    expect(mockedGrantCredit).toHaveBeenCalledTimes(1);
  });

  it('refreshContributorChampionCredits reopens an expired window only once', async () => {
    const user = await insertTestUser({ google_user_email: 'refresh-once@example.com' });
    const contributorId = await insertLinkedContributor({
      login: 'refresh-once',
      email: 'refresh-once@example.com',
    });
    const expiredAt = daysAgo(31);

    await db.insert(contributor_champion_memberships).values({
      contributor_id: contributorId,
      enrolled_tier: 'ambassador',
      enrolled_at: daysAgo(60),
      credit_amount_microdollars: 50_000_000,
      linked_kilo_user_id: user.id,
      credits_last_granted_at: expiredAt,
      credits_window_granted_microdollars: 50_000_000,
    });

    mockedGrantCredit.mockResolvedValue({
      success: true,
      message: 'ok',
      amount_usd: 50,
      credit_transaction_id: 'test-tx',
    });

    const first = await refreshContributorChampionCredits();
    expect(first).toEqual({ processed: 1, granted: 1, skippedNoUser: 0, errored: 0 });
    expect(mockedGrantCredit).toHaveBeenCalledTimes(1);

    const afterFirst = await readMembership(contributorId);
    expect(afterFirst?.credits_last_granted_at).not.toBeNull();
    expect(new Date(afterFirst!.credits_last_granted_at!).getTime()).toBeGreaterThan(
      new Date(expiredAt).getTime()
    );
    expect(afterFirst?.credits_window_granted_microdollars).toBe(50_000_000);

    const second = await refreshContributorChampionCredits();
    expect(second).toEqual({ processed: 0, granted: 0, skippedNoUser: 0, errored: 0 });
    expect(mockedGrantCredit).toHaveBeenCalledTimes(1);
  });

  it('searchKiloUsersByEmail returns matching users', async () => {
    await insertTestUser({ google_user_email: 'findme@example.com', google_user_name: 'Find Me' });
    await insertTestUser({
      google_user_email: 'other@example.com',
      google_user_name: 'Other User',
    });

    const results = await searchKiloUsersByEmail('findme');
    expect(results).toHaveLength(1);
    expect(results[0]?.email).toBe('findme@example.com');
  });

  it('searchKiloUsersByEmail returns empty for short queries', async () => {
    const results = await searchKiloUsersByEmail('a');
    expect(results).toHaveLength(0);
  });

  it('searchKiloUsersByEmail matches case-insensitive prefixes only', async () => {
    await insertTestUser({ google_user_email: 'Kwf-Search-Alice@example.com' });
    await insertTestUser({ google_user_email: 'findme-prefix@example.com' });

    const prefixed = await searchKiloUsersByEmail('kwf-search-ALICE');
    expect(prefixed.map(result => result.email)).toContain('Kwf-Search-Alice@example.com');

    const midLocalPart = await searchKiloUsersByEmail('search-alice');
    expect(midLocalPart.map(result => result.email)).not.toContain('Kwf-Search-Alice@example.com');

    const midDomain = await searchKiloUsersByEmail('@example.com');
    const emails = midDomain.map(result => result.email);
    expect(emails).not.toContain('findme-prefix@example.com');
    expect(emails.every(email => email.toLowerCase().startsWith('@example.com'))).toBe(true);
  });

  it('searchKiloUsersByEmail bounds prefixes ending in punctuation, digits, and letters', async () => {
    const cases: Array<{ email: string; query: string }> = [
      { email: 'kwf-bnd-z@example.com', query: 'kwf-bnd-z' },
      { email: 'kwf-bnd-9@example.com', query: 'kwf-bnd-9' },
      { email: 'kwf-bnd-at@example.com', query: 'kwf-bnd-at@' },
      { email: 'kwf-bnd-dot.b@example.com', query: 'kwf-bnd-dot.' },
      { email: 'kwf-bnd-dash-b@example.com', query: 'kwf-bnd-dash-' },
      { email: 'kwf-bnd-under_b@example.com', query: 'kwf-bnd-under_' },
      { email: 'kwf-bnd-plus+b@example.com', query: 'kwf-bnd-plus+' },
    ];
    for (const testCase of cases) {
      await insertTestUser({ google_user_email: testCase.email });
    }

    for (const testCase of cases) {
      const results = await searchKiloUsersByEmail(testCase.query);
      expect(results.map(result => result.email)).toContain(testCase.email);
    }
  });

  it('searchKiloUsersByEmail treats LIKE wildcards and backslashes literally', async () => {
    const literalEmail = 'kwf-wild-%_\\@example.com';
    await insertTestUser({ google_user_email: literalEmail });
    await insertTestUser({ google_user_email: 'kwf-wild-other@example.com' });

    const literalResults = await searchKiloUsersByEmail('kwf-wild-%_\\');
    expect(literalResults.map(result => result.email)).toContain(literalEmail);

    const percentResults = await searchKiloUsersByEmail('kwf-wil%');
    expect(percentResults.map(result => result.email)).not.toContain('kwf-wild-other@example.com');

    const underscoreResults = await searchKiloUsersByEmail('kwf-wil_');
    expect(underscoreResults.map(result => result.email)).not.toContain(
      'kwf-wild-other@example.com'
    );

    const otherResults = await searchKiloUsersByEmail('kwf-wild-other');
    expect(otherResults.map(result => result.email)).toContain('kwf-wild-other@example.com');
  });

  it('searchKiloUsersByEmail matches non-ASCII prefixes and max code point prefixes', async () => {
    await insertTestUser({ google_user_email: 'kwf-ünicode-café@example.com' });
    await insertTestUser({ google_user_email: 'kwf-max-\u{10FFFF}@example.com' });
    await insertTestUser({ google_user_email: 'kwf-max-z@example.com' });

    const unicodeResults = await searchKiloUsersByEmail('kwf-ünicode-café');
    expect(unicodeResults.map(result => result.email)).toContain('kwf-ünicode-café@example.com');

    const maxResults = await searchKiloUsersByEmail('kwf-max-\u{10FFFF}');
    const maxEmails = maxResults.map(result => result.email);
    expect(maxEmails).toContain('kwf-max-\u{10FFFF}@example.com');
    expect(maxEmails).not.toContain('kwf-max-z@example.com');
  });

  it('searchKiloUsersByEmail orders by lower email under bytewise collation and limits to 10', async () => {
    const emails = Array.from({ length: 12 }, (_, index) => {
      return `kwf-order-${index.toString().padStart(2, '0')}@example.com`;
    });
    for (const email of [...emails].reverse()) {
      await insertTestUser({ google_user_email: email });
    }

    const results = await searchKiloUsersByEmail('kwf-order-');
    expect(results.map(result => result.email)).toEqual(emails.slice(0, 10));
  });

  it('routes contributor champion reads through the egress fetch when GITHUB_EGRESS_ORIGIN is set', async () => {
    process.env.GITHUB_EGRESS_ORIGIN = 'https://egress.example.test';
    const egressFetch = jest.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse({ total_count: 0, items: [] })
    );
    mockCreateGitHubEgressFetch.mockReturnValue(egressFetch);
    mockedFetchWithBackoff.mockImplementation(async (input, init, options) => {
      if (options?.fetch === undefined) {
        throw new Error('the direct transport must not be used');
      }
      return options.fetch(input, init);
    });

    await syncContributorChampionData();

    expect(egressFetch).toHaveBeenCalled();
    expect(String(egressFetch.mock.calls[0]?.[0])).toContain(
      'https://api.github.com/search/issues'
    );
    expect(mockCreateGitHubEgressFetch).toHaveBeenCalledWith(
      expect.objectContaining({
        egressOrigin: 'https://egress.example.test',
        caller: 'web',
        organizationId: KILO_ORGANIZATION_ID,
      })
    );
    mockedFetchWithBackoff.mockReset();
  });

  it('keeps contributor champion reads direct while GITHUB_EGRESS_ORIGIN is unset', async () => {
    delete process.env.GITHUB_EGRESS_ORIGIN;
    mockedFetchWithBackoff.mockResolvedValue(jsonResponse({ total_count: 0, items: [] }));

    await syncContributorChampionData();

    expect(mockedFetchWithBackoff).toHaveBeenCalled();
    for (const call of mockedFetchWithBackoff.mock.calls) {
      expect(call[2]?.fetch).toBeUndefined();
    }
    expect(mockCreateGitHubEgressFetch).not.toHaveBeenCalled();
    mockedFetchWithBackoff.mockReset();
  });
});
