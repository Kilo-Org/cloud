/* eslint-disable max-lines -- the collector suites for every source shape share one owned file */
/* eslint-disable require-await, @typescript-eslint/require-await -- the SecureStore mock and the unused query function settle without await because they resolve immediately */
import { CODE_REVIEW_PLATFORMS } from '@kilocode/app-shared/code-review';
import type * as CodeReviewModule from '@kilocode/app-shared/code-review';
import { SECURITY_FINDING_QUERY_NARROWING_KEYS } from '@kilocode/app-shared/security-agent';
import { QueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AGENT_SESSION_LIST_NARROWING_KEYS } from '@/lib/agent-session-input';
import type * as RecentPrsModule from '@/lib/pr-review/recent-prs';
import {
  clearRecentPrsCollectionCache,
  collectSystemSearchDocuments,
} from './system-search-collect';
import {
  findingSearchDocument,
  planSystemSearchUpdate,
  providerInboxSourceScope,
  providerPrSearchDocument,
  recentPrSearchDocument,
  recentsSourceScope,
  storedSessionSearchDocument,
} from './system-search-entries';

// The recents reader is the only storage read in the collector graph: the PR
// recents come from SecureStore, so it is mocked to a settable list. Every
// other document is built from the react-query cache below.
const recentPrs = vi.hoisted(() => ({
  getRecentPrsForIndex: vi.fn<() => Promise<RecentPrsModule.RecentPr[] | undefined>>(),
}));

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn(async () => undefined),
  deleteItemAsync: vi.fn(async () => undefined),
}));

// Extend the canonical vocabulary with a synthetic provider so a hard-coded
// provider list cannot pass the drift tests below.
vi.mock('@kilocode/app-shared/code-review', async importOriginal => {
  const actual = await importOriginal<typeof CodeReviewModule>();
  return {
    ...actual,
    CODE_REVIEW_PLATFORMS: [...actual.CODE_REVIEW_PLATFORMS, 'forgejo'],
    CODE_REVIEW_PLATFORM_CAPABILITIES: {
      ...actual.CODE_REVIEW_PLATFORM_CAPABILITIES,
      forgejo: { ...actual.CODE_REVIEW_PLATFORM_CAPABILITIES.github, label: 'Forgejo' },
    },
  };
});

vi.mock('@/lib/pr-review/recent-prs', async importOriginal => {
  const actual = await importOriginal<typeof RecentPrsModule>();
  return { ...actual, getRecentPrsForIndex: recentPrs.getRecentPrsForIndex };
});

const SESSION_LIST_KEY = [
  ['cliSessionsV2', 'list'],
  { type: 'infinite', input: { organizationId: null } },
];
const ACTIVE_SESSIONS_KEY = [
  ['activeSessions', 'list'],
  { type: 'query', input: { organizationId: 'org-1', includeCloudAgentSessions: true } },
];
const INBOX_KEY = [['githubPrReview', 'listInbox'], { type: 'infinite', input: {} }];
const PROVIDER_INBOX_KEY = [
  ['providerReview', 'listInbox'],
  { type: 'infinite', input: { platform: 'gitlab' } },
];
const FINDINGS_KEY = [
  ['securityAgent', 'listFindings'],
  { type: 'infinite', input: { limit: 50, offset: 0 } },
];
const ORG_FINDINGS_KEY = [
  ['organizations', 'securityAgent', 'listFindings'],
  { type: 'infinite', input: { organizationId: 'org-1', limit: 50, offset: 0 } },
];
const UNRELATED_KEY = [['user', 'getMe'], { type: 'query' }];
const ORGANIZATIONS_KEY = [['organizations', 'list'], { type: 'query' }];

// The stored recents list is read whole on every collect, so its per-provider
// scopes are observed alongside whatever the query cache enumerated.
const RECENTS_SOURCES = CODE_REVIEW_PLATFORMS.map(platform => recentsSourceScope(platform));

const sessionRow = {
  session_id: 'sess-1',
  title: 'Fix login bug',
  organization_id: 'org-1',
  git_url: 'https://github.com/acme/api',
  git_branch: 'feature/live',
};

const storedSessions = {
  pages: [
    {
      cliSessions: [
        sessionRow,
        // Untitled: the app paints the translated "Untitled session" here.
        { session_id: 'sess-untitled', title: '   ', organization_id: null, git_branch: null },
        // Malformed: no id. It is skipped on its own, not with its page.
        { title: 'no id' },
      ],
      nextCursor: 'page-2',
    },
    // A later page repeating a session must not produce a second document.
    { cliSessions: [{ ...sessionRow, title: 'Fix login bug (stale page)' }], nextCursor: null },
  ],
};

const activeSessions = {
  sessions: [
    {
      id: 'live-1',
      title: 'Watch the deploy',
      organizationId: 'org-1',
      gitBranch: 'release',
    },
    // Malformed live row: no id.
    { title: 'no id either' },
  ],
};

const inbox = {
  pages: [
    {
      items: [{ owner: 'octocat', repo: 'hello-world', number: 42, title: 'Hello PR' }],
      nextCursor: null,
    },
  ],
};

const providerInbox = {
  pages: [
    {
      items: [
        {
          ref: {
            platform: 'gitlab',
            projectPath: 'group/sub/repo',
            mrIid: 12,
            instanceHint: 'https://gitlab.example.com',
          },
          title: 'Nested MR',
          author: null,
          state: 'open',
          draft: false,
          updatedAt: '2026-07-01T00:00:00Z',
        },
        {
          ref: { platform: 'bitbucket', workspace: 'acme', repoSlug: 'web', prId: 7 },
          title: 'Bitbucket PR',
          author: null,
          state: 'open',
          draft: false,
          updatedAt: '2026-07-02T00:00:00Z',
        },
        // Malformed: no ref. The row alone is skipped, not its page.
        { title: 'no ref' },
        // A platform the app does not route is dropped like a malformed row.
        { ref: { platform: 'sourcehut', repo: 'r', number: 1 }, title: 'unknown platform' },
      ],
      nextCursor: null,
    },
  ],
};

const findings = {
  pages: [
    {
      findings: [
        {
          id: 'finding-1',
          title: 'SQL injection',
          severity: 'critical',
          repo_full_name: 'acme/api',
        },
        // Malformed finding row: no id.
        { title: 'no id at all' },
      ],
      totalCount: 1,
    },
  ],
};

const organizationFindings = {
  pages: [
    {
      findings: [{ id: 'finding-2', title: 'XSS', severity: 'high', repo_full_name: 'acme/web' }],
      totalCount: 1,
    },
  ],
};

function seed(client: QueryClient): void {
  client.setQueryData(SESSION_LIST_KEY, storedSessions);
  client.setQueryData(ACTIVE_SESSIONS_KEY, activeSessions);
  client.setQueryData(INBOX_KEY, inbox);
  client.setQueryData(FINDINGS_KEY, findings);
  client.setQueryData(ORG_FINDINGS_KEY, organizationFindings);
  client.setQueryData(UNRELATED_KEY, { id: 'user-1' });
}

function permissionDeniedError(
  code: 'FORBIDDEN' | 'UNAUTHORIZED',
  extra: Record<string, unknown> = {}
) {
  const error = new Error('permission denied') as Error & {
    name: string;
    data: Record<string, unknown>;
  };
  error.name = 'TRPCClientError';
  error.data = { code, ...extra };
  return error;
}

