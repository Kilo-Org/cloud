import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { and, eq } from 'drizzle-orm';
import type * as InternalApiAuth from '@/lib/internal-api-auth';

const mockAuthorize = jest.fn();

jest.mock('@/lib/internal-api-auth', () => {
  const actual = jest.requireActual<typeof InternalApiAuth>('@/lib/internal-api-auth');
  return {
    ...actual,
    authorizeInternalStsOnlyRequest: (...args: unknown[]) => mockAuthorize(...args),
  };
});

import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  kilocode_users,
  security_analysis_queue,
  security_audit_log,
  security_findings,
} from '@kilocode/db/schema';
import { OPERATOR_SCOPES } from '@/lib/internal-api-auth';
import {
  RepairSecurityFindingsArgsSchema,
  runRepairSecurityFindingsBatch,
} from './repair-security-findings';
import { POST } from '@/app/api/internal/operator/repair-security-findings/route';

async function seedUser(id: string) {
  await db.insert(kilocode_users).values({
    id,
    google_user_email: `${id}@example.com`,
    google_user_name: 'Operator Test User',
    google_user_image_url: 'https://example.com/avatar.png',
    stripe_customer_id: `cus_${randomUUID()}`,
  });
}

async function seedFinding(overrides: {
  owned_by_user_id: string;
  repo_full_name: string;
  source_id: string;
  provider_repository_id?: string | null;
  status?: 'open' | 'fixed' | 'ignored';
  analysis_status?: 'pending' | 'running' | 'completed' | 'failed' | null;
}) {
  const [row] = await db
    .insert(security_findings)
    .values({
      owned_by_user_id: overrides.owned_by_user_id,
      repo_full_name: overrides.repo_full_name,
      provider_repository_id: overrides.provider_repository_id ?? null,
      source: 'dependabot',
      source_id: overrides.source_id,
      severity: 'high',
      ghsa_id: 'GHSA-test-0000-0001',
      package_name: 'braces',
      package_ecosystem: 'npm',
      manifest_path: 'package.json',
      title: 'Test Dependabot finding',
      status: overrides.status ?? 'open',
      analysis_status: overrides.analysis_status ?? null,
      dependabot_html_url: `https://github.com/${overrides.repo_full_name}/security/dependabot/${overrides.source_id}`,
      first_detected_at: '2026-10-06T20:00:00.000Z',
    })
    .returning();
  if (!row) throw new Error('Failed to insert finding');
  return row;
}

