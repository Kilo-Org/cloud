import { describe, expect, it, vi } from 'vitest';
import {
  SUPERSEDED_AUDIT_EVENT_BATCH_SIZE,
  supersedeDuplicateFindingsInRepositories,
} from './security-finding-supersession.js';

const USER_OWNER = { type: 'user' as const, userId: 'user-1' };
const ORG_OWNER = {
  type: 'organization' as const,
  organizationId: '00000000-0000-4000-8000-000000000003',
};

function makeSupersededRow(
  index: number,
  overrides: Partial<Record<string, unknown>> = {}
): Record<string, unknown> {
  const suffix = String(index).padStart(12, '0');
  return {
    findingId: `00000000-0000-4000-8000-${suffix}`,
    wasInserted: false,
    previousStatus: 'open',
    previousSeverity: 'high',
    effectiveStatus: 'ignored',
    effectiveSeverity: 'high',
    findingCreatedAt: '2026-06-01T10:00:00.000Z',
    ownedByUserId: 'user-1',
    ownedByOrganizationId: null,
    source: 'dependabot',
    sourceId: String(1000 + index),
    repoFullName: 'acme/api',
    title: 'Prototype Pollution in lodash',
    packageName: 'lodash',
    packageEcosystem: 'npm',
    manifestPath: 'package.json',
    patchedVersion: '4.17.21',
    ghsaId: 'GHSA-xxxx-yyyy-zzzz',
    cveId: null,
    cweIds: null,
    cvssScore: null,
    dependabotHtmlUrl: null,
    firstDetectedAt: '2026-06-01T10:00:00.000Z',
    fixedAt: null,
    slaDueAt: '2026-06-08T10:00:00.000Z',
    canonicalFindingId: '00000000-0000-4000-8000-000000000002',
    ...overrides,
  };
}

function createSupersessionDb(
  rows: Array<Record<string, unknown>>,
  options: { throwOnInsert?: Error } = {}
) {
  const inserts: Array<Array<Record<string, unknown>>> = [];
  const db = {
    execute: async () => ({ rows }),
    insert: () => ({
      values: (values: Record<string, unknown> | Array<Record<string, unknown>>) => {
        if (options.throwOnInsert) throw options.throwOnInsert;
        const batch = Array.isArray(values) ? values : [values];
        inserts.push(batch);
        return {
          onConflictDoNothing: () => ({
            returning: async () => batch.map((_, index) => ({ id: `audit-${index}` })),
          }),
        };
      },
    }),
  };
  return {
    db: db as unknown as Parameters<typeof supersedeDuplicateFindingsInRepositories>[0],
    inserts,
  };
}

describe('supersedeDuplicateFindingsInRepositories', () => {
  it('does not insert audit events or allocate a timestamp when nothing is superseded', async () => {
    const { db, inserts } = createSupersessionDb([]);
    const toISOString = vi.spyOn(Date.prototype, 'toISOString');

    const result = await supersedeDuplicateFindingsInRepositories(db, {
      owner: USER_OWNER,
      repoFullNames: ['acme/api'],
    });

    expect(result).toEqual([]);
    expect(inserts).toHaveLength(0);
    expect(toISOString).not.toHaveBeenCalled();
    toISOString.mockRestore();
  });

  it('writes multiple superseded findings in a single batched insert with identical payloads', async () => {
    const rows = [makeSupersededRow(1), makeSupersededRow(2)];
    const { db, inserts } = createSupersessionDb(rows);

    const result = await supersedeDuplicateFindingsInRepositories(db, {
      owner: USER_OWNER,
      repoFullNames: ['acme/api'],
    });

    expect(result).toHaveLength(2);
    expect(inserts).toHaveLength(1);
    const batch = inserts[0]!;
    expect(batch).toHaveLength(2);
    expect(new Set(batch.map(row => row.occurred_at)).size).toBe(1);

    const first = batch[0]!;
    expect(first).toMatchObject({
      owned_by_user_id: 'user-1',
      owned_by_organization_id: null,
      actor_type: 'system',
      action: 'security.finding.superseded',
      source_context: 'security_sync',
      resource_type: 'security_finding',
      resource_id: '00000000-0000-4000-8000-000000000001',
      before_state: { status: 'open' },
      after_state: {
        status: 'ignored',
        reason_code: 'superseded',
        canonical_finding_id: '00000000-0000-4000-8000-000000000002',
      },
      metadata: {
        repo_full_name: 'acme/api',
        source_alert_number: '1001',
      },
      event_key:
        'security_finding_audit:v1:user%3Auser-1:00000000-0000-4000-8000-000000000001:security.finding.superseded:00000000-0000-4000-8000-000000000002',
    });
    expect(first.finding_snapshot).toMatchObject({
      finding_id: '00000000-0000-4000-8000-000000000001',
      canonical_finding_id: '00000000-0000-4000-8000-000000000002',
    });

    const second = batch[1]!;
    expect(second).toMatchObject({
      owned_by_user_id: 'user-1',
      owned_by_organization_id: null,
      resource_id: '00000000-0000-4000-8000-000000000002',
    });
    expect(second.event_key).not.toBe(first.event_key);
  });

  it('preserves organization owner columns and payloads', async () => {
    const row = makeSupersededRow(1, {
      ownedByUserId: null,
      ownedByOrganizationId: '00000000-0000-4000-8000-000000000003',
      canonicalFindingId: '00000000-0000-4000-8000-000000000004',
    });
    const { db, inserts } = createSupersessionDb([row]);

    await supersedeDuplicateFindingsInRepositories(db, {
      owner: ORG_OWNER,
      repoFullNames: ['acme/api'],
    });

    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toHaveLength(1);
    expect(inserts[0]![0]).toMatchObject({
      owned_by_user_id: null,
      owned_by_organization_id: '00000000-0000-4000-8000-000000000003',
      action: 'security.finding.superseded',
      event_key:
        'security_finding_audit:v1:organization%3A00000000-0000-4000-8000-000000000003:00000000-0000-4000-8000-000000000001:security.finding.superseded:00000000-0000-4000-8000-000000000004',
    });
    expect(inserts[0]![0]!.finding_snapshot).toMatchObject({
      canonical_finding_id: '00000000-0000-4000-8000-000000000004',
    });
  });

  it('splits large supersession sets into bounded batches', async () => {
    const rowCount = SUPERSEDED_AUDIT_EVENT_BATCH_SIZE + 1;
    const rows = Array.from({ length: rowCount }, (_, index) => makeSupersededRow(index + 1));
    const { db, inserts } = createSupersessionDb(rows);

    const result = await supersedeDuplicateFindingsInRepositories(db, {
      owner: USER_OWNER,
      repoFullNames: ['acme/api'],
    });

    expect(result).toHaveLength(rowCount);
    expect(inserts.map(batch => batch.length)).toEqual([500, 1]);
    expect(inserts[0]![0]!.occurred_at).toBe(inserts[1]![0]!.occurred_at);
    expect(new Set(inserts.flat().map(row => row.event_key)).size).toBe(rowCount);
  });

  it('propagates batch insert failures without swallowing them', async () => {
    const error = new Error('audit write failed');
    const { db } = createSupersessionDb([makeSupersededRow(1)], { throwOnInsert: error });

    await expect(
      supersedeDuplicateFindingsInRepositories(db, {
        owner: USER_OWNER,
        repoFullNames: ['acme/api'],
      })
    ).rejects.toThrow(error);
  });
});
