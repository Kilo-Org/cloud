/* eslint-disable drizzle/enforce-delete-with-where */
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createCallerFactory, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  agent_configs,
  code_review_memory_proposals,
  kilocode_users,
  organizations,
  type User,
} from '@kilocode/db/schema';

import { reviewMemoryRouter } from '@/routers/code-reviews/review-memory-router';
import { createCallerForRouter, type CallerForRouterOptions } from '@/routers/router-test-caller';

const testRouter = createTRPCRouter({ reviewMemory: reviewMemoryRouter });
const createRootCaller = createCallerFactory(testRouter);
const createCallerForUser = (userId: string, opts?: CallerForRouterOptions) =>
  createCallerForRouter(testRouter, userId, opts);

// Keyset pagination contract for `listProposalsPage`: the cursor encodes the last
// row's `(updated_at, id)` and the list orders by `updated_at` desc with `id`
// desc as the deterministic tie-breaker. A mid-list cursor resumes exactly
// after the last row; the final page returns `nextCursor: null`.
describe('review memory listProposalsPage pagination', () => {
  let userId: string;

  beforeEach(async () => {
    const user = await insertTestUser();
    userId = user.id;
  });

  afterEach(async () => {
    await db.delete(code_review_memory_proposals);
    await db.delete(kilocode_users);
  });

  async function seedProposal(updatedAt: string, repoFullName: string) {
    const [row] = await db
      .insert(code_review_memory_proposals)
      .values({
        owned_by_user_id: userId,
        owned_by_organization_id: null,
        platform: 'github',
        repo_full_name: repoFullName,
        status: 'open',
        title: `Proposal ${repoFullName}`,
        rationale: 'Rationale',
        proposed_markdown: '## Guidance',
        evidence: [],
        created_at: updatedAt,
        updated_at: updatedAt,
      })
      .returning();
    if (!row) throw new Error('seed proposal failed');
    return row;
  }

  it('resumes mid-list from the cursor and returns null at the end of the list', async () => {
    await seedProposal('2026-06-05T00:00:00.000Z', 'acme/five');
    await seedProposal('2026-06-04T00:00:00.000Z', 'acme/four');
    await seedProposal('2026-06-03T00:00:00.000Z', 'acme/three');
    await seedProposal('2026-06-02T00:00:00.000Z', 'acme/two');
    await seedProposal('2026-06-01T00:00:00.000Z', 'acme/one');

    const caller = await createCallerForUser(userId);

    const page1 = await caller.reviewMemory.listProposalsPage({ platform: 'github', limit: 2 });
    expect(page1.proposals.map(proposal => proposal.repo_full_name)).toEqual([
      'acme/five',
      'acme/four',
    ]);
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await caller.reviewMemory.listProposalsPage({
      platform: 'github',
      limit: 2,
      cursor: page1.nextCursor!,
    });
    expect(page2.proposals.map(proposal => proposal.repo_full_name)).toEqual([
      'acme/three',
      'acme/two',
    ]);
    expect(page2.nextCursor).not.toBeNull();

    const page3 = await caller.reviewMemory.listProposalsPage({
      platform: 'github',
      limit: 2,
      cursor: page2.nextCursor!,
    });
    expect(page3.proposals.map(proposal => proposal.repo_full_name)).toEqual(['acme/one']);
    expect(page3.nextCursor).toBeNull();
  });

  it('pages through same-timestamp rows with the id tie-breaker without skipping', async () => {
    const sameTime = '2026-06-05T00:00:00.000Z';
    const a = await seedProposal(sameTime, 'acme/a');
    const b = await seedProposal(sameTime, 'acme/b');
    const c = await seedProposal(sameTime, 'acme/c');

    const caller = await createCallerForUser(userId);

    const page1 = await caller.reviewMemory.listProposalsPage({ platform: 'github', limit: 2 });
    const page2 = await caller.reviewMemory.listProposalsPage({
      platform: 'github',
      limit: 2,
      cursor: page1.nextCursor!,
    });

    const ids = [
      ...page1.proposals.map(proposal => proposal.id),
      ...page2.proposals.map(proposal => proposal.id),
    ];
    expect(ids).toHaveLength(3);
    expect(new Set(ids)).toEqual(new Set([a.id, b.id, c.id]));
    // PostgreSQL orders uuid columns by their canonical byte form, which for
    // lowercase RFC 4122 UUIDs equals plain string comparison.
    const expected = [a.id, b.id, c.id].sort((x, y) => (x < y ? 1 : x > y ? -1 : 0));
    expect(ids).toEqual(expected);
    expect(page2.nextCursor).toBeNull();
  });

  it('pages through same-millisecond rows with microsecond precision without skipping', async () => {
    // Two rows share a millisecond but differ in microseconds. The cursor must
    // carry the exact sort key, or the second row is silently skipped.
    const a = await seedProposal('2026-06-05T00:00:00.000123Z', 'acme/micro-a');
    const b = await seedProposal('2026-06-05T00:00:00.000100Z', 'acme/micro-b');

    const caller = await createCallerForUser(userId);

    const page1 = await caller.reviewMemory.listProposalsPage({ platform: 'github', limit: 1 });
    expect(page1.proposals.map(proposal => proposal.id)).toEqual([a.id]);
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await caller.reviewMemory.listProposalsPage({
      platform: 'github',
      limit: 1,
      cursor: page1.nextCursor!,
    });
    expect(page2.proposals.map(proposal => proposal.id)).toEqual([b.id]);
    expect(page2.nextCursor).toBeNull();
  });

  it('rejects a malformed cursor with BAD_REQUEST', async () => {
    const caller = await createCallerForUser(userId);

    await expect(
      caller.reviewMemory.listProposalsPage({ platform: 'github', cursor: 'not-a-cursor' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    await expect(
      caller.reviewMemory.listProposalsPage({
        platform: 'github',
        cursor: '2026-06-05T00:00:00.000Z|not-a-uuid',
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('keeps the deployed array shape on listProposals for old clients', async () => {
    await seedProposal('2026-06-05T00:00:00.000Z', 'acme/five');
    await seedProposal('2026-06-04T00:00:00.000Z', 'acme/four');

    const caller = await createCallerForUser(userId);

    const proposals = await caller.reviewMemory.listProposals({ platform: 'github', limit: 2 });
    expect(Array.isArray(proposals)).toBe(true);
    expect(proposals.map(proposal => proposal.repo_full_name)).toEqual(['acme/five', 'acme/four']);
  });
});

describe('review memory updateProposal input limits', () => {
  let userId: string;

  beforeEach(async () => {
    const user = await insertTestUser();
    userId = user.id;
  });

  afterEach(async () => {
    await db.delete(code_review_memory_proposals);
    await db.delete(kilocode_users);
  });

  const baseInput = {
    platform: 'github' as const,
    proposalId: '00000000-0000-4000-8000-000000000000',
    title: 'Title',
    rationale: 'Rationale',
    proposedMarkdown: 'Body',
  };

  it('rejects proposal fields above the shared limits', async () => {
    const caller = await createCallerForUser(userId);

    await expect(
      caller.reviewMemory.updateProposal({ ...baseInput, title: 't'.repeat(141) })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.reviewMemory.updateProposal({ ...baseInput, rationale: 'r'.repeat(1_501) })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.reviewMemory.updateProposal({ ...baseInput, proposedMarkdown: 'm'.repeat(4_001) })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('accepts proposal fields at the shared limits', async () => {
    const caller = await createCallerForUser(userId);

    await expect(
      caller.reviewMemory.updateProposal({
        ...baseInput,
        title: 't'.repeat(140),
        rationale: 'r'.repeat(1_500),
        proposedMarkdown: 'm'.repeat(4_000),
      })
    ).rejects.not.toMatchObject({ code: 'BAD_REQUEST' });
  });
});

describe('review memory tenant scope', () => {
  let user: User;
  let signedOrgId: string;
  let otherOrgId: string;

  beforeEach(async () => {
    user = await insertTestUser();
    const signedOrg = await createOrganization('Review Memory Signed Org', user.id);
    const otherOrg = await createOrganization('Review Memory Other Org', user.id);
    signedOrgId = signedOrg.id;
    otherOrgId = otherOrg.id;
  });

  afterEach(async () => {
    await db.delete(code_review_memory_proposals);
    await db.delete(agent_configs);
    await db.delete(organizations);
    await db.delete(kilocode_users);
  });

  const dummyProposalId = '00000000-0000-4000-8000-000000000000';
  const personalProcedureCalls = (scope: {
    signedOrganizationId?: string;
    utsSignedOrganizationId?: string;
  }) => {
    const caller = createRootCaller({ user, ...scope });
    return [
      {
        name: 'getDashboardSummary',
        call: () => caller.reviewMemory.getDashboardSummary({ platform: 'github' }),
      },
      {
        name: 'listProposals',
        call: () => caller.reviewMemory.listProposals({ platform: 'github' }),
      },
      {
        name: 'listProposalsPage',
        call: () => caller.reviewMemory.listProposalsPage({ platform: 'github' }),
      },
      {
        name: 'setEnabled',
        call: () => caller.reviewMemory.setEnabled({ platform: 'github', enabled: true }),
      },
      {
        name: 'triggerAnalysis',
        call: () =>
          caller.reviewMemory.triggerAnalysis({ platform: 'github', repoFullName: 'acme/repo' }),
      },
      {
        name: 'updateProposal',
        call: () =>
          caller.reviewMemory.updateProposal({
            platform: 'github',
            proposalId: dummyProposalId,
            title: 'Title',
            rationale: 'Rationale',
            proposedMarkdown: 'Body',
          }),
      },
      {
        name: 'rejectProposal',
        call: () =>
          caller.reviewMemory.rejectProposal({ platform: 'github', proposalId: dummyProposalId }),
      },
      {
        name: 'approveAndOpenChangeRequest',
        call: () =>
          caller.reviewMemory.approveAndOpenChangeRequest({
            platform: 'github',
            proposalId: dummyProposalId,
          }),
      },
    ] as const;
  };

  it('covers every procedure on reviewMemoryRouter', () => {
    expect(
      personalProcedureCalls({})
        .map(procedure => procedure.name)
        .sort()
    ).toEqual(Object.keys(reviewMemoryRouter._def.procedures).sort());
  });

  it.each([
    ['signedOrganizationId', () => ({ signedOrganizationId: signedOrgId })],
    ['utsSignedOrganizationId', () => ({ utsSignedOrganizationId: signedOrgId })],
  ] as const)(
    'rejects personal procedures for an org-bound %s credential',
    async (_field, makeScope) => {
      for (const procedure of personalProcedureCalls(makeScope())) {
        await expect(procedure.call()).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'Organization does not match the credential',
        });
      }
    }
  );

  it.each([
    ['signedOrganizationId', () => ({ signedOrganizationId: signedOrgId })],
    ['utsSignedOrganizationId', () => ({ utsSignedOrganizationId: signedOrgId })],
  ] as const)(
    'allows the bound organization and rejects another organization for %s credentials',
    async (_field, makeScope) => {
      const caller = createRootCaller({ user, ...makeScope() });

      await expect(
        caller.reviewMemory.listProposals({ platform: 'github', organizationId: signedOrgId })
      ).resolves.toEqual([]);
      await expect(
        caller.reviewMemory.listProposals({ platform: 'github', organizationId: otherOrgId })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Organization does not match the credential',
      });
    }
  );

  it('keeps personal procedures accessible to personal and utsPersonalScopeOnly credentials', async () => {
    const personalCaller = createRootCaller({ user });
    const personalOnlyCaller = createRootCaller({ user, utsPersonalScopeOnly: true });

    await expect(
      personalCaller.reviewMemory.listProposals({ platform: 'github' })
    ).resolves.toEqual([]);
    await expect(
      personalOnlyCaller.reviewMemory.listProposals({ platform: 'github' })
    ).resolves.toEqual([]);
    await expect(
      personalOnlyCaller.reviewMemory.listProposals({
        platform: 'github',
        organizationId: signedOrgId,
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
  });
});
