import { describe, expect, it } from '@jest/globals';

import {
  USER_DATA_EXPORT_DEFAULT_HEALTH_FILTER,
  USER_DATA_EXPORT_EMAIL_STATUSES,
  USER_DATA_EXPORT_HEALTH_FILTERS,
  USER_DATA_EXPORT_MAX_PAGE,
  USER_DATA_EXPORT_MAX_SEARCH_LENGTH,
  USER_DATA_EXPORT_STATUSES,
} from '@kilocode/uts-contracts';

import {
  applyDataExportFilters,
  EMAIL_STATUS_FILTER_OPTIONS,
  HEALTH_FILTER_OPTIONS,
  MAX_PAGE,
  parseDataExportFilters,
  parseEmailStatusFilter,
  parseHealthFilter,
  parsePage,
  parseSearch,
  parseStatusFilter,
  STATUS_FILTER_OPTIONS,
} from './data-export-filters';

describe('parsePage', () => {
  it('defaults to 1 for missing or invalid values', () => {
    expect(parsePage(null)).toBe(1);
    expect(parsePage('')).toBe(1);
    expect(parsePage('abc')).toBe(1);
    expect(parsePage('2junk')).toBe(1);
    expect(parsePage('0')).toBe(1);
    expect(parsePage('-3')).toBe(1);
    expect(parsePage('1.9')).toBe(1);
  });

  it('parses positive integers', () => {
    expect(parsePage('2')).toBe(2);
    expect(parsePage('25')).toBe(25);
    expect(parsePage(String(MAX_PAGE + 1))).toBe(MAX_PAGE);
  });
});

describe('parseHealthFilter', () => {
  it('defaults to needs_attention', () => {
    expect(parseHealthFilter(null)).toBe('needs_attention');
    expect(parseHealthFilter('bogus')).toBe('needs_attention');
  });

  it('accepts known health filters', () => {
    expect(parseHealthFilter('needs_attention')).toBe('needs_attention');
    expect(parseHealthFilter('active')).toBe('active');
    expect(parseHealthFilter('terminal')).toBe('terminal');
    expect(parseHealthFilter('all')).toBe('all');
  });
});

describe('parseStatusFilter', () => {
  it('returns undefined for missing or unknown values', () => {
    expect(parseStatusFilter(null)).toBeUndefined();
    expect(parseStatusFilter('bogus')).toBeUndefined();
  });

  it('accepts known statuses', () => {
    expect(parseStatusFilter('queued')).toBe('queued');
    expect(parseStatusFilter('processing')).toBe('processing');
    expect(parseStatusFilter('finalizing')).toBe('finalizing');
    expect(parseStatusFilter('ready')).toBe('ready');
    expect(parseStatusFilter('failed')).toBe('failed');
    expect(parseStatusFilter('expired')).toBe('expired');
  });
});

describe('parseEmailStatusFilter', () => {
  it('returns undefined for missing or unknown values', () => {
    expect(parseEmailStatusFilter(null)).toBeUndefined();
    expect(parseEmailStatusFilter('bogus')).toBeUndefined();
  });

  it('accepts known email statuses', () => {
    expect(parseEmailStatusFilter('pending')).toBe('pending');
    expect(parseEmailStatusFilter('sending')).toBe('sending');
    expect(parseEmailStatusFilter('sent')).toBe('sent');
    expect(parseEmailStatusFilter('failed')).toBe('failed');
  });
});

describe('parseSearch', () => {
  it('returns undefined for empty input', () => {
    expect(parseSearch(null)).toBeUndefined();
    expect(parseSearch('')).toBeUndefined();
    expect(parseSearch('   ')).toBeUndefined();
  });

  it('trims input and caps length at 320 characters', () => {
    expect(parseSearch('  user@example.com  ')).toBe('user@example.com');
    expect(parseSearch('x'.repeat(400))).toHaveLength(320);
  });
});

