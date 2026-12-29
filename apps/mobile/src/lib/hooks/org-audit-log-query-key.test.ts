import { describe, expect, it, vi } from 'vitest';

import {
  EMPTY_AUDIT_LOG_FILTERS,
  normalizeAuditLogFilters,
} from '@/lib/organization/audit-log-filters';
import { orgAuditLogQueryKey } from './use-org-billing-queries';

vi.mock('@/lib/trpc', () => ({
  trpcClient: { organizations: { auditLogs: { list: { query: vi.fn() } } } },
  useTRPC: () => ({}),
}));

describe('orgAuditLogQueryKey', () => {
  it('keeps the exact two-element prefix when filters are omitted or empty', () => {
    expect(orgAuditLogQueryKey('org-1')).toEqual(['organizations.auditLogs.list', 'org-1']);
    expect(orgAuditLogQueryKey('org-1')).toHaveLength(2);
    expect(orgAuditLogQueryKey('org-1', EMPTY_AUDIT_LOG_FILTERS)).toEqual([
      'organizations.auditLogs.list',
      'org-1',
    ]);
    expect(
      orgAuditLogQueryKey('org-1', normalizeAuditLogFilters({ actorEmail: '  ', fuzzySearch: ' ' }))
    ).toHaveLength(2);
  });

  it('adds the normalized input as a third key element when filters are active', () => {
    const key = orgAuditLogQueryKey(
      'org-1',
      normalizeAuditLogFilters({
        action: ['organization.user.login', 'organization.settings.change'],
        actorEmail: ' owner@example.com ',
        fuzzySearch: ' rename ',
        timeRange: 'custom',
        startTime: '2026-01-02T00:00:00.000Z',
        endTime: '2026-01-03T23:59:59.999Z',
      })
    );
    expect(key).toEqual([
      'organizations.auditLogs.list',
      'org-1',
      {
        action: ['organization.settings.change', 'organization.user.login'],
        actorEmail: 'owner@example.com',
        fuzzySearch: 'rename',
        startTime: '2026-01-02T00:00:00.000Z',
        endTime: '2026-01-03T23:59:59.999Z',
      },
    ]);
  });
});