function setQueryError(
  client: QueryClient,
  queryKey: readonly unknown[],
  error: Error | null
): void {
  const query = client.getQueryCache().find({ queryKey, exact: true });
  if (query === undefined) {
    throw new Error('the seeded query must exist');
  }
  query.setState({ status: 'error', error });
}

function projection(document: {
  id: string;
  title: string;
  description: string;
  keywords: string[];
}) {
  return {
    id: document.id,
    title: document.title,
    description: document.description,
    keywords: document.keywords,
  };
}

describe('collectSystemSearchDocuments', () => {
  it('uses the query contracts as the source of narrowing filter keys', () => {
    expect(AGENT_SESSION_LIST_NARROWING_KEYS).toEqual(['createdOnPlatform', 'gitUrl']);
    expect(SECURITY_FINDING_QUERY_NARROWING_KEYS).toEqual([
      'status',
      'severity',
      'outcomeFilter',
      'repoFullName',
      'overdue',
    ]);
  });
  beforeEach(() => {
    recentPrs.getRecentPrsForIndex.mockReset();
    recentPrs.getRecentPrsForIndex.mockResolvedValue([]);
  });

  it('collects one document per cached entity, in cache order', async () => {
    const client = new QueryClient();
    seed(client);
    recentPrs.getRecentPrsForIndex.mockResolvedValue([
      // The same PR as the cached inbox row, with the title the authorized
      // load stored. The id is claimed once.
      {
        owner: 'octocat',
        repo: 'hello-world',
        number: 42,
        title: 'Hello PR',
        lastOpenedAt: 1,
      },
      // A recents-only PR the inbox never carried.
      { owner: 'acme', repo: 'api', number: 7, title: 'Recent PR', lastOpenedAt: 2 },
    ]);

    const { documents } = await collectSystemSearchDocuments(client);

    expect(documents.map(document => projection(document))).toEqual([
      {
        id: '/(app)/agent-chat/sess-1?organizationId=org-1',
        title: 'Fix login bug',
        description: 'feature/live',
        keywords: [],
      },
      {
        id: '/(app)/agent-chat/live-1?organizationId=org-1',
        title: 'Watch the deploy',
        description: 'release',
        keywords: [],
      },
      {
        id: '/(app)/pr-review/octocat/hello-world/42',
        title: 'Hello PR',
        description: 'octocat/hello-world#42',
        keywords: ['octocat/hello-world', '42'],
      },
      {
        id: '/(app)/security-agent/personal/findings/finding-1',
        title: 'SQL injection',
        description: 'acme/api · critical',
        keywords: ['acme/api', 'critical'],
      },
      {
        id: '/(app)/security-agent/org-1/findings/finding-2',
        title: 'XSS',
        description: 'acme/web · high',
        keywords: ['acme/web', 'high'],
      },
      {
        id: '/(app)/pr-review/acme/api/7',
        title: 'Recent PR',
        description: 'acme/api#7',
        keywords: ['acme/api', '7'],
      },
    ]);
  });

  it('collects no documents from an empty cache', async () => {
    await expect(collectSystemSearchDocuments(new QueryClient())).resolves.toEqual({
      documents: [],
      sessions: null,
      observedSources: new Set(RECENTS_SOURCES),
      accessibleOrganizations: null,
    });
  });

  it('reads the openable organizations from a settled membership list', async () => {
    const client = new QueryClient();
    client.setQueryData(ORGANIZATIONS_KEY, [
      { organizationId: 'org-1', inheritedChildren: [{ organizationId: 'org-1-child' }] },
      // A populated entry with no inherited children, as the server renders a
      // member who owns nothing.
      { organizationId: 'org-2', inheritedChildren: [] },
    ]);

    const { accessibleOrganizations } = await collectSystemSearchDocuments(client);

    // The organizations nested under one the account owns are openable too.
    expect(accessibleOrganizations).toEqual(new Set(['org-1', 'org-1-child', 'org-2']));
  });

  it('names no organization while the membership list has not settled', async () => {
    const client = new QueryClient();
    client.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-1' }]);
    // A list that refetched and failed keeps its last payload while it reports
    // the error: that payload is not an answer this run may act on.
    client
      .getQueryCache()
      .find({ queryKey: ORGANIZATIONS_KEY, exact: true })
      ?.setState({ status: 'error', error: new Error('organizations.list failed') });

    const { accessibleOrganizations } = await collectSystemSearchDocuments(client);

    expect(accessibleOrganizations).toBeNull();
  });

  it('names no organization for a membership payload it cannot read', async () => {
    const client = new QueryClient();
    client.setQueryData(ORGANIZATIONS_KEY, { organizations: [] });

    const { accessibleOrganizations } = await collectSystemSearchDocuments(client);

    expect(accessibleOrganizations).toBeNull();
  });

  it('observes the recents scopes only when the stored list was read', async () => {
    // An unreadable store is `undefined`, not an empty list: the collector
    // must not read it as evidence that the recents are gone.
    recentPrs.getRecentPrsForIndex.mockResolvedValue(undefined);

    const { observedSources } = await collectSystemSearchDocuments(new QueryClient());

    // A read that failed is not evidence the recents are empty, so no recents
    // scope is claimed and nothing is removed on its strength.
    expect(observedSources).toEqual(new Set());
  });

  it('lets a GitLab recents entry leave the index once the list drops it', async () => {
    const client = new QueryClient();
    // The stored list is empty now: the user removed the entry, or newer opens
    // evicted it. No inbox query can speak for a GitLab recents entry, so the
    // recents scope read above is the only evidence that may remove it.
    recentPrs.getRecentPrsForIndex.mockResolvedValue([]);
    const { documents, observedSources } = await collectSystemSearchDocuments(client);

    const indexed = recentPrSearchDocument({
      owner: 'group/sub',
      repo: 'repo',
      number: 12,
      title: 'Nested MR',
      platform: 'gitlab',
    });
    const plan = planSystemSearchUpdate({ indexed: [indexed], documents, observedSources });

    expect(plan.remove).toEqual([indexed.id]);
  });

  it('skips a malformed payload without throwing', async () => {
    const client = new QueryClient();
    client.setQueryData(SESSION_LIST_KEY, 'not a page list');
    client.setQueryData(INBOX_KEY, { items: [] });
    client.setQueryData(PROVIDER_INBOX_KEY, { items: [] });
    client.setQueryData(ORG_FINDINGS_KEY, { pages: [{ findings: [], totalCount: 0 }] });

    const { documents, observedSources } = await collectSystemSearchDocuments(client);

    expect(documents).toEqual([]);
    // Only a payload that decodes as the family's list speaks for that family:
    // the empty-but-valid findings page is authoritative, while a payload of
    // the wrong shape is not evidence the family's entries are gone. The
    // recents scopes are observed either way, because that list was read.
    expect(observedSources).toEqual(new Set(['findings:org-1', ...RECENTS_SOURCES]));
  });

  it('does not claim a family from a bounded capacity probe', async () => {
    const client = new QueryClient();
    // The findings screen also mounts `useSecurityAnalysisCapacity`, which
    // fetches `listFindings` with `{ status: 'open', limit: 1 }` under the same
    // query path to read the concurrency counters. It is a successful
    // `listFindings` entry, but its finite payload enumerates no findings, so
    // it must not speak for the findings family.
    client.setQueryData(
      [
        ['securityAgent', 'listFindings'],
        { type: 'query', input: { status: 'open', limit: 1, offset: 0 } },
      ],
      {
        findings: [
          { id: 'finding-1', title: 'SQL injection', severity: 'critical', repo_full_name: 'a/b' },
        ],
        totalCount: 3,
        runningCount: 1,
        concurrencyLimit: 3,
      }
    );

    const { documents, observedSources } = await collectSystemSearchDocuments(client);

    expect(documents).toEqual([]);
    expect(observedSources.has('findings:personal')).toBe(false);
  });

  it('does not claim the findings scope from a filtered list', async () => {
    const client = new QueryClient();
    // The findings screen's default view sends `status: 'open'`, and the
    // screen builds the key as `[...queryKey(), filters]`, so the filters ride
    // in the third segment. The query decodes as the list shape but enumerates
    // only the open findings: indexing its rows is right, speaking for the
    // whole personal scope would drop the fixed or dismissed entries it omits.
    client.setQueryData(
      [
        ['securityAgent', 'listFindings'],
        { type: 'query' },
        { status: 'open', sortBy: 'severity_desc', limit: 50, offset: 0 },
      ],
      findings
    );

    const { documents, observedSources } = await collectSystemSearchDocuments(client);

    expect(documents.map(document => document.id)).toEqual([
      '/(app)/security-agent/personal/findings/finding-1',
    ]);
    expect(observedSources.has('findings:personal')).toBe(false);
  });

  it('claims the findings scope only from the unfiltered list', async () => {
    const client = new QueryClient();
    client.setQueryData(
      [
        ['securityAgent', 'listFindings'],
        { type: 'query' },
        { sortBy: 'severity_desc', limit: 50, offset: 0 },
      ],
      findings
    );

    const { observedSources } = await collectSystemSearchDocuments(client);

    expect(observedSources.has('findings:personal')).toBe(true);
  });

  it('evicts findings when a filtered findings query is denied', async () => {
    const client = new QueryClient();
    const key = [
      ['securityAgent', 'listFindings'],
      { type: 'query' },
      { status: 'open', limit: 1, offset: 0 },
    ];
    client.setQueryData(key, findings);
    setQueryError(client, key, permissionDeniedError('FORBIDDEN'));

    const { documents, observedSources } = await collectSystemSearchDocuments(client);
    const indexed = findingSearchDocument(
      {
        id: 'finding-1',
        title: 'SQL injection',
        severity: 'critical',
        repo_full_name: 'acme/api',
      },
      'personal'
    );
    const plan = planSystemSearchUpdate({
      indexed: [indexed],
      documents,
      observedSources,
    });

    expect(documents).toEqual([]);
    expect(observedSources.has('findings:personal')).toBe(true);
    expect(plan.remove).toEqual([indexed.id]);
  });

  it('evicts an organization findings scope on a procedure-level UNAUTHORIZED', async () => {
    const client = new QueryClient();
    const key = [
      ['organizations', 'securityAgent', 'listFindings'],
      { type: 'infinite', input: { organizationId: 'org-1', limit: 50, offset: 0 } },
    ];
    client.setQueryData(key, organizationFindings);
    setQueryError(client, key, permissionDeniedError('UNAUTHORIZED'));

    const { documents, observedSources } = await collectSystemSearchDocuments(client);
    const indexed = findingSearchDocument(
      { id: 'finding-2', title: 'XSS', severity: 'high', repo_full_name: 'acme/web' },
      'org-1'
    );
    const plan = planSystemSearchUpdate({
      indexed: [indexed],
      documents,
      observedSources,
    });

    expect(documents).toEqual([]);
    expect(observedSources.has('findings:org-1')).toBe(true);
    expect(plan.remove).toEqual([indexed.id]);
  });

  it('excludes a stale successful findings sibling beside its denied scope', async () => {
    const client = new QueryClient();
    const successKey = [['securityAgent', 'listFindings'], { type: 'query' }, {}];
    client.setQueryData(successKey, findings);
    const deniedKey = [
      ['securityAgent', 'listFindings'],
      { type: 'query' },
      { status: 'open', limit: 1 },
    ];
    client.setQueryData(deniedKey, findings);
    setQueryError(client, deniedKey, permissionDeniedError('FORBIDDEN'));

    const { documents, observedSources } = await collectSystemSearchDocuments(client);

    expect(documents).toEqual([]);
    expect(observedSources.has('findings:personal')).toBe(true);
  });

  it('keeps indexed findings on non-permission errors and auth-required UNAUTHORIZED', async () => {
    const client = new QueryClient();
    const networkKey = [['securityAgent', 'listFindings'], { type: 'query' }, {}];
    const networkQuery = client.getQueryCache().build(client, {
      queryKey: networkKey,
      queryFn: async () => undefined,
    });
    networkQuery.setState({ status: 'error', error: new Error('network down') });
    const orgKey = [
      ['organizations', 'securityAgent', 'listFindings'],
      { type: 'infinite', input: { organizationId: 'org-1', limit: 50, offset: 0 } },
    ];
    const orgQuery = client.getQueryCache().build(client, {
      queryKey: orgKey,
      queryFn: async () => undefined,
    });
    orgQuery.setState({
      status: 'error',
      error: permissionDeniedError('UNAUTHORIZED', { authRequired: true }),
    });

    const { documents, observedSources } = await collectSystemSearchDocuments(client);
    const personal = findingSearchDocument({ id: 'finding-1', title: 'SQL injection' }, 'personal');
    const organization = findingSearchDocument({ id: 'finding-2', title: 'XSS' }, 'org-1');
    const plan = planSystemSearchUpdate({
      indexed: [personal, organization],
      documents,
      observedSources,
    });

    expect(observedSources.has('findings:personal')).toBe(false);
    expect(observedSources.has('findings:org-1')).toBe(false);
    expect(plan.remove).toEqual([]);
  });

  it('keeps other findings scopes and sessions when one organization is denied', async () => {
    const client = new QueryClient();
    const deniedKey = [
      ['organizations', 'securityAgent', 'listFindings'],
      { type: 'infinite', input: { organizationId: 'org-1', limit: 50, offset: 0 } },
    ];
    client.setQueryData(deniedKey, organizationFindings);
    setQueryError(client, deniedKey, permissionDeniedError('FORBIDDEN'));
    const otherOrgKey = [
      ['organizations', 'securityAgent', 'listFindings'],
      { type: 'infinite', input: { organizationId: 'org-2', limit: 50, offset: 0 } },
      { status: 'open' },
    ];
    client.setQueryData(otherOrgKey, {
      pages: [
        {
          findings: [
            { id: 'finding-3', title: 'Path traversal', severity: 'medium', repo_full_name: 'a/b' },
          ],
          totalCount: 1,
        },
      ],
    });
    client.setQueryData(
      [['securityAgent', 'listFindings'], { type: 'query' }, { status: 'open' }],
      findings
    );
    client.setQueryData(SESSION_LIST_KEY, storedSessions);

    const { documents, observedSources } = await collectSystemSearchDocuments(client);

    expect(observedSources.has('findings:org-1')).toBe(true);
    expect(observedSources.has('findings:org-2')).toBe(false);
    expect(observedSources.has('findings:personal')).toBe(false);
    expect(documents.some(document => document.id.includes('/org-2/'))).toBe(true);
    expect(documents.some(document => document.id.includes('/personal/'))).toBe(true);
    expect(documents.some(document => document.id.includes('sess-1'))).toBe(true);
  });

  it('evicts nothing when a denied organization key carries no readable organizationId', async () => {
    const client = new QueryClient();
    const key = [['organizations', 'securityAgent', 'listFindings'], { type: 'query' }];
    client.setQueryData(key, organizationFindings);
    setQueryError(client, key, permissionDeniedError('FORBIDDEN'));

    const { documents, observedSources } = await collectSystemSearchDocuments(client);
    const indexed = findingSearchDocument({ id: 'finding-2', title: 'XSS' }, 'org-1');
    const plan = planSystemSearchUpdate({
      indexed: [indexed],
      documents,
      observedSources,
    });

    expect(observedSources.has('findings:org-1')).toBe(false);
    expect(plan.remove).toEqual([]);
  });

  it('does not claim the sessions scope from a narrowed list', async () => {
    const client = new QueryClient();
    // `createdOnPlatform` narrows the stored list to one platform's sessions,
    // so its success is not evidence that the other sessions are gone.
    client.setQueryData(
      [
        ['cliSessionsV2', 'list'],
        {
          type: 'infinite',
          input: {
            organizationId: null,
            limit: 30,
            orderBy: 'updated_at',
            createdOnPlatform: 'cli',
          },
        },
      ],
      storedSessions
    );

    const { documents, observedSources } = await collectSystemSearchDocuments(client);

    expect(documents.map(document => document.id)).toEqual([
      '/(app)/agent-chat/sess-1?organizationId=org-1',
    ]);
    expect(observedSources.has('sessions:personal')).toBe(false);
  });

  it('does not claim a scope whose page window was trimmed by maxPages', async () => {
    const client = new QueryClient();
    const queryFn = vi.fn(async () => storedSessions);
    // The retained window is full (two pages against `maxPages: 2`), so the
    // oldest pages may already have been evicted: the query enumerates only
    // the pages it still holds.
    client.getQueryCache().build(client, { queryKey: SESSION_LIST_KEY, queryFn, maxPages: 2 });
    client.setQueryData(SESSION_LIST_KEY, storedSessions);

    const { observedSources } = await collectSystemSearchDocuments(client);

    expect(observedSources.has('sessions:personal')).toBe(false);
  });

  it('claims a source scope while its page window is below maxPages', async () => {
    const client = new QueryClient();
    const queryFn = vi.fn(async () => storedSessions);
    client.getQueryCache().build(client, { queryKey: SESSION_LIST_KEY, queryFn, maxPages: 20 });
    client.setQueryData(SESSION_LIST_KEY, storedSessions);

    const { observedSources } = await collectSystemSearchDocuments(client);

    expect(observedSources.has('sessions:personal')).toBe(true);
  });

  it('claims a pull-request provider only from its own inbox', async () => {
    const client = new QueryClient();
    client.setQueryData(INBOX_KEY, inbox);
    client.setQueryData(PROVIDER_INBOX_KEY, providerInbox);

    const { observedSources } = await collectSystemSearchDocuments(client);

    // The GitHub inbox is account-wide, so its source is the provider; the
    // GitLab inbox ran under the personal scope, so its source names that
    // scope as well.
    expect(observedSources.has('pullRequests:github')).toBe(true);
    expect(observedSources.has('pullRequests:gitlab:personal')).toBe(true);
    expect(observedSources.has('pullRequests:bitbucket:personal')).toBe(false);
  });

  it('derives accepted provider inbox platforms from the canonical vocabulary', async () => {
    const results = await Promise.all(
      CODE_REVIEW_PLATFORMS.map(async platform => {
        const client = new QueryClient();
        client.setQueryData(
          [['providerReview', 'listInbox'], { type: 'infinite', input: { platform } }],
          { pages: [{ items: [], nextCursor: null }] }
        );

        const { observedSources } = await collectSystemSearchDocuments(client);

        return { platform, observedSources };
      })
    );

    for (const { platform, observedSources } of results) {
      expect(observedSources.has(`pullRequests:${platform}:personal`)).toBe(platform !== 'github');
    }

    const client = new QueryClient();
    client.setQueryData(
      [['providerReview', 'listInbox'], { type: 'infinite', input: { platform: 'gitea' } }],
      { pages: [{ items: [], nextCursor: null }] }
    );
    const { observedSources } = await collectSystemSearchDocuments(client);
    expect(observedSources.has('pullRequests:gitea:personal')).toBe(false);
  });

  it('does not claim a provider whose inbox input is not its default', async () => {
    const client = new QueryClient();
    // An input beyond the provider discriminator (and the optional
    // organization) is a filter, so the query enumerates a subset.
    client.setQueryData(
      [
        ['providerReview', 'listInbox'],
        { type: 'infinite', input: { platform: 'gitlab', state: 'open' } },
      ],
      providerInbox
    );

    const { observedSources } = await collectSystemSearchDocuments(client);

    expect(observedSources.has('pullRequests:gitlab:personal')).toBe(false);
  });

  it('keeps a provider source unobserved while a next page is still advertised', async () => {
    const client = new QueryClient();
    // A one-page window whose page advertises a next cursor holds only the
    // first page of the source. Its success is not evidence that the rows on
    // later pages are gone, so a refresh must not authorise removing them.
    client.setQueryData(SESSION_LIST_KEY, {
      pages: [{ cliSessions: [sessionRow], nextCursor: 'page-2' }],
    });
    client.setQueryData(INBOX_KEY, {
      pages: [
        {
          items: [{ owner: 'octocat', repo: 'hello-world', number: 42, title: 'Hello PR' }],
          nextCursor: 'page-2',
        },
      ],
    });
    client.setQueryData(PROVIDER_INBOX_KEY, {
      pages: [
        {
          items: [
            {
              ref: { platform: 'gitlab', projectPath: 'group/repo', mrIid: 3 },
              title: 'First page MR',
            },
          ],
          nextCursor: 'page-2',
        },
      ],
    });
    client.setQueryData(FINDINGS_KEY, {
      pages: [
        {
          findings: [{ id: 'finding-1', title: 'SQL injection', severity: 'critical' }],
          totalCount: 5,
        },
      ],
    });

    const { documents, observedSources } = await collectSystemSearchDocuments(client);

    // No query source is claimed; the recents scopes are, because that list was
    // read whole rather than left half-paginated.
    expect(observedSources).toEqual(new Set(RECENTS_SOURCES));

    // The index still holds a session indexed from a later page. The one-page
    // window is a prefix, so its success must not remove that entry.
    const laterPage = storedSessionSearchDocument({
      session_id: 'sess-later-page',
      title: 'Later page session',
      organization_id: null,
      git_branch: null,
    });
    expect(laterPage).not.toBeNull();
    if (laterPage !== null) {
      const plan = planSystemSearchUpdate({
        indexed: [laterPage],
        documents,
        observedSources,
      });
      expect(plan.remove).toEqual([]);
    }
  });

  it('claims a provider source once the cached pages reach the end', async () => {
    const client = new QueryClient();
    // The same rows with the terminal marker: the window now proves the source
    // was enumerated to its end, so a removal is authorised.
    client.setQueryData(SESSION_LIST_KEY, {
      pages: [{ cliSessions: [sessionRow], nextCursor: null }],
    });
    client.setQueryData(FINDINGS_KEY, {
      pages: [
        {
          findings: [{ id: 'finding-1', title: 'SQL injection', severity: 'critical' }],
          totalCount: 1,
        },
      ],
    });

    const { observedSources } = await collectSystemSearchDocuments(client);

    expect(observedSources.has('sessions:personal')).toBe(true);
    expect(observedSources.has('findings:personal')).toBe(true);
  });

  it('keeps another organization’s pull requests when one organization’s inbox is authoritative', async () => {
    const client = new QueryClient();
    // The active organization's GitLab inbox enumerated to its end.
    const organizationA = { platform: 'gitlab' as const, projectPath: 'acme/api', mrIid: 7 };
    client.setQueryData(
      [
        ['providerReview', 'listInbox'],
        { type: 'infinite', input: { platform: 'gitlab', organizationId: 'org-a' } },
      ],
      { pages: [{ items: [{ ref: organizationA, title: 'A MR' }], nextCursor: null }] }
    );

    const { documents, observedSources } = await collectSystemSearchDocuments(client);

    // The index still holds an MR enumerated under a different organization.
    const organizationB = { platform: 'gitlab' as const, projectPath: 'beta/tools', mrIid: 9 };
    const otherOrganization = providerPrSearchDocument(
      organizationB,
      'B MR',
      providerInboxSourceScope('gitlab', 'org-b')
    );
    // And one of org A's own that the inbox no longer carries.
    const sameOrganization = providerPrSearchDocument(
      { platform: 'gitlab' as const, projectPath: 'acme/api', mrIid: 8 },
      'A MR (removed from the inbox)',
      providerInboxSourceScope('gitlab', 'org-a')
    );

    const plan = planSystemSearchUpdate({
      indexed: [otherOrganization, sameOrganization],
      documents,
      observedSources,
    });

    // Org A's own stale row leaves; org B's row is not this scope's to remove.
    expect(plan.remove).toEqual([sameOrganization.id]);
  });

  it('does not claim a family whose source query never produced data', async () => {
    const client = new QueryClient();
    const queryFn = vi.fn(async () => ({ pages: [{ findings: [] }] }));
    // A query that is present but never resolved carries no evidence: its data
    // is undefined, so the findings family stays unobserved and stale findings
    // are kept rather than dropped.
    client.getQueryCache().build(client, { queryKey: FINDINGS_KEY, queryFn });

    const { observedSources } = await collectSystemSearchDocuments(client);

    expect(observedSources.has('findings:personal')).toBe(false);
  });

  it('indexes the GitLab and Bitbucket rows the provider inbox cache holds', async () => {
    const client = new QueryClient();
    client.setQueryData(PROVIDER_INBOX_KEY, providerInbox);
    // The same GitLab MR also sits in the stored recents: the collector
    // dedupes by id, so the index carries one entry per PR, not two.
    recentPrs.getRecentPrsForIndex.mockResolvedValue([
      {
        owner: 'group/sub',
        repo: 'repo',
        number: 12,
        title: 'Nested MR',
        platform: 'gitlab',
        instanceHint: 'https://gitlab.example.com',
        lastOpenedAt: 1,
      },
    ]);

    const { documents } = await collectSystemSearchDocuments(client);

    expect(documents.map(document => projection(document))).toEqual([
      {
        id: '/(app)/pr-review/gitlab/group/sub/repo/12?instance=https%3A%2F%2Fgitlab.example.com',
        title: 'Nested MR',
        description: 'group/sub/repo!12',
        keywords: ['group/sub/repo', '12'],
      },
      {
        id: '/(app)/pr-review/bitbucket/acme/web/7',
        title: 'Bitbucket PR',
        description: 'acme/web#7',
        keywords: ['acme/web', '7'],
      },
    ]);
  });

  it('reads the cache without invoking any query function', async () => {
    const queryFn = vi.fn(async () => ({ pages: [] }));
    const client = new QueryClient();
    client.getQueryCache().build(client, { queryKey: SESSION_LIST_KEY, queryFn });
    client.setQueryData(SESSION_LIST_KEY, storedSessions);

    const { documents } = await collectSystemSearchDocuments(client);

    expect(documents.map(document => document.id)).toEqual([
      '/(app)/agent-chat/sess-1?organizationId=org-1',
    ]);
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('leaves queries outside the indexed families undecoded', async () => {
    const client = new QueryClient();
    const unrelatedData = new Proxy(
      { id: 'user-1' },
      {
        get(_target, property) {
          throw new Error(`unrelated query decoded (${String(property)})`);
        },
      }
    );
    client.setQueryData(UNRELATED_KEY, unrelatedData);

    const { documents } = await collectSystemSearchDocuments(client);

    expect(documents).toEqual([]);
  });

  it('reuses the parsed PR recents across repeated collections for one client', async () => {
    const client = new QueryClient();
    recentPrs.getRecentPrsForIndex.mockResolvedValue([
      {
        owner: 'octocat',
        repo: 'hello-world',
        number: 9,
        title: 'Cached PR',
        lastOpenedAt: 1,
      },
    ]);

    const first = await collectSystemSearchDocuments(client);
    const second = await collectSystemSearchDocuments(client);

    expect(recentPrs.getRecentPrsForIndex).toHaveBeenCalledTimes(1);
    expect(second.documents.map(document => document.id)).toEqual(
      first.documents.map(document => document.id)
    );
    expect(second.observedSources).toEqual(first.observedSources);
  });

  it('re-reads the PR recents after an explicit cache invalidation', async () => {
    const client = new QueryClient();

    await collectSystemSearchDocuments(client);
    clearRecentPrsCollectionCache();
    await collectSystemSearchDocuments(client);

    expect(recentPrs.getRecentPrsForIndex).toHaveBeenCalledTimes(2);
  });

  it('does not cache a recents read that finishes after an invalidation', async () => {
    const client = new QueryClient();
    let resolveRead: (value: RecentPrsModule.RecentPr[]) => void = () => undefined;
    recentPrs.getRecentPrsForIndex.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveRead = resolve;
        })
    );

    const pending = collectSystemSearchDocuments(client);
    await Promise.resolve();
    clearRecentPrsCollectionCache();
    resolveRead([
      { owner: 'octocat', repo: 'hello-world', number: 9, title: 'Stale PR', lastOpenedAt: 1 },
    ]);
    await pending;

    recentPrs.getRecentPrsForIndex.mockResolvedValue([]);
    await collectSystemSearchDocuments(client);

    expect(recentPrs.getRecentPrsForIndex).toHaveBeenCalledTimes(2);
  });

  it('reuses a query’s documents while its payload identity is unchanged', async () => {
    const client = new QueryClient();
    seed(client);

    const first = await collectSystemSearchDocuments(client);
    const second = await collectSystemSearchDocuments(client);

    // The very same document objects come back: the second collect reused the
    // memo entry instead of re-decoding the payload and re-fingerprinting
    // every document.
    expect(second.documents[0]).toBe(first.documents[0]);
    expect(second.documents).toEqual(first.documents);
  });

  it('rebuilds a query’s documents when the cached payload changes', async () => {
    const client = new QueryClient();
    seed(client);

    const first = await collectSystemSearchDocuments(client);
    client.setQueryData(SESSION_LIST_KEY, {
      pages: [
        { cliSessions: [{ ...sessionRow, title: 'Fix login bug (renamed)' }], nextCursor: null },
      ],
    });
    const second = await collectSystemSearchDocuments(client);

    const renamed = second.documents.find(
      document => document.id === '/(app)/agent-chat/sess-1?organizationId=org-1'
    );
    // The changed payload invalidated the memo entry, so the document carries
    // the new title and is a fresh object rather than the reused one.
    expect(renamed?.title).toBe('Fix login bug (renamed)');
    expect(renamed).not.toBe(
      first.documents.find(
        document => document.id === '/(app)/agent-chat/sess-1?organizationId=org-1'
      )
    );
  });

  it('keeps one client’s memoized documents out of another client', async () => {
    const firstClient = new QueryClient();
    const secondClient = new QueryClient();
    // Both clients hold the same query keys and the same payload objects, so a
    // memo keyed by query hash alone would hand the first client's documents to
    // the second.
    seed(firstClient);
    seed(secondClient);

    const first = await collectSystemSearchDocuments(firstClient);
    const second = await collectSystemSearchDocuments(secondClient);

    expect(second.documents[0]).not.toBe(first.documents[0]);
    expect(second.documents).toEqual(first.documents);
  });

  it('reuses retained stored-session pages when pagination appends a page', async () => {
    const client = new QueryClient();
    let retainedReads = 0;
    const retainedPage = {
      get cliSessions() {
        retainedReads += 1;
        return [
          {
            session_id: 'sess-retained',
            title: 'Retained session',
            organization_id: null,
            git_branch: null,
          },
        ];
      },
      nextCursor: 'page-2',
    };
    client.setQueryData(SESSION_LIST_KEY, { pages: [retainedPage] });

    const first = await collectSystemSearchDocuments(client);
    const readsAfterFirst = retainedReads;
    expect(readsAfterFirst).toBeGreaterThan(0);
    const retainedDocument = first.documents.find(document =>
      document.id.includes('sess-retained')
    );
    expect(retainedDocument).toBeDefined();

    // An infinite query append changes the outer `{ pages }` object while
    // retaining page one by identity. Page one must not be validated or decoded
    // again, and its built document keeps its object identity.
    client.setQueryData(SESSION_LIST_KEY, {
      pages: [
        retainedPage,
        {
          cliSessions: [
            {
              session_id: 'sess-appended',
              title: 'Appended session',
              organization_id: null,
              git_branch: null,
            },
          ],
          nextCursor: null,
        },
      ],
    });
    const second = await collectSystemSearchDocuments(client);

    expect(retainedReads).toBe(readsAfterFirst);
    expect(second.documents.find(document => document.id.includes('sess-retained'))).toBe(
      retainedDocument
    );
    expect(second.documents.some(document => document.id.includes('sess-appended'))).toBe(true);
    expect(second.sessions).toEqual([
      { id: 'sess-retained', title: 'Retained session' },
      { id: 'sess-appended', title: 'Appended session' },
    ]);
  });

  it('fails the whole query on a malformed page while skipping malformed rows alone', async () => {
    const client = new QueryClient();
    const validPage = {
      cliSessions: [
        {
          session_id: 'sess-valid',
          title: 'Valid session',
          organization_id: null,
          git_branch: null,
        },
        // Malformed row: dropped on its own, not with its page.
        { title: 'missing id' },
      ],
      nextCursor: 'page-2',
    };
    client.setQueryData(SESSION_LIST_KEY, { pages: [validPage] });

    const first = await collectSystemSearchDocuments(client);
    expect(first.documents).toHaveLength(1);
    expect(first.documents[0]?.title).toBe('Valid session');

    // A malformed page after a valid one invalidates the whole query, even
    // though the valid page was already decoded and cached.
    client.setQueryData(SESSION_LIST_KEY, {
      pages: [validPage, { cliSessions: 'not an array' }],
    });
    const second = await collectSystemSearchDocuments(client);

    expect(second.documents).toEqual([]);
    expect(second.sessions).toBeNull();
    expect(second.observedSources.has('sessions:personal')).toBe(false);
  });

  it('does not cache a query memo whose first decode throws', async () => {
    const client = new QueryClient();
    let decodeThrows = true;
    const page = {
      get cliSessions() {
        if (decodeThrows) {
          throw new Error('decode failed');
        }
        return [
          {
            session_id: 'sess-recovered',
            title: 'Recovered session',
            organization_id: null,
            git_branch: null,
          },
        ];
      },
      nextCursor: null,
    };
    client.setQueryData(SESSION_LIST_KEY, { pages: [page] });

    await expect(collectSystemSearchDocuments(client)).rejects.toThrow('decode failed');

    // The failed decode must not leave a memo that later collections reuse as
    // an empty answer; retrying the same payload decodes it again.
    decodeThrows = false;
    const recovered = await collectSystemSearchDocuments(client);
    expect(recovered.documents.some(document => document.id.includes('sess-recovered'))).toBe(true);
  });

  it('does not re-read retained findings pages when another page is appended', async () => {
    const client = new QueryClient();
    let retainedReads = 0;
    const retainedPage = {
      get findings() {
        retainedReads += 1;
        return [
          {
            id: 'finding-retained',
            title: 'Retained finding',
            severity: 'high',
            repo_full_name: 'acme/api',
          },
        ];
      },
      get totalCount() {
        retainedReads += 1;
        return 2;
      },
    };
    client.setQueryData(FINDINGS_KEY, { pages: [retainedPage] });

    const first = await collectSystemSearchDocuments(client);
    const readsAfterFirst = retainedReads;
    expect(readsAfterFirst).toBeGreaterThan(0);
    expect(first.observedSources.has('findings:personal')).toBe(false);
    const retainedDocument = first.documents.find(document =>
      document.id.includes('finding-retained')
    );
    expect(retainedDocument).toBeDefined();

    client.setQueryData(FINDINGS_KEY, {
      pages: [
        retainedPage,
        {
          findings: [
            {
              id: 'finding-appended',
              title: 'Appended finding',
              severity: 'low',
              repo_full_name: 'acme/api',
            },
          ],
          totalCount: 2,
        },
      ],
    });
    const second = await collectSystemSearchDocuments(client);

    expect(retainedReads).toBe(readsAfterFirst);
    expect(second.documents.find(document => document.id.includes('finding-retained'))).toBe(
      retainedDocument
    );
    expect(second.documents.some(document => document.id.includes('finding-appended'))).toBe(true);
    // The cached per-page counts prove completeness without re-parsing page one.
    expect(second.observedSources.has('findings:personal')).toBe(true);
  });

  it('does not re-read retained GitHub inbox pages when another page is appended', async () => {
    const client = new QueryClient();
    let retainedReads = 0;
    const retainedPage = {
      get items() {
        retainedReads += 1;
        return [{ owner: 'octocat', repo: 'hello-world', number: 42, title: 'Retained PR' }];
      },
      get nextCursor() {
        retainedReads += 1;
        return 'page-2';
      },
    };
    client.setQueryData(INBOX_KEY, { pages: [retainedPage] });

    const first = await collectSystemSearchDocuments(client);
    const readsAfterFirst = retainedReads;
    expect(readsAfterFirst).toBeGreaterThan(0);
    const retainedDocument = first.documents.find(
      document => document.id === '/(app)/pr-review/octocat/hello-world/42'
    );
    expect(retainedDocument).toBeDefined();

    client.setQueryData(INBOX_KEY, {
      pages: [
        retainedPage,
        {
          items: [{ owner: 'acme', repo: 'api', number: 7, title: 'Appended PR' }],
          nextCursor: null,
        },
      ],
    });
    const second = await collectSystemSearchDocuments(client);

    expect(retainedReads).toBe(readsAfterFirst);
    expect(
      second.documents.find(document => document.id === '/(app)/pr-review/octocat/hello-world/42')
    ).toBe(retainedDocument);
    expect(
      second.documents.some(
        document =>
          document.id === '/(app)/pr-review/acme/api/7' && document.title === 'Appended PR'
      )
    ).toBe(true);
  });

  it('does not re-read retained provider inbox pages when another page is appended', async () => {
    const client = new QueryClient();
    let retainedReads = 0;
    const retainedPage = {
      get items() {
        retainedReads += 1;
        return [
          {
            ref: {
              platform: 'gitlab',
              projectPath: 'group/sub/repo',
              mrIid: 12,
              instanceHint: 'https://gitlab.example.com',
            },
            title: 'Retained MR',
            author: null,
            state: 'open',
            draft: false,
            updatedAt: '2026-07-01T00:00:00Z',
          },
        ];
      },
      get nextCursor() {
        retainedReads += 1;
        return 'page-2';
      },
    };
    client.setQueryData(PROVIDER_INBOX_KEY, { pages: [retainedPage] });

    const first = await collectSystemSearchDocuments(client);
    const readsAfterFirst = retainedReads;
    expect(readsAfterFirst).toBeGreaterThan(0);
    const retainedDocument = first.documents.find(document => document.title === 'Retained MR');
    expect(retainedDocument).toBeDefined();

    client.setQueryData(PROVIDER_INBOX_KEY, {
      pages: [
        retainedPage,
        {
          items: [
            {
              ref: { platform: 'bitbucket', workspace: 'acme', repoSlug: 'web', prId: 7 },
              title: 'Appended PR',
              author: null,
              state: 'open',
              draft: false,
              updatedAt: '2026-07-02T00:00:00Z',
            },
          ],
          nextCursor: null,
        },
      ],
    });
    const second = await collectSystemSearchDocuments(client);

    expect(retainedReads).toBe(readsAfterFirst);
    expect(second.documents.find(document => document.title === 'Retained MR')).toBe(
      retainedDocument
    );
    expect(second.documents.some(document => document.title === 'Appended PR')).toBe(true);
  });

  it('drops per-page caches when a query leaves the cache', async () => {
    const client = new QueryClient();
    const page = {
      cliSessions: [
        {
          session_id: 'sess-recreated',
          title: 'Recreated session',
          organization_id: null,
          git_branch: null,
        },
      ],
      nextCursor: null,
    };
    client.setQueryData(SESSION_LIST_KEY, { pages: [page] });

    const first = await collectSystemSearchDocuments(client);
    client.removeQueries({ queryKey: SESSION_LIST_KEY, exact: true });
    // A collect while the query is absent drops its memo and per-page caches.
    await collectSystemSearchDocuments(client);
    client.setQueryData(SESSION_LIST_KEY, { pages: [page] });
    const second = await collectSystemSearchDocuments(client);

    expect(second.documents[0]).not.toBe(first.documents[0]);
    expect(second.documents).toEqual(first.documents);
  });
});

