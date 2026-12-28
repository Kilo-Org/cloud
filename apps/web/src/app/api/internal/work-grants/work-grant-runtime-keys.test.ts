import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, jest } from '@jest/globals';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  UTS_REVIEW_SESSION_START_SCOPE,
  UTS_SECURITY_ANALYSIS_CONTROL_SCOPE,
} from '@kilocode/uts-contracts';
import type * as DrizzleOrm from 'drizzle-orm';
import type * as DrizzlePgProxy from 'drizzle-orm/pg-proxy';
import type * as JobLink from './job-link';
import type * as ValidateLinkRoute from './validate-link/route';

const MOCK_KEYS = {
  active: 'test_work_grants',
  integrations: 'test_work_grant_integrations',
  authorizers: 'test_work_grant_authorizers',
  removed: 'test_work_grant_removed_repository_ids',
} as const;

type CapturedQuery = { text: string; params: unknown[] };

const mockQueries: CapturedQuery[] = [];

jest.mock('@kilocode/db/unattended-work-grants', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/db/unattended-work-grants'),
  workGrantRuntimeKeys: {
    active: 'test_work_grants',
    integrations: 'test_work_grant_integrations',
    authorizers: 'test_work_grant_authorizers',
    removed: 'test_work_grant_removed_repository_ids',
  },
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const { drizzle } = jest.requireActual<typeof DrizzlePgProxy>('drizzle-orm/pg-proxy');
  const db = drizzle(async (text: string, params: unknown[]) => {
    mockQueries.push({ text, params });
    return { rows: [] };
  });
  return { db };
});

jest.mock('@/lib/agent-config/db/agent-configs', () => {
  const { sql: sqlTag } = jest.requireActual<typeof DrizzleOrm>('drizzle-orm');
  return {
    gitLabReviewProjectSelected: () => sqlTag`true`,
  };
});

jest.mock('./live-repository-access', () => ({
  hasLiveGitHubRepository: jest.fn(async () => false),
  hasLiveGitLabProject: jest.fn(async () => false),
}));

jest.mock('@/lib/internal-api-auth', () => ({
  verifyServiceToken: jest.fn(async () => ({ ok: true })),
  webStsDeployment: jest.fn(async () => ({
    environment: 'development',
    issuer: 'https://example.test',
    origin: 'https://example.test',
  })),
}));

jest.mock('@/lib/integrations/platforms/github/forge-grant', () => ({
  githubForgeGrantRetirementPending: jest.fn(async () => false),
}));

let activeFinding: typeof JobLink.activeFinding;
let activeReview: typeof JobLink.activeReview;
let repositoryNotExcluded: typeof JobLink.repositoryNotExcluded;

beforeAll(async () => {
  ({ activeFinding, activeReview, repositoryNotExcluded } = await import('./job-link'));
});

function expectBoundKeys(query: CapturedQuery, keys: readonly string[]) {
  for (const key of keys) expect(query.params).toContain(key);
  expect(query.text).not.toMatch(/uts_work_grant/);
  expect(query.params).not.toContain('uts_work_grants');
  expect(query.params).not.toContain('uts_work_grant_integrations');
  expect(query.params).not.toContain('uts_work_grant_authorizers');
  expect(query.params).not.toContain('uts_work_grant_removed_repository_ids');
}

describe('work-grant runtime keys', () => {
  it('binds the overridden removed key in repositoryNotExcluded', () => {
    const query = new PgDialect().sqlToQuery(repositoryNotExcluded('root:1', sql`'repository-1'`));
    expectBoundKeys({ text: query.sql, params: query.params }, [MOCK_KEYS.removed]);
  });

  it('binds the overridden keys in job-link authorization queries', async () => {
    mockQueries.length = 0;
    const findingRoot = `security-config:${randomUUID()}`;
    const findingLink = {
      root: findingRoot,
      grant_id: randomUUID(),
      org: null,
      target: `finding:${randomUUID()}:${'a'.repeat(64)}`,
      scope: UTS_SECURITY_ANALYSIS_CONTROL_SCOPE,
    };
    await expect(activeFinding(findingLink)).resolves.toBe(false);
    expect(mockQueries).toHaveLength(1);
    expectBoundKeys(mockQueries[0]!, [MOCK_KEYS.active, MOCK_KEYS.integrations, MOCK_KEYS.removed]);

    const org = randomUUID();
    const reviewRoot = `review-installation:${randomUUID()}`;
    const reviewLink = {
      root: reviewRoot,
      grant_id: randomUUID(),
      org,
      target: `review-attempt:${randomUUID()}`,
      scope: UTS_REVIEW_SESSION_START_SCOPE,
    };
    mockQueries.length = 0;
    const runtime = {
      source: {
        scope: UTS_REVIEW_SESSION_START_SCOPE,
        grantId: reviewLink.grant_id,
        rootGrantId: randomUUID(),
        organizationId: org,
        subject: randomUUID(),
        target: reviewLink.target,
      },
      cloudAgentSessionId: `workspace_${randomUUID()}`,
      phase: 'lease',
    };
    await expect(activeReview(reviewLink, runtime as never)).resolves.toBe(false);
    expect(mockQueries).toHaveLength(1);
    expectBoundKeys(mockQueries[0]!, [MOCK_KEYS.active, MOCK_KEYS.authorizers, MOCK_KEYS.removed]);
  });

  it('binds the overridden keys in validate-link authorization queries', async () => {
    const { POST } = await import('./validate-link/route');
    const post = POST as typeof ValidateLinkRoute.POST;
    const findingBody = {
      root: `security-config:${randomUUID()}`,
      grant_id: randomUUID(),
      org: null,
      target: `finding:${randomUUID()}:${'b'.repeat(64)}`,
      scope: UTS_SECURITY_ANALYSIS_CONTROL_SCOPE,
    };
    mockQueries.length = 0;
    const findingResponse = await post(
      new Request('https://example.test/api/internal/work-grants/validate-link', {
        method: 'POST',
        body: JSON.stringify(findingBody),
      })
    );
    expect(findingResponse.status).toBe(404);
    expect(mockQueries).toHaveLength(1);
    expectBoundKeys(mockQueries[0]!, [MOCK_KEYS.active, MOCK_KEYS.integrations, MOCK_KEYS.removed]);

    const reviewBody = {
      root: `review-installation:${randomUUID()}`,
      grant_id: randomUUID(),
      org: randomUUID(),
      target: `review-attempt:${randomUUID()}`,
      scope: UTS_REVIEW_SESSION_START_SCOPE,
    };
    mockQueries.length = 0;
    const reviewResponse = await post(
      new Request('https://example.test/api/internal/work-grants/validate-link', {
        method: 'POST',
        body: JSON.stringify(reviewBody),
      })
    );
    expect(reviewResponse.status).toBe(404);
    expect(mockQueries).toHaveLength(1);
    expectBoundKeys(mockQueries[0]!, [MOCK_KEYS.active, MOCK_KEYS.removed]);
  });
});
