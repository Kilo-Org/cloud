import { describe, expect, it, jest, beforeAll, beforeEach } from '@jest/globals';
import type * as securityConfigModule from '@/lib/security-agent/db/security-config';
import type { SecurityAgentConfig } from '../core/types';
import type * as platformIntegrationsModule from '@/lib/integrations/db/platform-integrations';
import type * as dependabotApiModule from '@/lib/security-agent/github/dependabot-api';
import type * as posthogModule from '@/lib/security-agent/posthog-tracking';
import type {
  writebackDependabotDismissal as writebackDependabotDismissalType,
  maybeAutoDismissAnalysis as maybeAutoDismissAnalysisType,
  autoDismissEligibleFindings as autoDismissEligibleFindingsType,
} from './auto-dismiss-service';
import type { SecurityFinding } from '@kilocode/db/schema';
import { SecurityAuditLogActorType } from '@kilocode/db/schema-types';
import type { SecurityFindingAnalysis } from '../core/types';

// ── Mocks ──────────────────────────────────────────────────────────────────

const mockGetSecurityAgentConfig = jest.fn() as jest.MockedFunction<
  typeof securityConfigModule.getSecurityAgentConfig
>;
const mockGetIntegrationForOwner = jest.fn() as jest.MockedFunction<
  typeof platformIntegrationsModule.getIntegrationForOwner
>;
const mockDismissDependabotAlert = jest.fn() as jest.MockedFunction<
  typeof dependabotApiModule.dismissDependabotAlert
>;
const mockDismissDependabotAlertByRepositoryId = jest.fn() as jest.MockedFunction<
  typeof dependabotApiModule.dismissDependabotAlertByRepositoryId
>;
const mockTrackAutoDismiss = jest.fn() as jest.MockedFunction<
  typeof posthogModule.trackSecurityAgentAutoDismiss
>;
const mockCaptureMessage = jest.fn();
const mockCaptureException = jest.fn();
let mockTransactionFinding: SecurityFinding | null = null;
const mockTransactionQueue: SecurityFinding[] = [];
const mockAuditRows: unknown[] = [];
const mockUpdatedRows: unknown[] = [];
type MockBulkFinding = {
  id: string;
  analysis: SecurityFindingAnalysis | null;
  severity: string | null;
  dependency_scope: string | null;
};
const mockBulkFindings: MockBulkFinding[] = [];
const mockTransactionCallCount = { value: 0 };
const mockAuditInsertCallCount = { value: 0 };
const mockAuditBatchSizes: number[] = [];

jest.mock('@sentry/nextjs', () => ({
  captureMessage: mockCaptureMessage,
  captureException: mockCaptureException,
}));

jest.mock('@/lib/security-agent/db/security-config', () => ({
  getSecurityAgentConfig: mockGetSecurityAgentConfig,
}));

jest.mock('@/lib/integrations/db/platform-integrations', () => ({
  getIntegrationForOwner: mockGetIntegrationForOwner,
}));

jest.mock('@/lib/security-agent/github/dependabot-api', () => ({
  dismissDependabotAlert: mockDismissDependabotAlert,
  dismissDependabotAlertByRepositoryId: mockDismissDependabotAlertByRepositoryId,
}));

jest.mock('@/lib/security-agent/posthog-tracking', () => ({
  trackSecurityAgentAutoDismiss: mockTrackAutoDismiss,
}));

