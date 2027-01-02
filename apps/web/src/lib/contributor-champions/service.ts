import 'server-only';

import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { fetchWithBackoff } from '@kilocode/web-shared/lib/fetchWithBackoff';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { providerApiKeyHeaderValue } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-api-key-header';
import {
  logGitHubAdminFailure,
  readGitHubAdminJson,
} from '@/lib/integrations/platforms/github/admin-response';
import { withGitHubAdminStatsToken } from '@/lib/github/sts-admin-stats-token';
import { gitHubEgressFetchForKiloOrganization } from '@/lib/integrations/platforms/github/egress';
import teamLoginsJson from '@/data/contributor-champion-kilo-team.json';
import {
  contributor_champion_contributors,
  contributor_champion_events,
  contributor_champion_memberships,
  contributor_champion_sync_state,
  kilocode_users,
} from '@kilocode/db/schema';
import { and, eq, gte, isNotNull, sql } from 'drizzle-orm';
import * as z from 'zod';
import { grantCreditForCategory } from '@kilocode/web-shared/lib/promotionalCredits';
import { toMicrodollars } from '@kilocode/web-shared/lib/microdollars';
import { fromMicrodollars } from '@kilocode/app-shared/utils';
import { captureException } from '@sentry/nextjs';

const TEAM_LOGIN_CONFIG_SCHEMA = z.union([
  z.array(z.string().min(1)),
  z.record(z.string(), z.array(z.string().min(1))),
]);

const TEAM_LOGIN_LIST = (() => {
  const parsed = TEAM_LOGIN_CONFIG_SCHEMA.parse(teamLoginsJson);
  if (Array.isArray(parsed)) return parsed;
  return Object.values(parsed).flat();
})();

const TEAM_LOGIN_SET = new Set(TEAM_LOGIN_LIST.map(login => login.trim().toLowerCase()));

const TEAM_EMAIL_DOMAINS = new Set(['kilocode.ai', 'kilo.ai']);
async function readTeamEmails(): Promise<ReadonlySet<string>> {
  const emails = await readServerSecret('CONTRIBUTOR_CHAMPION_TEAM_EMAILS');
  return new Set(
    emails
      .split(',')
      .map(email => email.trim().toLowerCase())
      .filter(Boolean)
  );
}

function isTeamEmail(email: string | null, teamEmails: ReadonlySet<string>): boolean {
  if (!email) return false;
  const lower = email.trim().toLowerCase();
  const domain = lower.split('@')[1];
  return (domain !== undefined && TEAM_EMAIL_DOMAINS.has(domain)) || teamEmails.has(lower);
}

const REPO_OWNER = 'Kilo-Org';
const REPO_NAME = 'kilocode';
const REPO_FULL_NAME = `${REPO_OWNER}/${REPO_NAME}`;

import { ContributorChampionTier } from '@kilocode/db/schema-types';
import { parseContributorTier, TIER_CREDIT_USD, type DrillInWindow } from './constants';

const CREDIT_EXPIRY_HOURS = 30 * 24; // 30 days

/**
 * Contributor champion credit renews every 30 days. Enrollment, manual enrollment and
 * tier changes use the same window as refreshContributorChampionCredits: while a window
 * is open they complete the target tier amount for that window, and the refresh job
 * opens the next one.
 */
type ContributorCreditWindow = {
  /** Credit the membership received inside the current 30-day window. */
  active: boolean;
  grantedMicrodollars: number;
};

type ContributorMembershipCreditState = {
  enrolledTier: string | null;
  window: ContributorCreditWindow;
};

type ContributorCreditGrant = {
  grantedMicrodollars: number;
  /** The credit provider rejected the grant; callers that require the top-up roll back. */
  failed: boolean;
};

function computeWindowGrant(input: {
  window: ContributorCreditWindow;
  targetMicrodollars: number;
}): number {
  if (input.targetMicrodollars <= 0) return 0;
  if (!input.window.active) return input.targetMicrodollars;
  return Math.max(0, input.targetMicrodollars - Math.max(0, input.window.grantedMicrodollars));
}

async function readContributorMembershipCreditState(
  tx: DrizzleTransaction,
  contributorId: string
): Promise<ContributorMembershipCreditState | null> {
  // Lock the membership row, not just the contributor row: refreshContributorChampionCredits
  // claims the same row with FOR UPDATE SKIP LOCKED, so this serializes the manual paths
  // with a refresh grant on the same membership.
  const [row] = await tx
    .select({
      enrolledTier: contributor_champion_memberships.enrolled_tier,
      windowActive: sql<
        boolean | null
      >`${contributor_champion_memberships.credits_last_granted_at} > now() - interval '30 days'`,
      grantedMicrodollars: contributor_champion_memberships.credits_window_granted_microdollars,
    })
    .from(contributor_champion_memberships)
    .where(eq(contributor_champion_memberships.contributor_id, contributorId))
    .limit(1)
    .for('update');

  if (!row) return null;
  return {
    enrolledTier: row.enrolledTier,
    window: {
      active: row.windowActive === true,
      grantedMicrodollars: Math.max(0, row.grantedMicrodollars),
    },
  };
}

async function grantContributorChampionCredit(
  tx: DrizzleTransaction,
  input: {
    contributorId: string;
    linkedKiloUserId: string | null;
    targetMicrodollars: number;
    window: ContributorCreditWindow;
    now: string;
  }
): Promise<ContributorCreditGrant> {
  if (!input.linkedKiloUserId) return { grantedMicrodollars: 0, failed: false };

  const grantedMicrodollars = computeWindowGrant({
    window: input.window,
    targetMicrodollars: input.targetMicrodollars,
  });
  if (grantedMicrodollars <= 0) return { grantedMicrodollars: 0, failed: false };

  const [linkedUser] = await tx
    .select()
    .from(kilocode_users)
    .where(eq(kilocode_users.id, input.linkedKiloUserId))
    .limit(1);
  if (!linkedUser) return { grantedMicrodollars: 0, failed: false };

  const result = await grantCreditForCategory(linkedUser, {
    credit_category: 'contributor-champion-credits',
    amount_usd: fromMicrodollars(grantedMicrodollars),
    expiry_hours: CREDIT_EXPIRY_HOURS,
    counts_as_selfservice: false,
    dbOrTx: tx,
  });
  if (!result.success) return { grantedMicrodollars: 0, failed: true };

  const windowColumns = input.window.active
    ? {
        credits_window_granted_microdollars: input.window.grantedMicrodollars + grantedMicrodollars,
      }
    : {
        credits_last_granted_at: input.now,
        credits_window_granted_microdollars: grantedMicrodollars,
      };

  await tx
    .update(contributor_champion_memberships)
    .set({ ...windowColumns, updated_at: sql`now()` })
    .where(eq(contributor_champion_memberships.contributor_id, input.contributorId));

  return { grantedMicrodollars, failed: false };
}