describe('runRepairSecurityFindingsBatch', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    mockAuthorize.mockReset();
  });

  afterEach(async () => {
    await cleanupDbForTest();
  });

  it('dry-run reports exact eligible and skipped counts without mutating rows', async () => {
    const ownerUserId = `op-repair-dry-${randomUUID()}`;
    const otherUserId = `op-repair-other-${randomUUID()}`;
    await seedUser(ownerUserId);
    await seedUser(otherUserId);

    const openWithdrawn = await seedFinding({
      owned_by_user_id: ownerUserId,
      repo_full_name: 'acme/old-app',
      source_id: '44',
      status: 'open',
    });
    const alreadyClosed = await seedFinding({
      owned_by_user_id: ownerUserId,
      repo_full_name: 'acme/other',
      source_id: '10',
      status: 'fixed',
    });
    const foreignFinding = await seedFinding({
      owned_by_user_id: otherUserId,
      repo_full_name: 'other/repo',
      source_id: '1',
      status: 'open',
    });

    const args = RepairSecurityFindingsArgsSchema.parse({
      ownerUserId,
      closeWithdrawnFindingIds: [openWithdrawn.id, alreadyClosed.id, foreignFinding.id],
      renames: [
        {
          findingId: openWithdrawn.id,
          expectedRepoFullName: 'acme/old-app',
          targetRepoFullName: 'acme/new-app',
          targetProviderRepositoryId: '1250230415',
        },
      ],
    });

    const result = await runRepairSecurityFindingsBatch({
      mode: 'dry-run',
      args,
      cursor: null,
    });

    expect(result).toEqual({
      nextCursor: null,
      counts: {
        close_requested: 3,
        close_eligible: 1,
        close_updated: 0,
        close_skipped_not_found: 1,
        close_skipped_not_open: 1,
        close_skipped_concurrent_change: 0,
        rename_requested: 1,
        rename_eligible: 1,
        rename_updated: 0,
        rename_skipped_not_found: 0,
        rename_skipped_repo_mismatch: 0,
        rename_skipped_provider_id_mismatch: 0,
        rename_skipped_conflict: 0,
        rename_skipped_concurrent_change: 0,
      },
    });

    const [afterRow] = await db
      .select()
      .from(security_findings)
      .where(eq(security_findings.id, openWithdrawn.id));
    expect(afterRow).toMatchObject({
      status: 'open',
      repo_full_name: 'acme/old-app',
      provider_repository_id: null,
    });
  });

  it('apply renames and closes withdrawn findings atomically, writes audit events, dequeues pending analysis, and protects provenance', async () => {
    const ownerUserId = `op-repair-apply-${randomUUID()}`;
    await seedUser(ownerUserId);

    const renameAndClose = await seedFinding({
      owned_by_user_id: ownerUserId,
      repo_full_name: 'acme/old-app',
      source_id: '44',
      status: 'open',
      analysis_status: 'pending',
    });
    await db.insert(security_analysis_queue).values({
      finding_id: renameAndClose.id,
      owned_by_user_id: ownerUserId,
      severity_rank: 3,
      queue_status: 'queued',
      queued_at: new Date().toISOString(),
    });

    const wrongProviderId = await seedFinding({
      owned_by_user_id: ownerUserId,
      repo_full_name: 'acme/old-app',
      source_id: '45',
      provider_repository_id: '999999',
      status: 'fixed',
    });

    const collidingOld = await seedFinding({
      owned_by_user_id: ownerUserId,
      repo_full_name: 'acme/old-app',
      source_id: '46',
      status: 'fixed',
    });
    await seedFinding({
      owned_by_user_id: ownerUserId,
      repo_full_name: 'acme/new-app',
      source_id: '46',
      provider_repository_id: '1250230415',
      status: 'fixed',
    });

    // Another row holds the target provider_repository_id under a different repo_full_name.
    const providerIdCollisionOld = await seedFinding({
      owned_by_user_id: ownerUserId,
      repo_full_name: 'acme/old-app',
      source_id: '47',
      status: 'fixed',
    });
    await seedFinding({
      owned_by_user_id: ownerUserId,
      repo_full_name: 'acme/renamed-elsewhere',
      source_id: '47',
      provider_repository_id: '1250230415',
      status: 'fixed',
    });

    // Intra-batch collision: two legacy rows targeting the same (repo, source_id).
    const intraBatchDuplicate = await seedFinding({
      owned_by_user_id: ownerUserId,
      repo_full_name: 'acme/other-old-app',
      source_id: '44',
      status: 'fixed',
    });

    const args = RepairSecurityFindingsArgsSchema.parse({
      ownerUserId,
      closeWithdrawnFindingIds: [renameAndClose.id],
      renames: [
        {
          findingId: renameAndClose.id,
          expectedRepoFullName: 'acme/old-app',
          targetRepoFullName: 'acme/new-app',
          targetProviderRepositoryId: '1250230415',
        },
        {
          findingId: wrongProviderId.id,
          expectedRepoFullName: 'acme/old-app',
          targetRepoFullName: 'acme/new-app',
          targetProviderRepositoryId: '1250230415',
        },
        {
          findingId: collidingOld.id,
          expectedRepoFullName: 'acme/old-app',
          targetRepoFullName: 'acme/new-app',
          targetProviderRepositoryId: '1250230415',
        },
        {
          findingId: providerIdCollisionOld.id,
          expectedRepoFullName: 'acme/old-app',
          targetRepoFullName: 'acme/new-app',
          targetProviderRepositoryId: '1250230415',
        },
        {
          findingId: intraBatchDuplicate.id,
          expectedRepoFullName: 'acme/other-old-app',
          targetRepoFullName: 'acme/new-app',
          targetProviderRepositoryId: '1250230415',
        },
      ],
    });

    // Dry-run and apply must report identical eligible/conflict counts including intra-batch collisions.
    const preview = await runRepairSecurityFindingsBatch({
      mode: 'dry-run',
      args,
      cursor: null,
    });
    expect(preview.counts).toMatchObject({
      rename_requested: 5,
      rename_eligible: 1,
      rename_updated: 0,
      rename_skipped_provider_id_mismatch: 1,
      rename_skipped_conflict: 3,
    });

    const applied = await runRepairSecurityFindingsBatch({
      mode: 'apply',
      args,
      cursor: null,
    });

    expect(applied.counts).toMatchObject({
      close_requested: 1,
      close_eligible: 1,
      close_updated: 1,
      rename_requested: 5,
      rename_eligible: 1,
      rename_updated: 1,
      rename_skipped_provider_id_mismatch: 1,
      rename_skipped_conflict: 3,
    });

    const [updated] = await db
      .select()
      .from(security_findings)
      .where(eq(security_findings.id, renameAndClose.id));
    expect(updated).toMatchObject({
      status: 'ignored',
      ignored_reason: 'withdrawn',
      ignored_by: 'dependabot:withdrawn',
      repo_full_name: 'acme/new-app',
      provider_repository_id: '1250230415',
      dependabot_html_url: 'https://github.com/acme/new-app/security/dependabot/44',
      analysis_status: null,
    });

    const queueRows = await db
      .select()
      .from(security_analysis_queue)
      .where(eq(security_analysis_queue.finding_id, renameAndClose.id));
    expect(queueRows).toHaveLength(1);
    expect(queueRows[0]).toMatchObject({
      queue_status: 'completed',
      failure_code: 'SKIPPED_NO_LONGER_ELIGIBLE',
    });

    const auditRows = await db
      .select()
      .from(security_audit_log)
      .where(
        and(
          eq(security_audit_log.owned_by_user_id, ownerUserId),
          eq(security_audit_log.finding_id, renameAndClose.id)
        )
      );
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      action: 'security.finding.status_change',
      before_state: { status: 'open' },
      after_state: { status: 'ignored', reason_code: 'withdrawn' },
    });

    // Re-running is idempotent and makes zero further mutations.
    const rerun = await runRepairSecurityFindingsBatch({
      mode: 'apply',
      args,
      cursor: null,
    });
    expect(rerun.counts).toMatchObject({
      close_updated: 0,
      close_skipped_not_open: 1,
      rename_updated: 0,
      rename_skipped_repo_mismatch: 1,
    });
  });

  it('dry-run matches apply for chained renames where an earlier rename vacates a target repo', async () => {
    const ownerUserId = `op-repair-chain-${randomUUID()}`;
    await seedUser(ownerUserId);

    const midRow = await seedFinding({
      owned_by_user_id: ownerUserId,
      repo_full_name: 'acme/mid-repo',
      source_id: '7',
      status: 'fixed',
    });
    const startRow = await seedFinding({
      owned_by_user_id: ownerUserId,
      repo_full_name: 'acme/start-repo',
      source_id: '7',
      status: 'fixed',
    });

    const args = RepairSecurityFindingsArgsSchema.parse({
      ownerUserId,
      renames: [
        {
          findingId: midRow.id,
          expectedRepoFullName: 'acme/mid-repo',
          targetRepoFullName: 'acme/final-repo',
          targetProviderRepositoryId: '2001',
        },
        {
          findingId: startRow.id,
          expectedRepoFullName: 'acme/start-repo',
          targetRepoFullName: 'acme/mid-repo',
          targetProviderRepositoryId: '2002',
        },
      ],
    });

    const preview = await runRepairSecurityFindingsBatch({ mode: 'dry-run', args, cursor: null });
    expect(preview.counts).toMatchObject({
      rename_requested: 2,
      rename_eligible: 2,
      rename_updated: 0,
      rename_skipped_conflict: 0,
    });

    const applied = await runRepairSecurityFindingsBatch({ mode: 'apply', args, cursor: null });
    expect(applied.counts).toMatchObject({
      rename_requested: 2,
      rename_eligible: 2,
      rename_updated: 2,
      rename_skipped_conflict: 0,
    });
  });
});