// With no prebuilt pages the bulk-read chain serves mockBulkFindings. When a
// test primes mockBulkFindingsPages, each where chain shifts one prebuilt page
// from the queue, so the service walks the batches exactly as it would with a
// real keyset cursor and stops on the short tail page.
const mockBulkFindingsPages: Array<MockBulkFinding[]> = [];
const mockWhereCallCount = { value: 0 };
// Keyset bound of every bulk read, in read order: lets tests assert each read
// advances past the previous page's last id.
const mockKeysetCursors: Array<string | undefined> = [];

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: jest.fn(() => ({
      from: jest.fn(() => ({
        where: jest.fn((condition: unknown) => {
          mockWhereCallCount.value += 1;
          // gt(id, cursor) renders as SQL whose chunk tree carries the bound
          // cursor string; under and() it nests several SQL objects deep.
          // Visit every own property except decoder/usedTables metadata.
          const findCursors = (node: unknown, depth = 0): string | undefined => {
            if (depth > 8) return undefined;
            if (typeof node === 'string') {
              return /^(?:finding-|00000000-0000-4000-8000-)/.test(node) ? node : undefined;
            }
            if (Array.isArray(node)) {
              for (const child of node) {
                const hit = findCursors(child, depth + 1);
                if (hit) return hit;
              }
              return undefined;
            }
            if (node && typeof node === 'object') {
              for (const [key, value] of Object.entries(node)) {
                if (key === 'decoder' || key === 'usedTables') continue;
                const hit = findCursors(value, depth + 1);
                if (hit) return hit;
              }
            }
            return undefined;
          };
          const cursor = findCursors(condition);
          mockKeysetCursors.push(cursor);
          return {
            orderBy: jest.fn(() => ({
              limit: jest.fn(
                (n: number) => mockBulkFindingsPages.shift() ?? mockBulkFindings.slice(0, n)
              ),
            })),
          };
        }),
      })),
    })),
    transaction: jest.fn(async (callback: (tx: unknown) => Promise<unknown>) => {
      mockTransactionCallCount.value += 1;
      let selectedInTransaction = false;

      const findIds = (node: unknown): string[] => {
        const ids: string[] = [];
        const visit = (value: unknown, depth: number) => {
          if (depth > 10) return;
          if (typeof value === 'string') {
            if (
              /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) ||
              /^finding-\d+$/.test(value)
            ) {
              ids.push(value);
            }
            return;
          }
          if (Array.isArray(value)) {
            for (const child of value) visit(child, depth + 1);
            return;
          }
          if (value && typeof value === 'object') {
            for (const [key, child] of Object.entries(value)) {
              if (key === 'decoder' || key === 'usedTables') continue;
              visit(child, depth + 1);
            }
          }
        };
        visit(node, 0);
        return [...new Set(ids)];
      };

      const tx = {
        select: jest.fn(() => {
          selectedInTransaction = true;
          return {
            from: jest.fn(() => ({
              where: jest.fn(() => ({
                for: jest.fn(() => ({
                  limit: jest.fn(async () => {
                    const transactionFinding =
                      mockTransactionQueue.shift() ?? mockTransactionFinding;
                    return transactionFinding ? [transactionFinding] : [];
                  }),
                })),
              })),
            })),
          };
        }),
        update: jest.fn(() => ({
          set: jest.fn((values: Record<string, unknown>) => ({
            where: jest.fn((condition: unknown) => ({
              returning: jest.fn(async () => {
                if (selectedInTransaction) {
                  const transactionFinding = mockTransactionFinding;
                  if (!transactionFinding) return [];
                  const updated = { ...transactionFinding, ...values };
                  mockUpdatedRows.push(updated);
                  return [updated];
                }

                const updated = findIds(condition).flatMap(id => {
                  const queuedIndex = mockTransactionQueue.findIndex(f => f.id === id);
                  let base: SecurityFinding;
                  if (queuedIndex >= 0) {
                    base = mockTransactionQueue.splice(queuedIndex, 1)[0];
                  } else if (mockTransactionFinding?.id === id) {
                    base = mockTransactionFinding;
                  } else {
                    base = makeFinding({ id });
                  }
                  const updatedFinding = { ...base, ...values };
                  mockUpdatedRows.push(updatedFinding);
                  return [updatedFinding];
                });
                return updated;
              }),
            })),
          })),
        })),
        insert: jest.fn(() => ({
          values: jest.fn((values: unknown) => ({
            onConflictDoNothing: jest.fn(() => ({
              returning: jest.fn(async () => {
                mockAuditInsertCallCount.value += 1;
                if (Array.isArray(values)) {
                  mockAuditBatchSizes.push(values.length);
                  for (const row of values) mockAuditRows.push(row);
                  return values.map((_, index) => ({ id: `audit-row-${index + 1}` }));
                }
                mockAuditBatchSizes.push(1);
                mockAuditRows.push(values);
                return [{ id: 'audit-row-1' }];
              }),
            })),
          })),
        })),
      };
      return callback(tx);
    }),
  },
}));

// ── Imports (after mocks) ──────────────────────────────────────────────────

let writebackDependabotDismissal: typeof writebackDependabotDismissalType;
let maybeAutoDismissAnalysis: typeof maybeAutoDismissAnalysisType;
let autoDismissEligibleFindings: typeof autoDismissEligibleFindingsType;

beforeAll(async () => {
  ({ writebackDependabotDismissal, maybeAutoDismissAnalysis, autoDismissEligibleFindings } =
    await import('./auto-dismiss-service'));
});

// ── Helpers ────────────────────────────────────────────────────────────────

function makeFinding(overrides: Partial<SecurityFinding> = {}): SecurityFinding {
  return {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    owned_by_organization_id: null,
    owned_by_user_id: 'user-1',
    platform_integration_id: 'integration-1',
    repo_full_name: 'acme/repo',
    provider_repository_id: null,
    source: 'dependabot',
    source_id: '42',
    severity: 'high',
    ghsa_id: 'GHSA-1234',
    cve_id: 'CVE-2024-0001',
    package_name: 'lodash',
    package_ecosystem: 'npm',
    vulnerable_version_range: '<4.17.21',
    patched_version: '4.17.21',
    manifest_path: 'package.json',
    title: 'Prototype Pollution in lodash',
    description: 'A vulnerability',
    status: 'open',
    ignored_reason: null,
    ignored_by: null,
    fixed_at: null,
    sla_due_at: null,
    dependabot_html_url: null,
    cwe_ids: null,
    cvss_score: null,
    dependency_scope: 'runtime',
    session_id: null,
    cli_session_id: null,
    analysis_status: 'completed',
    analysis_started_at: null,
    analysis_completed_at: null,
    analysis_error: null,
    analysis: null,
    raw_data: null,
    first_detected_at: '2024-01-01T00:00:00Z',
    last_synced_at: '2024-01-01T00:00:00Z',
    created_at: '2024-01-01T00:00:00Z',
    updated_at: '2024-01-01T00:00:00Z',
    ...overrides,
  };
}

