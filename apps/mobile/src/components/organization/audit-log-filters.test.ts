import { describe, expect, it, vi } from 'vitest';

import { type OrgAuditLogAction } from '@/components/organization/audit-log-action-label';
import {
  countActiveAuditLogFilters,
  endOfLocalDayIso,
  hasActiveAuditLogFilters,
  isInvalidAuditDateRange,
  isValidAuditActorEmail,
  normalizeAuditLogActions,
  normalizeAuditLogActorEmail,
  normalizeAuditLogSearch,
  normalizeAuditLogTimestamp,
  startOfLocalDayIso,
  toAuditLogListFilterInput,
} from '@/components/organization/audit-log-filters';
import {
  orgAuditLogFilteredQueryKey,
  orgAuditLogQueryKey,
} from '@/lib/hooks/use-org-billing-queries';

vi.mock('@/lib/trpc', () => ({
  trpcClient: {},
  useTRPC: () => ({}),
}));

describe('normalizeAuditLogSearch', () => {
  it('trims text and turns blank input into undefined', () => {
    expect(normalizeAuditLogSearch('  admin  ')).toBe('admin');
    expect(normalizeAuditLogSearch('   ')).toBeUndefined();
    expect(normalizeAuditLogSearch(undefined)).toBeUndefined();
  });
});

describe('actor email validation', () => {
  it('accepts a trimmed valid into the filter and drops malformed text', () => {
    expect(isValidAuditActorEmail(' owner@example.com ')).toBe(true);
    expect(normalizeAuditLogActorEmail(' owner@example.com ')).toBe('owner@example.com');
    expect(isValidAuditActorEmail('not-an-email')).toBe(false);
    expect(normalizeAuditLogActorEmail('not-an-email')).toBeUndefined();
    expect(normalizeAuditLogActorEmail('   ')).toBeUndefined();
  });
});

describe('normalizeAuditLogActions', () => {
  it('drops unknown actions and sorts and deduplicates known ones', () => {
    expect(
      normalizeAuditLogActions([
        'organization.user.login',
        'organization.future.action',
        'organization.member.remove',
        'organization.user.login',
      ])
    ).toEqual(['organization.member.remove', 'organization.user.login']);
    expect(normalizeAuditLogActions(['organization.future.action'])).toBeUndefined();
    expect(normalizeAuditLogActions([])).toBeUndefined();
    expect(normalizeAuditLogActions(undefined)).toBeUndefined();
  });
});

describe('normalizeAuditLogTimestamp', () => {
  it('accepts ISO-8601 instants and drops malformed values', () => {
    expect(normalizeAuditLogTimestamp(' 2026-01-01T00:00:00.000Z ')).toBe(
      '2026-01-01T00:00:00.000Z'
    );
    expect(normalizeAuditLogTimestamp('2026-01-01')).toBeUndefined();
    expect(normalizeAuditLogTimestamp('not a timestamp')).toBeUndefined();
    expect(normalizeAuditLogTimestamp('')).toBeUndefined();
  });
});

describe('date bounds', () => {
  it('computes local start and end of day as ISO instants', () => {
    const day = new Date(2026, 6, 15, 13, 45, 30);
    expect(startOfLocalDayIso(day)).toBe(new Date(2026, 6, 15, 0, 0, 0, 0).toISOString());
    expect(endOfLocalDayIso(day)).toBe(new Date(2026, 6, 15, 23, 59, 59, 999).toISOString());
    expect(startOfLocalDayIso(new Date(Number.NaN))).toBeUndefined();
    expect(endOfLocalDayIso(new Date(Number.NaN))).toBeUndefined();
  });

  it('flags a range whose start is after its end', () => {
    expect(isInvalidAuditDateRange('2026-02-02T00:00:00.000Z', '2026-02-01T00:00:00.000Z')).toBe(
      true
    );
    expect(isInvalidAuditDateRange('2026-02-01T00:00:00.000Z', '2026-02-02T00:00:00.000Z')).toBe(
      false
    );
    expect(isInvalidAuditDateRange('2026-02-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z')).toBe(
      false
    );
    expect(isInvalidAuditDateRange('2026-02-02T00:00:00.000Z', undefined)).toBe(false);
  });
});

