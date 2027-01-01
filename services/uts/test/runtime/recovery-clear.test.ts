import {
  ClearCredentialRecoveryAnswerSchema,
  UTS_KEYS_REVOKE_KID_SCOPE,
  UTS_RECOVERY_CLEAR_PATH,
  UTS_RECOVERY_CLEAR_SCOPE,
  UTS_STAFF_AUTHORIZATION_HEADER,
} from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import { IdentityStoreError } from '../../src/db/client';
import { developmentServiceTokens } from '../../src/dev';
import { staffStepUpRequired, type StaffCheck } from '../../src/operator/staff';
import { handleClearCredentialRecovery } from '../../src/recovery/clear';
import type { ClearCredentialRecoveryOutcome } from '../../src/recovery/store';
import type { FeedEntry } from '../../src/revocation/entries';
import { config } from './test-env';

/**
 * The credential-recovery clear route (0051): its two admissions (the web STS caller and the
 * approving staff token), the exact body, and the outcome each store answer produces. The statement
 * itself runs against Postgres in `test/db/credential-recovery.test.ts`.
 */

const TOKEN = 'Bearer uts-dev-sts:web:uts:recovery.clear';
const STAFF = { accountId: 'staff-1', sessionId: 'staff-session-1' };
const SUBJECT = 'oauth/quarantined-1';
const OPERATION_ID = '6f1d3b1a-6a1f-4c54-9d5e-1f2a3b4c5d6e';
const BODY = { subject: SUBJECT, source_version: 41, operation_id: OPERATION_ID };
const BINDING = {
  action: 'recovery_clear' as const,
  subject: SUBJECT,
  operation_id: OPERATION_ID,
};

const entry: FeedEntry = {
  kind: 'unblocked_account',
  id: SUBJECT,
  revokedBefore: null,
  revokedAt: Date.now(),
  expiresAt: Date.now() + 20 * 60_000,
};

type Recorded = {
  subject: string;
  sourceVersion: number;
  operationId: string;
  actor: { accountId: string; sessionId: string };
};

/** The route over a recording store write and a recording publisher. */
function deps(
  overrides: {
    staff?: () => Promise<StaffCheck>;
    outcome?: ClearCredentialRecoveryOutcome | Error;
    published?: 'published' | 'unpublished';
  } = {}
) {
  const recorded: Recorded[] = [];
  const published: FeedEntry[][] = [];
  const outcome = overrides.outcome ?? { status: 'cleared', entries: [entry], replayed: false };
  return {
    recorded,
    published,
    route: {
      callers: developmentServiceTokens,
      staff:
        overrides.staff ??
        (async () => ({ status: 'ok' as const, ...STAFF, decisionBinding: BINDING })),
      record: async (input: Recorded): Promise<ClearCredentialRecoveryOutcome> => {
        recorded.push(input);
        if (outcome instanceof Error) throw outcome;
        return outcome;
      },
      publish: async (entries: readonly FeedEntry[]) => {
        published.push([...entries]);
        return overrides.published ?? ('published' as const);
      },
    },
  };
}

const post = (authorization: string | null, body: unknown, staff = 'Bearer staff-token') =>
  new Request(`${config.endpoints.issuer}${UTS_RECOVERY_CLEAR_PATH}`, {
    method: 'POST',
    headers: {
      ...(authorization === null ? {} : { Authorization: authorization }),
      ...(staff === '' ? {} : { [UTS_STAFF_AUTHORIZATION_HEADER]: staff }),
    },
    body: JSON.stringify(body),
  });

describe('the staff admission step-up policy', () => {
  it('admits a live SSO session for the recovery clear and keeps the step-up on the key removal', () => {
    // The Web guard binds a target-bound passkey step-up to the account before it mints this
    // token, so the route must not ask the identity store for a second ceremony.
    expect(staffStepUpRequired(UTS_RECOVERY_CLEAR_SCOPE)).toBe(false);
    expect(staffStepUpRequired(UTS_KEYS_REVOKE_KID_SCOPE)).toBe(true);
  });
});