describe('collectSystemSearchDocuments session catalog', () => {
  beforeEach(() => {
    recentPrs.getRecentPrsForIndex.mockReset();
    recentPrs.getRecentPrsForIndex.mockResolvedValue([]);
  });

  it('offers each named session once, keyed by session id', async () => {
    // The stored list and the live list both carry sessions, and the second
    // stored page repeats one: the picker must see one entry per session, and
    // it must be keyed by the id an intent opens, not by the route the search
    // index names.
    const client = new QueryClient();
    seed(client);

    const { sessions } = await collectSystemSearchDocuments(client);

    expect(sessions).toEqual([
      { id: 'sess-1', title: 'Fix login bug' },
      { id: 'live-1', title: 'Watch the deploy' },
    ]);
  });

  it('keeps the backend placeholder and a blank title out of the picker', async () => {
    const client = new QueryClient();
    client.setQueryData(SESSION_LIST_KEY, {
      pages: [
        {
          cliSessions: [
            { session_id: 'fresh', title: 'New session - 2026-01-01T00:00:00.000Z' },
            { session_id: 'blank', title: '   ' },
            { session_id: 'named', title: '  Deploy review  ' },
          ],
          nextCursor: null,
        },
      ],
    });

    const { sessions } = await collectSystemSearchDocuments(client);

    expect(sessions).toEqual([{ id: 'named', title: 'Deploy review' }]);
  });

  it('leaves out a session from an organization the membership list dropped', async () => {
    const client = new QueryClient();
    client.setQueryData(SESSION_LIST_KEY, {
      pages: [
        { cliSessions: [{ session_id: 'personal', title: 'Personal session' }], nextCursor: null },
      ],
    });
    client.setQueryData(
      [['cliSessionsV2', 'list'], { type: 'infinite', input: { organizationId: 'org-1' } }],
      {
        pages: [
          {
            cliSessions: [
              { session_id: 'org-session', title: 'Org session', organization_id: 'org-1' },
            ],
            nextCursor: null,
          },
        ],
      }
    );
    // The account's own membership answer no longer carries that organization,
    // while the cache still holds the last list it delivered.
    client.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-2' }]);

    const { sessions } = await collectSystemSearchDocuments(client);

    expect(sessions).toEqual([{ id: 'personal', title: 'Personal session' }]);
  });

  it('publishes an empty catalog when the only settled read belongs to a revoked organization', async () => {
    // The membership list settled without this organization, so its cached
    // rows are revoked. Publishing an empty catalog clears the device's stored
    // titles instead of leaving the revoked organization's sessions offered.
    const client = new QueryClient();
    client.setQueryData(
      [['cliSessionsV2', 'list'], { type: 'infinite', input: { organizationId: 'org-1' } }],
      {
        pages: [
          {
            cliSessions: [{ session_id: 'org-session', title: 'Org session' }],
            nextCursor: null,
          },
        ],
      }
    );
    client.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-2' }]);

    const { sessions } = await collectSystemSearchDocuments(client);

    expect(sessions).toEqual([]);
  });

  it('publishes an empty catalog when only a narrowed list belongs to a revoked organization', async () => {
    const client = new QueryClient();
    client.setQueryData(
      [
        ['cliSessionsV2', 'list'],
        { type: 'infinite', input: { organizationId: 'org-1', createdOnPlatform: 'ios' } },
      ],
      {
        pages: [
          {
            cliSessions: [{ session_id: 'org-session', title: 'Org session' }],
            nextCursor: null,
          },
        ],
      }
    );
    client.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-2' }]);

    const { sessions } = await collectSystemSearchDocuments(client);

    expect(sessions).toEqual([]);
  });

  it('publishes an empty catalog when only live sessions belong to a revoked organization', async () => {
    const client = new QueryClient();
    client.setQueryData(ACTIVE_SESSIONS_KEY, {
      sessions: [
        { id: 'live-org', title: 'Live org session', organizationId: 'org-1', gitBranch: null },
      ],
    });
    client.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-2' }]);

    const { sessions } = await collectSystemSearchDocuments(client);

    expect(sessions).toEqual([]);
  });

  it('keeps the catalog untouched when no sessions read settled', async () => {
    // A cold launch collects before the history loads. A settled membership
    // list alone is not evidence that a scope's sessions were read, so the
    // stored catalog must be preserved.
    const client = new QueryClient();
    client.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-2' }]);

    const { sessions } = await collectSystemSearchDocuments(client);

    expect(sessions).toBeNull();
  });

  it('attributes a row missing its organization to the query scope', async () => {
    // The organization list dropped org-1 while another openable scope settled.
    // A row from org-1's query that omits organization_id still belongs to
    // org-1 and must not pass the catalog filter as a personal session.
    const client = new QueryClient();
    client.setQueryData(SESSION_LIST_KEY, {
      pages: [
        { cliSessions: [{ session_id: 'personal', title: 'Personal session' }], nextCursor: null },
      ],
    });
    client.setQueryData(
      [['cliSessionsV2', 'list'], { type: 'infinite', input: { organizationId: 'org-1' } }],
      {
        pages: [
          {
            cliSessions: [{ session_id: 'org-session', title: 'Org session' }],
            nextCursor: null,
          },
        ],
      }
    );
    client.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-2' }]);

    const { documents, sessions } = await collectSystemSearchDocuments(client);

    expect(sessions).toEqual([{ id: 'personal', title: 'Personal session' }]);
    expect(documents.map(document => document.id)).toContain(
      '/(app)/agent-chat/org-session?organizationId=org-1'
    );
    expect(documents.map(document => document.id)).not.toContain('/(app)/agent-chat/org-session');
  });

  it('leaves an unattributed live session out of a published picker', async () => {
    // The index leaves a row without an organization attribution out, and the
    // picker offers the same rows: offering it as a personal session would
    // report a scope the row does not name.
    const client = new QueryClient();
    client.setQueryData(SESSION_LIST_KEY, {
      pages: [
        { cliSessions: [{ session_id: 'stored', title: 'Stored session' }], nextCursor: null },
      ],
    });
    client.setQueryData(ACTIVE_SESSIONS_KEY, {
      sessions: [
        { id: 'live-attributed', title: 'Attributed', organizationId: null, gitBranch: null },
        { id: 'live-unattributed', title: 'Unattributed', gitBranch: null },
      ],
    });

    const { sessions } = await collectSystemSearchDocuments(client);

    expect(sessions).toEqual([
      { id: 'stored', title: 'Stored session' },
      { id: 'live-attributed', title: 'Attributed' },
    ]);
  });

  it('orders the catalog by each row’s update time across cached queries', async () => {
    // The cache insertion order is not recency: the older organization's query
    // can be cached first. The cap and the picker must still see the newest
    // session first.
    const client = new QueryClient();
    client.setQueryData(
      [['cliSessionsV2', 'list'], { type: 'infinite', input: { organizationId: 'org-1' } }],
      {
        pages: [
          {
            cliSessions: [
              {
                session_id: 'sess-old',
                title: 'Older session',
                updated_at: '2026-01-01T00:00:00.000Z',
              },
            ],
            nextCursor: null,
          },
        ],
      }
    );
    client.setQueryData(SESSION_LIST_KEY, {
      pages: [
        {
          cliSessions: [
            {
              session_id: 'sess-new',
              title: 'Newer session',
              updated_at: '2026-06-01T00:00:00.000Z',
            },
          ],
          nextCursor: null,
        },
      ],
    });

    const { sessions } = await collectSystemSearchDocuments(client);

    expect(sessions).toEqual([
      { id: 'sess-new', title: 'Newer session' },
      { id: 'sess-old', title: 'Older session' },
    ]);
  });

  it('orders by a cached update time in the shapes the read can hand back', async () => {
    // The payload can hold a Date, an ISO string, or the Postgres rendering of
    // the column, which an ISO-only parse does not read.
    const client = new QueryClient();
    client.setQueryData(SESSION_LIST_KEY, {
      pages: [
        {
          cliSessions: [
            { session_id: 'sess-iso', title: 'ISO row', updated_at: '2026-01-01T00:00:00.000Z' },
            { session_id: 'sess-pg', title: 'Postgres row', updated_at: '2026-06-01 10:00:00+00' },
            {
              session_id: 'sess-date',
              title: 'Date row',
              updated_at: new Date('2026-03-01T00:00:00.000Z'),
            },
          ],
          nextCursor: null,
        },
      ],
    });

    const { sessions } = await collectSystemSearchDocuments(client);

    expect(sessions).toEqual([
      { id: 'sess-pg', title: 'Postgres row' },
      { id: 'sess-date', title: 'Date row' },
      { id: 'sess-iso', title: 'ISO row' },
    ]);
  });

  it('keeps a row whose update time cannot be read, without its priority', async () => {
    const client = new QueryClient();
    client.setQueryData(SESSION_LIST_KEY, {
      pages: [
        {
          cliSessions: [
            { session_id: 'sess-broken', title: 'Unreadable time', updated_at: 'yesterday-ish' },
            { session_id: 'sess-iso', title: 'ISO row', updated_at: '2026-01-01T00:00:00.000Z' },
          ],
          nextCursor: null,
        },
      ],
    });

    const { sessions } = await collectSystemSearchDocuments(client);

    expect(sessions).toEqual([
      { id: 'sess-iso', title: 'ISO row' },
      { id: 'sess-broken', title: 'Unreadable time' },
    ]);
  });

  it('keeps the newest titles and drops the rest past the cap', async () => {
    const client = new QueryClient();
    client.setQueryData(SESSION_LIST_KEY, {
      pages: [
        {
          cliSessions: Array.from({ length: 55 }, (_, index) => ({
            session_id: `sess-${index}`,
            title: `Session ${index}`,
          })),
          nextCursor: null,
        },
      ],
    });

    const { sessions } = await collectSystemSearchDocuments(client);

    if (sessions === null) {
      throw new Error('expected a settled catalog');
    }
    expect(sessions).toHaveLength(50);
    expect(sessions[0]).toEqual({ id: 'sess-0', title: 'Session 0' });
    expect(sessions.at(-1)).toEqual({ id: 'sess-49', title: 'Session 49' });
  });

  it('carries no catalog until a sessions read has settled', async () => {
    // A launch before the stored history answers, and the window a rename
    // leaves while it drops the list entry and refetches page one: the cache
    // has documents from other sources but no sessions list. Null, not an
    // empty list — the publish must leave the device's titles alone.
    const client = new QueryClient();
    client.setQueryData(INBOX_KEY, inbox);

    const { sessions } = await collectSystemSearchDocuments(client);

    expect(sessions).toBeNull();
  });

  it('carries no catalog for a sessions query that has not delivered a page', async () => {
    // The infinite query exists but its first fetch has not answered. Its
    // `pages` are empty, which says nothing about the account's history.
    const client = new QueryClient();
    client.setQueryData(SESSION_LIST_KEY, { pages: [], pageParams: [] });

    const { sessions } = await collectSystemSearchDocuments(client);

    expect(sessions).toBeNull();
  });

  it('carries no catalog for a narrowed sessions list', async () => {
    // One platform's or repository's list is a subset of the account's
    // sessions, so replacing the catalog with it would drop the rest.
    const client = new QueryClient();
    client.setQueryData(
      [
        ['cliSessionsV2', 'list'],
        {
          type: 'infinite',
          input: { limit: 30, orderBy: 'updated_at', includeChildren: false, gitUrl: 'acme/api' },
        },
      ],
      {
        pages: [
          {
            cliSessions: [
              {
                session_id: 'sess-filtered',
                title: 'Fix login bug',
                organization_id: null,
                git_branch: null,
                updated_at: new Date().toISOString(),
              },
            ],
            nextCursor: null,
          },
        ],
      }
    );

    const { sessions } = await collectSystemSearchDocuments(client);

    expect(sessions).toBeNull();
  });

  it('carries an empty catalog for a settled read that returned no sessions', async () => {
    // The list answered and holds no rows: that is the one case where an empty
    // catalog is the truth, and the publish has to clear the device's titles.
    const client = new QueryClient();
    client.setQueryData(SESSION_LIST_KEY, {
      pages: [{ cliSessions: [], nextCursor: null }],
    });

    const { sessions } = await collectSystemSearchDocuments(client);

    expect(sessions).toEqual([]);
  });
});
