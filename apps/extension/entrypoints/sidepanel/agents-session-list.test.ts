/* eslint-disable max-lines -- the response-shape helpers and their failure-mode cases share one contract */
import { describe, expect, it } from 'vitest';
import {
  activeSessionsRefetchInterval,
  historyEmptyMessage,
  isTerminalAuthError,
  mapActiveSessionRow,
  mapHistorySessionRow,
  queryErrorCode,
  queryErrorStatus,
  sessionEventAffectsActiveList,
  sessionStatusBadge,
} from './agents-session-list';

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

describe('queryErrorCode()', () => {
  it('reads the code from data and shape.data', () => {
    expect(queryErrorCode({ data: { code: 'UNAUTHORIZED' } })).toBe('UNAUTHORIZED');
    expect(queryErrorCode({ shape: { data: { code: 'FORBIDDEN' } } })).toBe('FORBIDDEN');
  });

  it('returns undefined when no code is present', () => {
    expect(queryErrorCode({ data: { httpStatus: 500 } })).toBeUndefined();
    expect(queryErrorCode(new TypeError('Failed to fetch'))).toBeUndefined();
  });
});

describe('isTerminalAuthError()', () => {
  it('classifies HTTP 401 and 403 on data or shape.data as terminal', () => {
    expect(isTerminalAuthError({ data: { httpStatus: 401 } })).toBe(true);
    expect(isTerminalAuthError({ shape: { data: { httpStatus: 403 } } })).toBe(true);
  });

  it('classifies UNAUTHORIZED and FORBIDDEN tRPC codes as terminal', () => {
    expect(isTerminalAuthError({ data: { code: 'UNAUTHORIZED', httpStatus: 500 } })).toBe(true);
    expect(isTerminalAuthError({ shape: { data: { code: 'FORBIDDEN' } } })).toBe(true);
  });

  it('reads errors with malformed or non-record values without throwing', () => {
    expect(queryErrorStatus({ data: 'nope', shape: { data: { httpStatus: 401 } } })).toBe(401);
    expect(queryErrorStatus(['not', 'an', 'error'])).toBeUndefined();
    expect(queryErrorCode({ data: { code: 403 } })).toBeUndefined();
    expect(isTerminalAuthError({ data: 'nope' })).toBe(false);
  });

  it('keeps transient and unknown failures retryable', () => {
    expect(isTerminalAuthError({ data: { httpStatus: 500 } })).toBe(false);
    expect(isTerminalAuthError({ data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 } })).toBe(
      false
    );
    expect(isTerminalAuthError(new TypeError('Failed to fetch'))).toBe(false);
    expect(isTerminalAuthError(null)).toBe(false);
  });
});

describe('activeSessionsRefetchInterval()', () => {
  it('polls only while active and stops while connected and healthy', () => {
    expect(activeSessionsRefetchInterval({ connected: true, error: null, isActive: false })).toBe(
      false
    );
    expect(activeSessionsRefetchInterval({ connected: true, error: null, isActive: true })).toBe(
      false
    );
    expect(
      activeSessionsRefetchInterval({ connected: true, error: undefined, isActive: true })
    ).toBe(false);
    expect(activeSessionsRefetchInterval({ connected: false, error: null, isActive: true })).toBe(
      10_000
    );
  });

  it('stops polling on terminal auth errors but keeps transient error polling', () => {
    expect(
      activeSessionsRefetchInterval({
        connected: true,
        error: { data: { httpStatus: 401 } },
        isActive: true,
      })
    ).toBe(false);
    expect(
      activeSessionsRefetchInterval({
        connected: false,
        error: { data: { code: 'FORBIDDEN' } },
        isActive: true,
      })
    ).toBe(false);
    expect(
      activeSessionsRefetchInterval({
        connected: true,
        error: { data: { httpStatus: 503 } },
        isActive: true,
      })
    ).toBe(30_000);
  });
});

describe('sessionEventAffectsActiveList()', () => {
  const shownSessionId = 'ses_shown';
  const scope = { activeSessionIds: new Set([shownSessionId]), organizationId: 'Org-123' };
  const sessionRow = (overrides: Record<string, unknown> = {}) => ({
    organizationId: 'org-123',
    parentSessionId: null,
    sessionId: 'ses_root',
    ...overrides,
  });

  it('accepts root sessions in the active organization case-insensitively', () => {
    expect(sessionEventAffectsActiveList('session.created', { session: sessionRow() }, scope)).toBe(
      true
    );
    expect(
      sessionEventAffectsActiveList(
        'session.updated',
        { session: sessionRow({ organizationId: 'ORG-123' }) },
        { activeSessionIds: new Set(), organizationId: 'org-123' }
      )
    ).toBe(true);
  });

  it('rejects child sessions and sessions in other organizations', () => {
    expect(
      sessionEventAffectsActiveList(
        'session.created',
        { session: sessionRow({ parentSessionId: 'ses_parent' }) },
        scope
      )
    ).toBe(false);
    expect(
      sessionEventAffectsActiveList(
        'session.updated',
        { session: sessionRow({ organizationId: 'org-other' }) },
        scope
      )
    ).toBe(false);
  });

  it('accepts root events touching a currently shown session id', () => {
    expect(
      sessionEventAffectsActiveList(
        'session.updated',
        { session: sessionRow({ organizationId: 'org-other', sessionId: shownSessionId }) },
        scope
      )
    ).toBe(true);
  });

  it('filters deleted sessions by root parent and organization', () => {
    const deleted = {
      organizationId: 'org-123',
      parentSessionId: null,
      sessionId: 'ses_deleted',
    };
    expect(sessionEventAffectsActiveList('session.deleted', deleted, scope)).toBe(true);
    expect(
      sessionEventAffectsActiveList(
        'session.deleted',
        { ...deleted, parentSessionId: 'ses_p' },
        scope
      )
    ).toBe(false);
    expect(
      sessionEventAffectsActiveList(
        'session.deleted',
        { ...deleted, organizationId: 'org-other' },
        scope
      )
    ).toBe(false);
  });

  it('accepts compact status frames only for shown sessions', () => {
    expect(
      sessionEventAffectsActiveList('session.status.updated', { sessionId: shownSessionId }, scope)
    ).toBe(true);
    expect(
      sessionEventAffectsActiveList('session.status.updated', { sessionId: 'ses_hidden' }, scope)
    ).toBe(false);
  });
});
