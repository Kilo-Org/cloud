import { describe, expect, it } from 'vitest';

import {
  activeAuditLogFilterCount,
  activeAuditLogFilters,
  AUDIT_LOG_TIME_PRESETS,
  auditLogFilterChipLabel,
  auditLogFilterDraftError,
  auditLogFiltersToInput,
  auditLogTimeRangeLabelKey,
  clearAuditLogFilters,
  draftToFilters,
  EMPTY_AUDIT_LOG_FILTERS,
  endOfLocalDayIso,
  filtersToDraft,
  hasActiveAuditLogFilters,
  isValidActorEmail,
  normalizeAuditLogFilters,
  removeAuditLogFilter,
  startOfLocalDayIso,
} from './audit-log-filters';

const NOW = new Date('2026-01-20T12:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

describe('audit log filters', () => {
  it('canonicalizes action, email and search values', () => {
    const normalized = normalizeAuditLogFilters({
      action: [
        'organization.user.login',
        'organization.settings.change',
        'organization.user.login',
      ],
      actorEmail: '  owner@example.com  ',
      fuzzySearch: '  renamed  ',
      timeRange: '24h',
      startTime: '2026-01-19T12:00:00.000Z',
      endTime: '2026-01-20T12:00:00.000Z',
    });
    expect(normalized).toEqual({
      action: ['organization.settings.change', 'organization.user.login'],
      actorEmail: 'owner@example.com',
      fuzzySearch: 'renamed',
      timeRange: '24h',
      startTime: '2026-01-19T12:00:00.000Z',
      endTime: undefined,
    });
  });

  it('omits empty values from the procedure input', () => {
    expect(auditLogFiltersToInput(EMPTY_AUDIT_LOG_FILTERS)).toEqual({});
    expect(
      auditLogFiltersToInput(
        normalizeAuditLogFilters({ actorEmail: '   ', fuzzySearch: '   ', action: [] })
      )
    ).toEqual({});
  });

  it('validates actor email and forwards only valid filters', () => {
    expect(isValidActorEmail('')).toBe(true);
    expect(isValidActorEmail('  ')).toBe(true);
    expect(isValidActorEmail('owner@example.com')).toBe(true);
    expect(isValidActorEmail('  owner@example.com  ')).toBe(true);
    expect(isValidActorEmail('not-an-email')).toBe(false);
    expect(isValidActorEmail('owner@')).toBe(false);

    const input = auditLogFiltersToInput(
      normalizeAuditLogFilters({
        action: ['organization.settings.change'],
        actorEmail: 'not-an-email',
        fuzzySearch: 'rename',
        timeRange: 'custom',
        startTime: '2026-01-02T00:00:00.000Z',
        endTime: '2026-01-01T23:59:59.999Z',
      })
    );
    expect(input.action).toEqual(['organization.settings.change']);
    expect(input.fuzzySearch).toBe('rename');
    expect(input).not.toHaveProperty('actorEmail');
    expect(input.startTime).toBe('2026-01-02T00:00:00.000Z');
    expect(input.endTime).toBeUndefined();
  });

  it('applies rolling presets without an end time', () => {
    const draft = {
      action: [],
      actorEmail: '',
      timeRange: '24h',
      customStartDate: undefined,
      customEndDate: undefined,
    } as const;
    const filters = draftToFilters(draft, '', NOW);
    expect(filters.startTime).toBe(new Date(NOW.getTime() - DAY_MS).toISOString());
    expect(filters.endTime).toBeUndefined();

    for (const option of AUDIT_LOG_TIME_PRESETS) {
      const preset = draftToFilters({ ...draft, timeRange: option.preset }, '', NOW);
      expect(preset.startTime).toBeDefined();
      expect(preset.endTime).toBeUndefined();
    }
  });

  it('converts custom dates to local start-of-day and end-of-day ISO timestamps', () => {
    const start = new Date(2026, 0, 10, 15, 30);
    const end = new Date(2026, 0, 11, 8, 15);
    expect(startOfLocalDayIso(start)).toBe(new Date(2026, 0, 10, 0, 0, 0, 0).toISOString());
    expect(endOfLocalDayIso(end)).toBe(new Date(2026, 0, 11, 23, 59, 59, 999).toISOString());

    const filters = draftToFilters(
      {
        action: ['organization.settings.change'],
        actorEmail: 'owner@example.com',
        timeRange: 'custom',
        customStartDate: start,
        customEndDate: end,
      },
      'rename',
      NOW
    );
    expect(filters.startTime).toBe(new Date(2026, 0, 10, 0, 0, 0, 0).toISOString());
    expect(filters.endTime).toBe(new Date(2026, 0, 11, 23, 59, 59, 999).toISOString());
    expect(filters.fuzzySearch).toBe('rename');
  });

  it('round-trips custom filters through the draft', () => {
    const start = startOfLocalDayIso(new Date(2026, 0, 10));
    const end = endOfLocalDayIso(new Date(2026, 0, 11));
    const filters = normalizeAuditLogFilters({
      action: ['organization.settings.change'],
      actorEmail: 'owner@example.com',
      fuzzySearch: 'rename',
      timeRange: 'custom',
      startTime: start,
      endTime: end,
    });
    const draft = filtersToDraft(filters);
    expect(draft.timeRange).toBe('custom');
    expect(draft.customStartDate?.toISOString()).toBe(start);
    expect(draft.customEndDate?.toISOString()).toBe(end);
    expect(draftToFilters(draft, filters.fuzzySearch, NOW)).toEqual(filters);
  });

  it('rejects malformed emails and reversed custom ranges', () => {
    expect(
      auditLogFilterDraftError({
        action: [],
        actorEmail: 'not-an-email',
        timeRange: 'all',
        customStartDate: undefined,
        customEndDate: undefined,
      })
    ).toBe('actorEmail');
    expect(
      auditLogFilterDraftError({
        action: [],
        actorEmail: 'owner@example.com',
        timeRange: 'custom',
        customStartDate: new Date(2026, 0, 12),
        customEndDate: new Date(2026, 0, 11),
      })
    ).toBe('timeRange');
    expect(
      auditLogFilterDraftError({
        action: [],
        actorEmail: 'owner@example.com',
        timeRange: 'custom',
        customStartDate: new Date(2026, 0, 11),
        customEndDate: new Date(2026, 0, 11),
      })
    ).toBeNull();
    expect(
      auditLogFilterDraftError({
        action: [],
        actorEmail: '',
        timeRange: '7d',
        customStartDate: undefined,
        customEndDate: undefined,
      })
    ).toBeNull();
  });

  it('lists active filters, removes one, and clears all', () => {
    const filters = normalizeAuditLogFilters({
      action: ['organization.user.login', 'organization.settings.change'],
      actorEmail: 'owner@example.com',
      fuzzySearch: 'rename',
      timeRange: '7d',
      startTime: '2026-01-13T12:00:00.000Z',
    });
    expect(hasActiveAuditLogFilters(filters)).toBe(true);
    expect(activeAuditLogFilterCount(filters)).toBe(4);
    const active = activeAuditLogFilters(filters);
    expect(active).toEqual([
      { kind: 'action', action: 'organization.settings.change' },
      { kind: 'action', action: 'organization.user.login' },
      { kind: 'actorEmail', actorEmail: 'owner@example.com' },
      { kind: 'timeRange', timeRange: '7d' },
    ]);

    const firstFilter = active[0];
    const timeFilter = active[3];
    if (!firstFilter || !timeFilter) {
      throw new Error('expected action and time filters');
    }
    const removeAction = removeAuditLogFilter(filters, firstFilter);
    expect(removeAction.action).toEqual(['organization.user.login']);
    const removeTime = removeAuditLogFilter(filters, timeFilter);
    expect(removeTime.timeRange).toBe('all');
    expect(removeTime.startTime).toBeUndefined();
    expect(removeTime.endTime).toBeUndefined();

    expect(clearAuditLogFilters()).toBe(EMPTY_AUDIT_LOG_FILTERS);
    expect(hasActiveAuditLogFilters(EMPTY_AUDIT_LOG_FILTERS)).toBe(false);
    expect(activeAuditLogFilterCount(EMPTY_AUDIT_LOG_FILTERS)).toBe(0);
  });

  it('builds localized chip labels from action and range keys', () => {
    const t = ((key: string) => key) as never;
    expect(auditLogTimeRangeLabelKey('24h')).toBe('organization.auditLog.filters.time24h');
    expect(auditLogTimeRangeLabelKey('custom')).toBe('organization.auditLog.filters.timeCustom');
    expect(
      auditLogFilterChipLabel(t, {
        kind: 'action',
        action: 'organization.settings.change',
      })
    ).toBe('organization.auditLog.action.settingsChange');
    expect(
      auditLogFilterChipLabel(t, {
        kind: 'actorEmail',
        actorEmail: 'owner@example.com',
      })
    ).toContain('organization.auditLog.filters.actorChip');
    expect(auditLogFilterChipLabel(t, { kind: 'timeRange', timeRange: '7d' })).toContain(
      'organization.auditLog.filters.timeChip'
    );
  });
});
