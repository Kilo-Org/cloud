import {
  INTERNAL_READ_PROXY_TOKEN_PATTERN,
  OCSF_API_ACTIVITY,
  OCSF_CLASS,
  AuditEventSchema,
  type AuditEvent,
} from '@kilocode/sts-contracts';
import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../../src/token-ledger';

function ledgerStub(name: string) {
  return env.TOKEN_LEDGER_DO.get(env.TOKEN_LEDGER_DO.idFromName(name));
}

describe('TokenLedgerDO', () => {
  it('mints, enforces 2-token cap, lists metadata only, authenticates, rate-limits, and revokes', async () => {
    const stub = ledgerStub('test-ledger-1');
    const now = Date.UTC(2026, 11, 10, 12, 0, 0);

    const m1 = await stub.mint({
      subject: 'user-a',
      service: 'db',
      name: 'Laptop 1',
      ttlDays: 7,
      permissionGeneration: 1,
      nowMs: now,
    });
    expect(m1.status).toBe('minted');
    if (m1.status !== 'minted') throw new Error('expected minted');
    expect(INTERNAL_READ_PROXY_TOKEN_PATTERN.test(m1.token)).toBe(true);

    const m2 = await stub.mint({
      subject: 'user-a',
      service: 'db',
      name: 'Laptop 2',
      ttlDays: 1,
      permissionGeneration: 1,
      nowMs: now + 1000,
    });
    expect(m2.status).toBe('minted');

    // Third active token is refused.
    const m3 = await stub.mint({
      subject: 'user-a',
      service: 'db',
      name: 'Laptop 3',
      ttlDays: 7,
      permissionGeneration: 1,
      nowMs: now + 2000,
    });
    expect(m3).toEqual({ status: 'limit_reached', maxActive: 2 });

    // List returns metadata only, never token plaintext.
    const listed = await stub.list({ subject: 'user-a', service: 'db' });
    expect(listed.status).toBe('listed');
    if (listed.status !== 'listed') throw new Error('expected listed');
    expect(listed.tokens).toHaveLength(2);
    expect(JSON.stringify(listed)).not.toContain(m1.token);

    // Authenticate works for 60 requests in one minute, then rate-limits the 61st.
    const hash1 = await sha256Hex(m1.token);
    for (let i = 0; i < 60; i += 1) {
      const auth = await stub.authenticateAndConsumeRate({
        tokenHash: hash1,
        service: 'db',
        nowMs: now + 3000 + i,
      });
      expect(auth.status).toBe('ok');
    }
    const limited = await stub.authenticateAndConsumeRate({
      tokenHash: hash1,
      service: 'db',
      nowMs: now + 4000,
    });
    expect(limited.status).toBe('rate_limited');

    // Another user cannot revoke user-a's token.
    expect(
      await stub.revoke({
        subject: 'user-b',
        tokenId: m1.summary.tokenId,
        service: 'db',
        nowMs: now + 5000,
      })
    ).toEqual({ status: 'not_found' });

    // Owner revokes token 1 -> immediately unauthorized.
    expect(
      await stub.revoke({
        subject: 'user-a',
        tokenId: m1.summary.tokenId,
        service: 'db',
        nowMs: now + 5000,
      })
    ).toEqual({ status: 'revoked', revokedCount: 1 });
    expect(
      await stub.authenticateAndConsumeRate({
        tokenHash: hash1,
        service: 'db',
        nowMs: now + 70_000,
      })
    ).toEqual({ status: 'unauthorized' });
  });

  it('enforces generation-scoped subject revocation, tombstone against stale mints, and idempotent replays', async () => {
    const stub = ledgerStub('test-ledger-2');
    const now = Date.UTC(2026, 11, 10, 12, 0, 0);

    // Revoke before any token exists -> writes tombstone floor minGeneration = 3.
    const opId = '11111111-1111-4111-8111-111111111111';
    expect(
      await stub.revokeSubject('db', {
        operationId: opId,
        subject: 'user-demoted',
        maxGeneration: 2,
        reason: 'admin_demoted',
        nowMs: now,
      })
    ).toEqual({ status: 'revoked', revokedCount: 0 });

    // Stale generation 2 mint is refused even though no prior token existed.
    expect(
      await stub.mint({
        subject: 'user-demoted',
        service: 'db',
        name: 'Stale',
        ttlDays: 7,
        permissionGeneration: 2,
        nowMs: now + 1000,
      })
    ).toEqual({ status: 'forbidden', reason: 'stale_permission_generation' });

    // Generation 3 (re-granted admin) mint succeeds.
    const fresh = await stub.mint({
      subject: 'user-demoted',
      service: 'db',
      name: 'Fresh',
      ttlDays: 7,
      permissionGeneration: 3,
      nowMs: now + 2000,
    });
    expect(fresh.status).toBe('minted');
    if (fresh.status !== 'minted') throw new Error('expected minted');

    // Replaying the old revocation operationId does not revoke generation 3.
    expect(
      await stub.revokeSubject('db', {
        operationId: opId,
        subject: 'user-demoted',
        maxGeneration: 2,
        reason: 'admin_demoted',
        nowMs: now + 3000,
      })
    ).toEqual({ status: 'revoked', revokedCount: 0 });

    // Reusing the same operationId for a different subject or generation returns conflict.
    expect(
      await stub.revokeSubject('db', {
        operationId: opId,
        subject: 'user-demoted',
        maxGeneration: 3,
        reason: 'admin_demoted',
        nowMs: now + 3500,
      })
    ).toEqual({ status: 'forbidden', reason: 'operation_id_conflict' });

    const hashFresh = await sha256Hex(fresh.token);
    expect(
      (
        await stub.authenticateAndConsumeRate({
          tokenHash: hashFresh,
          service: 'db',
          nowMs: now + 4000,
        })
      ).status
    ).toBe('ok');
  });

  it('deletes feed coverage watermarks on management revocation and alarm expiry pruning', async () => {
    const stub = ledgerStub('test-ledger-watermarks');
    const now = Date.now();

    const m1 = await stub.mint({
      subject: 'user-wm',
      service: 'db',
      name: 'Revoked WM',
      ttlDays: 7,
      permissionGeneration: 1,
      nowMs: now,
    });
    if (m1.status !== 'minted') throw new Error('expected minted');
    expect(
      await stub.recordTokenFeedCheck({
        tokenId: m1.summary.tokenId,
        service: 'db',
        verifiedAtMs: now + 5_000,
        nowMs: now + 5_000,
      })
    ).toEqual({ status: 'ok' });

    // Watermark exists before management revocation and is removed on revoke.
    const beforeRevoke = await runInDurableObject(stub, (_inst, state) =>
      state.storage.kv.get<number>(`feed_verified:${m1.summary.tokenId}`)
    );
    expect(beforeRevoke).toBe(now + 5_000);
    expect(
      await stub.revoke({
        subject: 'user-wm',
        tokenId: m1.summary.tokenId,
        service: 'db',
        nowMs: now + 10_000,
      })
    ).toEqual({ status: 'revoked', revokedCount: 1 });
    const afterRevoke = await runInDurableObject(stub, (_inst, state) =>
      state.storage.kv.get<number>(`feed_verified:${m1.summary.tokenId}`)
    );
    expect(afterRevoke).toBeUndefined();

    // Naturally expired token has its watermark removed when alarm runs after expiry.
    const past = now - 2 * 24 * 60 * 60 * 1000;
    const m2 = await stub.mint({
      subject: 'user-wm',
      service: 'db',
      name: 'Expired WM',
      ttlDays: 1,
      permissionGeneration: 1,
      nowMs: past,
    });
    if (m2.status !== 'minted') throw new Error('expected minted');
    expect(
      await stub.recordTokenFeedCheck({
        tokenId: m2.summary.tokenId,
        service: 'db',
        verifiedAtMs: past + 10_000,
        nowMs: past + 10_000,
      })
    ).toEqual({ status: 'ok' });
    // Already-expired token is not re-revoked or audited by revokeTokenFromFeed, and its watermark is cleared immediately.
    expect(
      await stub.revokeTokenFromFeed({
        tokenId: m2.summary.tokenId,
        service: 'db',
        reason: 'revoked_session',
        nowMs: now,
      })
    ).toEqual({ revoked: false });
    expect(
      await runInDurableObject(stub, (_inst, state) =>
        state.storage.kv.get<number>(`feed_verified:${m2.summary.tokenId}`)
      )
    ).toBeUndefined();

    // Separately verify that alarm() itself deletes watermarks for naturally expired tokens that never ran revokeTokenFromFeed.
    const m2Alarm = await stub.mint({
      subject: 'user-wm-alarm',
      service: 'db',
      name: 'Expired Alarm WM',
      ttlDays: 1,
      permissionGeneration: 1,
      nowMs: past,
    });
    if (m2Alarm.status !== 'minted') throw new Error('expected minted');
    expect(
      await stub.recordTokenFeedCheck({
        tokenId: m2Alarm.summary.tokenId,
        service: 'db',
        verifiedAtMs: past + 10_000,
        nowMs: past + 10_000,
      })
    ).toEqual({ status: 'ok' });
    expect(
      await runInDurableObject(stub, (_inst, state) =>
        state.storage.kv.get<number>(`feed_verified:${m2Alarm.summary.tokenId}`)
      )
    ).toBe(past + 10_000);
    await runInDurableObject(stub, async inst => {
      await inst.alarm();
    });
    expect(
      await runInDurableObject(stub, (_inst, state) =>
        state.storage.kv.get<number>(`feed_verified:${m2Alarm.summary.tokenId}`)
      )
    ).toBeUndefined();
    const m3 = await stub.mint({
      subject: 'user-wm-all',
      service: 'db',
      name: 'Revoke WM',
      ttlDays: 7,
      permissionGeneration: 1,
      nowMs: now,
    });
    if (m3.status !== 'minted') throw new Error('expected minted');
    await stub.recordTokenFeedCheck({
      tokenId: m3.summary.tokenId,
      service: 'db',
      verifiedAtMs: now + 1000,
      nowMs: now + 1000,
    });
    expect(
      await stub.revoke({
        subject: 'user-wm-all',
        tokenId: m3.summary.tokenId,
        service: 'db',
        nowMs: now + 2000,
      })
    ).toEqual({ status: 'revoked', revokedCount: 1 });
    expect(
      await runInDurableObject(stub, (_inst, state) =>
        state.storage.kv.get<number>(`feed_verified:${m3.summary.tokenId}`)
      )
    ).toBeUndefined();

    // revokeSubject deletes feed coverage watermarks for revoked tokens.
    const m4 = await stub.mint({
      subject: 'user-wm-subj',
      service: 'db',
      name: 'RevokeSubj WM',
      ttlDays: 7,
      permissionGeneration: 1,
      nowMs: now,
    });
    if (m4.status !== 'minted') throw new Error('expected minted');
    await stub.recordTokenFeedCheck({
      tokenId: m4.summary.tokenId,
      service: 'db',
      verifiedAtMs: now + 1000,
      nowMs: now + 1000,
    });
    expect(
      await stub.revokeSubject('db', {
        operationId: '22222222-2222-4222-8222-222222222222',
        subject: 'user-wm-subj',
        maxGeneration: 1,
        reason: 'permission_revoked',
        nowMs: now + 2000,
      })
    ).toEqual({ status: 'revoked', revokedCount: 1 });
    expect(
      await runInDurableObject(stub, (_inst, state) =>
        state.storage.kv.get<number>(`feed_verified:${m4.summary.tokenId}`)
      )
    ).toBeUndefined();
  });

  it('admitExecution atomically revalidates, records watermark, and leases; revoked/stale/gap deny without a slot', async () => {
    const stub = ledgerStub('test-ledger-admit');
    const now = Date.UTC(2026, 11, 10, 13, 0, 0);
    const inflight = (subject: string) =>
      runInDurableObject(stub, (_inst, state) =>
        state.storage.kv.get<Record<string, number>>(`inflight:${subject}`)
      );

    // Happy path: two admissions take both slots, third is rate-limited, release frees one.
    const m1 = await stub.mint({
      subject: 'user-admit',
      service: 'db',
      name: 'Admit',
      ttlDays: 7,
      permissionGeneration: 2,
      nowMs: now,
    });
    if (m1.status !== 'minted') throw new Error('expected minted');
    const a1 = await stub.admitExecution({
      tokenId: m1.summary.tokenId,
      subject: 'user-admit',
      service: 'db',
      verifiedPermissionGeneration: 2,
      verifiedAtMs: now + 1_000,
      nowMs: now + 1_000,
    });
    expect(a1.status).toBe('acquired');
    const a2 = await stub.admitExecution({
      tokenId: m1.summary.tokenId,
      subject: 'user-admit',
      service: 'db',
      verifiedPermissionGeneration: 2,
      verifiedAtMs: now + 2_000,
      nowMs: now + 2_000,
    });
    expect(a2.status).toBe('acquired');
    expect(
      await stub.admitExecution({
        tokenId: m1.summary.tokenId,
        subject: 'user-admit',
        service: 'db',
        verifiedPermissionGeneration: 2,
        verifiedAtMs: now + 3_000,
        nowMs: now + 3_000,
      })
    ).toEqual({ status: 'rate_limited', retryAfterSeconds: 2 });
    // Watermark was recorded by the successful admissions.
    expect(
      await runInDurableObject(stub, (_inst, state) =>
        state.storage.kv.get<number>(`feed_verified:${m1.summary.tokenId}`)
      )
    ).toBe(now + 3_000);
    if (a1.status === 'acquired') {
      await stub.releaseConcurrencyLease({ subject: 'user-admit', leaseId: a1.leaseId });
    }
    expect(
      (
        await stub.admitExecution({
          tokenId: m1.summary.tokenId,
          subject: 'user-admit',
          service: 'db',
          verifiedPermissionGeneration: 2,
          verifiedAtMs: now + 4_000,
          nowMs: now + 4_000,
        })
      ).status
    ).toBe('acquired');

    // Revoked after initial auth: admission denies and leaks no concurrency slot.
    const m2 = await stub.mint({
      subject: 'user-admit-revoked',
      service: 'db',
      name: 'Admit Revoked',
      ttlDays: 7,
      permissionGeneration: 1,
      nowMs: now,
    });
    if (m2.status !== 'minted') throw new Error('expected minted');
    await stub.revoke({
      subject: 'user-admit-revoked',
      tokenId: m2.summary.tokenId,
      service: 'db',
      nowMs: now + 1_000,
    });
    expect(
      await stub.admitExecution({
        tokenId: m2.summary.tokenId,
        subject: 'user-admit-revoked',
        service: 'db',
        verifiedPermissionGeneration: 1,
        verifiedAtMs: now + 2_000,
        nowMs: now + 2_000,
      })
    ).toEqual({ status: 'unauthorized' });
    expect(await inflight('user-admit-revoked')).toBeUndefined();

    // Generation mismatch (stale verified generation) denies without a slot.
    const m3 = await stub.mint({
      subject: 'user-admit-stale',
      service: 'db',
      name: 'Admit Stale',
      ttlDays: 7,
      permissionGeneration: 1,
      nowMs: now,
    });
    if (m3.status !== 'minted') throw new Error('expected minted');
    expect(
      await stub.admitExecution({
        tokenId: m3.summary.tokenId,
        subject: 'user-admit-stale',
        service: 'db',
        verifiedPermissionGeneration: 99,
        verifiedAtMs: now + 1_000,
        nowMs: now + 1_000,
      })
    ).toEqual({ status: 'unauthorized' });
    expect(await inflight('user-admit-stale')).toBeUndefined();

    // Coverage gap revokes durably, denies, and takes no slot.
    const m4 = await stub.mint({
      subject: 'user-admit-gap',
      service: 'db',
      name: 'Admit Gap',
      ttlDays: 7,
      permissionGeneration: 1,
      nowMs: now,
    });
    if (m4.status !== 'minted') throw new Error('expected minted');
    const gapMs = now + 61 * 60 * 1000;
    expect(
      await stub.admitExecution({
        tokenId: m4.summary.tokenId,
        subject: 'user-admit-gap',
        service: 'db',
        verifiedPermissionGeneration: 1,
        verifiedAtMs: gapMs,
        nowMs: gapMs,
      })
    ).toEqual({ status: 'revoked_coverage_gap' });
    expect(await inflight('user-admit-gap')).toBeUndefined();
    expect(
      await stub.authenticateAndConsumeRate({
        tokenHash: await sha256Hex(m4.token),
        service: 'db',
        nowMs: gapMs,
      })
    ).toEqual({ status: 'unauthorized' });
  });

  it('confirmDispatch commits the admitted event atomically and fails closed on an invalid event', async () => {
    const stub = ledgerStub('test-ledger-confirm');
    const now = Date.UTC(2026, 11, 10, 14, 0, 0);
    const admittedFor = (subject: string, tokenId: string, atMs: number): AuditEvent => ({
      specversion: '1.0',
      id: crypto.randomUUID(),
      source: 'kilo:internal-read-proxy:development',
      type: 'ai.kilo.internal_read_proxy.query.admitted',
      time: new Date(atMs).toISOString(),
      datacontenttype: 'application/json',
      data: {
        classUid: OCSF_CLASS.apiActivity,
        activityId: OCSF_API_ACTIVITY.read,
        outcome: 'success',
        actor: { kind: 'user', id: subject },
        attributes: {
          service: 'db',
          tokenId,
          operation: 'query',
          sqlSha256: 'a'.repeat(64),
          sqlLength: 10,
          sqlPreview: 'SELECT 1',
        },
      },
    });
    const admittedRows = async (tokenId: string): Promise<AuditEvent[]> => {
      const rows = await runInDurableObject(stub, (_instance, state) =>
        state.storage.sql
          .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
          .toArray()
      );
      return rows
        .map(row => AuditEventSchema.parse(JSON.parse(row.event)))
        .filter(
          event =>
            event.type === 'ai.kilo.internal_read_proxy.query.admitted' &&
            event.data.attributes.tokenId === tokenId
        );
    };

    const minted = await stub.mint({
      subject: 'user-confirm',
      service: 'db',
      name: 'Confirm',
      ttlDays: 7,
      permissionGeneration: 1,
      nowMs: now,
    });
    if (minted.status !== 'minted') throw new Error('expected minted');
    const tokenId = minted.summary.tokenId;
    const admission = await stub.admitExecution({
      tokenId,
      subject: 'user-confirm',
      service: 'db',
      verifiedPermissionGeneration: 1,
      verifiedAtMs: now + 1000,
      nowMs: now + 1000,
    });
    if (admission.status !== 'acquired') throw new Error('expected acquired');
    const base = {
      tokenId,
      subject: 'user-confirm',
      service: 'db' as const,
      leaseId: admission.leaseId,
      permissionGeneration: 1,
    };

    // A valid admitted event commits with the confirmation and signals persistence.
    expect(
      await stub.confirmDispatch({
        ...base,
        nowMs: now + 2000,
        admittedEvent: admittedFor('user-confirm', tokenId, now + 2000),
      })
    ).toEqual({ status: 'ok', admittedRecorded: true });
    expect(await admittedRows(tokenId)).toHaveLength(1);
    // Verify SQLite DO async `storage.put` and sync `storage.kv.get` share the same KV table.
    expect(
      await runInDurableObject(stub, async (_instance, state) => {
        await state.storage.put('kv-parity-probe', 'ok');
        const seen = state.storage.kv.get<string>('kv-parity-probe');
        state.storage.kv.delete('kv-parity-probe');
        return seen;
      })
    ).toBe('ok');

    // Zero-downtime compatibility: no admitted event confirms without writing one.
    expect(await stub.confirmDispatch({ ...base, nowMs: now + 2100 })).toEqual({ status: 'ok' });
    expect(await admittedRows(tokenId)).toHaveLength(1);

    // An invalid admitted event fails closed: the call rejects and nothing new is written.
    const invalid = admittedFor('user-confirm', tokenId, now + 2200);
    delete invalid.data.attributes.sqlSha256;
    let invalidError: unknown;
    try {
      await stub.confirmDispatch({ ...base, nowMs: now + 2200, admittedEvent: invalid });
    } catch (error) {
      invalidError = error;
    }
    expect(invalidError).toBeInstanceOf(Error);
    expect(String(invalidError)).toMatch(/audit event failed/);
    expect(await admittedRows(tokenId)).toHaveLength(1);
    // The token itself is untouched by the failed confirmation.
    expect(
      (
        await stub.authenticateAndConsumeRate({
          tokenHash: await sha256Hex(minted.token),
          service: 'db',
          nowMs: now + 2300,
        })
      ).status
    ).toBe('ok');

    // A revoked token confirms unauthorized and writes no admitted event.
    const minted2 = await stub.mint({
      subject: 'user-confirm-revoked',
      service: 'db',
      name: 'Confirm Revoked',
      ttlDays: 7,
      permissionGeneration: 1,
      nowMs: now,
    });
    if (minted2.status !== 'minted') throw new Error('expected minted');
    const admission2 = await stub.admitExecution({
      tokenId: minted2.summary.tokenId,
      subject: 'user-confirm-revoked',
      service: 'db',
      verifiedPermissionGeneration: 1,
      verifiedAtMs: now + 1000,
      nowMs: now + 1000,
    });
    if (admission2.status !== 'acquired') throw new Error('expected acquired');
    await stub.revoke({
      subject: 'user-confirm-revoked',
      tokenId: minted2.summary.tokenId,
      service: 'db',
      nowMs: now + 3000,
    });
    expect(
      await stub.confirmDispatch({
        tokenId: minted2.summary.tokenId,
        subject: 'user-confirm-revoked',
        service: 'db',
        leaseId: admission2.leaseId,
        permissionGeneration: 1,
        nowMs: now + 3100,
        admittedEvent: admittedFor('user-confirm-revoked', minted2.summary.tokenId, now + 3100),
      })
    ).toEqual({ status: 'unauthorized' });
    expect(await admittedRows(minted2.summary.tokenId)).toEqual([]);
  });
});