describe('POST /api/internal/operator/repair-security-findings', () => {
  beforeEach(() => {
    mockAuthorize.mockReset();
  });

  it('rejects invalid args with 400 invalid_args', async () => {
    mockAuthorize.mockResolvedValueOnce({ credential: 'sts', scope: OPERATOR_SCOPES.read });
    const req = new NextRequest(
      'https://app.kilo.ai/api/internal/operator/repair-security-findings',
      {
        method: 'POST',
        headers: { authorization: 'Bearer sts-token', 'content-type': 'application/json' },
        body: JSON.stringify({
          mode: 'dry-run',
          args: { ownerUserId: 'user-1', closeWithdrawnFindingIds: [], renames: [] },
        }),
      }
    );

    const res = await POST(req);
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: 'invalid_args' });
  });

  it('rejects apply mode when caller holds only web:operator.read scope', async () => {
    mockAuthorize.mockResolvedValueOnce({ credential: 'sts', scope: OPERATOR_SCOPES.read });
    const req = new NextRequest(
      'https://app.kilo.ai/api/internal/operator/repair-security-findings',
      {
        method: 'POST',
        headers: { authorization: 'Bearer sts-token', 'content-type': 'application/json' },
        body: JSON.stringify({
          mode: 'apply',
          args: {
            ownerUserId: 'user-1',
            closeWithdrawnFindingIds: [randomUUID()],
          },
        }),
      }
    );

    const res = await POST(req);
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({ error: 'insufficient_scope' });
  });
});
