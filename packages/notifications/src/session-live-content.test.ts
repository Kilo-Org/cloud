import { describe, expect, it } from 'vitest';

import { SESSION_LIVE_ACTIVITY_NAME as SHARED_SESSION_LIVE_ACTIVITY_NAME } from '@kilocode/app-shared/glanceable-agents-snapshot';

import {
  SESSION_LIVE_ACTIVITY_NAME,
  sessionLiveActivityContentStateSchema,
} from './session-live-content';

describe('session card shared constants', () => {
  it('re-exports the shared Live Activity name', () => {
    expect(SESSION_LIVE_ACTIVITY_NAME).toBe(SHARED_SESSION_LIVE_ACTIVITY_NAME);
    expect(SESSION_LIVE_ACTIVITY_NAME).toBe('SessionLiveActivity');
  });
});

const validState = (overrides: Record<string, unknown> = {}) => ({
  sessionId: 'session-1',
  title: 'Fix the login bug',
  statusKind: 'needsInput',
  statusSince: '2026-11-12T09:00:00.000Z',
  scheduledAt: null,
  awaitingPermission: false,
  approvalKey: null,
  updatedAt: '2026-11-12T09:01:00.000Z',
  ...overrides,
});

const ISO_Z = ['2026-10-12T10:00:00.000Z', '2026-10-12T10:00:00Z'];
const NOT_ISO = ['2026-10-12', '2026-10-12 10:00:00+00', '2026-10-12T10:00:00+02:00', 'not-a-time'];

const TIMESTAMP_FIELDS = [
  'statusSince',
  'scheduledAt',
  'updatedAt',
  'lastActivityAt',
  'startedAt',
] as const;

describe('sessionLiveActivityContentStateSchema timestamps', () => {
  it('parses a state carrying only the required fields', () => {
    expect(sessionLiveActivityContentStateSchema.safeParse(validState()).success).toBe(true);
  });

  it.each(TIMESTAMP_FIELDS)('accepts an ISO Z value with and without millis in %s', field => {
    for (const value of ISO_Z) {
      const state = validState({ [field]: value });
      expect(sessionLiveActivityContentStateSchema.safeParse(state).success).toBe(true);
    }
  });

  it.each(TIMESTAMP_FIELDS)('rejects a non-ISO value in %s', field => {
    for (const value of NOT_ISO) {
      const state = validState({ [field]: value });
      expect(sessionLiveActivityContentStateSchema.safeParse(state).success).toBe(false);
    }
  });

  it.each(['scheduledAt', 'lastActivityAt', 'startedAt'])('accepts null in %s', field => {
    const state = validState({ [field]: null });
    expect(sessionLiveActivityContentStateSchema.safeParse(state).success).toBe(true);
  });

  it.each(['lastActivityAt', 'startedAt'])('accepts an omitted %s', field => {
    const state: Record<string, unknown> = validState();
    delete state[field];
    expect(sessionLiveActivityContentStateSchema.safeParse(state).success).toBe(true);
  });

  it.each(['statusSince', 'updatedAt'])('still requires %s and rejects null there', field => {
    const omitted: Record<string, unknown> = validState();
    delete omitted[field];
    expect(sessionLiveActivityContentStateSchema.safeParse(omitted).success).toBe(false);
    expect(
      sessionLiveActivityContentStateSchema.safeParse(validState({ [field]: null })).success
    ).toBe(false);
  });
});

const APPROVAL_KEY = 'a'.repeat(64);

describe('sessionLiveActivityContentStateSchema approval coupling', () => {
  it.each([
    ['a permission wait carrying its key', true, APPROVAL_KEY],
    ['no permission wait and no key', false, null],
  ])('parses %s', (_label, awaitingPermission, approvalKey) => {
    const state = validState({ awaitingPermission, approvalKey });
    expect(sessionLiveActivityContentStateSchema.safeParse(state).success).toBe(true);
  });

  it.each([
    ['awaiting a permission with no key to answer', true, null],
    ['carrying a key without awaiting a permission', false, APPROVAL_KEY],
  ])('rejects %s', (_label, awaitingPermission, approvalKey) => {
    const state = validState({ awaitingPermission, approvalKey });
    const parsed = sessionLiveActivityContentStateSchema.safeParse(state);
    expect(parsed.success).toBe(false);
    // The issue names the key, so a producer that logged it reads which field to fix.
    expect(parsed.error?.issues.map(issue => issue.path)).toContainEqual(['approvalKey']);
  });
});