async function enrollContributorMembershipWithCredit(input: {
  contributorId: string;
  selectedTier: ContributorChampionTier;
  enrolledTier: ContributorChampionTier;
  creditAmountMicrodollars: number;
  linkedKiloUserId: string | null;
}): Promise<boolean> {
  const now = new Date().toISOString();

  return db.transaction(async tx => {
    // Lock the contributor row to serialize concurrent enrollments; the credit window
    // is read after the lock.
    await tx.execute(
      sql`SELECT id FROM contributor_champion_contributors WHERE id = ${input.contributorId} FOR UPDATE`
    );

    const existing = await readContributorMembershipCreditState(tx, input.contributorId);
    const window = existing?.window ?? { active: false, grantedMicrodollars: 0 };

    await tx
      .insert(contributor_champion_memberships)
      .values({
        contributor_id: input.contributorId,
        selected_tier: input.selectedTier,
        enrolled_tier: input.enrolledTier,
        enrolled_at: now,
        credit_amount_microdollars: input.creditAmountMicrodollars,
        linked_kilo_user_id: input.linkedKiloUserId,
      })
      .onConflictDoUpdate({
        target: contributor_champion_memberships.contributor_id,
        set: {
          selected_tier: input.selectedTier,
          enrolled_tier: input.enrolledTier,
          enrolled_at: now,
          credit_amount_microdollars: input.creditAmountMicrodollars,
          linked_kilo_user_id: input.linkedKiloUserId,
          // Preserve the credit window columns across a re-enrollment; clearing them
          // would restart the 30-day cycle.
          credits_last_granted_at: sql`contributor_champion_memberships.credits_last_granted_at`,
          credits_window_granted_microdollars: sql`contributor_champion_memberships.credits_window_granted_microdollars`,
          updated_at: sql`now()`,
        },
      });

    // Grants the part of the target amount the current window has not granted yet.
    const grant = await grantContributorChampionCredit(tx, {
      contributorId: input.contributorId,
      linkedKiloUserId: input.linkedKiloUserId,
      targetMicrodollars: input.creditAmountMicrodollars,
      window,
      now,
    });

    return grant.grantedMicrodollars > 0;
  });
}

const SEARCH_PULL_REQUEST_LIST_ITEM_SCHEMA = z.object({
  number: z.number().int().nonnegative(),
  html_url: z.string().url(),
  title: z.string(),
  pull_request: z
    .object({
      merged_at: z.string().nullable().optional(),
    })
    .optional(),
  user: z
    .object({
      login: z.string().min(1),
      id: z.number().int().nonnegative(),
      type: z.string().optional(),
      html_url: z.string().url().optional(),
    })
    .nullable(),
});

const SEARCH_PULL_REQUEST_LIST_SCHEMA = z.object({
  total_count: z.number().int().nonnegative(),
  items: z.array(SEARCH_PULL_REQUEST_LIST_ITEM_SCHEMA),
});

const PR_COMMITS_GRAPHQL_BATCH_SIZE = 25;
const PR_COMMITS_GRAPHQL_PAGE_SIZE = 100;

const GRAPHQL_COMMIT_AUTHOR_SCHEMA = z.object({
  commit: z.object({
    author: z
      .object({
        email: z.string().nullable().optional(),
        user: z
          .object({
            login: z.string().min(1),
          })
          .nullable(),
      })
      .nullable(),
  }),
});

const GRAPHQL_PULL_REQUEST_COMMITS_SCHEMA = z.object({
  commits: z.object({
    nodes: z.array(GRAPHQL_COMMIT_AUTHOR_SCHEMA),
  }),
});

const GRAPHQL_PULL_REQUEST_COMMITS_RESPONSE_SCHEMA = z.object({
  data: z
    .object({
      repository: z.record(z.string(), GRAPHQL_PULL_REQUEST_COMMITS_SCHEMA.nullable()),
    })
    .nullable(),
  errors: z.array(z.unknown()).optional(),
});

type MergedPullRequest = {
  number: number;
  title: string;
  url: string;
  authorLogin: string;
  authorGithubUserId: number;
  authorProfileUrl: string;
  mergedAt: string;
};

type LeaderboardRow = {
  contributorId: string;
  githubLogin: string;
  githubProfileUrl: string;
  email: string | null;
  linkedUserId: string | null;
  linkedUserName: string | null;
  linkedUserImageUrl: string | null;
  contributionsAllTime: number;
  contributions30d: number;
  contributions90d: number;
  suggestedTier: ContributorChampionTier | null;
  selectedTier: ContributorChampionTier | null;
  enrolledTier: ContributorChampionTier | null;
  enrolledAt: string | null;
  creditAmountUsd: number | null;
  creditsLastGrantedAt: string | null;
  linkedKiloUserId: string | null;
  hasGithubIntegration: boolean;
};

type ContributionDrillInRow = {
  eventId: string;
  repoFullName: string;
  githubPrNumber: number;
  githubPrUrl: string;
  githubPrTitle: string;
  githubAuthorLogin: string;
  githubAuthorEmail: string | null;
  mergedAt: string;
};

type SyncSummary = {
  repoFullName: string;
  fetchedMergedPullRequests: number;
  insertedContributionEvents: number;
  upsertedContributors: number;
  checkpointMergedAt: string | null;
  startedAt: string;
  finishedAt: string;
};

type ContributorChampionProfileBadge = {
  tier: ContributorChampionTier;
  enrolledAt: string;
};

type CreditRefreshSummary = {
  processed: number;
  granted: number;
  skippedNoUser: number;
  errored: number;
};

type AutoUpgradeSummary = {
  processed: number;
  upgraded: number;
  upgrades: Array<{
    contributorId: string;
    githubLogin: string;
    fromTier: ContributorChampionTier;
    toTier: ContributorChampionTier;
  }>;
};

type EnrollResult = {
  enrolledTier: ContributorChampionTier;
  creditAmountUsd: number;
  creditGranted: boolean;
  /** The Kilo account the membership credits, null when none is linked. */
  creditedKiloUserId: string | null;
};

function getContributorTierSuggestion(input: {
  contributionsAllTime: number;
  contributions90d: number;
}): ContributorChampionTier | null {
  if (input.contributionsAllTime >= 15) return ContributorChampionTier.Champion;
  if (input.contributions90d >= 5) return ContributorChampionTier.Ambassador;
  if (input.contributions90d >= 1) return ContributorChampionTier.Contributor;
  return null;
}

async function githubRequest(url: string, init?: RequestInit): Promise<Response> {
  const egress = await gitHubEgressFetchForKiloOrganization();
  return await withGitHubAdminStatsToken(token =>
    fetchWithBackoff(
      url,
      {
        ...init,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: providerApiKeyHeaderValue(token, 'bearer'),
          'User-Agent': 'kilo-cloud-web',
          'X-GitHub-Api-Version': '2022-11-28',
          ...(init?.headers ?? {}),
        },
      },
      {
        retryResponse: response => response.status === 429 || response.status >= 500,
        maxDelayMs: 10_000,
        requestErrorMessage: 'GitHub contributor champions request failed',
        ...(egress === null ? {} : { fetch: egress }),
      }
    )
  );
}

async function mapWithConcurrencyLimit<T, TResult>(
  values: readonly T[],
  limit: number,
  mapper: (value: T) => Promise<TResult>
): Promise<TResult[]> {
  if (values.length === 0) return [];

  const results: TResult[] = [];
  let nextIndex = 0;

  const workers = Array.from({ length: Math.min(limit, values.length) }, async () => {
    for (;;) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      if (currentIndex >= values.length) return;
      const value = values[currentIndex];
      if (value === undefined) return;
      results[currentIndex] = await mapper(value);
    }
  });

  await Promise.all(workers);
  return results;
}

