import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'crypto';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  organizations,
  security_findings,
  security_analysis_owner_state,
  security_analysis_queue,
} from '@kilocode/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type { SecurityReviewOwner } from '../core/types';
import {
  canStartAnalysis,
  releaseAnalysisStartReservation,
  tryAcquireAnalysisStartLease,
  tryReserveAnalysisRestartSlot,
  tryReserveAnalysisStartSlot,
} from './security-analysis';
import { SECURITY_ANALYSIS_OWNER_CAP } from '../core/constants';
let owner: SecurityReviewOwner;
let userId: string;
const findingIds: string[] = [];
const organizationIds: string[] = [];

async function insertFinding(overrides: {
  analysisStatus?: 'pending' | 'running' | 'completed' | 'failed' | null;
  status?: 'open' | 'fixed' | 'ignored';
  organizationId?: string;
  ownerUserId?: string;
}): Promise<string> {
  const [row] = await db
    .insert(security_findings)
    .values({
      owned_by_user_id: overrides.organizationId ? null : (overrides.ownerUserId ?? userId),
      owned_by_organization_id: overrides.organizationId ?? null,
      repo_full_name: 'test-org/reservation-repo',
      source: 'dependabot',
      source_id: randomUUID(),
      severity: 'high',
      package_name: 'lodash',
      package_ecosystem: 'npm',
      title: 'Prototype Pollution in lodash',
      status: overrides.status ?? 'open',
      analysis_status: overrides.analysisStatus ?? null,
    })
    .returning({ id: security_findings.id });
  if (!row) throw new Error('Finding insert returned no row');
  findingIds.push(row.id);
  return row.id;
}

async function insertQueueRow(
  findingId: string,
  options: {
    queueStatus?: 'queued' | 'pending' | 'running' | 'failed' | 'completed';
    ownerUserId?: string;
    ownerOrganizationId?: string;
  } = {}
): Promise<void> {
  const queueStatus = options.queueStatus ?? 'pending';
  const claimed = queueStatus === 'pending' || queueStatus === 'running';
  await db.insert(security_analysis_queue).values({
    finding_id: findingId,
    owned_by_user_id: options.ownerOrganizationId ? null : (options.ownerUserId ?? userId),
    owned_by_organization_id: options.ownerOrganizationId ?? null,
    queue_status: queueStatus,
    severity_rank: 1,
    claim_token: claimed ? randomUUID() : null,
    queued_at: new Date().toISOString(),
    claimed_at: claimed ? new Date().toISOString() : null,
    claimed_by_job_id: claimed ? 'test-job' : null,
  });
}

beforeAll(async () => {
  const user = await insertTestUser();
  userId = user.id;
  owner = { userId: user.id };
});

afterEach(async () => {
  if (findingIds.length > 0) {
    const ids = findingIds.splice(0, findingIds.length);
    await db
      .delete(security_analysis_queue)
      .where(inArray(security_analysis_queue.finding_id, ids));
    await db.delete(security_findings).where(inArray(security_findings.id, ids));
  }
  await db
    .delete(security_analysis_owner_state)
    .where(eq(security_analysis_owner_state.owned_by_user_id, userId));
  if (organizationIds.length > 0) {
    const ids = organizationIds.splice(0, organizationIds.length);
    await db
      .delete(security_analysis_owner_state)
      .where(inArray(security_analysis_owner_state.owned_by_organization_id, ids));
    await db.delete(organizations).where(inArray(organizations.id, ids));
  }
});

afterAll(async () => {
  // The shared workerSetup afterAll closes connections via
  // closeAllDrizzleConnections(); no per-file pool.end here.
});

