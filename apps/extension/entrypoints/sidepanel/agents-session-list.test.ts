import { describe, expect, it } from 'vitest';
import {
  cliSessionsNextPageParam,
  historyEmptyMessage,
  mapActiveSessionRow,
  mapHistorySessionRow,
  queryErrorStatus,
  sessionEventMatchesActiveScope,
  sessionStatusBadge,
} from './agents-session-list';

describe('sessionEventMatchesActiveScope()', () => {
  it('matches organization events case-insensitively and personal null scope', () => {
    const payload = { session: { id: 'ses-1', organizationId: 'Org-A' } };
    expect(
      sessionEventMatchesActiveScope({
        cachedSessionIds: new Set(),
        organizationId: 'org-a',
        payload,
      })
    ).toBe(true);
    expect(
      sessionEventMatchesActiveScope({
        cachedSessionIds: new Set(),
        organizationId: 'org-b',
        payload,
      })
    ).toBe(false);
    expect(
      sessionEventMatchesActiveScope({
        cachedSessionIds: new Set(),
        organizationId: null,
        payload: { sessionId: 'ses-1', organizationId: null },
      })
    ).toBe(true);
  });

  it('matches lightweight status frames only for currently cached session ids', () => {
    const lightweight = { sessionId: 'ses-listed' };
    expect(
      sessionEventMatchesActiveScope({
        cachedSessionIds: new Set(['ses-listed']),
        organizationId: 'org-a',
        payload: lightweight,
      })
    ).toBe(true);
    expect(
      sessionEventMatchesActiveScope({
        cachedSessionIds: new Set(['ses-listed']),
        organizationId: null,
        payload: { sessionId: 'ses-other' },
      })
    ).toBe(false);
  });

  it('matches events for cached session ids even when the organization differs', () => {
    expect(
      sessionEventMatchesActiveScope({
        cachedSessionIds: new Set(['ses-listed']),
        organizationId: 'org-a',
        payload: { session: { id: 'ses-listed', organizationId: 'org-b' } },
      })
    ).toBe(true);
  });

  it('does not treat a missing organization id as personal scope', () => {
    expect(
      sessionEventMatchesActiveScope({
        cachedSessionIds: new Set(),
        organizationId: null,
        payload: { session: { id: 'ses-missing' } },
      })
    ).toBe(false);
    expect(
      sessionEventMatchesActiveScope({
        cachedSessionIds: new Set(),
        organizationId: null,
        payload: { organizationId: undefined, sessionId: 'ses-missing' },
      })
    ).toBe(false);
    expect(
      sessionEventMatchesActiveScope({
        cachedSessionIds: new Set(),
        organizationId: null,
        payload: { organizationId: null, sessionId: 'ses-personal' },
      })
    ).toBe(true);
  });
});

describe('cliSessionsNextPageParam()', () => {
  it('follows cursors until the max page cap', () => {
    const page = { nextCursor: 'cursor-2' };
    expect(cliSessionsNextPageParam(page, [page])).toBe('cursor-2');
    expect(cliSessionsNextPageParam(page, [page, page, page, page])).toBe('cursor-2');
    expect(cliSessionsNextPageParam(page, [page, page, page, page, page])).toBeUndefined();
  });

  it('returns undefined when the page has no next cursor', () => {
    expect(cliSessionsNextPageParam({ nextCursor: null }, [{ nextCursor: null }])).toBeUndefined();
  });
});

describe('sessionStatusBadge()', () => {
  it('returns null for null status', () => {
    expect(sessionStatusBadge(null)).toBeNull();
  });

  it('returns "Needs input" for question status (case insensitive)', () => {
    const badge = sessionStatusBadge('question');
    expect(badge).not.toBeNull();
    expect(badge!.label).toBe('Needs input');
  });

  it('returns "Needs input" for uppercase QUESTION', () => {
    const badge = sessionStatusBadge('QUESTION');
    expect(badge).not.toBeNull();
    expect(badge!.label).toBe('Needs input');
  });

  it('returns "Needs input" for permission status', () => {
    const badge = sessionStatusBadge('permission');
    expect(badge).not.toBeNull();
    expect(badge!.label).toBe('Needs input');
  });

  it('returns "Running" for running status', () => {
    const badge = sessionStatusBadge('running');
    expect(badge).not.toBeNull();
    expect(badge!.label).toBe('Running');
  });

  it("maps the cloud agent's busy status onto the Running label", () => {
    const badge = sessionStatusBadge('busy');
    expect(badge!.label).toBe('Running');
    expect(badge!.className).toContain('bg-status-green');
  });

  it('maps retry onto a Retrying label', () => {
    expect(sessionStatusBadge('retry')!.label).toBe('Retrying');
  });

  it('returns "Running" for uppercase RUNNING', () => {
    const badge = sessionStatusBadge('RUNNING');
    expect(badge).not.toBeNull();
    expect(badge!.label).toBe('Running');
  });

  it('capitalizes an unrecognized status label', () => {
    const badge = sessionStatusBadge('idle');
    expect(badge).not.toBeNull();
    expect(badge!.label).toBe('Idle');
  });

  it('returns "Needs input" with yellow styling for question', () => {
    const badge = sessionStatusBadge('question');
    expect(badge!.className).toContain('bg-status-yellow');
    expect(badge!.className).toContain('text-status-yellow');
  });

  it('returns "Running" with green styling', () => {
    const badge = sessionStatusBadge('running');
    expect(badge!.className).toContain('bg-status-green');
    expect(badge!.className).toContain('text-status-green');
  });

  it('returns fallback with muted styling for unknown status', () => {
    const badge = sessionStatusBadge('unknown');
    expect(badge!.className).toContain('bg-surface-selected');
    expect(badge!.className).toContain('text-foreground-muted');
  });

  // An empty-string status renders no badge — an empty pill carries no signal.
  it('returns null for empty string status', () => {
    expect(sessionStatusBadge('')).toBeNull();
  });
});