describe('parseDataExportFilters', () => {
  it('parses a full param set', () => {
    const filters = parseDataExportFilters(
      new URLSearchParams('health=active&status=failed&email=sent&q=abc&page=3')
    );
    expect(filters).toEqual({
      health: 'active',
      status: 'failed',
      emailStatus: 'sent',
      search: 'abc',
      page: 3,
    });
  });

  it('falls back to safe defaults for an empty param set', () => {
    expect(parseDataExportFilters(new URLSearchParams())).toEqual({
      health: 'needs_attention',
      status: undefined,
      emailStatus: undefined,
      search: undefined,
      page: 1,
    });
  });
});

describe('applyDataExportFilters', () => {
  it('omits default values from the URL', () => {
    const params = applyDataExportFilters(new URLSearchParams(), {
      health: 'needs_attention',
      status: undefined,
      emailStatus: undefined,
      search: undefined,
      page: 1,
    });
    expect(params.toString()).toBe('');
  });

  it('sets non-default values and removes stale keys', () => {
    const params = applyDataExportFilters(new URLSearchParams('health=all&page=4&q=old'), {
      health: 'all',
      status: 'ready',
      emailStatus: 'failed',
      search: undefined,
      page: 2,
    });
    expect(params.get('health')).toBe('all');
    expect(params.get('status')).toBe('ready');
    expect(params.get('email')).toBe('failed');
    expect(params.get('page')).toBe('2');
    expect(params.get('q')).toBeNull();
  });

  it('preserves unrelated params', () => {
    const params = applyDataExportFilters(new URLSearchParams('tab=other'), {
      health: 'needs_attention',
      status: undefined,
      emailStatus: undefined,
      search: 'user@example.com',
      page: 1,
    });
    expect(params.get('tab')).toBe('other');
    expect(params.get('q')).toBe('user@example.com');
  });
});

describe('shared contract alignment', () => {
  it('accepts every shared health filter and uses the shared default', () => {
    expect(parseHealthFilter(null)).toBe(USER_DATA_EXPORT_DEFAULT_HEALTH_FILTER);
    for (const filter of USER_DATA_EXPORT_HEALTH_FILTERS) {
      expect(parseHealthFilter(filter)).toBe(filter);
    }
  });

  it('accepts every shared email status and applies the shared bounds', () => {
    for (const status of USER_DATA_EXPORT_EMAIL_STATUSES) {
      expect(parseEmailStatusFilter(status)).toBe(status);
    }
    expect(MAX_PAGE).toBe(USER_DATA_EXPORT_MAX_PAGE);
    expect(parsePage(String(USER_DATA_EXPORT_MAX_PAGE + 1))).toBe(USER_DATA_EXPORT_MAX_PAGE);
    expect(parseSearch('x'.repeat(USER_DATA_EXPORT_MAX_SEARCH_LENGTH + 10))).toHaveLength(
      USER_DATA_EXPORT_MAX_SEARCH_LENGTH
    );
  });

  it('maps health filter options to exact labels in shared filter order', () => {
    expect(HEALTH_FILTER_OPTIONS).toEqual([
      { value: 'needs_attention', label: 'Needs attention' },
      { value: 'active', label: 'Active' },
      { value: 'terminal', label: 'Terminal' },
      { value: 'all', label: 'All exports' },
    ]);
    expect(HEALTH_FILTER_OPTIONS.map(option => option.value)).toEqual([
      ...USER_DATA_EXPORT_HEALTH_FILTERS,
    ]);
  });

  it('derives status filter options from the shared statuses with an any sentinel', () => {
    expect(STATUS_FILTER_OPTIONS).toEqual([
      { value: 'any', label: 'Any status' },
      ...USER_DATA_EXPORT_STATUSES.map(status => ({
        value: status,
        label: status.charAt(0).toUpperCase() + status.slice(1),
      })),
    ]);
  });

  it('maps email status options to exact labels with an any sentinel', () => {
    expect(EMAIL_STATUS_FILTER_OPTIONS).toEqual([
      { value: 'any', label: 'Any email status' },
      { value: 'pending', label: 'Pending' },
      { value: 'sending', label: 'Sending' },
      { value: 'sent', label: 'Sent' },
      { value: 'failed', label: 'Failed' },
    ]);
    expect(EMAIL_STATUS_FILTER_OPTIONS.map(option => option.value)).toEqual([
      'any',
      ...USER_DATA_EXPORT_EMAIL_STATUSES,
    ]);
  });
});