function makeIntegration(installationId: string) {
  return {
    platform_installation_id: installationId,
  } as NonNullable<Awaited<ReturnType<typeof platformIntegrationsModule.getIntegrationForOwner>>>;
}

// ── Tests ──────────────────────────────────────────────────────────────────

beforeEach(() => {
  jest.clearAllMocks();
  mockTransactionFinding = makeFinding({ severity: 'low', dependency_scope: 'runtime' });
  mockTransactionQueue.length = 0;
  mockAuditRows.length = 0;
  mockUpdatedRows.length = 0;
  mockBulkFindings.length = 0;
  mockBulkFindingsPages.length = 0;
  mockWhereCallCount.value = 0;
  mockKeysetCursors.length = 0;
  mockTransactionCallCount.value = 0;
  mockAuditInsertCallCount.value = 0;
  mockAuditBatchSizes.length = 0;
});

describe('writebackDependabotDismissal', () => {
  it('dismisses a Dependabot alert on GitHub', async () => {
    mockDismissDependabotAlert.mockResolvedValue(undefined);

    await writebackDependabotDismissal(makeFinding(), 'inst-123', 'Not exploitable');

    expect(mockDismissDependabotAlert).toHaveBeenCalledWith(
      'inst-123',
      'acme',
      'repo',
      42,
      'not_used',
      '[Kilo Code auto-dismiss] Not exploitable'
    );
  });

  it('dismisses a finding with a repository ID by that ID, not its stored name', async () => {
    mockDismissDependabotAlertByRepositoryId.mockResolvedValue(undefined);

    await writebackDependabotDismissal(
      makeFinding({ repo_full_name: 'acme/old-name', provider_repository_id: '4242' }),
      'inst-123',
      'Not exploitable'
    );

    expect(mockDismissDependabotAlertByRepositoryId).toHaveBeenCalledWith(
      'inst-123',
      4242,
      42,
      'not_used',
      '[Kilo Code auto-dismiss] Not exploitable'
    );
    expect(mockDismissDependabotAlert).not.toHaveBeenCalled();
  });

  it('skips non-dependabot findings', async () => {
    await writebackDependabotDismissal(makeFinding({ source: 'pnpm_audit' }), 'inst-123', 'reason');

    expect(mockDismissDependabotAlert).not.toHaveBeenCalled();
  });

  it('skips when source_id is not a valid number', async () => {
    await writebackDependabotDismissal(
      makeFinding({ source_id: 'not-a-number' }),
      'inst-123',
      'reason'
    );

    expect(mockDismissDependabotAlert).not.toHaveBeenCalled();
  });

  it('skips partially numeric Dependabot alert IDs', async () => {
    await writebackDependabotDismissal(makeFinding({ source_id: '42junk' }), 'inst-123', 'reason');

    expect(mockDismissDependabotAlert).not.toHaveBeenCalled();
  });

  it('skips when repo_full_name is invalid', async () => {
    await writebackDependabotDismissal(
      makeFinding({ repo_full_name: 'no-slash' }),
      'inst-123',
      'reason'
    );

    expect(mockDismissDependabotAlert).not.toHaveBeenCalled();
  });

  it('skips repo_full_name values with extra path segments', async () => {
    await writebackDependabotDismissal(
      makeFinding({ repo_full_name: 'acme/repo/extra' }),
      'inst-123',
      'reason'
    );

    expect(mockDismissDependabotAlert).not.toHaveBeenCalled();
  });

  it('skips when no GitHub installation ID is available', async () => {
    await writebackDependabotDismissal(makeFinding(), null, 'reason');

    expect(mockDismissDependabotAlert).not.toHaveBeenCalled();
  });
});