describe('the credential-recovery clear route', () => {
  it('serves POST only', async () => {
    const { route } = deps();
    const response = await handleClearCredentialRecovery(post(TOKEN, BODY), route);
    expect(response.status).toBe(200);
    const get = await handleClearCredentialRecovery(
      new Request(`${config.endpoints.issuer}${UTS_RECOVERY_CLEAR_PATH}`, { method: 'GET' }),
      route
    );
    expect(get.status).toBe(405);
    expect(get.headers.get('Allow')).toBe('POST');
  });

  it('refuses a missing or foreign STS caller before it reads a staff token', async () => {
    const { recorded, published, route } = deps();
    let staffCalls = 0;
    const counting = {
      ...route,
      staff: async (): Promise<StaffCheck> => {
        staffCalls += 1;
        return { status: 'ok', ...STAFF, decisionBinding: BINDING };
      },
    };
    const missing = await handleClearCredentialRecovery(post(null, BODY), counting);
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({ error: 'invalid_token' });
    const wrongScope = await handleClearCredentialRecovery(
      post('Bearer uts-dev-sts:web:uts:authority.sync', BODY),
      counting
    );
    expect(wrongScope.status).toBe(403);
    expect(await wrongScope.json()).toEqual({ error: 'insufficient_scope' });
    expect(staffCalls).toBe(0);
    expect(recorded).toEqual([]);
    expect(published).toEqual([]);
  });

  it.each([
    [
      'missing',
      '',
      401,
      'staff_token_required',
      'Bearer realm="uts"',
      { status: 'missing' as const },
    ],
    [
      'invalid',
      'Bearer forged',
      401,
      'invalid_staff_token',
      'Bearer realm="uts", error="invalid_token"',
      { status: 'invalid' as const },
    ],
    [
      'not_staff',
      'Bearer staff-token',
      403,
      'staff_required',
      null,
      { status: 'not_staff' as const },
    ],
    [
      'unavailable',
      'Bearer staff-token',
      503,
      'temporarily_unavailable',
      null,
      { status: 'unavailable' as const },
    ],
  ] as const)(
    'refuses a staff token that is %s, writing nothing',
    async (_name, staffHeader, expectedStatus, expectedError, expectedChallenge, check) => {
      const { recorded, published, route } = deps({ staff: async () => check });
      const response = await handleClearCredentialRecovery(post(TOKEN, BODY, staffHeader), route);
      expect(response.status).toBe(expectedStatus);
      expect(await response.json()).toEqual({ error: expectedError });
      expect(response.headers.get('WWW-Authenticate')).toBe(expectedChallenge);
      if (expectedStatus === 503) expect(response.headers.get('Retry-After')).toBe('5');
      expect(recorded).toEqual([]);
      expect(published).toEqual([]);
    }
  );

  it('refuses a body that is not one account and one version, with no write', async () => {
    const { recorded, published, route } = deps();
    for (const body of [
      {},
      { subject: SUBJECT },
      { subject: '', source_version: 1, operation_id: OPERATION_ID },
      { subject: SUBJECT, source_version: -1, operation_id: OPERATION_ID },
      { subject: SUBJECT, source_version: 1.5, operation_id: OPERATION_ID },
      { subject: SUBJECT, source_version: 1, reason: 'extra', operation_id: OPERATION_ID },
      { subject: SUBJECT, source_version: 1, operation_id: 'not-a-uuid' },
    ]) {
      const response = await handleClearCredentialRecovery(post(TOKEN, body), route);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_request' });
    }
    expect(recorded).toEqual([]);
    expect(published).toEqual([]);
  });

  it('clears the quarantine with the operator token and publishes its entry', async () => {
    const { recorded, published, route } = deps();
    const response = await handleClearCredentialRecovery(post(TOKEN, BODY), route);
    expect(response.status).toBe(200);
    expect(ClearCredentialRecoveryAnswerSchema.parse(await response.json())).toEqual({
      subject: SUBJECT,
      replayed: false,
    });
    expect(recorded).toEqual([
      { subject: SUBJECT, sourceVersion: 41, operationId: OPERATION_ID, actor: STAFF },
    ]);
    expect(published).toEqual([[entry]]);
  });

  it.each([
    [
      'a binding for another subject',
      { action: 'recovery_clear', subject: 'oauth/other', operation_id: OPERATION_ID },
    ],
    [
      'a binding for another operation',
      {
        action: 'recovery_clear',
        subject: SUBJECT,
        operation_id: '7f1d3b1a-6a1f-4c54-9d5e-1f2a3b4c5d6e',
      },
    ],
    [
      'a binding for another action',
      {
        action: 'secret_crud_approve',
        request_id: '6f1d3b1a-6a1f-4c54-9d5e-1f2a3b4c5d6e',
        nonce: 'n'.repeat(32),
      },
    ],
  ] as const)('refuses %s with 403 before any write', async (_name, decisionBinding) => {
    const { recorded, published, route } = deps({
      staff: async () => ({ status: 'ok', ...STAFF, decisionBinding }),
    });
    const response = await handleClearCredentialRecovery(post(TOKEN, BODY), route);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'decision_binding_mismatch' });
    expect(recorded).toEqual([]);
    expect(published).toEqual([]);
  });

  it('clears with a decision binding that names the exact subject and operation', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { recorded, published, route } = deps({
        staff: async () => ({
          status: 'ok' as const,
          ...STAFF,
          decisionBinding: {
            action: 'recovery_clear' as const,
            subject: SUBJECT,
            operation_id: OPERATION_ID,
          },
        }),
      });
      const response = await handleClearCredentialRecovery(post(TOKEN, BODY), route);
      expect(response.status).toBe(200);
      expect(recorded).toEqual([
        { subject: SUBJECT, sourceVersion: 41, operationId: OPERATION_ID, actor: STAFF },
      ]);
      expect(published).toEqual([[entry]]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('refuses an unbound staff token with 403 before any write', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { recorded, published, route } = deps({
        staff: async () => ({ status: 'ok' as const, ...STAFF }),
      });
      const response = await handleClearCredentialRecovery(post(TOKEN, BODY), route);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'decision_binding_mismatch' });
      expect(recorded).toEqual([]);
      expect(published).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
      const errors = error.mock.calls.map(([line]) => JSON.parse(String(line)));
      expect(errors).toEqual([
        {
          event: 'uts.recovery.clear.decision_binding_mismatch',
          operationId: OPERATION_ID,
          subject: SUBJECT,
          staffSessionId: STAFF.sessionId,
          missing: true,
        },
      ]);
    } finally {
      error.mockRestore();
      warn.mockRestore();
    }
  });

  it("forwards the caller's operation id and reports the repeat as a replay", async () => {
    const { recorded, published, route } = deps();
    let calls = 0;
    const flipping = {
      ...route,
      record: async (input: Recorded): Promise<ClearCredentialRecoveryOutcome> => {
        recorded.push(input);
        return { status: 'cleared', entries: [entry], replayed: ++calls > 1 };
      },
    };
    const first = await handleClearCredentialRecovery(post(TOKEN, BODY), flipping);
    const retry = await handleClearCredentialRecovery(post(TOKEN, BODY), flipping);
    expect(first.status).toBe(200);
    expect(retry.status).toBe(200);
    expect(await first.json()).toEqual({ subject: SUBJECT, replayed: false });
    expect(await retry.json()).toEqual({ subject: SUBJECT, replayed: true });
    expect(recorded.map(call => call.operationId)).toEqual([OPERATION_ID, OPERATION_ID]);
    expect(published).toEqual([[entry], [entry]]);
  });

  it('answers a clean refusal without publishing', async () => {
    const { published, route } = deps({
      outcome: { status: 'refused', error: 'not_quarantined' },
    });
    const response = await handleClearCredentialRecovery(post(TOKEN, BODY), route);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'not_quarantined' });
    expect(published).toEqual([]);
  });

  it('answers the block floor as a clean 409 with the wait, never as an outage', async () => {
    const { published, route } = deps({
      outcome: { status: 'block_too_recent', retryAfterSeconds: 60 },
    });
    const response = await handleClearCredentialRecovery(post(TOKEN, BODY), route);
    expect(response.status).toBe(409);
    expect(response.headers.get('Retry-After')).toBe('60');
    expect(await response.json()).toEqual({ error: 'block_too_recent', retry_after_seconds: 60 });
    expect(published).toEqual([]);
  });

  it.each(['hold_active', 'mailbox_pending', 'operation_conflict'] as const)(
    'answers the %s refusal as a named 409 without publishing',
    async error => {
      const { published, route } = deps({ outcome: { status: 'refused', error } });
      const response = await handleClearCredentialRecovery(post(TOKEN, BODY), route);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error });
      expect(published).toEqual([]);
    }
  );

  it('logs structured fields and identity context when the store write throws', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const identityError = new IdentityStoreError('permanent', {
        sqlState: '23505',
        constraint: 'accounts_email_key',
        table: 'accounts',
        systemCode: 'ECONNREFUSED',
      });
      const { published, route } = deps({ outcome: identityError });
      const response = await handleClearCredentialRecovery(post(TOKEN, BODY), route);
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('5');
      expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
      expect(published).toEqual([]);
      const errors = error.mock.calls.map(([line]) => JSON.parse(String(line)));
      expect(errors).toEqual([
        {
          event: 'uts.recovery.clear.record_failed',
          operationId: OPERATION_ID,
          subject: SUBJECT,
          staffAccountId: STAFF.accountId,
          staffSessionId: STAFF.sessionId,
          error: 'IdentityStoreError',
          failure: 'permanent',
          sqlState: '23505',
          constraint: 'accounts_email_key',
          table: 'accounts',
          systemCode: 'ECONNREFUSED',
        },
      ]);
    } finally {
      error.mockRestore();
    }
  });

  it('logs only the error name for a generic error without leaking its message', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { published, route } = deps({
        outcome: new Error('row contains secret-value'),
      });
      const response = await handleClearCredentialRecovery(post(TOKEN, BODY), route);
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('5');
      expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
      expect(published).toEqual([]);
      const errors = error.mock.calls.map(([line]) => JSON.parse(String(line)));
      expect(errors).toEqual([
        {
          event: 'uts.recovery.clear.record_failed',
          operationId: OPERATION_ID,
          subject: SUBJECT,
          staffAccountId: STAFF.accountId,
          staffSessionId: STAFF.sessionId,
          error: 'Error',
        },
      ]);
    } finally {
      error.mockRestore();
    }
  });

  it('answers 503 with a failed-publish name, not a wait, when no feed object confirmed it', async () => {
    const { published, route } = deps({ published: 'unpublished' });
    const response = await handleClearCredentialRecovery(post(TOKEN, BODY), route);
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('5');
    expect(await response.json()).toEqual({ error: 'feed_publish_failed' });
    expect(published).toEqual([[entry]]);
  });
});
