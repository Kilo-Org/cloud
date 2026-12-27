import { SESSION_TITLE_MAX_CHARS, boundedSessionTitle } from '@kilocode/session-ingest-contracts';
import { NOTIFICATION_SOCKET_CONTRACT as SHARED_NOTIFICATION_SOCKET_CONTRACT } from '@kilocode/worker-utils/cloud-agent-session-sync';
import {
  hostedMetadataRequestSchema,
  hostedPrecreateRequestSchema,
} from '@kilocode/worker-utils/session-sync-internal-contract';
import { describe, expect, it } from 'vitest';

import { sessionSummaryFieldsSchema } from '../dos/session-sync/summary';
import { NOTIFICATION_SOCKET_CONTRACT, sessionNotificationSchema } from './protocol';

const tenant = { type: 'user' as const, id: 'user-1' };
const principal = { userID: 'user-1', tenant };

function notificationWithTitle(title: string | null | undefined) {
  return {
    version: 1 as const,
    type: 'session.updated' as const,
    session: {
      sessionID: 'ses_1',
      tenant,
      revision: 1,
      position: 1,
      ...(title === undefined ? {} : { title }),
      status: null,
      createdAt: 1,
      updatedAt: 1,
      deletedAt: null,
    },
    changedAt: 1,
  };
}

function summaryWithTitle(title: string | null) {
  return {
    title,
    status: null,
    statusUpdatedAt: null,
    updatedAt: 1,
    lastActivityAt: 1,
    cloudAgentSessionId: null,
    createdOnPlatform: null,
  };
}

describe('shared notification socket contract', () => {
  it('re-exports the canonical contract without redeclaring its wire values', () => {
    expect(NOTIFICATION_SOCKET_CONTRACT).toBe(SHARED_NOTIFICATION_SOCKET_CONTRACT);
    expect(NOTIFICATION_SOCKET_CONTRACT).toEqual({
      audience: 'session-notifications',
      role: 'viewer',
    });
  });
});

describe('shared session title contract', () => {
  it('keeps the canonical bound at 1024 UTF-16 code units', () => {
    expect(SESSION_TITLE_MAX_CHARS).toBe(1024);
  });

  it('accepts a maximum-length title and rejects one code unit over on every wire schema', () => {
    const atBound = 'x'.repeat(SESSION_TITLE_MAX_CHARS);
    const overBound = 'x'.repeat(SESSION_TITLE_MAX_CHARS + 1);

    expect(sessionNotificationSchema.safeParse(notificationWithTitle(atBound)).success).toBe(true);
    expect(sessionNotificationSchema.safeParse(notificationWithTitle(overBound)).success).toBe(
      false
    );
    expect(sessionSummaryFieldsSchema.safeParse(summaryWithTitle(atBound)).success).toBe(true);
    expect(sessionSummaryFieldsSchema.safeParse(summaryWithTitle(overBound)).success).toBe(false);

    const precreate = (title: string) =>
      hostedPrecreateRequestSchema.safeParse({ version: 1, principal, title });
    expect(precreate(atBound).success).toBe(true);
    expect(precreate(overBound).success).toBe(false);

    const metadata = (title: string) =>
      hostedMetadataRequestSchema.safeParse({ version: 1, principal, title });
    expect(metadata(atBound).success).toBe(true);
    expect(metadata(overBound).success).toBe(false);

    const generated = (generatedTitle: string) =>
      hostedMetadataRequestSchema.safeParse({ version: 1, principal, generatedTitle });
    expect(generated(atBound).success).toBe(true);
    expect(generated(overBound).success).toBe(false);
  });

  it('truncates over-bound titles and drops a trailing lone high surrogate at the cut', () => {
    expect(boundedSessionTitle('x'.repeat(SESSION_TITLE_MAX_CHARS + 10))).toBe(
      'x'.repeat(SESSION_TITLE_MAX_CHARS)
    );

    // A surrogate pair straddles the cut: the high surrogate must not remain dangling.
    const straddling = `${'a'.repeat(SESSION_TITLE_MAX_CHARS - 1)}\uD83D\uDE00`;
    const bounded = boundedSessionTitle(straddling);
    expect(bounded).toBe('a'.repeat(SESSION_TITLE_MAX_CHARS - 1));
    expect(bounded).toHaveLength(SESSION_TITLE_MAX_CHARS - 1);
    expect(bounded.endsWith('\uD83D')).toBe(false);
  });

  it('leaves in-bound titles unchanged and cleans an existing trailing lone high surrogate', () => {
    const withinBound = 'x'.repeat(SESSION_TITLE_MAX_CHARS);
    expect(boundedSessionTitle(withinBound)).toBe(withinBound);
    expect(boundedSessionTitle('short title')).toBe('short title');
    expect(boundedSessionTitle('ends with surrogate \uD83D')).toBe('ends with surrogate ');
  });
});
