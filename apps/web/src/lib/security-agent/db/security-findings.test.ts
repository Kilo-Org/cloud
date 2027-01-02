import { describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'crypto';
import { db, pool } from '@kilocode/web-shared/lib/drizzle';
import {
  security_findings,
  security_remediation_attempts,
  security_remediations,
  security_audit_log,
  agent_configs,
  platform_integrations,
} from '@kilocode/db/schema';
import {
  SecurityAuditLogAction,
  SecurityFindingAuditSourceContext,
} from '@kilocode/db/schema-types';
import type { SecurityFindingAnalysis } from '@kilocode/db/schema-types';
import { eq, and, inArray } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import {
  buildSecurityFindingAuditHumanActor,
  buildSecurityFindingAuditSnapshot,
  deriveSecurityFindingAuditEventKey,
} from '@kilocode/worker-utils/security-finding-audit';
import {
  upsertSecurityFinding,
  getLastSyncTime,
  listSecurityFindings,
  getSecurityFindingsSummary,
  getSecurityFindingStatuses,
  deleteFindingsByRepository,
  DELETE_FINDINGS_CHUNK_SIZE,
} from './security-findings';
import type { DependabotAlertRaw, ParsedSecurityFinding, SecurityReviewOwner } from '../core/types';

const rawDependabotAlertFixture: DependabotAlertRaw = {
  number: 1,
  state: 'open',
  dependency: {
    package: {
      ecosystem: 'npm',
      name: 'lodash',
    },
    manifest_path: 'package.json',
    scope: 'runtime',
  },
  security_advisory: {
    ghsa_id: 'GHSA-xxxx-yyyy-zzzz',
    cve_id: 'CVE-2026-0001',
    summary: 'Prototype Pollution in lodash',
    description: 'A prototype pollution vulnerability',
    severity: 'high',
    cvss: {
      score: 7.5,
      vector_string: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H',
    },
    cwes: [
      {
        cwe_id: 'CWE-1321',
        name: 'Improperly Controlled Modification of Object Prototype Attributes',
      },
    ],
  },
  security_vulnerability: {
    vulnerable_version_range: '<4.17.21',
    first_patched_version: {
      identifier: '4.17.21',
    },
  },
  created_at: '2026-01-15T00:00:00.000Z',
  updated_at: '2026-01-15T00:00:00.000Z',
  fixed_at: null,
  dismissed_at: null,
  html_url: 'https://github.com/test/repo/security/dependabot/1',
  url: 'https://api.github.com/repos/test/repo/dependabot/alerts/1',
};

function makeFinding(overrides: Partial<ParsedSecurityFinding> = {}): ParsedSecurityFinding {
  return {
    source: 'dependabot',
    source_id: '1',
    severity: 'high',
    ghsa_id: 'GHSA-xxxx-yyyy-zzzz',
    cve_id: 'CVE-2026-0001',
    package_name: 'lodash',
    package_ecosystem: 'npm',
    vulnerable_version_range: '<4.17.21',
    patched_version: '4.17.21',
    manifest_path: 'package.json',
    title: 'Prototype Pollution in lodash',
    description: 'A prototype pollution vulnerability',
    status: 'open',
    ignored_reason: null,
    ignored_by: null,
    fixed_at: null,
    dependabot_html_url: 'https://github.com/test/repo/security/dependabot/1',
    first_detected_at: '2026-01-15T00:00:00.000Z',
    raw_data: rawDependabotAlertFixture,
    cwe_ids: ['CWE-1321'],
    cvss_score: 7.5,
    dependency_scope: 'runtime',
    ...overrides,
  };
}

function completedAnalysis(suggestedAction: 'dismiss' | 'manual_review'): SecurityFindingAnalysis {
  return {
    analyzedAt: '2026-01-15T00:00:00.000Z',
    triage: {
      suggestedAction,
      confidence: 'high',
      needsSandboxAnalysis: false,
      needsSandboxReasoning: 'Test analysis',
      triageAt: '2026-01-15T00:00:00.000Z',
    },
  };
}

function unknownSandboxAnalysis(): SecurityFindingAnalysis {
  return {
    analyzedAt: '2026-01-15T00:00:00.000Z',
    sandboxAnalysis: {
      isExploitable: 'unknown',
      exploitabilityReasoning: 'Test analysis',
      usageLocations: [],
      suggestedFix: 'Update dependency',
      suggestedAction: 'manual_review',
      summary: 'Test analysis',
      rawMarkdown: 'Test analysis',
      analysisAt: '2026-01-15T00:00:00.000Z',
    },
  };
}

async function insertGithubIntegration(userId: string): Promise<string> {
  const id = randomUUID();
  await db.insert(platform_integrations).values({
    id,
    owned_by_user_id: userId,
    platform: 'github',
    integration_type: 'app',
    platform_installation_id: `test-installation-${randomUUID()}`,
    permissions: { vulnerability_alerts: 'read' },
    integration_status: 'active',
    github_connection_role: 'workflow',
  });
  return id;
}

describe('upsertSecurityFinding', () => {
  it('inserts a new finding and returns wasInserted=true', async () => {
    const user = await insertTestUser();
    const owner: SecurityReviewOwner = { userId: user.id };

    const result = await upsertSecurityFinding({
      ...makeFinding(),
      owner,
      repoFullName: 'test-org/test-repo',
    });

    expect(result.wasInserted).toBe(true);
    expect(result.findingId).toBeTruthy();
    expect(result.previousStatus).toBeNull();

    const [row] = await db
      .select()
      .from(security_findings)
      .where(eq(security_findings.id, result.findingId));

    expect(row.severity).toBe('high');
    expect(row.package_name).toBe('lodash');
    expect(row.owned_by_user_id).toBe(user.id);
    expect(row.status).toBe('open');
  });

  it('updates an existing finding and returns wasInserted=false with previousStatus', async () => {
    const user = await insertTestUser();
    const owner: SecurityReviewOwner = { userId: user.id };
    const repo = 'test-org/update-repo';

    const first = await upsertSecurityFinding({
      ...makeFinding({ source_id: '10' }),
      owner,
      repoFullName: repo,
    });
    expect(first.wasInserted).toBe(true);

    const second = await upsertSecurityFinding({
      ...makeFinding({
        source_id: '10',
        status: 'fixed',
        severity: 'critical',
        package_name: 'lodash-es',
        package_ecosystem: 'npm-v2',
        manifest_path: 'apps/web/package.json',
      }),
      owner,
      repoFullName: repo,
    });

    expect(second.wasInserted).toBe(false);
    expect(second.findingId).toBe(first.findingId);
    expect(second.previousStatus).toBe('open');

    const [row] = await db
      .select()
      .from(security_findings)
      .where(eq(security_findings.id, first.findingId));

    expect(row.status).toBe('fixed');
    expect(row.severity).toBe('critical');
    expect(row.package_name).toBe('lodash-es');
    expect(row.package_ecosystem).toBe('npm-v2');
    expect(row.manifest_path).toBe('apps/web/package.json');
  });

  it('returns the same row for concurrent first upserts on the same source key', async () => {
    const user = await insertTestUser();
    const owner: SecurityReviewOwner = { userId: user.id };
    const repo = 'test-org/concurrent-upsert-repo';

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        upsertSecurityFinding({
          ...makeFinding({ source_id: '11' }),
          owner,
          repoFullName: repo,
        })
      )
    );

    const insertedResults = results.filter(result => result.wasInserted);
    const updatedResults = results.filter(result => !result.wasInserted);

    expect(new Set(results.map(result => result.findingId)).size).toBe(1);
    expect(insertedResults).toHaveLength(1);
    expect(insertedResults[0]?.previousStatus).toBeNull();
    expect(updatedResults.map(result => result.previousStatus)).toEqual([
      'open',
      'open',
      'open',
      'open',
    ]);
    expect(updatedResults.map(result => result.effectiveStatus)).toEqual([
      'open',
      'open',
      'open',
      'open',
    ]);

    const rows = await db
      .select()
      .from(security_findings)
      .where(
        and(
          eq(security_findings.repo_full_name, repo),
          eq(security_findings.source, 'dependabot'),
          eq(security_findings.source_id, '11')
        )
      );

    expect(rows).toHaveLength(1);
  });

  it('does not let a stale first-insert racer overwrite the winner', async () => {
    const user = await insertTestUser();
    const owner: SecurityReviewOwner = { userId: user.id };
    const repo = 'test-org/stale-first-insert-race-repo';
    const sourceId = '13';
    const client = await pool.connect();

    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO security_findings (
          owned_by_user_id,
          repo_full_name,
          source,
          source_id,
          severity,
          package_name,
          package_ecosystem,
          title,
          status,
          fixed_at,
          raw_data
        ) VALUES ($1, $2, 'dependabot', $3, 'critical', 'lodash', 'npm', 'Prototype Pollution in lodash', 'fixed', $4, $5::jsonb)`,
        [
          user.id,
          repo,
          sourceId,
          '2026-01-16T00:00:00.000Z',
          JSON.stringify({ ...rawDependabotAlertFixture, state: 'fixed' }),
        ]
      );

      const staleUpsert = upsertSecurityFinding({
        ...makeFinding({ source_id: sourceId, status: 'open', severity: 'high' }),
        owner,
        repoFullName: repo,
      });

      await new Promise(resolve => setTimeout(resolve, 50));
      await client.query('COMMIT');

      const result = await staleUpsert;

      expect(result.wasInserted).toBe(false);
      expect(result.previousStatus).toBe('fixed');
      expect(result.effectiveStatus).toBe('fixed');

      const [row] = await db
        .select()
        .from(security_findings)
        .where(
          and(
            eq(security_findings.repo_full_name, repo),
            eq(security_findings.source, 'dependabot'),
            eq(security_findings.source_id, sourceId)
          )
        );

      expect(row.status).toBe('fixed');
      expect(row.severity).toBe('critical');
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });

  it('preserves superseded status fields while refreshing sync metadata', async () => {
    const user = await insertTestUser();
    const owner: SecurityReviewOwner = { userId: user.id };
    const repo = 'test-org/superseded-preserve-repo';

    const first = await upsertSecurityFinding({
      ...makeFinding({ source_id: '12' }),
      owner,
      repoFullName: repo,
    });

    await db
      .update(security_findings)
      .set({
        status: 'ignored',
        ignored_reason: `superseded:${first.findingId}`,
        ignored_by: 'system',
      })
      .where(eq(security_findings.id, first.findingId));

    const second = await upsertSecurityFinding({
      ...makeFinding({ source_id: '12', status: 'open', severity: 'critical' }),
      owner,
      repoFullName: repo,
    });

    expect(second.wasInserted).toBe(false);
    expect(second.previousStatus).toBe('ignored');
    expect(second.effectiveStatus).toBe('ignored');

    const [row] = await db
      .select()
      .from(security_findings)
      .where(eq(security_findings.id, first.findingId));

    expect(row.status).toBe('ignored');
    expect(row.ignored_reason).toBe(`superseded:${first.findingId}`);
    expect(row.ignored_by).toBe('system');
    expect(row.severity).toBe('critical');
  });

  it('uses owner + repo_full_name + source + source_id as the unique key', async () => {
    const user = await insertTestUser();
    const owner: SecurityReviewOwner = { userId: user.id };
    const otherUser = await insertTestUser();
    const otherOwner: SecurityReviewOwner = { userId: otherUser.id };
    const repo = 'test-org/unique-key-repo';

    const a = await upsertSecurityFinding({
      ...makeFinding({ source_id: '20' }),
      owner,
      repoFullName: repo,
    });
    const b = await upsertSecurityFinding({
      ...makeFinding({ source_id: '21' }),
      owner,
      repoFullName: repo,
    });
    const c = await upsertSecurityFinding({
      ...makeFinding({ source_id: '20', severity: 'critical' }),
      owner: otherOwner,
      repoFullName: repo,
    });

    expect(a.findingId).not.toBe(b.findingId);
    expect(a.findingId).not.toBe(c.findingId);
    expect(a.wasInserted).toBe(true);
    expect(b.wasInserted).toBe(true);
    expect(c.wasInserted).toBe(true);

    const rows = await db
      .select()
      .from(security_findings)
      .where(
        and(
          eq(security_findings.repo_full_name, repo),
          eq(security_findings.owned_by_user_id, user.id)
        )
      );

    expect(rows).toHaveLength(2);

    const otherRows = await db
      .select()
      .from(security_findings)
      .where(
        and(
          eq(security_findings.repo_full_name, repo),
          eq(security_findings.owned_by_user_id, otherUser.id)
        )
      );
    expect(otherRows).toHaveLength(1);
  });

  it('handles null cwe_ids without serialization error', async () => {
    const user = await insertTestUser();
    const owner: SecurityReviewOwner = { userId: user.id };

    const result = await upsertSecurityFinding({
      ...makeFinding({ source_id: '30', cwe_ids: null }),
      owner,
      repoFullName: 'test-org/null-cwe-repo',
    });

    expect(result.wasInserted).toBe(true);

    const [row] = await db
      .select({ cwe_ids: security_findings.cwe_ids })
      .from(security_findings)
      .where(eq(security_findings.id, result.findingId));

    expect(row.cwe_ids).toBeNull();
  });

  it('relinks a NULL platform_integration_id when supplied', async () => {
    const user = await insertTestUser();
    const owner: SecurityReviewOwner = { userId: user.id };
    const integrationId = await insertGithubIntegration(user.id);
    const first = await upsertSecurityFinding({
      ...makeFinding({ source_id: '31' }),
      owner,
      repoFullName: 'test-org/relink-null-repo',
    });

    await upsertSecurityFinding({
      ...makeFinding({ source_id: '31' }),
      owner,
      repoFullName: 'test-org/relink-null-repo',
      platformIntegrationId: integrationId,
    });

    const [row] = await db
      .select({ platformIntegrationId: security_findings.platform_integration_id })
      .from(security_findings)
      .where(eq(security_findings.id, first.findingId));
    expect(row?.platformIntegrationId).toBe(integrationId);
  });

  it('updates platform_integration_id when supplied with a new integration', async () => {
    const user = await insertTestUser();
    const owner: SecurityReviewOwner = { userId: user.id };
    const integrationA = await insertGithubIntegration(user.id);
    const integrationB = await insertGithubIntegration(user.id);
    const first = await upsertSecurityFinding({
      ...makeFinding({ source_id: '32' }),
      owner,
      repoFullName: 'test-org/relink-changed-repo',
      platformIntegrationId: integrationA,
    });

    await upsertSecurityFinding({
      ...makeFinding({ source_id: '32' }),
      owner,
      repoFullName: 'test-org/relink-changed-repo',
      platformIntegrationId: integrationB,
    });

    const [row] = await db
      .select({ platformIntegrationId: security_findings.platform_integration_id })
      .from(security_findings)
      .where(eq(security_findings.id, first.findingId));
    expect(row?.platformIntegrationId).toBe(integrationB);
  });

  it('preserves platform_integration_id when omitted on an existing finding', async () => {
    const user = await insertTestUser();
    const owner: SecurityReviewOwner = { userId: user.id };
    const integrationId = await insertGithubIntegration(user.id);
    const first = await upsertSecurityFinding({
      ...makeFinding({ source_id: '33' }),
      owner,
      repoFullName: 'test-org/relink-omitted-repo',
      platformIntegrationId: integrationId,
    });

    await upsertSecurityFinding({
      ...makeFinding({ source_id: '33', severity: 'critical' }),
      owner,
      repoFullName: 'test-org/relink-omitted-repo',
    });

    const [row] = await db
      .select({ platformIntegrationId: security_findings.platform_integration_id })
      .from(security_findings)
      .where(eq(security_findings.id, first.findingId));
    expect(row?.platformIntegrationId).toBe(integrationId);
  });
});

describe('listSecurityFindings', () => {
  it('returns only findings owned by the requested owner, even for a shared repository', async () => {
    const userA = await insertTestUser();
    const userB = await insertTestUser();
    const sharedRepo = `shared-org/repo-${randomUUID()}`;

    const own = await upsertSecurityFinding({
      ...makeFinding({ source_id: '1' }),
      owner: { userId: userA.id },
      repoFullName: sharedRepo,
    });
    await upsertSecurityFinding({
      ...makeFinding({ source_id: '2' }),
      owner: { userId: userB.id },
      repoFullName: sharedRepo,
    });

    const unfiltered = await listSecurityFindings({ owner: { userId: userA.id } });
    expect(unfiltered.findings.map(finding => finding.id)).toEqual([own.findingId]);
    expect(unfiltered.totalCount).toBe(1);

    const byRepo = await listSecurityFindings({
      owner: { userId: userA.id },
      repoFullName: sharedRepo,
    });
    expect(byRepo.findings.map(finding => finding.id)).toEqual([own.findingId]);
    expect(byRepo.totalCount).toBe(1);
  });

  it('projects only raw_data.updated_at on list rows', async () => {
    const user = await insertTestUser();
    const repoFullName = `test-org/raw-projection-${randomUUID()}`;
    const created = await upsertSecurityFinding({
      ...makeFinding(),
      owner: { userId: user.id },
      repoFullName,
    });

    const result = await listSecurityFindings({
      owner: { userId: user.id },
      repoFullName,
    });

    expect(result.findings).toHaveLength(1);
    const finding = result.findings[0]!;
    expect(finding.id).toBe(created.findingId);
    expect(finding.raw_data).toEqual({ updated_at: rawDependabotAlertFixture.updated_at });
  });

  it.each([
    ['safe_to_dismiss', 'dismiss'],
    ['needs_review', 'manual_review'],
  ] as const)(
    'keeps %s scoped before applying the unknown sandbox result',
    async (outcomeFilter, suggestedAction) => {
      const user = await insertTestUser();
      const otherUser = await insertTestUser();
      const ownRepo = `test-org/${outcomeFilter}-${randomUUID()}`;
      const foreignRepo = `test-org/foreign-${randomUUID()}`;

      const own = await upsertSecurityFinding({
        ...makeFinding({ source_id: `own-${outcomeFilter}` }),
        owner: { userId: user.id },
        repoFullName: ownRepo,
      });
      const foreign = await upsertSecurityFinding({
        ...makeFinding({
          source_id: `foreign-${outcomeFilter}`,
          severity: 'low',
          status: 'fixed',
        }),
        owner: { userId: otherUser.id },
        repoFullName: foreignRepo,
      });

      await db
        .update(security_findings)
        .set({ analysis_status: 'completed', analysis: completedAnalysis(suggestedAction) })
        .where(eq(security_findings.id, own.findingId));
      await db
        .update(security_findings)
        .set({ analysis_status: 'completed', analysis: unknownSandboxAnalysis() })
        .where(eq(security_findings.id, foreign.findingId));

      const result = await listSecurityFindings({
        owner: { userId: user.id },
        repoFullName: ownRepo,
        status: 'open',
        severity: 'high',
        outcomeFilter,
      });

      expect(result.findings.map(finding => finding.id)).toEqual([own.findingId]);
      expect(result.totalCount).toBe(1);

      const emptyPage = await listSecurityFindings({
        owner: { userId: user.id },
        repoFullName: ownRepo,
        status: 'open',
        severity: 'high',
        outcomeFilter,
        limit: 1,
        offset: 1,
      });

      expect(emptyPage.findings).toEqual([]);
      expect(emptyPage.totalCount).toBe(1);
    }
  );

  it('executes a single query for populated and empty pages with JSONB outcome filters', async () => {
    const user = await insertTestUser();
    const repoFullName = `test-org/single-query-${randomUUID()}`;
    const created = await upsertSecurityFinding({
      ...makeFinding({ source_id: 'single-query-1' }),
      owner: { userId: user.id },
      repoFullName,
    });
    await db
      .update(security_findings)
      .set({ analysis_status: 'completed', analysis: completedAnalysis('dismiss') })
      .where(eq(security_findings.id, created.findingId));

    const querySpy = jest.spyOn(pool, 'query');
    try {
      const populated = await listSecurityFindings({
        owner: { userId: user.id },
        repoFullName,
        outcomeFilter: 'safe_to_dismiss',
      });

      expect(querySpy).toHaveBeenCalledTimes(1);
      expect(populated.findings.map(finding => finding.id)).toEqual([created.findingId]);
      expect(populated.totalCount).toBe(1);

      querySpy.mockClear();

      const outOfRange = await listSecurityFindings({
        owner: { userId: user.id },
        repoFullName,
        outcomeFilter: 'safe_to_dismiss',
        limit: 1,
        offset: 5,
      });

      expect(querySpy).toHaveBeenCalledTimes(1);
      expect(outOfRange.findings).toEqual([]);
      expect(outOfRange.totalCount).toBe(1);
    } finally {
      querySpy.mockRestore();
    }
  });

  it('rejects unknown status and outcome filters at runtime instead of returning unfiltered rows', async () => {
    const user = await insertTestUser();

    await expect(
      listSecurityFindings({
        owner: { userId: user.id },
        status: 'unknown' as never,
      })
    ).rejects.toThrow('Unknown security finding status filter');

    await expect(
      listSecurityFindings({
        owner: { userId: user.id },
        outcomeFilter: 'unknown' as never,
      })
    ).rejects.toThrow('Unknown security finding outcome filter');
  });

  it('maps the closed status filter to fixed and ignored findings', async () => {
    const user = await insertTestUser();
    const repoFullName = `test-org/closed-filter-${randomUUID()}`;
    const open = await upsertSecurityFinding({
      ...makeFinding({ source_id: 'closed-open', status: 'open' }),
      owner: { userId: user.id },
      repoFullName,
    });
    const fixed = await upsertSecurityFinding({
      ...makeFinding({ source_id: 'closed-fixed', status: 'fixed' }),
      owner: { userId: user.id },
      repoFullName,
    });
    const ignored = await upsertSecurityFinding({
      ...makeFinding({ source_id: 'closed-ignored', status: 'ignored' }),
      owner: { userId: user.id },
      repoFullName,
    });

    const result = await listSecurityFindings({
      owner: { userId: user.id },
      repoFullName,
      status: 'closed',
    });

    expect(result.findings.map(finding => finding.id).sort()).toEqual(
      [fixed.findingId, ignored.findingId].sort()
    );
    expect(result.findings.map(finding => finding.id)).not.toContain(open.findingId);
    expect(result.totalCount).toBe(2);
  });

  it('preserves totalCount, sorting, and null raw_data across edge cases', async () => {
    const user = await insertTestUser();
    const repoFullName = `test-org/list-edge-cases-${randomUUID()}`;
    const low = await upsertSecurityFinding({
      ...makeFinding({ source_id: 'edge-low', severity: 'low' }),
      owner: { userId: user.id },
      repoFullName,
    });
    const critical = await upsertSecurityFinding({
      ...makeFinding({ source_id: 'edge-critical', severity: 'critical' }),
      owner: { userId: user.id },
      repoFullName,
    });

    await db
      .update(security_findings)
      .set({ sla_due_at: '2026-01-01T00:00:00.000Z' })
      .where(eq(security_findings.id, low.findingId));
    await db
      .update(security_findings)
      .set({ sla_due_at: '2026-02-01T00:00:00.000Z', raw_data: null })
      .where(eq(security_findings.id, critical.findingId));

    const severityDesc = await listSecurityFindings({
      owner: { userId: user.id },
      repoFullName,
      sortBy: 'severity_desc',
    });
    expect(severityDesc.findings.map(finding => finding.id)).toEqual([
      critical.findingId,
      low.findingId,
    ]);
    expect(severityDesc.findings[0]?.raw_data).toBeNull();
    expect(severityDesc.totalCount).toBe(2);

    const severityAsc = await listSecurityFindings({
      owner: { userId: user.id },
      repoFullName,
      sortBy: 'severity_asc',
    });
    expect(severityAsc.findings.map(finding => finding.id)).toEqual([
      low.findingId,
      critical.findingId,
    ]);

    const slaAsc = await listSecurityFindings({
      owner: { userId: user.id },
      repoFullName,
      sortBy: 'sla_due_at_asc',
    });
    expect(slaAsc.findings.map(finding => finding.id)).toEqual([low.findingId, critical.findingId]);

    const zeroLimit = await listSecurityFindings({
      owner: { userId: user.id },
      repoFullName,
      limit: 0,
    });
    expect(zeroLimit.findings).toEqual([]);
    expect(zeroLimit.totalCount).toBe(2);

    const noMatches = await listSecurityFindings({
      owner: { userId: user.id },
      repoFullName: `test-org/missing-${randomUUID()}`,
    });
    expect(noMatches.findings).toEqual([]);
    expect(noMatches.totalCount).toBe(0);
  });
});

describe('getSecurityFindingStatuses', () => {
  it('projects only owner-scoped analysis and effective remediation statuses', async () => {
    const user = await insertTestUser();
    const otherUser = await insertTestUser();
    const owner: SecurityReviewOwner = { userId: user.id };
    const repoFullName = `test-org/status-projection-${randomUUID()}`;

    const withRemediation = await upsertSecurityFinding({
      ...makeFinding({ source_id: 'status-with-remediation' }),
      owner,
      repoFullName,
    });
    const withoutRemediation = await upsertSecurityFinding({
      ...makeFinding({ source_id: 'status-without-remediation', status: 'fixed' }),
      owner,
      repoFullName,
    });
    const foreign = await upsertSecurityFinding({
      ...makeFinding({ source_id: 'status-foreign' }),
      owner: { userId: otherUser.id },
      repoFullName,
    });

    await db
      .update(security_findings)
      .set({ analysis_status: 'running' })
      .where(eq(security_findings.id, withRemediation.findingId));
    await db
      .update(security_findings)
      .set({ analysis_status: 'completed' })
      .where(eq(security_findings.id, withoutRemediation.findingId));

    const [remediation] = await db
      .insert(security_remediations)
      .values({
        owned_by_user_id: user.id,
        finding_id: withRemediation.findingId,
        repo_full_name: repoFullName,
        status: 'queued',
      })
      .returning({ id: security_remediations.id });
    if (!remediation) throw new Error('Failed to create remediation fixture');

    const [attempt] = await db
      .insert(security_remediation_attempts)
      .values({
        remediation_id: remediation.id,
        finding_id: withRemediation.findingId,
        owned_by_user_id: user.id,
        repo_full_name: repoFullName,
        origin: 'manual',
        status: 'running',
        attempt_number: 1,
        analysis_fingerprint: 'status-projection-fingerprint',
        analysis_completed_at: '2026-01-15T00:00:00.000Z',
        remediation_model_slug: 'test-model',
        branch_name: 'security/status-projection',
      })
      .returning({ id: security_remediation_attempts.id });
    if (!attempt) throw new Error('Failed to create attempt fixture');

    await db
      .update(security_remediations)
      .set({ latest_attempt_id: attempt.id })
      .where(eq(security_remediations.id, remediation.id));

    const statuses = await getSecurityFindingStatuses({
      owner,
      findingIds: [withRemediation.findingId, withoutRemediation.findingId, foreign.findingId],
    });
    expect(statuses).toHaveLength(2);
    expect(statuses).toEqual(
      expect.arrayContaining([
        {
          id: withRemediation.findingId,
          status: 'open',
          analysisStatus: 'running',
          remediationStatus: 'running',
        },
        {
          id: withoutRemediation.findingId,
          status: 'fixed',
          analysisStatus: 'completed',
          remediationStatus: null,
        },
      ])
    );

    await expect(
      getSecurityFindingStatuses({
        owner: { userId: otherUser.id },
        findingIds: [withRemediation.findingId],
      })
    ).resolves.toEqual([]);
    await expect(getSecurityFindingStatuses({ owner, findingIds: [] })).resolves.toEqual([]);
  });
});

describe('getLastSyncTime', () => {
  it('returns runtime_state.last_synced_at when present on agent_configs', async () => {
    const user = await insertTestUser();
    const expectedTime = '2026-03-01T12:00:00.000Z';

    await db.insert(agent_configs).values({
      owned_by_user_id: user.id,
      agent_type: 'security_scan',
      platform: 'github',
      config: {},
      is_enabled: true,
      runtime_state: { last_synced_at: expectedTime },
      created_by: 'test',
    });

    const result = await getLastSyncTime({ owner: { userId: user.id } });
    expect(result).toBe(expectedTime);
  });

  it('returns null for owner-level query when runtime_state has no last_synced_at', async () => {
    const user = await insertTestUser();
    const owner: SecurityReviewOwner = { userId: user.id };

    await db.insert(agent_configs).values({
      owned_by_user_id: user.id,
      agent_type: 'security_scan',
      platform: 'github',
      config: {},
      is_enabled: true,
      runtime_state: {},
      created_by: 'test',
    });

    await upsertSecurityFinding({
      ...makeFinding({ source_id: '100' }),
      owner,
      repoFullName: 'test-org/fallback-repo',
    });

    // Owner-level should NOT fall back to MAX(findings) — that overstates freshness after partial failures
    const result = await getLastSyncTime({ owner });
    expect(result).toBeNull();
  });

  it('returns null for owner-level query when no agent_config exists', async () => {
    const user = await insertTestUser();
    const owner: SecurityReviewOwner = { userId: user.id };

    await upsertSecurityFinding({
      ...makeFinding({ source_id: '200' }),
      owner,
      repoFullName: 'test-org/no-config-repo',
    });

    // Owner-level should return null, not fall back to MAX(findings)
    const result = await getLastSyncTime({ owner });
    expect(result).toBeNull();
  });

  it('returns null when no config and no findings exist', async () => {
    const user = await insertTestUser();

    const result = await getLastSyncTime({ owner: { userId: user.id } });
    expect(result).toBeNull();
  });

  it('skips runtime_state and uses findings when repoFullName is provided', async () => {
    const user = await insertTestUser();
    const owner: SecurityReviewOwner = { userId: user.id };

    await db.insert(agent_configs).values({
      owned_by_user_id: user.id,
      agent_type: 'security_scan',
      platform: 'github',
      config: {},
      is_enabled: true,
      runtime_state: { last_synced_at: '2026-06-01T00:00:00.000Z' },
      created_by: 'test',
    });

    await upsertSecurityFinding({
      ...makeFinding({ source_id: '300' }),
      owner,
      repoFullName: 'test-org/specific-repo',
    });

    const result = await getLastSyncTime({ owner, repoFullName: 'test-org/specific-repo' });
    // Should return the finding's last_synced_at, not the owner-level runtime_state
    expect(result).not.toBeNull();
    expect(result).not.toBe('2026-06-01T00:00:00.000Z');
  });

  it('returns null for repo with zero findings (no per-repo sync metadata)', async () => {
    const user = await insertTestUser();
    const owner: SecurityReviewOwner = { userId: user.id };

    await db.insert(agent_configs).values({
      owned_by_user_id: user.id,
      agent_type: 'security_scan',
      platform: 'github',
      config: {},
      is_enabled: true,
      runtime_state: { last_synced_at: '2026-03-01T12:00:00.000Z' },
      created_by: 'test',
    });

    // No findings for this repo — could be a clean repo or one added after the last sync.
    // Without per-repo sync metadata, returning null is safer than overstating freshness.
    const result = await getLastSyncTime({ owner, repoFullName: 'test-org/clean-repo' });
    expect(result).toBeNull();
  });
});

describe('deleteFindingsByRepository', () => {
  const actor = buildSecurityFindingAuditHumanActor({
    id: 'admin-1',
    email: 'admin@example.com',
    name: 'Admin User',
    isAdmin: true,
  });

  function findingRow(ownerId: string, repo: string, sourceId: string) {
    return {
      owned_by_user_id: ownerId,
      repo_full_name: repo,
      source: 'dependabot',
      source_id: sourceId,
      severity: 'high',
      package_name: 'lodash',
      package_ecosystem: 'npm',
      title: `Prototype pollution in lodash ${sourceId}`,
      status: 'open',
      first_detected_at: '2026-01-15T00:00:00.000Z',
      fixed_at: null,
      sla_due_at: null,
      cwe_ids: ['CWE-1321'],
      cvss_score: '7.5',
    };
  }

  it('deletes every finding of the repository with one audit event each, across chunks', async () => {
    const user = await insertTestUser();
    const otherUser = await insertTestUser();
    const repo = `test-org/bulk-delete-${randomUUID()}`;
    const otherRepo = `test-org/bulk-delete-other-${randomUUID()}`;

    const deletedIds = (
      await db
        .insert(security_findings)
        .values(
          Array.from({ length: DELETE_FINDINGS_CHUNK_SIZE + 1 }, (_, index) =>
            findingRow(user.id, repo, String(1000 + index))
          )
        )
        .returning({ id: security_findings.id })
    ).map(row => row.id);

    const [foreignSameRepo] = await db
      .insert(security_findings)
      .values(findingRow(otherUser.id, repo, 'foreign'))
      .returning({ id: security_findings.id });
    const [sameOwnerOtherRepo] = await db
      .insert(security_findings)
      .values(findingRow(user.id, otherRepo, 'other-repo'))
      .returning({ id: security_findings.id });

    const result = await deleteFindingsByRepository({
      owner: { userId: user.id },
      repoFullName: repo,
      actor,
    });

    expect(result.deletedCount).toBe(DELETE_FINDINGS_CHUNK_SIZE + 1);

    const remaining = await db
      .select({ id: security_findings.id })
      .from(security_findings)
      .where(
        inArray(security_findings.id, [...deletedIds, foreignSameRepo!.id, sameOwnerOtherRepo!.id])
      );
    expect(remaining.map(row => row.id).sort()).toEqual(
      [foreignSameRepo!.id, sameOwnerOtherRepo!.id].sort()
    );

    const auditRows = await db
      .select()
      .from(security_audit_log)
      .where(
        and(
          eq(security_audit_log.owned_by_user_id, user.id),
          eq(security_audit_log.action, SecurityAuditLogAction.FindingDeleted),
          inArray(security_audit_log.resource_id, deletedIds)
        )
      );

    expect(auditRows).toHaveLength(DELETE_FINDINGS_CHUNK_SIZE + 1);
    expect(new Set(auditRows.map(row => row.event_key)).size).toBe(DELETE_FINDINGS_CHUNK_SIZE + 1);
    for (const row of auditRows) {
      expect(row.before_state).toEqual({ status: 'open' });
      expect(row.after_state).toEqual({ deleted: true });
      expect(row.metadata).toEqual({ repo_full_name: repo });
      expect(row.event_key).toBe(
        deriveSecurityFindingAuditEventKey([
          `user:${user.id}`,
          row.resource_id,
          SecurityAuditLogAction.FindingDeleted,
        ])
      );
    }

    const [sample] = await db
      .select()
      .from(security_audit_log)
      .where(eq(security_audit_log.resource_id, deletedIds[0]!));
    expect(sample?.finding_snapshot).toEqual(
      buildSecurityFindingAuditSnapshot({
        ...findingRow(user.id, repo, '1000'),
        id: deletedIds[0]!,
      })
    );
  });

  it('rolls back deletes when the audit insert fails', async () => {
    const user = await insertTestUser();
    const repo = `test-org/bulk-delete-rollback-${randomUUID()}`;
    const [finding] = await db
      .insert(security_findings)
      .values(findingRow(user.id, repo, 'rollback'))
      .returning({ id: security_findings.id });
    const findingId = finding!.id;
    const invalidActor = { ...actor, email: 'not-an-email' } as typeof actor;

    await expect(
      deleteFindingsByRepository({
        owner: { userId: user.id },
        repoFullName: repo,
        actor: invalidActor,
      })
    ).rejects.toThrow();

    const remaining = await db
      .select({ id: security_findings.id })
      .from(security_findings)
      .where(eq(security_findings.id, findingId));
    expect(remaining).toEqual([{ id: findingId }]);
  });

  it('reports deletion failures without forwarding actor PII to error tracking', async () => {
    const owner = { userId: '00000000-0000-4000-8000-000000000001' };
    const repoFullName = 'test-org/pii-canary-repo';
    const canaryEmail = 'canary-actor@example.com';
    const canaryName = 'Canary Actor Marker';
    const canaryActor = buildSecurityFindingAuditHumanActor({
      id: 'canary-actor-1',
      email: canaryEmail,
      name: canaryName,
      isAdmin: true,
    });
    const failure = new Error('delete failed');
    const captureException = jest.fn();
    const transactionSpy = jest.spyOn(db, 'transaction').mockRejectedValueOnce(failure as never);

    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('@sentry/nextjs', () => ({
          ...jest.requireActual<object>('@sentry/nextjs'),
          captureException,
        }));
        jest.doMock('@kilocode/web-shared/lib/drizzle', () => ({ db, pool }));
        const isolatedDeleteFindingsByRepository = (await import('./security-findings'))
          .deleteFindingsByRepository;

        await expect(
          isolatedDeleteFindingsByRepository({
            owner,
            repoFullName,
            actor: canaryActor,
          })
        ).rejects.toBe(failure);
      });

      expect(captureException).toHaveBeenCalledTimes(1);
      expect(captureException).toHaveBeenCalledWith(failure, {
        tags: { operation: 'deleteFindingsByRepository' },
        extra: {
          owner,
          repoFullName,
          actorType: canaryActor.type,
          actorId: canaryActor.id,
        },
      });
      const serializedCalls = JSON.stringify(captureException.mock.calls);
      expect(serializedCalls).not.toContain(canaryEmail);
      expect(serializedCalls).not.toContain(canaryName);
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it('reports zero and writes no audit event when the repository has no findings', async () => {
    const user = await insertTestUser();
    const repo = `test-org/bulk-delete-empty-${randomUUID()}`;

    const result = await deleteFindingsByRepository({
      owner: { userId: user.id },
      repoFullName: repo,
      actor,
    });

    expect(result.deletedCount).toBe(0);

    const auditRows = await db
      .select({ id: security_audit_log.id })
      .from(security_audit_log)
      .where(
        and(
          eq(security_audit_log.owned_by_user_id, user.id),
          eq(security_audit_log.action, SecurityAuditLogAction.FindingDeleted)
        )
      );
    expect(auditRows).toEqual([]);
  });

  it('deletes organization-owned findings and derives organization audit ownership and event keys', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`delete-org-${randomUUID()}`, user.id, 0);
    const otherOrganization = await createTestOrganization(
      `delete-org-other-${randomUUID()}`,
      user.id,
      0
    );
    const repo = `test-org/org-bulk-delete-${randomUUID()}`;
    const otherRepo = `test-org/org-bulk-delete-other-${randomUUID()}`;

    function orgFindingRow(organizationId: string, repoFullName: string, sourceId: string) {
      return {
        ...findingRow('unused-owner', repoFullName, sourceId),
        owned_by_user_id: null,
        owned_by_organization_id: organizationId,
      };
    }

    const deletedIds = (
      await db
        .insert(security_findings)
        .values([
          orgFindingRow(organization.id, repo, 'org-delete-1'),
          orgFindingRow(organization.id, repo, 'org-delete-2'),
        ])
        .returning({ id: security_findings.id })
    ).map(row => row.id);

    const [otherOrgSameRepo] = await db
      .insert(security_findings)
      .values(orgFindingRow(otherOrganization.id, repo, 'foreign-org'))
      .returning({ id: security_findings.id });
    const [userSameRepo] = await db
      .insert(security_findings)
      .values(findingRow(user.id, repo, 'user-same-repo'))
      .returning({ id: security_findings.id });
    const [orgSameOtherRepo] = await db
      .insert(security_findings)
      .values(orgFindingRow(organization.id, otherRepo, 'org-other-repo'))
      .returning({ id: security_findings.id });

    const result = await deleteFindingsByRepository({
      owner: { organizationId: organization.id },
      repoFullName: repo,
      actor,
    });

    expect(result.deletedCount).toBe(2);

    const remaining = await db
      .select({ id: security_findings.id })
      .from(security_findings)
      .where(
        inArray(security_findings.id, [
          ...deletedIds,
          otherOrgSameRepo!.id,
          userSameRepo!.id,
          orgSameOtherRepo!.id,
        ])
      );
    expect(remaining.map(row => row.id).sort()).toEqual(
      [otherOrgSameRepo!.id, userSameRepo!.id, orgSameOtherRepo!.id].sort()
    );

    const auditRows = await db
      .select()
      .from(security_audit_log)
      .where(
        and(
          eq(security_audit_log.owned_by_organization_id, organization.id),
          eq(security_audit_log.action, SecurityAuditLogAction.FindingDeleted),
          inArray(security_audit_log.resource_id, deletedIds)
        )
      );

    expect(auditRows).toHaveLength(2);
    expect(auditRows.map(row => row.resource_id).sort()).toEqual([...deletedIds].sort());
    for (const row of auditRows) {
      expect(row.owned_by_organization_id).toBe(organization.id);
      expect(row.owned_by_user_id).toBeNull();
      expect(row.source_context).toBe(SecurityFindingAuditSourceContext.Web);
      expect(row.before_state).toEqual({ status: 'open' });
      expect(row.after_state).toEqual({ deleted: true });
      expect(row.metadata).toEqual({ repo_full_name: repo });
      expect(row.event_key).toBe(
        deriveSecurityFindingAuditEventKey([
          `organization:${organization.id}`,
          row.resource_id,
          SecurityAuditLogAction.FindingDeleted,
        ])
      );
      const sourceId = row.resource_id === deletedIds[0] ? 'org-delete-1' : 'org-delete-2';
      expect(row.finding_snapshot).toEqual(
        buildSecurityFindingAuditSnapshot({
          ...orgFindingRow(organization.id, repo, sourceId),
          id: row.resource_id,
        })
      );
    }

    const untouchedAuditRows = await db
      .select({ id: security_audit_log.id })
      .from(security_audit_log)
      .where(
        inArray(security_audit_log.resource_id, [
          otherOrgSameRepo!.id,
          userSameRepo!.id,
          orgSameOtherRepo!.id,
        ])
      );
    expect(untouchedAuditRows).toEqual([]);
  });
});

describe('getSecurityFindingsSummary', () => {
  it('executes a single query and returns severity and status counts across filters', async () => {
    const user = await insertTestUser();
    const repo = `test-org/summary-${randomUUID()}`;
    const owner = { userId: user.id };

    await upsertSecurityFinding({
      ...makeFinding({ source_id: 'summary-critical', severity: 'critical', status: 'open' }),
      owner,
      repoFullName: repo,
    });
    await upsertSecurityFinding({
      ...makeFinding({ source_id: 'summary-high', severity: 'high', status: 'fixed' }),
      owner,
      repoFullName: repo,
    });
    await upsertSecurityFinding({
      ...makeFinding({ source_id: 'summary-medium', severity: 'medium', status: 'ignored' }),
      owner,
      repoFullName: repo,
    });
    await upsertSecurityFinding({
      ...makeFinding({ source_id: 'summary-low', severity: 'low', status: 'open' }),
      owner,
      repoFullName: repo,
    });
    // Another owner's row with the same repository must not leak into the summary.
    const otherUser = await insertTestUser();
    await upsertSecurityFinding({
      ...makeFinding({ source_id: 'summary-foreign', severity: 'critical', status: 'open' }),
      owner: { userId: otherUser.id },
      repoFullName: repo,
    });

    const querySpy = jest.spyOn(pool, 'query');
    try {
      const all = await getSecurityFindingsSummary({ owner, repoFullName: repo });
      expect(querySpy).toHaveBeenCalledTimes(1);
      expect(all).toEqual({
        total: 4,
        critical: 1,
        high: 1,
        medium: 1,
        low: 1,
        open: 2,
        fixed: 1,
        ignored: 1,
      });
      for (const value of Object.values(all)) {
        expect(typeof value).toBe('number');
        expect(Number.isInteger(value)).toBe(true);
      }

      querySpy.mockClear();
      const openOnly = await getSecurityFindingsSummary({
        owner,
        repoFullName: repo,
        status: 'open',
      });
      expect(querySpy).toHaveBeenCalledTimes(1);
      expect(openOnly).toEqual({
        total: 2,
        critical: 1,
        high: 0,
        medium: 0,
        low: 1,
        open: 2,
        fixed: 0,
        ignored: 0,
      });

      querySpy.mockClear();
      const closedOnly = await getSecurityFindingsSummary({
        owner,
        repoFullName: repo,
        status: 'closed',
      });
      expect(querySpy).toHaveBeenCalledTimes(1);
      expect(closedOnly).toEqual({
        total: 2,
        critical: 0,
        high: 1,
        medium: 1,
        low: 0,
        open: 0,
        fixed: 1,
        ignored: 1,
      });
    } finally {
      querySpy.mockRestore();
    }
  });

  it('returns zeros with a single query for empty result sets', async () => {
    const user = await insertTestUser();
    const querySpy = jest.spyOn(pool, 'query');
    try {
      const summary = await getSecurityFindingsSummary({
        owner: { userId: user.id },
        repoFullName: `test-org/missing-${randomUUID()}`,
      });
      expect(querySpy).toHaveBeenCalledTimes(1);
      expect(summary).toEqual({
        total: 0,
        critical: 0,
        high: 0,
        medium: 0,
        low: 0,
        open: 0,
        fixed: 0,
        ignored: 0,
      });
    } finally {
      querySpy.mockRestore();
    }
  });

  it('keeps organization and user findings isolated', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`summary-org-${randomUUID()}`, user.id, 0);
    const repo = `test-org/summary-org-${randomUUID()}`;

    await upsertSecurityFinding({
      ...makeFinding({ source_id: 'summary-user-row', severity: 'low', status: 'open' }),
      owner: { userId: user.id },
      repoFullName: repo,
    });
    await upsertSecurityFinding({
      ...makeFinding({ source_id: 'summary-org-row', severity: 'critical', status: 'ignored' }),
      owner: { organizationId: organization.id },
      repoFullName: repo,
    });

    const userSummary = await getSecurityFindingsSummary({
      owner: { userId: user.id },
      repoFullName: repo,
    });
    expect(userSummary).toMatchObject({ total: 1, low: 1, open: 1, critical: 0, ignored: 0 });

    const orgSummary = await getSecurityFindingsSummary({
      owner: { organizationId: organization.id },
      repoFullName: repo,
    });
    expect(orgSummary).toMatchObject({ total: 1, critical: 1, ignored: 1, low: 0, open: 0 });
  });

  it('excludes unrecognized severities from total while counting their statuses', async () => {
    const user = await insertTestUser();
    const repo = `test-org/summary-unknown-${randomUUID()}`;

    await upsertSecurityFinding({
      ...makeFinding({ source_id: 'summary-known', severity: 'high', status: 'fixed' }),
      owner: { userId: user.id },
      repoFullName: repo,
    });
    await pool.query(
      `INSERT INTO security_findings (
        owned_by_user_id, repo_full_name, source, source_id, severity,
        package_name, package_ecosystem, title, status
      ) VALUES ($1, $2, 'dependabot', $3, 'unknown', 'pkg', 'npm', 'Unknown severity', 'open')`,
      [user.id, repo, `summary-unknown-${randomUUID()}`]
    );

    const summary = await getSecurityFindingsSummary({
      owner: { userId: user.id },
      repoFullName: repo,
    });
    expect(summary).toEqual({
      total: 1,
      critical: 0,
      high: 1,
      medium: 0,
      low: 0,
      open: 1,
      fixed: 1,
      ignored: 0,
    });
  });

  it('throws for an invalid owner', async () => {
    await expect(getSecurityFindingsSummary({ owner: {} as SecurityReviewOwner })).rejects.toThrow(
      'Invalid owner'
    );
  });
});