async function getCurrentSyncCheckpoint(): Promise<string | null> {
  const row = await db.query.contributor_champion_sync_state.findFirst({
    where: eq(contributor_champion_sync_state.repo_full_name, REPO_FULL_NAME),
    columns: {
      last_merged_at: true,
    },
  });
  return row?.last_merged_at ?? null;
}

async function listMergedPullRequestsSince(options: {
  checkpointMergedAt: string | null;
  maxPages: number;
}): Promise<MergedPullRequest[]> {
  const fromDate = options.checkpointMergedAt
    ? options.checkpointMergedAt.slice(0, 10)
    : '2000-01-01';
  const toDate = new Date().toISOString().slice(0, 10);

  const merged: MergedPullRequest[] = [];
  const perPage = 100;

  for (let page = 1; page <= options.maxPages; page += 1) {
    const url = new URL('https://api.github.com/search/issues');
    url.searchParams.set(
      'q',
      `repo:${REPO_OWNER}/${REPO_NAME} is:pr is:merged merged:${fromDate}..${toDate}`
    );
    url.searchParams.set('sort', 'updated');
    url.searchParams.set('direction', 'desc');
    url.searchParams.set('per_page', String(perPage));
    url.searchParams.set('page', String(page));

    const searchResult = await readGitHubAdminJson(
      await githubRequest(url.toString()),
      SEARCH_PULL_REQUEST_LIST_SCHEMA,
      'search PRs'
    );

    for (const pullRequest of searchResult.items) {
      const mergedAt = pullRequest.pull_request?.merged_at ?? null;
      if (!mergedAt || !pullRequest.user) continue;
      if (pullRequest.user.type === 'Bot') continue;

      const authorLogin = pullRequest.user.login;
      if (TEAM_LOGIN_SET.has(authorLogin.toLowerCase())) continue;

      if (options.checkpointMergedAt && mergedAt <= options.checkpointMergedAt) {
        continue;
      }

      merged.push({
        number: pullRequest.number,
        title: pullRequest.title,
        url: pullRequest.html_url,
        authorLogin,
        authorGithubUserId: pullRequest.user.id,
        authorProfileUrl: pullRequest.user.html_url ?? `https://github.com/${authorLogin}`,
        mergedAt,
      });
    }

    if (searchResult.items.length < perPage) break;
  }

  return merged;
}

async function fetchPullRequestCommitAuthorBatch(options: {
  pullRequests: ReadonlyArray<{ number: number; authorLogin: string }>;
}): Promise<Map<number, string | null>> {
  const aliases = options.pullRequests.map((pullRequest, index) => ({
    alias: `pr${index}`,
    pullRequest,
  }));
  const pullRequestFields = aliases
    .map(
      ({ alias, pullRequest }) => `${alias}: pullRequest(number: ${pullRequest.number}) {
        commits(first: ${PR_COMMITS_GRAPHQL_PAGE_SIZE}) {
          nodes {
            commit {
              author {
                email
                user { login }
              }
            }
          }
        }
      }`
    )
    .join('\n');

  const query = `query ContributorPullRequestCommits($owner: String!, $name: String!) {
    repository(owner: $owner, name: $name) {
      ${pullRequestFields}
    }
  }`;

  const response = await githubRequest('https://api.github.com/graphql', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query,
      variables: { owner: REPO_OWNER, name: REPO_NAME },
    }),
  });

  const emails = new Map<number, string | null>();
  if (!response.ok) {
    await logGitHubAdminFailure(response, 'list PR commits');
    for (const { pullRequest } of aliases) {
      emails.set(pullRequest.number, null);
    }
    return emails;
  }

  const parsed = await readGitHubAdminJson(
    response,
    GRAPHQL_PULL_REQUEST_COMMITS_RESPONSE_SCHEMA,
    'list PR commits'
  );
  if (parsed.errors && parsed.errors.length > 0) {
    throw new Error('GitHub list PR commits returned an invalid response');
  }
  const repository = parsed.data?.repository;
  if (!repository) {
    throw new Error('GitHub list PR commits returned an invalid response');
  }

  for (const { alias, pullRequest } of aliases) {
    const connection = repository[alias];
    if (!connection) {
      throw new Error('GitHub list PR commits returned an invalid response');
    }

    const authorLoginLower = pullRequest.authorLogin.toLowerCase();
    let email: string | null = null;
    // Only an email from a commit GitHub attributes to the PR author identifies the contributor.
    for (const node of connection.commits.nodes) {
      const commitAuthorLogin = node.commit.author?.user?.login;
      const commitEmail = node.commit.author?.email;
      if (!commitAuthorLogin || !commitEmail) continue;
      if (commitAuthorLogin.toLowerCase() === authorLoginLower) {
        email = commitEmail.toLowerCase();
        break;
      }
    }
    emails.set(pullRequest.number, email);
  }

  return emails;
}

async function getPullRequestAuthorEmails(
  pullRequests: ReadonlyArray<{ number: number; authorLogin: string }>
): Promise<Map<number, string | null>> {
  const batches: Array<Array<{ number: number; authorLogin: string }>> = [];
  for (let index = 0; index < pullRequests.length; index += PR_COMMITS_GRAPHQL_BATCH_SIZE) {
    batches.push(pullRequests.slice(index, index + PR_COMMITS_GRAPHQL_BATCH_SIZE));
  }

  const batchEmails = await mapWithConcurrencyLimit(batches, 4, batch =>
    fetchPullRequestCommitAuthorBatch({ pullRequests: batch })
  );
  const emails = new Map<number, string | null>();
  for (const batch of batchEmails) {
    for (const [prNumber, email] of batch) {
      emails.set(prNumber, email);
    }
  }
  return emails;
}