describe('maybeAutoDismissAnalysis', () => {
  const sandboxResult: NonNullable<SecurityFindingAnalysis['sandboxAnalysis']> = {
    isExploitable: false,
    exploitabilityReasoning:
      'The dependency is installed, but the vulnerable template function is never called.',
    usageLocations: ['package.json:17'],
    suggestedFix: 'Upgrade to latest version',
    suggestedAction: 'dismiss',
    summary: 'The vulnerable code path is not reachable.',
    rawMarkdown: 'raw',
    analysisAt: '2024-01-01T00:00:00Z',
  };
  const sandboxAnalysis: SecurityFindingAnalysis = {
    sandboxAnalysis: sandboxResult,
    analyzedAt: '2024-01-01T00:00:00Z',
  };

  const triageResult: NonNullable<SecurityFindingAnalysis['triage']> = {
    suggestedAction: 'dismiss',
    confidence: 'high',
    needsSandboxAnalysis: false,
    needsSandboxReasoning: 'Dev dependency, not exploitable',
    triageAt: '2024-01-01T00:00:00Z',
  };
  const triageAnalysis: SecurityFindingAnalysis = {
    triage: triageResult,
    analyzedAt: '2024-01-01T00:00:00Z',
  };

  it('writes back to Dependabot when auto-dismissing via sandbox', async () => {
    mockGetSecurityAgentConfig.mockResolvedValue({
      auto_dismiss_enabled: true,
      auto_dismiss_confidence_threshold: 'high',
    } as Awaited<ReturnType<typeof securityConfigModule.getSecurityAgentConfig>>);
    mockGetIntegrationForOwner.mockResolvedValue(makeIntegration('inst-123'));
    mockDismissDependabotAlert.mockResolvedValue(undefined);
    const result = await maybeAutoDismissAnalysis({
      findingId: 'finding-1',
      analysis: sandboxAnalysis,
      owner: { userId: 'user-1' },
      userId: 'user-1',
    });

    const expectedOwner = { type: 'user' as const, id: 'user-1', userId: 'user-1' };
    expect(result).toEqual({ dismissed: true, source: 'sandbox' });
    expect(mockGetIntegrationForOwner).toHaveBeenCalledWith(expectedOwner, 'github', 'active');
    expect(mockDismissDependabotAlert).toHaveBeenCalledWith(
      'inst-123',
      'acme',
      'repo',
      42,
      'not_used',
      expect.stringContaining('[Kilo Code auto-dismiss]')
    );
  });

  it('writes back to Dependabot when auto-dismissing via triage', async () => {
    mockGetSecurityAgentConfig.mockResolvedValue({
      auto_dismiss_enabled: true,
      auto_dismiss_confidence_threshold: 'high',
    } as Awaited<ReturnType<typeof securityConfigModule.getSecurityAgentConfig>>);
    mockGetIntegrationForOwner.mockResolvedValue(makeIntegration('inst-123'));
    mockDismissDependabotAlert.mockResolvedValue(undefined);
    const result = await maybeAutoDismissAnalysis({
      findingId: 'finding-1',
      analysis: triageAnalysis,
      owner: { userId: 'user-1' },
      userId: 'user-1',
    });

    expect(result).toEqual({ dismissed: true, source: 'triage' });
    expect(mockDismissDependabotAlert).toHaveBeenCalledWith(
      'inst-123',
      'acme',
      'repo',
      42,
      'not_used',
      expect.stringContaining('[Kilo Code auto-dismiss]')
    );
  });

  it.each([
    ['exploitable', true, 'open_pr'],
    ['unknown exploitability', 'unknown', 'manual_review'],
    ['inconsistent not-exploitable result', false, 'manual_review'],
  ] as const)(
    'keeps findings open when authoritative sandbox result is %s',
    async (_label, isExploitable, suggestedAction) => {
      mockGetSecurityAgentConfig.mockResolvedValue({
        auto_dismiss_enabled: true,
        auto_dismiss_confidence_threshold: 'high',
      } as Awaited<ReturnType<typeof securityConfigModule.getSecurityAgentConfig>>);

      const result = await maybeAutoDismissAnalysis({
        findingId: 'finding-1',
        analysis: {
          analyzedAt: '2024-01-01T00:00:00Z',
          triage: triageResult,
          sandboxAnalysis: {
            ...sandboxResult,
            isExploitable,
            suggestedAction,
          },
        },
        owner: { userId: 'user-1' },
        userId: 'user-1',
      });

      expect(result).toEqual({ dismissed: false });
      expect(mockUpdatedRows).toEqual([]);
      expect(mockAuditRows).toEqual([]);
      expect(mockDismissDependabotAlert).not.toHaveBeenCalled();
    }
  );

  it('keeps findings open when current severity and scope are ineligible for auto-dismiss', async () => {
    mockGetSecurityAgentConfig.mockResolvedValue({
      auto_dismiss_enabled: true,
      auto_dismiss_confidence_threshold: 'high',
    } as Awaited<ReturnType<typeof securityConfigModule.getSecurityAgentConfig>>);
    mockTransactionFinding = makeFinding({ severity: 'high', dependency_scope: 'runtime' });

    const result = await maybeAutoDismissAnalysis({
      findingId: 'finding-1',
      analysis: sandboxAnalysis,
      owner: { userId: 'user-1' },
      userId: 'user-1',
    });

    expect(result).toEqual({ dismissed: false });
    expect(mockUpdatedRows).toEqual([]);
    expect(mockAuditRows).toEqual([]);
    expect(mockDismissDependabotAlert).not.toHaveBeenCalled();
  });

  it('keeps triage findings open when triage says sandbox analysis is needed', async () => {
    mockGetSecurityAgentConfig.mockResolvedValue({
      auto_dismiss_enabled: true,
      auto_dismiss_confidence_threshold: 'high',
    } as Awaited<ReturnType<typeof securityConfigModule.getSecurityAgentConfig>>);

    const result = await maybeAutoDismissAnalysis({
      findingId: 'finding-1',
      analysis: {
        analyzedAt: '2024-01-01T00:00:00Z',
        triage: {
          ...triageResult,
          needsSandboxAnalysis: true,
        },
      },
      owner: { userId: 'user-1' },
      userId: 'user-1',
    });

    expect(result).toEqual({ dismissed: false });
    expect(mockUpdatedRows).toEqual([]);
    expect(mockAuditRows).toEqual([]);
    expect(mockDismissDependabotAlert).not.toHaveBeenCalled();
  });

  it('does not write back when auto-dismiss is disabled', async () => {
    mockGetSecurityAgentConfig.mockResolvedValue({
      auto_dismiss_enabled: false,
    } as Awaited<ReturnType<typeof securityConfigModule.getSecurityAgentConfig>>);

    const result = await maybeAutoDismissAnalysis({
      findingId: 'finding-1',
      analysis: sandboxAnalysis,
      owner: { userId: 'user-1' },
      userId: 'user-1',
    });

    expect(result).toEqual({ dismissed: false });
    expect(mockDismissDependabotAlert).not.toHaveBeenCalled();
  });

  it('preserves dismissal results and exception visibility', async () => {
    mockGetSecurityAgentConfig.mockResolvedValue({
      auto_dismiss_enabled: true,
      auto_dismiss_confidence_threshold: 'high',
    } as Awaited<ReturnType<typeof securityConfigModule.getSecurityAgentConfig>>);
    mockGetIntegrationForOwner.mockResolvedValue(makeIntegration('inst-123'));
    const rejection = Object.assign(new Error('GitHub API error'), {
      status: 403,
      request: { headers: { authorization: 'token installation-secret' } },
    });
    mockDismissDependabotAlert.mockRejectedValue(rejection);
    const result = await maybeAutoDismissAnalysis({
      findingId: 'finding-1',
      analysis: sandboxAnalysis,
      owner: { userId: 'user-1' },
      userId: 'user-1',
    });

    expect(result).toEqual({ dismissed: true, source: 'sandbox' });
    expect(mockUpdatedRows).toHaveLength(1);
    expect(mockUpdatedRows[0]).toMatchObject({ status: 'ignored', ignored_reason: 'not_used' });
    expect(mockAuditRows[0]).toMatchObject({
      actor_type: 'system',
      action: 'security.finding.auto_dismissed',
      finding_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      source_context: 'web',
      schema_version: 1,
    });

    expect(mockCaptureMessage).toHaveBeenCalledWith('Dependabot writeback failed', {
      level: 'error',
      tags: { source: 'security-agent:auto-dismiss' },
      extra: {
        args: [
          {
            findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            status: 403,
            message: 'GitHub API error',
          },
        ],
      },
    });
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    const [captured, capturedContext] = mockCaptureException.mock.calls[0] as [
      Error,
      { tags: Record<string, string>; extra: Record<string, unknown> },
    ];
    expect(captured).toBeInstanceOf(Error);
    expect(captured).not.toBe(rejection);
    expect(captured.message).toBe('Dependabot writeback error: 403');
    expect(capturedContext).toEqual({
      tags: { operation: 'writebackDependabotDismissal' },
      extra: {
        findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        status: 403,
        message: 'GitHub API error',
      },
    });
    expect(JSON.stringify(mockCaptureException.mock.calls)).not.toContain('installation-secret');
    expect(JSON.stringify(mockCaptureMessage.mock.calls)).not.toContain('installation-secret');
  });

  describe('autoDismissEligibleFindings', () => {
    it('records event-time actor and unique operation identity for bulk dismissals', async () => {
      const analysis: SecurityFindingAnalysis = {
        triage: {
          suggestedAction: 'dismiss',
          confidence: 'high',
          needsSandboxAnalysis: false,
          needsSandboxReasoning: 'No runtime path',
          triageAt: '2026-06-16T10:00:00.000Z',
        },
        analyzedAt: '2026-06-16T10:00:00.000Z',
      };
      mockBulkFindings.push({
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        analysis,
        severity: 'low',
        dependency_scope: 'runtime',
      });
      mockGetSecurityAgentConfig.mockResolvedValue({
        auto_dismiss_enabled: true,
        auto_dismiss_confidence_threshold: 'high',
      } as Awaited<ReturnType<typeof securityConfigModule.getSecurityAgentConfig>>);
      mockGetIntegrationForOwner.mockResolvedValue(makeIntegration(undefined as unknown as string));

      await expect(
        autoDismissEligibleFindings(
          { userId: 'user-1' },
          {
            type: SecurityAuditLogActorType.CustomerUser,
            id: 'user-1',
            email: 'owner@example.com',
            name: 'Owner Example',
          }
        )
      ).resolves.toEqual({ dismissed: 1, skipped: 0, errors: 0 });

      expect(mockAuditRows).toHaveLength(1);
      expect(mockAuditRows[0]).toMatchObject({
        actor_id: 'user-1',
        actor_email: 'owner@example.com',
        actor_name: 'Owner Example',
        actor_type: 'customer_user',
        action: 'security.finding.auto_dismissed',
        finding_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        source_context: 'web',
        schema_version: 1,
        metadata: expect.objectContaining({
          trigger: 'auto_dismiss_policy',
          dismiss_source: 'bulk',
          correlation_id: expect.any(String),
        }),
      });
    });

    it('does not bulk-dismiss from triage when a sandbox result exists', async () => {
      mockBulkFindings.push({
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        severity: 'low',
        dependency_scope: 'runtime',
        analysis: {
          analyzedAt: '2026-06-16T10:00:00.000Z',
          triage: triageResult,
          sandboxAnalysis: {
            ...sandboxResult,
            isExploitable: true,
            suggestedAction: 'open_pr',
          },
        },
      });
      mockGetSecurityAgentConfig.mockResolvedValue({
        auto_dismiss_enabled: true,
        auto_dismiss_confidence_threshold: 'high',
      } as Awaited<ReturnType<typeof securityConfigModule.getSecurityAgentConfig>>);

      await expect(
        autoDismissEligibleFindings(
          { userId: 'user-1' },
          {
            type: SecurityAuditLogActorType.CustomerUser,
            id: 'user-1',
            email: 'owner@example.com',
            name: 'Owner Example',
          }
        )
      ).resolves.toEqual({ dismissed: 0, skipped: 1, errors: 0 });

      expect(mockUpdatedRows).toEqual([]);
      expect(mockAuditRows).toEqual([]);
      expect(mockDismissDependabotAlert).not.toHaveBeenCalled();
    });

    it('skips findings whose current severity and dependency scope fail the guardrail', async () => {
      const dismissAnalysis: SecurityFindingAnalysis = {
        triage: {
          suggestedAction: 'dismiss',
          confidence: 'high',
          needsSandboxAnalysis: false,
          needsSandboxReasoning: 'No runtime path',
          triageAt: '2026-06-16T10:00:00.000Z',
        },
        analyzedAt: '2026-06-16T10:00:00.000Z',
      };
      mockBulkFindings.push(
        {
          id: '00000000-0000-4000-8000-000000000001',
          analysis: dismissAnalysis,
          severity: 'low',
          dependency_scope: 'runtime',
        },
        {
          id: '00000000-0000-4000-8000-000000000002',
          analysis: dismissAnalysis,
          severity: ' Medium ',
          dependency_scope: ' Development ',
        },
        {
          id: '00000000-0000-4000-8000-000000000003',
          analysis: dismissAnalysis,
          severity: 'high',
          dependency_scope: 'runtime',
        },
        {
          id: '00000000-0000-4000-8000-000000000004',
          analysis: dismissAnalysis,
          severity: 'high',
          dependency_scope: 'development',
        },
        {
          id: '00000000-0000-4000-8000-000000000005',
          analysis: dismissAnalysis,
          severity: 'critical',
          dependency_scope: 'development',
        },
        {
          id: '00000000-0000-4000-8000-000000000006',
          analysis: dismissAnalysis,
          severity: 'medium',
          dependency_scope: 'runtime',
        },
        {
          id: '00000000-0000-4000-8000-000000000007',
          analysis: dismissAnalysis,
          severity: 'medium',
          dependency_scope: null,
        },
        {
          id: '00000000-0000-4000-8000-000000000008',
          analysis: dismissAnalysis,
          severity: null,
          dependency_scope: 'development',
        }
      );
      mockGetSecurityAgentConfig.mockResolvedValue({
        auto_dismiss_enabled: true,
        auto_dismiss_confidence_threshold: 'high',
      } as Awaited<ReturnType<typeof securityConfigModule.getSecurityAgentConfig>>);
      mockGetIntegrationForOwner.mockResolvedValue(makeIntegration('inst-123'));
      mockDismissDependabotAlert.mockResolvedValue(undefined);

      await expect(
        autoDismissEligibleFindings(
          { userId: 'user-1' },
          {
            type: SecurityAuditLogActorType.CustomerUser,
            id: 'user-1',
            email: 'owner@example.com',
            name: 'Owner Example',
          }
        )
      ).resolves.toEqual({ dismissed: 2, skipped: 6, errors: 0 });

      expect(mockUpdatedRows.map(row => (row as { id: string }).id)).toEqual([
        '00000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-000000000002',
      ]);
      expect(mockAuditRows).toHaveLength(2);
      expect(mockDismissDependabotAlert).toHaveBeenCalledTimes(2);
    });

    it('applies the configured confidence threshold', async () => {
      const triageCandidate = (
        confidence: NonNullable<SecurityFindingAnalysis['triage']>['confidence']
      ): SecurityFindingAnalysis => ({
        triage: {
          suggestedAction: 'dismiss',
          confidence,
          needsSandboxAnalysis: false,
          needsSandboxReasoning: 'No runtime path',
          triageAt: '2026-06-16T10:00:00.000Z',
        },
        analyzedAt: '2026-06-16T10:00:00.000Z',
      });
      mockBulkFindings.push(
        {
          id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          analysis: triageCandidate('high'),
          severity: 'low',
          dependency_scope: 'runtime',
        },
        {
          id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
          analysis: triageCandidate('medium'),
          severity: 'low',
          dependency_scope: 'runtime',
        }
      );
      mockGetSecurityAgentConfig.mockResolvedValue({
        auto_dismiss_enabled: true,
        auto_dismiss_confidence_threshold: 'high',
      } as Awaited<ReturnType<typeof securityConfigModule.getSecurityAgentConfig>>);

      await expect(
        autoDismissEligibleFindings(
          { userId: 'user-1' },
          {
            type: SecurityAuditLogActorType.CustomerUser,
            id: 'user-1',
            email: 'owner@example.com',
            name: 'Owner Example',
          }
        )
      ).resolves.toEqual({ dismissed: 1, skipped: 1, errors: 0 });

      expect(mockUpdatedRows).toHaveLength(1);
      expect(mockAuditRows).toHaveLength(1);
    });

    it('completes provider updates for the owner selection', async () => {
      const eligibleAnalysis: SecurityFindingAnalysis = {
        triage: {
          suggestedAction: 'dismiss',
          confidence: 'high',
          needsSandboxAnalysis: false,
          needsSandboxReasoning: 'No runtime path',
          triageAt: '2026-06-16T10:00:00.000Z',
        },
        analyzedAt: '2026-06-16T10:00:00.000Z',
      };
      mockBulkFindings.push(
        {
          id: '11111111-1111-4111-8111-111111111111',
          analysis: eligibleAnalysis,
          severity: 'low',
          dependency_scope: 'runtime',
        },
        {
          id: '22222222-2222-4222-8222-222222222222',
          analysis: eligibleAnalysis,
          severity: 'low',
          dependency_scope: 'runtime',
        },
        {
          id: '33333333-3333-4333-8333-333333333333',
          analysis: eligibleAnalysis,
          severity: 'low',
          dependency_scope: 'runtime',
        }
      );
      mockTransactionQueue.push(
        makeFinding({ id: '11111111-1111-4111-8111-111111111111', source_id: '42' }),
        makeFinding({ id: '22222222-2222-4222-8222-222222222222', source_id: '43' }),
        makeFinding({ id: '33333333-3333-4333-8333-333333333333', source_id: '44' })
      );
      mockGetSecurityAgentConfig.mockResolvedValue({
        auto_dismiss_enabled: true,
        auto_dismiss_confidence_threshold: 'high',
      } as Awaited<ReturnType<typeof securityConfigModule.getSecurityAgentConfig>>);
      mockGetIntegrationForOwner.mockResolvedValue(makeIntegration('inst-123'));
      mockDismissDependabotAlert.mockResolvedValue(undefined);

      const result = await autoDismissEligibleFindings(
        { userId: 'user-1' },
        {
          type: SecurityAuditLogActorType.CustomerUser,
          id: 'user-1',
          email: 'owner@example.com',
          name: 'Owner Example',
        }
      );

      expect(result).toEqual({ dismissed: 3, skipped: 0, errors: 0 });

      expect(mockGetIntegrationForOwner).toHaveBeenCalledTimes(1);
      expect(mockDismissDependabotAlert).toHaveBeenCalledTimes(3);
      expect(
        mockDismissDependabotAlert.mock.calls.map(call => call[3]).sort((a, b) => a - b)
      ).toEqual([42, 43, 44]);
      expect(mockDismissDependabotAlert.mock.calls.every(call => call[0] === 'inst-123')).toBe(
        true
      );
    });

    it('dismisses every finding across multiple read pages', async () => {
      // Mirrors the service's AUTO_DISMISS_BATCH_SIZE: queue two full pages and
      // a short tail so the service must loop until the short page appears and
      // aggregate totals across all three pages.
      const batchSize = 100;
      const eligibleAnalysis: SecurityFindingAnalysis = {
        triage: {
          suggestedAction: 'dismiss',
          confidence: 'high',
          needsSandboxAnalysis: false,
          needsSandboxReasoning: 'No runtime path',
          triageAt: '2026-06-16T10:00:00.000Z',
        },
        analyzedAt: '2026-06-16T10:00:00.000Z',
      };
      const findingId = (index: number) =>
        `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
      const makeRows = (start: number, count: number) =>
        Array.from({ length: count }, (_, offset) => ({
          id: findingId(start + offset),
          analysis: eligibleAnalysis,
          severity: 'low',
          dependency_scope: 'runtime',
        }));
      const page1 = makeRows(0, batchSize);
      const page2 = makeRows(batchSize, batchSize);
      const tailPage = makeRows(batchSize * 2, 3);
      const total = page1.length + page2.length + tailPage.length;
      mockBulkFindingsPages.push(page1, page2, tailPage);
      mockGetSecurityAgentConfig.mockResolvedValue({
        auto_dismiss_enabled: true,
        auto_dismiss_confidence_threshold: 'high',
      } as SecurityAgentConfig);
      mockGetIntegrationForOwner.mockResolvedValue(makeIntegration('inst-123'));
      mockDismissDependabotAlert.mockResolvedValue(undefined);

      const result = await autoDismissEligibleFindings(
        { userId: 'user-1' },
        {
          type: SecurityAuditLogActorType.CustomerUser,
          id: 'user-1',
          email: 'owner@example.com',
          name: 'Owner Example',
        }
      );

      expect(result).toEqual({ dismissed: total, skipped: 0, errors: 0 });
      expect(mockUpdatedRows).toHaveLength(total);
      // Two full pages keep the cursor advancing; the three-row tail page stops
      // the loop, so the bulk read runs exactly three times.
      expect(mockWhereCallCount.value).toBe(3);
      // The second read must carry the first page's last id as the keyset
      // bound, and the third the second page's: dropping the cursor would
      // re-read still-open candidates forever.
      expect(mockKeysetCursors).toEqual([
        undefined,
        findingId(batchSize - 1),
        findingId(batchSize * 2 - 1),
      ]);
      expect(mockDismissDependabotAlert).toHaveBeenCalledTimes(total);
      // One batched transaction and one batched audit insert per read page,
      // never one per finding.
      expect(mockTransactionCallCount.value).toBe(3);
      expect(mockAuditInsertCallCount.value).toBe(3);
      expect(mockAuditBatchSizes).toEqual([batchSize, batchSize, tailPage.length]);
    });

    it('bounds pending provider writebacks across read pages', async () => {
      const batchSize = 100;
      const eligibleAnalysis: SecurityFindingAnalysis = {
        triage: {
          suggestedAction: 'dismiss',
          confidence: 'high',
          needsSandboxAnalysis: false,
          needsSandboxReasoning: 'No runtime path',
          triageAt: '2026-06-16T10:00:00.000Z',
        },
        analyzedAt: '2026-06-16T10:00:00.000Z',
      };
      const findingId = (index: number) =>
        `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
      const makeRows = (start: number, count: number) =>
        Array.from({ length: count }, (_, offset) => ({
          id: findingId(start + offset),
          analysis: eligibleAnalysis,
          severity: 'low',
          dependency_scope: 'runtime',
        }));
      const page = makeRows(0, batchSize);
      const tailPage = makeRows(batchSize, 1);
      mockBulkFindingsPages.push(page, tailPage);
      mockGetSecurityAgentConfig.mockResolvedValue({
        auto_dismiss_enabled: true,
        auto_dismiss_confidence_threshold: 'high',
      } as SecurityAgentConfig);
      mockGetIntegrationForOwner.mockResolvedValue(makeIntegration('inst-123'));

      let releaseWritebacks!: () => void;
      const writebackGate = new Promise<void>(resolve => {
        releaseWritebacks = resolve;
      });
      mockDismissDependabotAlert.mockImplementation(async () => {
        await writebackGate;
      });

      const run = autoDismissEligibleFindings(
        { userId: 'user-1' },
        {
          type: SecurityAuditLogActorType.CustomerUser,
          id: 'user-1',
          email: 'owner@example.com',
          name: 'Owner Example',
        }
      );

      try {
        // Let the pagination loop run while every provider writeback is still
        // pending: the first page is read and dismissed locally, but the
        // writeback backpressure cap must stop the loop before it reads the
        // next page and queues the entire backlog in memory.
        for (let i = 0; i < 20; i++) {
          await new Promise<void>(resolve => setTimeout(resolve, 0));
        }
        expect(mockDismissDependabotAlert).toHaveBeenCalledTimes(5);
        expect(mockWhereCallCount.value).toBe(1);
        expect(mockTransactionCallCount.value).toBe(1);
        expect(mockAuditInsertCallCount.value).toBe(1);
        expect(mockUpdatedRows).toHaveLength(batchSize);
      } finally {
        releaseWritebacks();
      }

      await expect(run).resolves.toEqual({
        dismissed: batchSize + 1,
        skipped: 0,
        errors: 0,
      });
      expect(mockDismissDependabotAlert).toHaveBeenCalledTimes(batchSize + 1);
      expect(mockWhereCallCount.value).toBe(2);
      expect(mockTransactionCallCount.value).toBe(2);
      expect(mockUpdatedRows).toHaveLength(batchSize + 1);
    });
  });
});