describe('toAuditLogListFilterInput', () => {
  it('builds only the validated wire fragment', () => {
    expect(
      toAuditLogListFilterInput({
        fuzzySearch: '  admin  ',
        action: [
          'organization.user.login',
          'organization.member.remove',
          'organization.user.login',
          'organization.future.action' as unknown as OrgAuditLogAction,
        ],
        actorEmail: ' owner@example.com ',
        startTime: '2026-01-01T00:00:00.000Z',
        endTime: '2026-01-31T23:59:59.999Z',
      })
    ).toEqual({
      fuzzySearch: 'admin',
      action: ['organization.member.remove', 'organization.user.login'],
      actorEmail: 'owner@example.com',
      startTime: '2026-01-01T00:00:00.000Z',
      endTime: '2026-01-31T23:59:59.999Z',
    });
  });

  it('drops blank search, malformed email, and inverted date ranges', () => {
    expect(
      toAuditLogListFilterInput({
        fuzzySearch: '   ',
        actorEmail: 'malformed',
        startTime: '2026-02-02T00:00:00.000Z',
        endTime: '2026-02-01T00:00:00.000Z',
      })
    ).toEqual({});
  });

  it('keeps only the valid bound when the other bound is malformed', () => {
    expect(
      toAuditLogListFilterInput({
        startTime: 'not a timestamp',
        endTime: '2026-02-01T00:00:00.000Z',
      })
    ).toEqual({ endTime: '2026-02-01T00:00:00.000Z' });
  });
});

describe('orgAuditLogFilteredQueryKey', () => {
  it('keeps the unfiltered prefix and changes with normalized filters', () => {
    expect(orgAuditLogFilteredQueryKey('org-1', {})).toEqual(orgAuditLogQueryKey('org-1'));
    expect(
      orgAuditLogFilteredQueryKey('org-1', {
        fuzzySearch: '  admin  ',
        action: ['organization.user.login', 'organization.member.remove'],
        actorEmail: 'owner@example.com',
      })
    ).toEqual([
      'organizations.auditLogs.list',
      'org-1',
      {
        fuzzySearch: 'admin',
        action: ['organization.member.remove', 'organization.user.login'],
        actorEmail: 'owner@example.com',
      },
    ]);
    expect(orgAuditLogFilteredQueryKey('org-1', { fuzzySearch: 'admin' })).not.toEqual(
      orgAuditLogFilteredQueryKey('org-1', { fuzzySearch: 'member' })
    );
  });
});

describe('active filter helpers', () => {
  it('counts each active sheet filter and excludes search', () => {
    expect(countActiveAuditLogFilters({})).toBe(0);
    expect(countActiveAuditLogFilters({ fuzzySearch: 'admin' })).toBe(0);
    expect(
      countActiveAuditLogFilters({
        action: ['organization.user.login', 'organization.member.remove'],
        actorEmail: 'owner@example.com',
      })
    ).toBe(2);
    expect(
      countActiveAuditLogFilters({
        action: ['organization.user.login'],
        actorEmail: 'owner@example.com',
        startTime: '2026-01-01T00:00:00.000Z',
        endTime: '2026-01-31T23:59:59.999Z',
      })
    ).toBe(4);
    expect(countActiveAuditLogFilters({ actorEmail: 'malformed' })).toBe(0);
  });

  it('reports active state for valid sheet filters and search', () => {
    expect(hasActiveAuditLogFilters({})).toBe(false);
    expect(hasActiveAuditLogFilters({ fuzzySearch: '   ' })).toBe(false);
    expect(hasActiveAuditLogFilters({ fuzzySearch: 'admin' })).toBe(true);
    expect(hasActiveAuditLogFilters({ actorEmail: 'owner@example.com' })).toBe(true);
    expect(hasActiveAuditLogFilters({ actorEmail: 'malformed' })).toBe(false);
  });
});