export async function syncContributorChampionData(): Promise<SyncSummary> {
  const startedAt = new Date().toISOString();
  const checkpointMergedAt = await getCurrentSyncCheckpoint();

  const mergedPullRequests = await listMergedPullRequestsSince({
    checkpointMergedAt,
    maxPages: 10,
  });

  if (mergedPullRequests.length === 0) {
    await db
      .insert(contributor_champion_sync_state)
      .values({
        repo_full_name: REPO_FULL_NAME,
        last_merged_at: checkpointMergedAt,
        last_synced_at: startedAt,
      })
      .onConflictDoUpdate({
        target: contributor_champion_sync_state.repo_full_name,
        set: {
          last_synced_at: startedAt,
          updated_at: sql`now()`,
        },
      });

    return {
      repoFullName: REPO_FULL_NAME,
      fetchedMergedPullRequests: 0,
      insertedContributionEvents: 0,
      upsertedContributors: 0,
      checkpointMergedAt,
      startedAt,
      finishedAt: new Date().toISOString(),
    };
  }

  const authorEmailsByPrNumber = await getPullRequestAuthorEmails(mergedPullRequests);
  const pullRequestsWithEmail = mergedPullRequests.map(pullRequest => ({
    ...pullRequest,
    authorEmail: authorEmailsByPrNumber.get(pullRequest.number) ?? null,
  }));

  const teamEmails = await readTeamEmails();
  let insertedContributionEvents = 0;
  let upsertedContributors = 0;

  type SyncedContributor = {
    github_user_id: number;
    github_login: string;
    github_profile_url: string;
    mergedAt: string;
  };
  const contributorsByUserId = new Map<number, SyncedContributor>();
  for (const pullRequest of pullRequestsWithEmail) {
    if (isTeamEmail(pullRequest.authorEmail, teamEmails)) continue;
    const existing = contributorsByUserId.get(pullRequest.authorGithubUserId);
    if (existing && existing.mergedAt >= pullRequest.mergedAt) continue;
    contributorsByUserId.set(pullRequest.authorGithubUserId, {
      github_user_id: pullRequest.authorGithubUserId,
      github_login: pullRequest.authorLogin,
      github_profile_url: pullRequest.authorProfileUrl,
      mergedAt: pullRequest.mergedAt,
    });
  }

  // Distinct GitHub users can appear with the same historical handle in one batch when a
  // handle was claimed by a new owner. Let the latest merge keep the handle and give older
  // claimants a distinct placeholder login.
  const claimsByLogin = new Map<string, SyncedContributor[]>();
  for (const contributor of contributorsByUserId.values()) {
    const key = contributor.github_login.toLowerCase();
    const claims = claimsByLogin.get(key);
    if (claims) claims.push(contributor);
    else claimsByLogin.set(key, [contributor]);
  }
  for (const claims of claimsByLogin.values()) {
    if (claims.length < 2) continue;
    claims.sort((left, right) =>
      left.mergedAt > right.mergedAt
        ? -1
        : left.mergedAt < right.mergedAt
          ? 1
          : left.github_user_id - right.github_user_id
    );
    const owner = claims[0];
    if (!owner) continue;
    for (const claimant of claims.slice(1)) {
      claimant.github_login = `${owner.github_login}#${claimant.github_user_id}`;
      claimant.github_profile_url = '#';
    }
  }
  const contributorValues = Array.from(contributorsByUserId.values(), contributor => ({
    github_user_id: contributor.github_user_id,
    github_login: contributor.github_login,
    github_profile_url: contributor.github_profile_url,
  }));

  await db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${REPO_FULL_NAME}, 0))`);

    const normalizedTeamLogins = Array.from(TEAM_LOGIN_SET);
    if (normalizedTeamLogins.length > 0) {
      await tx.execute(sql`
        DELETE FROM contributor_champion_contributors
        WHERE lower(github_login) IN (${sql.join(
          normalizedTeamLogins.map(login => sql`${login}`),
          sql`, `
        )})
      `);
    }

    const contributorIdByUserId = new Map<string, string>();
    if (contributorValues.length > 0) {
      const incomingValues = sql.join(
        contributorValues.map(
          contributor =>
            sql`(${contributor.github_user_id}::bigint, ${contributor.github_login}::text, ${contributor.github_profile_url}::text)`
        ),
        sql`, `
      );

      // Vacate logins claimed by a different or unowned (manually enrolled) row before
      // updating or inserting, so handle takeovers and swaps cannot overwrite identity.
      // manualEnrollContributor recognizes the "#<id>" suffix as a displaced login.
      await tx.execute(sql`
        WITH incoming(github_user_id, github_login, github_profile_url) AS (
          VALUES ${incomingValues}
        ),
        winners AS (
          SELECT DISTINCT ON (github_user_id) id, github_user_id
          FROM contributor_champion_contributors
          WHERE github_user_id IN (SELECT github_user_id FROM incoming)
          ORDER BY github_user_id, all_time_contributions DESC, created_at ASC, id ASC
        )
        UPDATE contributor_champion_contributors AS c
        SET
          github_login = c.github_login || '#' || c.id::text,
          github_profile_url = '#',
          updated_at = now()
        WHERE EXISTS (
          SELECT 1
          FROM incoming AS i
          WHERE lower(c.github_login) = lower(i.github_login)
            AND (
              c.github_user_id IS DISTINCT FROM i.github_user_id
              OR NOT EXISTS (SELECT 1 FROM winners AS w WHERE w.id = c.id)
            )
        )
      `);

      const updatedRows = await tx.execute<{ id: string; github_user_id: string }>(sql`
        WITH incoming(github_user_id, github_login, github_profile_url) AS (
          VALUES ${incomingValues}
        ),
        winners AS (
          SELECT DISTINCT ON (github_user_id) id, github_user_id
          FROM contributor_champion_contributors
          WHERE github_user_id IN (SELECT github_user_id FROM incoming)
          ORDER BY github_user_id, all_time_contributions DESC, created_at ASC, id ASC
        )
        UPDATE contributor_champion_contributors AS c
        SET
          github_login = i.github_login,
          github_profile_url = i.github_profile_url,
          updated_at = now()
        FROM incoming AS i
        JOIN winners AS w ON w.github_user_id = i.github_user_id
        WHERE c.id = w.id
        RETURNING c.id, c.github_user_id
      `);
      for (const row of updatedRows.rows) {
        contributorIdByUserId.set(String(row.github_user_id), row.id);
      }

      const newContributors = contributorValues.filter(
        contributor => !contributorIdByUserId.has(String(contributor.github_user_id))
      );
      if (newContributors.length > 0) {
        const insertedRows = await tx
          .insert(contributor_champion_contributors)
          .values(newContributors)
          .returning({
            id: contributor_champion_contributors.id,
            github_user_id: contributor_champion_contributors.github_user_id,
          });
        for (const row of insertedRows) {
          if (row.github_user_id !== null) {
            contributorIdByUserId.set(String(row.github_user_id), row.id);
          }
        }
      }
      upsertedContributors = contributorValues.length;
    }

    const eventValues = pullRequestsWithEmail.flatMap(pullRequest => {
      if (isTeamEmail(pullRequest.authorEmail, teamEmails)) return [];
      const contributorId = contributorIdByUserId.get(String(pullRequest.authorGithubUserId));
      if (!contributorId) return [];
      return [
        {
          contributor_id: contributorId,
          repo_full_name: REPO_FULL_NAME,
          github_pr_number: pullRequest.number,
          github_pr_url: pullRequest.url,
          github_pr_title: pullRequest.title,
          github_author_login: pullRequest.authorLogin,
          github_author_email: pullRequest.authorEmail,
          merged_at: pullRequest.mergedAt,
        },
      ];
    });

    if (eventValues.length > 0) {
      const insertedRows = await tx
        .insert(contributor_champion_events)
        .values(eventValues)
        .onConflictDoNothing()
        .returning({
          id: contributor_champion_events.id,
          contributor_id: contributor_champion_events.contributor_id,
        });
      insertedContributionEvents = insertedRows.length;

      const touchedContributorIds = Array.from(
        new Set(insertedRows.map(row => row.contributor_id))
      );
      if (touchedContributorIds.length > 0) {
        await tx.execute(sql`
          UPDATE contributor_champion_contributors AS c
          SET
            all_time_contributions = stats.contribution_count,
            first_contribution_at = stats.first_merged_at,
            last_contribution_at = stats.last_merged_at,
            updated_at = now()
          FROM (
            SELECT
              contributor_id,
              count(*)::int AS contribution_count,
              min(merged_at) AS first_merged_at,
              max(merged_at) AS last_merged_at
            FROM contributor_champion_events
            WHERE contributor_id IN (${sql.join(
              touchedContributorIds.map(id => sql`${id}`),
              sql`, `
            )})
            GROUP BY contributor_id
          ) AS stats
          WHERE c.id = stats.contributor_id
        `);
      }
    }

    const maxMergedAt = pullRequestsWithEmail
      .map(pullRequest => pullRequest.mergedAt)
      .sort((left, right) => (left > right ? -1 : left < right ? 1 : 0))[0];

    await tx
      .insert(contributor_champion_sync_state)
      .values({
        repo_full_name: REPO_FULL_NAME,
        last_merged_at: maxMergedAt ?? checkpointMergedAt,
        last_synced_at: new Date().toISOString(),
      })
      .onConflictDoUpdate({
        target: contributor_champion_sync_state.repo_full_name,
        set: {
          last_merged_at: maxMergedAt ?? checkpointMergedAt,
          last_synced_at: new Date().toISOString(),
          updated_at: sql`now()`,
        },
      });
  });

  return {
    repoFullName: REPO_FULL_NAME,
    fetchedMergedPullRequests: mergedPullRequests.length,
    insertedContributionEvents,
    upsertedContributors,
    checkpointMergedAt,
    startedAt,
    finishedAt: new Date().toISOString(),
  };
}

type LeaderboardScope = 'all' | 'review_queue' | 'enrolled';

async function queryContributorChampionLeaderboard(
  scope: LeaderboardScope
): Promise<LeaderboardRow[]> {
  const eventScopeFilter =
    scope === 'enrolled'
      ? sql`
          WHERE EXISTS (
            SELECT 1
            FROM contributor_champion_memberships em
            WHERE em.contributor_id = e.contributor_id
              AND (em.enrolled_tier IS NOT NULL OR em.enrolled_at IS NOT NULL)
          )
        `
      : scope === 'review_queue'
        ? sql`
            WHERE NOT EXISTS (
              SELECT 1
              FROM contributor_champion_memberships em
              WHERE em.contributor_id = e.contributor_id
                AND (em.enrolled_tier IS NOT NULL OR em.enrolled_at IS NOT NULL)
            )
          `
        : sql``;

  const outerScopeFilter =
    scope === 'enrolled'
      ? sql`
          WHERE m.enrolled_tier IS NOT NULL OR m.enrolled_at IS NOT NULL
        `
      : scope === 'review_queue'
        ? sql`
            WHERE m.enrolled_tier IS NULL
              AND m.enrolled_at IS NULL
              AND COALESCE(es.contributions_90d, 0) > 0
          `
        : sql``;

  const rows = await db.execute<{
    contributor_id: string;
    github_login: string;
    github_profile_url: string;
    email: string | null;
    linked_user_id: string | null;
    linked_user_name: string | null;
    linked_user_image_url: string | null;
    contributions_all_time: number;
    contributions_30d: number;
    contributions_90d: number;
    selected_tier: string | null;
    enrolled_tier: string | null;
    enrolled_at: string | null;
    credit_amount_microdollars: number | null;
    credits_last_granted_at: string | null;
    membership_linked_kilo_user_id: string | null;
    has_github_integration: boolean;
  }>(sql`
    WITH event_stats AS (
      SELECT DISTINCT ON (e.contributor_id)
        e.contributor_id,
        e.github_author_email,
        count(*) FILTER (WHERE e.merged_at >= now() - interval '30 days')
          OVER (PARTITION BY e.contributor_id)::int AS contributions_30d,
        count(*) FILTER (WHERE e.merged_at >= now() - interval '90 days')
          OVER (PARTITION BY e.contributor_id)::int AS contributions_90d
      FROM contributor_champion_events e
      ${eventScopeFilter}
      ORDER BY
        e.contributor_id,
        (e.github_author_email IS NULL),
        e.merged_at DESC
    )
    SELECT
      c.id AS contributor_id,
      c.github_login,
      c.github_profile_url,
      COALESCE(es.github_author_email, c.manual_email) AS email,
      COALESCE(u.id, mu.id) AS linked_user_id,
      COALESCE(u.google_user_name, mu.google_user_name) AS linked_user_name,
      COALESCE(u.google_user_image_url, mu.google_user_image_url) AS linked_user_image_url,
      c.all_time_contributions AS contributions_all_time,
      COALESCE(es.contributions_30d, 0) AS contributions_30d,
      COALESCE(es.contributions_90d, 0) AS contributions_90d,
      m.selected_tier,
      m.enrolled_tier,
      m.enrolled_at,
      m.credit_amount_microdollars,
      m.credits_last_granted_at,
      m.linked_kilo_user_id AS membership_linked_kilo_user_id,
      EXISTS (
        SELECT 1 FROM platform_integrations pi
        WHERE pi.owned_by_user_id = COALESCE(u.id, mu.id)
          AND pi.platform = 'github'
          AND pi.integration_status = 'active'
      ) AS has_github_integration
    FROM contributor_champion_contributors c
    LEFT JOIN event_stats es ON es.contributor_id = c.id
    LEFT JOIN kilocode_users u ON lower(u.google_user_email) = lower(es.github_author_email)
    LEFT JOIN contributor_champion_memberships m ON m.contributor_id = c.id
    LEFT JOIN kilocode_users mu ON mu.id = m.linked_kilo_user_id
    ${outerScopeFilter}
    ORDER BY
      COALESCE(es.contributions_30d, 0) DESC,
      c.all_time_contributions DESC,
      c.github_login ASC
  `);

  const teamEmails = await readTeamEmails();
  return rows.rows
    .filter(row => !isTeamEmail(row.email, teamEmails))
    .map(row => {
      const suggestedTier = getContributorTierSuggestion({
        contributionsAllTime: row.contributions_all_time,
        contributions90d: row.contributions_90d,
      });

      const creditMicrodollars = Number(row.credit_amount_microdollars ?? 0);

      return {
        contributorId: row.contributor_id,
        githubLogin: row.github_login,
        githubProfileUrl: row.github_profile_url,
        email: row.email,
        linkedUserId: row.linked_user_id,
        linkedUserName: row.linked_user_name,
        linkedUserImageUrl: row.linked_user_image_url,
        contributionsAllTime: row.contributions_all_time,
        contributions30d: row.contributions_30d,
        contributions90d: row.contributions_90d,
        suggestedTier,
        selectedTier: parseContributorTier(row.selected_tier),
        enrolledTier: parseContributorTier(row.enrolled_tier),
        enrolledAt: row.enrolled_at,
        creditAmountUsd: creditMicrodollars > 0 ? fromMicrodollars(creditMicrodollars) : null,
        creditsLastGrantedAt: row.credits_last_granted_at,
        linkedKiloUserId: row.membership_linked_kilo_user_id,
        hasGithubIntegration: row.has_github_integration,
      };
    });
}

export async function getContributorChampionLeaderboard(): Promise<LeaderboardRow[]> {
  return queryContributorChampionLeaderboard('all');
}

export async function getContributorContributionDrillIn(input: {
  contributorId: string;
  window: DrillInWindow;
}): Promise<ContributionDrillInRow[]> {
  const whereClauses = [eq(contributor_champion_events.contributor_id, input.contributorId)];

  switch (input.window) {
    case 'all_time':
      break;
    case 'rolling_30_days':
      whereClauses.push(
        gte(contributor_champion_events.merged_at, sql`now() - interval '30 days'`)
      );
      break;
    default: {
      const unsupported: never = input.window;
      throw new Error(
        `Unsupported contributor contribution drill-in window: ${String(unsupported)}`
      );
    }
  }

  const rows = await db
    .select({
      eventId: contributor_champion_events.id,
      repoFullName: contributor_champion_events.repo_full_name,
      githubPrNumber: contributor_champion_events.github_pr_number,
      githubPrUrl: contributor_champion_events.github_pr_url,
      githubPrTitle: contributor_champion_events.github_pr_title,
      githubAuthorLogin: contributor_champion_events.github_author_login,
      githubAuthorEmail: contributor_champion_events.github_author_email,
      mergedAt: contributor_champion_events.merged_at,
    })
    .from(contributor_champion_events)
    .where(and(...whereClauses))
    .orderBy(sql`${contributor_champion_events.merged_at} DESC`);

  return rows;
}

export async function upsertContributorSelectedTier(input: {
  contributorId: string;
  selectedTier: ContributorChampionTier;
}): Promise<void> {
  await db
    .insert(contributor_champion_memberships)
    .values({
      contributor_id: input.contributorId,
      selected_tier: input.selectedTier,
    })
    .onConflictDoUpdate({
      target: contributor_champion_memberships.contributor_id,
      set: {
        selected_tier: input.selectedTier,
        updated_at: sql`now()`,
      },
    });
}

export async function getContributorChampionReviewQueue(): Promise<LeaderboardRow[]> {
  return queryContributorChampionLeaderboard('review_queue');
}

type ContributorChampionTarget = {
  selectedTier: ContributorChampionTier | null;
  enrolledTier: ContributorChampionTier | null;
  suggestedTier: ContributorChampionTier | null;
  linkedKiloUserId: string | null;
};

async function getContributorChampionTarget(
  contributorId: string,
  options: { includeContributions90d: boolean }
): Promise<ContributorChampionTarget> {
  const rows = await db.execute<{
    contributor_id: string;
    email: string | null;
    contributions_all_time: number;
    contributions_90d: number;
    selected_tier: string | null;
    enrolled_tier: string | null;
    linked_kilo_user_id: string | null;
  }>(sql`
    SELECT
      c.id AS contributor_id,
      COALESCE(le.github_author_email, c.manual_email) AS email,
      c.all_time_contributions AS contributions_all_time,
      ${
        options.includeContributions90d
          ? sql`(
              SELECT count(*)::int
              FROM contributor_champion_events e90
              WHERE e90.contributor_id = c.id
                AND e90.merged_at >= now() - interval '90 days'
            )`
          : sql`0`
      } AS contributions_90d,
      m.selected_tier,
      m.enrolled_tier,
      COALESCE(m.linked_kilo_user_id, u.id) AS linked_kilo_user_id
    FROM contributor_champion_contributors c
    LEFT JOIN contributor_champion_memberships m ON m.contributor_id = c.id
    LEFT JOIN LATERAL (
      SELECT e.github_author_email
      FROM contributor_champion_events e
      WHERE e.contributor_id = c.id
        AND e.github_author_email IS NOT NULL
      ORDER BY e.merged_at DESC
      LIMIT 1
    ) le ON true
    LEFT JOIN kilocode_users u
      ON m.linked_kilo_user_id IS NULL
      AND le.github_author_email IS NOT NULL
      AND lower(u.google_user_email) = lower(le.github_author_email)
    WHERE c.id = ${contributorId}
    LIMIT 1
  `);

  const row = rows.rows[0];
  if (!row) {
    throw new Error('Contributor not found');
  }

  const teamEmails = await readTeamEmails();
  if (isTeamEmail(row.email, teamEmails)) {
    throw new Error('Contributor not found');
  }

  return {
    selectedTier: parseContributorTier(row.selected_tier),
    enrolledTier: parseContributorTier(row.enrolled_tier),
    suggestedTier: options.includeContributions90d
      ? getContributorTierSuggestion({
          contributionsAllTime: Number(row.contributions_all_time),
          contributions90d: Number(row.contributions_90d),
        })
      : null,
    linkedKiloUserId: row.linked_kilo_user_id,
  };
}

export async function enrollContributorChampion(input: {
  contributorId: string;
  tier: ContributorChampionTier | null;
}): Promise<EnrollResult> {
  const row = await getContributorChampionTarget(input.contributorId, {
    includeContributions90d: input.tier === null,
  });

  const resolvedTier = input.tier ?? row.selectedTier ?? row.suggestedTier;
  if (!resolvedTier) {
    throw new Error('No selected tier available for enrollment');
  }

  const creditAmountUsd = TIER_CREDIT_USD[resolvedTier];
  const creditAmountMicrodollars = toMicrodollars(creditAmountUsd);
  const linkedKiloUserId = row.linkedKiloUserId;

  const creditGranted = await enrollContributorMembershipWithCredit({
    contributorId: input.contributorId,
    selectedTier: row.selectedTier ?? resolvedTier,
    enrolledTier: resolvedTier,
    creditAmountMicrodollars,
    linkedKiloUserId,
  });

  return {
    enrolledTier: resolvedTier,
    creditAmountUsd,
    creditGranted,
    creditedKiloUserId: linkedKiloUserId,
  };
}

type UpgradeResult = {
  upgradedTier: ContributorChampionTier;
  creditGrantedUsd: number;
  /** Amount still due inside the current window, with no Kilo account linked. */
  creditPendingUsd: number;
  /** The Kilo account the membership credits, null when none is linked. */
  creditedKiloUserId: string | null;
};

export async function upgradeContributorChampionTier(input: {
  contributorId: string;
  newTier: ContributorChampionTier;
}): Promise<UpgradeResult> {
  const row = await getContributorChampionTarget(input.contributorId, {
    includeContributions90d: false,
  });
  if (!row.enrolledTier) throw new Error('Contributor is not enrolled');

  // Coarse pre-check using the targeted membership lookup. The authoritative check
  // happens inside the transaction after the row lock is acquired.
  const newCreditUsd = TIER_CREDIT_USD[input.newTier];
  if (newCreditUsd <= TIER_CREDIT_USD[row.enrolledTier]) {
    throw new Error(
      `New tier "${input.newTier}" must be higher than current tier "${row.enrolledTier}"`
    );
  }

  const newCreditAmountMicrodollars = toMicrodollars(newCreditUsd);
  const linkedKiloUserId = row.linkedKiloUserId;

  const result = await db.transaction(async tx => {
    // Lock the contributor row to serialize concurrent upgrade requests.
    await tx.execute(
      sql`SELECT id FROM contributor_champion_contributors WHERE id = ${input.contributorId} FOR UPDATE`
    );

    // Re-read the membership and its credit window inside the transaction after
    // acquiring the lock so the top-up is computed from the authoritative tier.
    const membership = await readContributorMembershipCreditState(tx, input.contributorId);
    if (!membership) throw new Error('Contributor membership not found');
    if (!membership.enrolledTier) throw new Error('Contributor is not currently enrolled');

    const lockedCurrentTier = parseContributorTier(membership.enrolledTier);
    if (!lockedCurrentTier)
      throw new Error(`Invalid enrolled_tier "${membership.enrolledTier}" in DB`);
    const lockedCurrentCreditUsd = TIER_CREDIT_USD[lockedCurrentTier];

    if (newCreditUsd <= lockedCurrentCreditUsd) {
      throw new Error(
        `Tier is already at or above "${input.newTier}" (current: "${membership.enrolledTier}")`
      );
    }

    const now = new Date().toISOString();

    await tx
      .update(contributor_champion_memberships)
      .set({
        enrolled_tier: input.newTier,
        credit_amount_microdollars: newCreditAmountMicrodollars,
        updated_at: sql`now()`,
      })
      .where(eq(contributor_champion_memberships.contributor_id, input.contributorId));

    // Top up to the new tier for the current period, completing the window's target
    // amount.
    const grant = await grantContributorChampionCredit(tx, {
      contributorId: input.contributorId,
      linkedKiloUserId,
      targetMicrodollars: newCreditAmountMicrodollars,
      window: membership.window,
      now,
    });
    if (grant.failed) {
      throw new Error('Failed to grant top-up credit; rolling back tier upgrade');
    }

    const pendingMicrodollars = linkedKiloUserId
      ? 0
      : computeWindowGrant({
          window: membership.window,
          targetMicrodollars: newCreditAmountMicrodollars,
        });

    return {
      creditGrantedUsd: fromMicrodollars(grant.grantedMicrodollars),
      creditPendingUsd: fromMicrodollars(pendingMicrodollars),
    };
  });

  return {
    upgradedTier: input.newTier,
    creditGrantedUsd: result.creditGrantedUsd,
    creditPendingUsd: result.creditPendingUsd,
    creditedKiloUserId: linkedKiloUserId,
  };
}

export async function getEnrolledContributorChampions(): Promise<LeaderboardRow[]> {
  return queryContributorChampionLeaderboard('enrolled');
}

export async function refreshContributorChampionCredits(): Promise<CreditRefreshSummary> {
  const summary: CreditRefreshSummary = {
    processed: 0,
    granted: 0,
    skippedNoUser: 0,
    errored: 0,
  };

  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

  // Fetch candidate IDs without locking — a lightweight scan to find rows to process.
  // Each row is then claimed and processed inside its own transaction using
  // FOR UPDATE SKIP LOCKED so concurrent cron runs never double-grant credits.
  const candidateIds = await db
    .execute<{ id: string }>(sql`
    SELECT id
    FROM contributor_champion_memberships
    WHERE enrolled_tier IS NOT NULL
      AND credit_amount_microdollars > 0
      AND linked_kilo_user_id IS NOT NULL
      AND (credits_last_granted_at IS NULL OR credits_last_granted_at <= ${thirtyDaysAgo})
  `)
    .then(result => result.rows);

  for (const { id } of candidateIds) {
    try {
      await db.transaction(async tx => {
        // Re-fetch the row with FOR UPDATE SKIP LOCKED inside the transaction so the
        // lock is held until the transaction commits. If another cron run already
        // claimed this row, it will be skipped.
        const rows = await tx.execute<{
          contributor_id: string;
          credit_amount_microdollars: string;
          linked_kilo_user_id: string | null;
        }>(sql`
          SELECT contributor_id, credit_amount_microdollars, linked_kilo_user_id
          FROM contributor_champion_memberships
          WHERE id = ${id}
            AND enrolled_tier IS NOT NULL
            AND credit_amount_microdollars > 0
            AND linked_kilo_user_id IS NOT NULL
            AND (credits_last_granted_at IS NULL OR credits_last_granted_at <= ${thirtyDaysAgo})
          FOR UPDATE SKIP LOCKED
        `);

        const row = rows.rows[0];
        if (!row) return; // already processed by another concurrent cron run

        summary.processed += 1;

        const grant = await grantContributorChampionCredit(tx, {
          contributorId: row.contributor_id,
          linkedKiloUserId: row.linked_kilo_user_id,
          targetMicrodollars: Number(row.credit_amount_microdollars),
          // Candidates are outside the 30-day window, so the grant opens a new one
          // with the full monthly amount.
          window: { active: false, grantedMicrodollars: 0 },
          now: new Date().toISOString(),
        });

        if (grant.failed) {
          summary.errored += 1;
        } else if (grant.grantedMicrodollars <= 0) {
          summary.skippedNoUser += 1;
        } else {
          summary.granted += 1;
        }
      });
    } catch (error) {
      captureException(error, {
        tags: { source: 'contributor_champion_credit_refresh' },
        extra: { membershipId: id },
      });
      summary.errored += 1;
    }
  }

  return summary;
}

export async function processAutoTierUpgrades(): Promise<AutoUpgradeSummary> {
  const summary: AutoUpgradeSummary = {
    processed: 0,
    upgraded: 0,
    upgrades: [],
  };

  // Query all enrolled contributors with their PR counts
  const enrolledRows = await db
    .select({
      membershipId: contributor_champion_memberships.id,
      contributorId: contributor_champion_memberships.contributor_id,
      enrolledTier: contributor_champion_memberships.enrolled_tier,
      githubLogin: contributor_champion_contributors.github_login,
      allTimeContributions: contributor_champion_contributors.all_time_contributions,
    })
    .from(contributor_champion_memberships)
    .innerJoin(
      contributor_champion_contributors,
      eq(contributor_champion_memberships.contributor_id, contributor_champion_contributors.id)
    )
    .where(isNotNull(contributor_champion_memberships.enrolled_tier));

  await db.transaction(async tx => {
    for (const row of enrolledRows) {
      summary.processed += 1;

      const currentTier = parseContributorTier(row.enrolledTier);
      if (!currentTier) continue;

      let newTier: ContributorChampionTier | null = null;

      // Auto-upgrade uses all-time PR count (not 90-day rolling window).
      // This intentionally differs from getContributorTierSuggestion() which uses 90d.
      if (row.allTimeContributions >= 15 && currentTier !== 'champion') {
        newTier = 'champion';
      } else if (row.allTimeContributions >= 5 && currentTier === 'contributor') {
        newTier = 'ambassador';
      }

      if (!newTier) continue;

      const newCreditAmountMicrodollars = toMicrodollars(TIER_CREDIT_USD[newTier]);

      await tx
        .update(contributor_champion_memberships)
        .set({
          enrolled_tier: newTier,
          credit_amount_microdollars: newCreditAmountMicrodollars,
          updated_at: sql`now()`,
        })
        .where(eq(contributor_champion_memberships.id, row.membershipId));

      summary.upgraded += 1;
      summary.upgrades.push({
        contributorId: row.contributorId,
        githubLogin: row.githubLogin,
        fromTier: currentTier,
        toTier: newTier,
      });
    }
  });

  return summary;
}

export async function getContributorChampionProfileBadgeForUser(input: {
  userId: string;
}): Promise<ContributorChampionProfileBadge | null> {
  const rows = await db.execute<{
    enrolled_tier: string;
    enrolled_at: string;
  }>(sql`
    SELECT enrolled_tier, enrolled_at
    FROM (
      -- Explicit membership links use the linked_kilo_user_id index without touching events.
      SELECT m.enrolled_tier, m.enrolled_at
      FROM contributor_champion_memberships m
      WHERE m.linked_kilo_user_id = ${input.userId}
        AND m.enrolled_tier IS NOT NULL
        AND m.enrolled_at IS NOT NULL
      UNION ALL
      -- Unlinked memberships resolve the contributor's latest non-null commit email once,
      -- then match it against the current user.
      SELECT m.enrolled_tier, m.enrolled_at
      FROM contributor_champion_memberships m
      CROSS JOIN LATERAL (
        SELECT lower(e.github_author_email) AS email
        FROM contributor_champion_events e
        WHERE e.contributor_id = m.contributor_id
          AND e.github_author_email IS NOT NULL
        ORDER BY e.merged_at DESC
        LIMIT 1
      ) latest_email
      JOIN kilocode_users u
        ON u.id = ${input.userId}
        AND lower(u.google_user_email) = latest_email.email
      WHERE m.linked_kilo_user_id IS NULL
        AND m.enrolled_tier IS NOT NULL
        AND m.enrolled_at IS NOT NULL
    ) matches
    ORDER BY enrolled_at DESC
    LIMIT 1
  `);

  const row = rows.rows[0];
  if (!row) return null;

  const tier = parseContributorTier(row.enrolled_tier);
  if (!tier) return null;

  return {
    tier,
    enrolledAt: row.enrolled_at,
  };
}

type KiloUserSearchResult = {
  userId: string;
  email: string;
  name: string | null;
};

function nextPrefixUpperBound(prefix: string): string | null {
  const codePoints = Array.from(prefix);
  const lastCodePoint = codePoints.at(-1)?.codePointAt(0);
  if (lastCodePoint === undefined || lastCodePoint === 0x10ffff) return null;
  let nextCodePoint = lastCodePoint + 1;
  // UTF-8 text cannot contain surrogate code points, so skip that range.
  if (nextCodePoint >= 0xd800 && nextCodePoint <= 0xdfff) nextCodePoint = 0xe000;
  codePoints[codePoints.length - 1] = String.fromCodePoint(nextCodePoint);
  return codePoints.join('');
}

function escapeLikePrefix(prefix: string): string {
  return prefix.replace(/[\\%_]/g, '\\$&');
}

export async function searchKiloUsersByEmail(query: string): Promise<KiloUserSearchResult[]> {
  if (!query || query.length < 2) return [];

  const prefix = query.toLowerCase();
  const upperBound = nextPrefixUpperBound(prefix);
  const prefixMatch =
    upperBound === null
      ? sql`lower(google_user_email) COLLATE "C" >= ${prefix} AND lower(google_user_email) COLLATE "C" LIKE ${`${escapeLikePrefix(prefix)}%`}`
      : sql`lower(google_user_email) COLLATE "C" >= ${prefix} AND lower(google_user_email) COLLATE "C" < ${upperBound}`;
  const rows = await db.execute<{
    id: string;
    google_user_email: string;
    google_user_name: string | null;
  }>(sql`
    SELECT id, google_user_email, google_user_name
    FROM kilocode_users
    WHERE ${prefixMatch}
    ORDER BY lower(google_user_email) COLLATE "C" ASC, google_user_email ASC
    LIMIT 10
  `);

  return rows.rows.map(row => ({
    userId: row.id,
    email: row.google_user_email,
    name: row.google_user_name,
  }));
}

export async function manualEnrollContributor(input: {
  email: string;
  githubLogin: string | null;
  tier: ContributorChampionTier;
  kiloUserId: string | null;
}): Promise<EnrollResult> {
  const resolvedTier = input.tier;
  const creditAmountUsd = TIER_CREDIT_USD[resolvedTier];
  const creditAmountMicrodollars = toMicrodollars(creditAmountUsd);
  const normalizedEmail = input.email.trim().toLowerCase();

  // A linked Kilo account has to match the enrollment email; the account is resolved
  // before any write so a mismatched link is rejected up front.
  const linkedKiloUser = input.kiloUserId
    ? await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, input.kiloUserId),
      })
    : undefined;
  if (input.kiloUserId) {
    if (!linkedKiloUser) {
      throw new Error('Kilo account not found for manual enrollment');
    }
    if (linkedKiloUser.google_user_email.trim().toLowerCase() !== normalizedEmail) {
      throw new Error('Enrollment email does not match the linked Kilo account');
    }
  }
  const linkedKiloUserId = linkedKiloUser?.id ?? null;

  // Create or find contributor record
  const githubLogin =
    input.githubLogin ?? `manual-${input.email.replace('@', '-at-').replace(/\./g, '-')}`;
  const githubProfileUrl = input.githubLogin ? `https://github.com/${input.githubLogin}` : '#';

  const contributorId = await db.transaction(async tx => {
    // Serialize with sync and other manual enrollments so contributor rows cannot be
    // resolved, displaced, or inserted concurrently.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${REPO_FULL_NAME}, 0))`);

    // A sync pass can displace an unowned manual row by suffixing its login with
    // "#<id>". Match active and displaced unowned manual rows only when the stored
    // email and linked Kilo account agree with the enrollment; GitHub-owned rows
    // remain matchable by handle.
    const existingRows = await tx.execute<{ id: string }>(sql`
      SELECT c.id
      FROM contributor_champion_contributors c
      LEFT JOIN contributor_champion_memberships m ON m.contributor_id = c.id
      WHERE (
          lower(c.github_login) = lower(${githubLogin})
          AND (
            c.github_user_id IS NOT NULL
            OR (
              lower(btrim(c.manual_email)) = ${normalizedEmail}
              AND (
                m.linked_kilo_user_id IS NULL
                OR m.linked_kilo_user_id = ${linkedKiloUserId}
              )
            )
          )
        )
        OR (
          c.github_user_id IS NULL
          AND lower(c.github_login) = lower(${githubLogin}::text || '#' || c.id::text)
          AND lower(btrim(c.manual_email)) = ${normalizedEmail}
          AND (
            m.linked_kilo_user_id IS NULL
            OR m.linked_kilo_user_id = ${linkedKiloUserId}
          )
        )
      ORDER BY
        CASE
          WHEN c.github_user_id IS NULL AND lower(c.github_login) = lower(${githubLogin}) THEN 0
          WHEN c.github_user_id IS NULL THEN 1
          ELSE 2
        END,
        c.created_at ASC,
        c.id ASC
      LIMIT 1
    `);
    const existing = existingRows.rows[0];
    if (existing) {
      await tx
        .update(contributor_champion_contributors)
        .set({ manual_email: input.email, updated_at: sql`now()` })
        .where(eq(contributor_champion_contributors.id, existing.id));
      return existing.id;
    }

    const blockingRows = await tx.execute<{ id: string }>(sql`
      SELECT id
      FROM contributor_champion_contributors
      WHERE lower(github_login) = lower(${githubLogin})
        AND github_user_id IS NULL
      LIMIT 1
    `);
    if (blockingRows.rows[0]) {
      throw new Error(
        'Contributor handle is already enrolled with a different email or Kilo account'
      );
    }

    const contributorRows = await tx
      .insert(contributor_champion_contributors)
      .values({
        github_login: githubLogin,
        github_profile_url: githubProfileUrl,
        manual_email: input.email,
      })
      .returning({ id: contributor_champion_contributors.id });

    const insertedId = contributorRows[0]?.id;
    if (!insertedId) {
      throw new Error('Failed to create contributor record');
    }
    return insertedId;
  });

  const creditGranted = await enrollContributorMembershipWithCredit({
    contributorId,
    selectedTier: resolvedTier,
    enrolledTier: resolvedTier,
    creditAmountMicrodollars,
    linkedKiloUserId,
  });

  return {
    enrolledTier: resolvedTier,
    creditAmountUsd,
    creditGranted,
    creditedKiloUserId: linkedKiloUserId,
  };
}

export type {
  ContributorChampionTier,
  DrillInWindow,
  LeaderboardRow,
  ContributionDrillInRow,
  SyncSummary,
  ContributorChampionProfileBadge,
  CreditRefreshSummary,
  AutoUpgradeSummary,
  EnrollResult,
};
