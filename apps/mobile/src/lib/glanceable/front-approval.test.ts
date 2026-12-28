import { describe, expect, it } from 'vitest';

import { type FrontApprovableRow, pickFrontApprovableSession } from './front-approval';

function row(
  id: string,
  status: string,
  fields: Omit<FrontApprovableRow, 'id' | 'status'> = {}
): FrontApprovableRow {
  return { id, status, ...fields };
}

describe('pickFrontApprovableSession', () => {
  it('returns null for an empty list', () => {
    expect(pickFrontApprovableSession([])).toBeNull();
  });

  it('returns null when no row waits on a permission', () => {
    const rows = [
      row('running', 'busy', { statusUpdatedAt: '2026-01-01T00:00:00.000Z' }),
      row('idle', 'idle', { statusUpdatedAt: '2026-01-01T00:00:00.000Z' }),
      row('starting', 'starting'),
    ];

    expect(pickFrontApprovableSession(rows)).toBeNull();
  });

  it('returns null for a question-only front', () => {
    const rows = [
      row('question-old', 'question', { statusUpdatedAt: '2026-01-01T00:00:00.000Z' }),
      row('question-new', 'question', { statusUpdatedAt: '2026-01-02T00:00:00.000Z' }),
      row('retry', 'retry', { statusUpdatedAt: '2026-01-03T00:00:00.000Z' }),
    ];

    expect(pickFrontApprovableSession(rows)).toBeNull();
  });

  it('picks the permission row with the earliest status timestamp', () => {
    const rows = [
      row('question', 'question', { statusUpdatedAt: '2025-12-31T00:00:00.000Z' }),
      row('permission-new', 'permission', { statusUpdatedAt: '2026-01-02T00:00:00.000Z' }),
      row('permission-old', 'permission', { statusUpdatedAt: '2026-01-01T00:00:00.000Z' }),
      row('busy', 'busy', { statusUpdatedAt: '2026-01-03T00:00:00.000Z' }),
    ];

    expect(pickFrontApprovableSession(rows)?.id).toBe('permission-old');
  });

  it('sorts permission rows without a usable timestamp last', () => {
    const rows = [
      row('permission-no-timestamp', 'permission'),
      row('permission-unparseable', 'permission', { statusUpdatedAt: 'not-a-date' }),
      row('permission-dated', 'permission', { statusUpdatedAt: '2026-01-01T00:00:00.000Z' }),
    ];

    expect(pickFrontApprovableSession(rows)?.id).toBe('permission-dated');
  });

  it('breaks a timestamp tie by list order', () => {
    const rows = [
      row('first', 'permission', { statusUpdatedAt: '2026-01-01T00:00:00.000Z' }),
      row('second', 'permission', { statusUpdatedAt: '2026-01-01T00:00:00.000Z' }),
    ];

    expect(pickFrontApprovableSession(rows)?.id).toBe('first');
  });

  it('breaks a missing-timestamp tie by list order', () => {
    const rows = [row('first', 'permission'), row('second', 'permission')];

    expect(pickFrontApprovableSession(rows)?.id).toBe('first');
  });

  it('prefers a dated row that appears later over an undated row that appears first', () => {
    const rows = [
      row('undated', 'permission'),
      row('dated', 'permission', { statusUpdatedAt: '2026-01-01T00:00:00.000Z' }),
    ];

    expect(pickFrontApprovableSession(rows)?.id).toBe('dated');
  });

  it('prefers a cloud-agent permission over an older non-cloud permission', () => {
    const rows = [
      row('old-cli', 'permission', {
        statusUpdatedAt: '2026-01-01T00:00:00.000Z',
        connectionId: 'cli-1',
      }),
      row('new-cloud', 'permission', {
        statusUpdatedAt: '2026-01-02T00:00:00.000Z',
        connectionId: 'cloud-agent',
      }),
    ];

    expect(pickFrontApprovableSession(rows)?.id).toBe('new-cloud');
  });

  it('parses PostgreSQL timestamps through the shared canonical parser', () => {
    const rows = [
      row('newer', 'permission', { statusUpdatedAt: '2026-03-16T15:00:00.000Z' }),
      row('older', 'permission', { statusUpdatedAt: '2026-03-16 14:00:00+00' }),
    ];

    expect(pickFrontApprovableSession(rows)?.id).toBe('older');
  });

  it('ranks a non-existent calendar date last instead of rolling it forward', () => {
    const rows = [
      row('rollover', 'permission', { statusUpdatedAt: '2026-02-30' }),
      row('dated', 'permission', { statusUpdatedAt: '2026-03-05T00:00:00.000Z' }),
    ];

    expect(pickFrontApprovableSession(rows)?.id).toBe('dated');
  });
});