describe('mapActiveSessionRow()', () => {
  const baseSession = {
    connectionId: 'cli-owner-1',
    id: 'ses_test1234567890123456789A',
    status: 'idle',
    title: 'Test Session',
  };

  it('maps id, title, and status through typed fields', () => {
    const row = mapActiveSessionRow(baseSession);
    expect(row.id).toBe('ses_test1234567890123456789A');
    expect(row.title).toBe('Test Session');
    expect(row.status).toBe('idle');
  });

  it('maps gitUrl to repository and null when absent', () => {
    expect(mapActiveSessionRow(baseSession).repository).toBeNull();
    expect(
      mapActiveSessionRow({ ...baseSession, gitUrl: 'https://github.com/org/repo' }).repository
    ).toBe('https://github.com/org/repo');
  });

  it('maps gitBranch to gitBranch and null when absent', () => {
    expect(mapActiveSessionRow(baseSession).gitBranch).toBeNull();
    expect(mapActiveSessionRow({ ...baseSession, gitBranch: 'feature/branch' }).gitBranch).toBe(
      'feature/branch'
    );
  });

  it('marks isCloudAgent: true when connectionId === "cloud-agent"', () => {
    const cloud = mapActiveSessionRow({ ...baseSession, connectionId: 'cloud-agent' });
    expect(cloud.isCloudAgent).toBe(true);
  });

  it('marks isCloudAgent: false for any other connectionId', () => {
    expect(mapActiveSessionRow({ ...baseSession, connectionId: 'cli-owner-1' }).isCloudAgent).toBe(
      false
    );
    expect(mapActiveSessionRow({ ...baseSession, connectionId: 'uuid-other' }).isCloudAgent).toBe(
      false
    );
  });

  it('passes through empty string title (UI handles fallback)', () => {
    const row = mapActiveSessionRow({ ...baseSession, title: '' });
    // ?? null does NOT coalesce empty strings — the UI layers its own fallback.
    expect(row.title).toBe('');
  });
});

describe('mapHistorySessionRow()', () => {
  const wireRow = {
    session_id: 'ses_history12345678901234567',
    title: 'History Title',
    updated_at: '2026-07-30T12:00:00.000Z',
  };

  it('maps session_id → id, title → title, updated_at → updatedAt', () => {
    const row = mapHistorySessionRow(wireRow);
    expect(row.id).toBe('ses_history12345678901234567');
    expect(row.title).toBe('History Title');
    expect(row.updatedAt).toBe('2026-07-30T12:00:00.000Z');
  });

  it('passes through null title', () => {
    const row = mapHistorySessionRow({ ...wireRow, title: null });
    expect(row.title).toBeNull();
  });
});

describe('historyEmptyMessage()', () => {
  it('keeps the search copy while searching, whatever else is listed', () => {
    expect(historyEmptyMessage({ hasActiveSessions: true, isSearching: true })).toBe(
      'No sessions match your search.'
    );
    expect(historyEmptyMessage({ hasActiveSessions: false, isSearching: true })).toBe(
      'No sessions match your search.'
    );
  });

  it('does not claim a first run when active sessions are listed above', () => {
    expect(historyEmptyMessage({ hasActiveSessions: true, isSearching: false })).toBe(
      'No past sessions yet.'
    );
  });

  it('invites the first session only when the account has none', () => {
    expect(historyEmptyMessage({ hasActiveSessions: false, isSearching: false })).toBe(
      'No sessions yet. Start your first session above.'
    );
  });
});

describe('queryErrorStatus()', () => {
  it('reads the status a tRPC client error carries on data', () => {
    expect(queryErrorStatus({ data: { code: 'PAYMENT_REQUIRED', httpStatus: 402 } })).toBe(402);
  });

  it('reads the status a tRPC client error carries on shape.data', () => {
    expect(queryErrorStatus({ message: 'boom', shape: { data: { httpStatus: 500 } } })).toBe(500);
  });

  it('returns undefined when the error carries no status', () => {
    expect(queryErrorStatus(new TypeError('Failed to fetch'))).toBeUndefined();
    expect(queryErrorStatus(null)).toBeUndefined();
    expect(queryErrorStatus({ message: 'Failed to fetch' })).toBeUndefined();
  });
});