describe('tryReserveAnalysisStartSlot', () => {
  it('reserves a slot and flips the finding to pending', async () => {
    const findingId = await insertFinding({});

    const reservation = await tryReserveAnalysisStartSlot(owner, findingId);

    expect(reservation).toEqual({ reserved: true });
    const [row] = await db
      .select({ analysisStatus: security_findings.analysis_status })
      .from(security_findings)
      .where(eq(security_findings.id, findingId));
    expect(row.analysisStatus).toBe('pending');
  });

  it('rejects with cap when the owner is at the concurrent limit and leaves the finding untouched', async () => {
    for (let i = 0; i < SECURITY_ANALYSIS_OWNER_CAP; i += 1) {
      await insertFinding({ analysisStatus: 'running' });
    }
    const findingId = await insertFinding({});

    const reservation = await tryReserveAnalysisStartSlot(owner, findingId);

    expect(reservation).toMatchObject({ reserved: false, reason: 'cap' });
    if (!reservation.reserved && reservation.reason === 'cap') {
      expect(reservation.currentCount).toBe(SECURITY_ANALYSIS_OWNER_CAP);
      expect(reservation.limit).toBe(SECURITY_ANALYSIS_OWNER_CAP);
    }
    const [row] = await db
      .select({ analysisStatus: security_findings.analysis_status })
      .from(security_findings)
      .where(eq(security_findings.id, findingId));
    expect(row.analysisStatus).toBeNull();
  });

  it('serializes parallel reservations so the owner count never exceeds the cap', async () => {
    // One slot in use; cap 3 → exactly two more reservations can win.
    await insertFinding({ analysisStatus: 'running' });
    const first = await insertFinding({});
    const second = await insertFinding({});
    const third = await insertFinding({});

    const results = await Promise.all([
      tryReserveAnalysisStartSlot(owner, first),
      tryReserveAnalysisStartSlot(owner, second),
      tryReserveAnalysisStartSlot(owner, third),
    ]);

    const reserved = results.filter(result => result.reserved);
    const rejected = results.filter(result => !result.reserved);
    expect(reserved).toHaveLength(SECURITY_ANALYSIS_OWNER_CAP - 1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({ reserved: false, reason: 'cap' });

    const inflight = await db
      .select({ id: security_findings.id })
      .from(security_findings)
      .where(
        and(
          eq(security_findings.owned_by_user_id, userId),
          inArray(security_findings.analysis_status, ['pending', 'running'])
        )
      );
    // 1 pre-seeded running + the reservations that won.
    expect(inflight).toHaveLength(SECURITY_ANALYSIS_OWNER_CAP);
  });

  it('rejects a same-finding concurrent reservation exactly once', async () => {
    const findingId = await insertFinding({});

    const results = await Promise.all([
      tryReserveAnalysisStartSlot(owner, findingId),
      tryReserveAnalysisStartSlot(owner, findingId),
    ]);

    const reserved = results.filter(result => result.reserved);
    const lost = results.filter(result => !result.reserved);
    expect(reserved).toHaveLength(1);
    expect(lost).toEqual([{ reserved: false, reason: 'in_progress' }]);
  });

  it('rejects with in_progress when the finding already has a live analysis', async () => {
    const findingId = await insertFinding({ analysisStatus: 'running' });

    const reservation = await tryReserveAnalysisStartSlot(owner, findingId);

    expect(reservation).toEqual({ reserved: false, reason: 'in_progress' });
  });

  it('takes the lease from a failed previous analysis', async () => {
    const findingId = await insertFinding({ analysisStatus: 'failed' });

    const reservation = await tryReserveAnalysisStartSlot(owner, findingId);

    expect(reservation).toEqual({ reserved: true });
  });
});

describe('inflight analysis counting under the owner lock', () => {
  it('counts a finding with both an active status and active queue row once', async () => {
    const running = await insertFinding({ analysisStatus: 'running' });
    await insertQueueRow(running, { queueStatus: 'pending' });
    const target = await insertFinding({});

    const reservation = await tryReserveAnalysisStartSlot(owner, target, 1);

    expect(reservation).toEqual({
      reserved: false,
      reason: 'cap',
      currentCount: 1,
      limit: 1,
    });
  });

  it('counts an active queue claim while the finding status is still null', async () => {
    const queued = await insertFinding({});
    await insertQueueRow(queued, { queueStatus: 'running' });
    const target = await insertFinding({});

    const reservation = await tryReserveAnalysisStartSlot(owner, target, 1);

    expect(reservation).toEqual({
      reserved: false,
      reason: 'cap',
      currentCount: 1,
      limit: 1,
    });
  });

  it.each(['completed', 'failed'] as const)(
    'does not count a %s finding with an active queue row',
    async analysisStatus => {
      const done = await insertFinding({ analysisStatus });
      await insertQueueRow(done, { queueStatus: 'pending' });
      const target = await insertFinding({});

      const reservation = await tryReserveAnalysisStartSlot(owner, target, 1);

      expect(reservation).toEqual({ reserved: true });
    }
  );

  it.each(['queued', 'completed', 'failed'] as const)(
    'does not count a null finding whose queue row is %s',
    async queueStatus => {
      const finding = await insertFinding({});
      await insertQueueRow(finding, { queueStatus });
      const target = await insertFinding({});

      const reservation = await tryReserveAnalysisStartSlot(owner, target, 1);

      expect(reservation).toEqual({ reserved: true });
    }
  );

  it('counts active findings for organization owners once', async () => {
    const organization = await createTestOrganization(`Reservation ${randomUUID()}`, userId, 0);
    organizationIds.push(organization.id);
    const running = await insertFinding({
      analysisStatus: 'running',
      organizationId: organization.id,
    });
    await insertQueueRow(running, { queueStatus: 'pending', ownerOrganizationId: organization.id });
    const target = await insertFinding({ organizationId: organization.id });

    const reservation = await tryReserveAnalysisStartSlot(
      { organizationId: organization.id },
      target,
      1
    );

    expect(reservation).toEqual({
      reserved: false,
      reason: 'cap',
      currentCount: 1,
      limit: 1,
    });
  });

  it('ignores queue rows owned by another owner', async () => {
    const otherUser = await insertTestUser();
    const otherFinding = await insertFinding({ ownerUserId: otherUser.id });
    await insertQueueRow(otherFinding, { queueStatus: 'pending', ownerUserId: otherUser.id });
    const ownedFinding = await insertFinding({});
    await insertQueueRow(ownedFinding, { queueStatus: 'pending', ownerUserId: otherUser.id });
    const target = await insertFinding({});

    const reservation = await tryReserveAnalysisStartSlot(owner, target, 1);

    expect(reservation).toEqual({ reserved: true });
  });

  it('excludes a running restarted finding from the inflight count', async () => {
    const restarted = await insertFinding({ analysisStatus: 'running' });
    await insertQueueRow(restarted, { queueStatus: 'pending' });
    await insertFinding({ analysisStatus: 'running' });

    const reservation = await tryReserveAnalysisRestartSlot(owner, restarted, 1);

    expect(reservation).toEqual({
      reserved: false,
      reason: 'cap',
      currentCount: 1,
      limit: 1,
    });
  });

  it('excludes a queue-only restarted finding', async () => {
    const restarted = await insertFinding({});
    await insertQueueRow(restarted, { queueStatus: 'pending' });

    const reservation = await tryReserveAnalysisRestartSlot(owner, restarted, 1);

    expect(reservation).toEqual({ reserved: true });
  });
});

describe('canStartAnalysis', () => {
  it('returns the active finding ids alongside the running count', async () => {
    const pending = await insertFinding({ analysisStatus: 'pending' });
    const running = await insertFinding({ analysisStatus: 'running' });
    const completed = await insertFinding({ analysisStatus: 'completed' });
    const untouched = await insertFinding({});

    const result = await canStartAnalysis(owner);

    expect(result.currentCount).toBe(2);
    expect(result.limit).toBe(SECURITY_ANALYSIS_OWNER_CAP);
    expect([...result.activeAnalysisFindingIds].sort()).toEqual([pending, running].sort());
    expect(result.activeAnalysisFindingIds).not.toContain(completed);
    expect(result.activeAnalysisFindingIds).not.toContain(untouched);
  });
});

describe('tryReserveAnalysisRestartSlot', () => {
  it('allows a restart below the cap and writes no state', async () => {
    const restarted = await insertFinding({ analysisStatus: 'running' });
    for (let i = 0; i < SECURITY_ANALYSIS_OWNER_CAP - 1; i += 1) {
      await insertFinding({ analysisStatus: 'running' });
    }

    const reservation = await tryReserveAnalysisRestartSlot(owner, restarted);

    expect(reservation).toEqual({ reserved: true });
    const [row] = await db
      .select({ analysisStatus: security_findings.analysis_status })
      .from(security_findings)
      .where(eq(security_findings.id, restarted));
    expect(row.analysisStatus).toBe('running');
  });

  it('rejects a restart when the other inflight findings fill the cap', async () => {
    const restarted = await insertFinding({ analysisStatus: 'running' });
    for (let i = 0; i < SECURITY_ANALYSIS_OWNER_CAP; i += 1) {
      await insertFinding({ analysisStatus: 'running' });
    }

    const reservation = await tryReserveAnalysisRestartSlot(owner, restarted);

    expect(reservation).toMatchObject({ reserved: false, reason: 'cap' });
    if (!reservation.reserved && reservation.reason === 'cap') {
      expect(reservation.currentCount).toBe(SECURITY_ANALYSIS_OWNER_CAP);
    }
  });

  it('serializes restart validation against parallel slot reservations', async () => {
    // Cap 3: one running + one pending reservation leaves no room; a restart
    // started concurrently with the reservation must observe one of the two
    // outcomes, never both passing with four inflight.
    await insertFinding({ analysisStatus: 'running' });
    const restarted = await insertFinding({ analysisStatus: 'running' });
    const starting = await insertFinding({});

    const [restartResult, startResult] = await Promise.all([
      tryReserveAnalysisRestartSlot(owner, restarted),
      tryReserveAnalysisStartSlot(owner, starting),
    ]);

    // Both reserve at most one slot each on top of the two running rows, so
    // the total stays at or below the cap.
    const [inflightRow] = await db
      .select({ analysisStatus: security_findings.analysis_status })
      .from(security_findings)
      .where(eq(security_findings.id, starting));
    if (startResult.reserved) {
      expect(inflightRow.analysisStatus).toBe('pending');
    } else {
      expect(startResult).toMatchObject({ reserved: false });
    }
    expect(restartResult.reserved).toBe(true);

    const inflight = await db
      .select({ id: security_findings.id })
      .from(security_findings)
      .where(
        and(
          eq(security_findings.owned_by_user_id, userId),
          inArray(security_findings.analysis_status, ['pending', 'running'])
        )
      );
    expect(inflight.length).toBeLessThanOrEqual(SECURITY_ANALYSIS_OWNER_CAP);
  });

  it('admits every sequential restart of the same running finding without consuming extra slots', async () => {
    const restarted = await insertFinding({ analysisStatus: 'running' });

    for (let i = 0; i < 5; i += 1) {
      await expect(tryReserveAnalysisRestartSlot(owner, restarted)).resolves.toEqual({
        reserved: true,
      });
    }

    const [row] = await db
      .select({ analysisStatus: security_findings.analysis_status })
      .from(security_findings)
      .where(eq(security_findings.id, restarted));
    expect(row.analysisStatus).toBe('running');

    const inflight = await db
      .select({ id: security_findings.id })
      .from(security_findings)
      .where(
        and(
          eq(security_findings.owned_by_user_id, userId),
          inArray(security_findings.analysis_status, ['pending', 'running'])
        )
      );
    expect(inflight).toHaveLength(1);
  });
});

describe('tryAcquireAnalysisStartLease', () => {
  it('flips an open unanalyzed finding to pending via the shared predicate', async () => {
    const findingId = await insertFinding({});

    const acquired = await tryAcquireAnalysisStartLease(findingId);

    expect(acquired).toBe(true);
    const [row] = await db
      .select({ analysisStatus: security_findings.analysis_status })
      .from(security_findings)
      .where(eq(security_findings.id, findingId));
    expect(row.analysisStatus).toBe('pending');
  });

  it('rejects a closed finding', async () => {
    const findingId = await insertFinding({ status: 'fixed' });

    const acquired = await tryAcquireAnalysisStartLease(findingId);

    expect(acquired).toBe(false);
    const [row] = await db
      .select({ analysisStatus: security_findings.analysis_status })
      .from(security_findings)
      .where(eq(security_findings.id, findingId));
    expect(row.analysisStatus).toBeNull();
  });
});

describe('releaseAnalysisStartReservation', () => {
  it('clears a pending reservation and restores the finding to startable state', async () => {
    const findingId = await insertFinding({});

    await tryReserveAnalysisStartSlot(owner, findingId);
    await releaseAnalysisStartReservation(findingId);

    const [row] = await db
      .select({ analysisStatus: security_findings.analysis_status })
      .from(security_findings)
      .where(eq(security_findings.id, findingId));
    expect(row.analysisStatus).toBeNull();
  });

  it('leaves the finding alone when a queue row owns it', async () => {
    const findingId = await insertFinding({});
    await tryReserveAnalysisStartSlot(owner, findingId);
    await db.insert(security_analysis_queue).values({
      finding_id: findingId,
      owned_by_user_id: userId,
      queue_status: 'pending',
      severity_rank: 1,
      claim_token: randomUUID(),
      queued_at: new Date().toISOString(),
      claimed_at: new Date().toISOString(),
      claimed_by_job_id: 'test-job',
    });

    await releaseAnalysisStartReservation(findingId);

    const [row] = await db
      .select({ analysisStatus: security_findings.analysis_status })
      .from(security_findings)
      .where(eq(security_findings.id, findingId));
    expect(row.analysisStatus).toBe('pending');
  });

  it('does not clear a running analysis', async () => {
    const findingId = await insertFinding({ analysisStatus: 'running' });

    await releaseAnalysisStartReservation(findingId);

    const [row] = await db
      .select({ analysisStatus: security_findings.analysis_status })
      .from(security_findings)
      .where(eq(security_findings.id, findingId));
    expect(row.analysisStatus).toBe('running');
  });
});
