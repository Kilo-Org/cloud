import { afterEach, describe, expect, it } from '@jest/globals';
import { sidebarQueryInput, sidebarQueryScope } from './sidebar-query-scope';
import { sidebarQueryScopeKey, sidebarScopeKey, sidebarUpdatedSince } from './sidebar-queries';

const originalTimezone = process.env.TZ;

afterEach(() => {
  if (originalTimezone === undefined) delete process.env.TZ;
  else process.env.TZ = originalTimezone;
});

describe('sidebarUpdatedSince', () => {
  it('computes the same UTC cutoff in any local timezone', () => {
    const now = new Date('2026-12-30T07:30:00.000Z');

    process.env.TZ = 'UTC';
    const utc = sidebarUpdatedSince(now);

    process.env.TZ = 'America/Los_Angeles';
    const losAngeles = sidebarUpdatedSince(now);

    expect(utc).toBe('2026-12-25T00:00:00.000Z');
    expect(losAngeles).toBe(utc);
  });
});

describe('sidebarQueryScopeKey', () => {
  it('matches sidebarScopeKey for a parsed sidebar query key', () => {
    const filters = {
      organizationId: 'org-1',
      createdOnPlatform: ['cloud-agent'],
      gitUrl: 'https://github.com/example/repo',
    };
    const queryKey = [['listWorkspaces'], { input: filters, userId: 'user-1' }];

    expect(sidebarQueryScopeKey(queryKey)).toBe(sidebarScopeKey(filters, 'user-1'));
  });

  it('rejects malformed options and input records consistently', () => {
    const malformedKeys = [
      [['listWorkspaces']],
      [['listWorkspaces'], { input: [] }],
      [['listWorkspaces'], []],
    ];

    for (const queryKey of malformedKeys) {
      expect(sidebarQueryScopeKey(queryKey)).toBeNull();
      expect(sidebarQueryInput(queryKey)).toBeNull();
      expect(sidebarQueryScope(queryKey)).toEqual({
        organizationId: null,
        userId: undefined,
      });
    }
  });

  it('preserves user scope from valid options when the input is missing', () => {
    const queryKey = [['listWorkspaces'], { userId: 'user-1' }];

    expect(sidebarQueryScopeKey(queryKey)).toBeNull();
    expect(sidebarQueryInput(queryKey)).toBeNull();
    expect(sidebarQueryScope(queryKey)).toEqual({
      organizationId: null,
      userId: 'user-1',
    });
  });
});
