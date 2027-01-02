import {
  INTERNAL_READ_PROXY_TOKEN_PATTERN,
  OCSF_API_ACTIVITY,
  OCSF_CLASS,
  AuditEventSchema,
  type AuditEvent,
} from '@kilocode/sts-contracts';
import { env, runInDurableObject } from 'cloudflare:test';
import { and, desc, eq, gt, isNull } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { describe, expect, it } from 'vitest';
import auditMigrations from '../../drizzle.audit/migrations';
import tokenLedgerMigrations from '../../drizzle.token-ledger/migrations';
import { DB_MAX_HARD_BUDGET_MS } from '../../src/db/query';
import { AUDIT_RELAY_RETRY_MS } from '../../src/audit-outbox';
import {
  buildActiveTokensForRevocationSweepQuery,
  buildTokenHistoryBatchQuery,
  IN_FLIGHT_LEASE_TTL_MS,
  LEASE_HARD_DEADLINE_MARGIN_MS,
  RETENTION_DELETE_BATCH_SIZE,
  RETENTION_TOKEN_DELETE_SQL,
  readAllowedGrants,
  sha256Hex,
} from '../../src/token-ledger';
import * as tokenLedgerSchema from '../../src/token-ledger/sqlite-schema';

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
    const limitedList = await stub.list({ subject: 'user-a', service: 'db', limit: 1 });
    expect(limitedList.status).toBe('listed');
    if (limitedList.status !== 'listed') throw new Error('expected listed');
    expect(limitedList.tokens).toHaveLength(1);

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
    expect(limited).toEqual({ status: 'rate_limited', retryAfterSeconds: 59 });
    if (m2.status !== 'minted') throw new Error('expected minted');
    // Rotating to the second token does not reset the sustained per-subject+service quota.
    expect(
      await stub.authenticateAndConsumeRate({
        tokenHash: await sha256Hex(m2.token),
        service: 'db',
        nowMs: now + 4000,
      })
    ).toEqual({ status: 'rate_limited', retryAfterSeconds: 59 });
    expect(
      await stub.authenticateAndConsumeRate({
        tokenHash: hash1,
        service: 'db',
        nowMs: now + 62_999,
      })
    ).toEqual({ status: 'rate_limited', retryAfterSeconds: 1 });
    const reset = await stub.authenticateAndConsumeRate({
      tokenHash: hash1,
      service: 'db',
      nowMs: now + 63_000,
    });
    expect(reset.status).toBe('ok');

    // Another user cannot revoke user-a's token.
    expect(
      await stub.revoke({
        subject: 'user-b',
        tokenId: m1.summary.tokenId,
        service: 'db',
        nowMs: now + 64_000,
      })
    ).toEqual({ status: 'not_found' });

    // Owner revokes token 1 -> immediately unauthorized.
    expect(
      await stub.revoke({
        subject: 'user-a',
        tokenId: m1.summary.tokenId,
        service: 'db',
        nowMs: now + 64_000,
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

  it('throttles last_used_at updates on authenticated requests but records first use and later intervals', async () => {
    const stub = ledgerStub('test-ledger-last-used');
    const now = Date.UTC(2026, 11, 10, 12, 30, 0);
    const lastUsedAtOf = (tokenId: string) =>
      runInDurableObject(stub, (_inst, state) => {
        const rows = state.storage.sql
          .exec<{ tokenId: string; lastUsedAt: number | null }>(
            'SELECT token_id AS tokenId, last_used_at AS lastUsedAt FROM read_proxy_token'
          )
          .toArray();
        return rows.find(row => row.tokenId === tokenId)?.lastUsedAt ?? null;
      });

    const minted = await stub.mint({
      subject: 'user-last-used',
      service: 'db',
      name: 'Last Used',
      ttlDays: 7,
      permissionGeneration: 1,
      nowMs: now,
    });
    if (minted.status !== 'minted') throw new Error('expected minted');
    const tokenId = minted.summary.tokenId;
    const tokenHash = await sha256Hex(minted.token);
    expect(await lastUsedAtOf(tokenId)).toBeNull();

    // Unauthenticated requests do not touch last_used_at.
    expect(
      await stub.authenticateAndConsumeRate({
        tokenHash: '0'.repeat(64),
        service: 'db',
        nowMs: now + 500,
      })
    ).toEqual({ status: 'unauthorized' });
    expect(await lastUsedAtOf(tokenId)).toBeNull();

    // First authenticated use persists immediately.
    expect(
      (
        await stub.authenticateAndConsumeRate({
          tokenHash,
          service: 'db',
          nowMs: now + 1_000,
        })
      ).status
    ).toBe('ok');
    expect(await lastUsedAtOf(tokenId)).toBe(now + 1_000);

    // Subsequent requests inside the throttling interval skip the update.
    expect(
      (
        await stub.authenticateAndConsumeRate({
          tokenHash,
          service: 'db',
          nowMs: now + 10_000,
        })
      ).status
    ).toBe('ok');
    expect(await lastUsedAtOf(tokenId)).toBe(now + 1_000);

    // A request exactly at lastUsedAt + interval advances it again.
    expect(
      (
        await stub.authenticateAndConsumeRate({
          tokenHash,
          service: 'db',
          nowMs: now + 61_000,
        })
      ).status
    ).toBe('ok');
    expect(await lastUsedAtOf(tokenId)).toBe(now + 61_000);

    // The warm-path admission RPC throttles identically.
    const mintedAdmit = await stub.mint({
      subject: 'user-last-used-admit',
      service: 'db',
      name: 'Last Used Admit',
      ttlDays: 7,
      permissionGeneration: 1,
      nowMs: now,
    });
    if (mintedAdmit.status !== 'minted') throw new Error('expected minted');
    const admitTokenId = mintedAdmit.summary.tokenId;
    const admitBase = {
      tokenHash: await sha256Hex(mintedAdmit.token),
      service: 'db' as const,
      expectedTokenId: admitTokenId,
      expectedSubject: 'user-last-used-admit',
      expectedPermissionGeneration: 1,
      verifiedPermissionGeneration: 1,
    };
    const admitOnce = async (nowMs: number) => {
      const result = await stub.authenticateAdmitAndConfirm({
        ...admitBase,
        nowMs,
        verifiedAtMs: nowMs,
      });
      expect(result.status).toBe('acquired');
      if (result.status === 'acquired') {
        await stub.releaseConcurrencyLease({
          subject: 'user-last-used-admit',
          leaseId: result.leaseId,
          service: 'db',
          nowMs,
        });
      }
    };
    expect(await lastUsedAtOf(admitTokenId)).toBeNull();
    await admitOnce(now + 2_000);
    expect(await lastUsedAtOf(admitTokenId)).toBe(now + 2_000);
    await admitOnce(now + 20_000);
    expect(await lastUsedAtOf(admitTokenId)).toBe(now + 2_000);
    await admitOnce(now + 62_000);
    expect(await lastUsedAtOf(admitTokenId)).toBe(now + 62_000);
  });

  it('coalesces feed watermark writes within the interval while preserving coverage-gap enforcement', async () => {
    const stub = ledgerStub('test-ledger-watermark-coalesce');
    const now = Date.UTC(2026, 11, 10, 12, 45, 0);
    const watermarkOf = (tokenId: string) =>
      runInDurableObject(stub, (_inst, state) =>
        state.storage.kv.get<number>(`feed_verified:${tokenId}`)
      );
    const sweepOk = (tokenId: string, verifiedAtMs: number) =>
      stub.applyFeedSweepBatch({
        service: 'db',
        checks: [{ tokenId, kind: 'ok', verifiedAtMs }],
        nowMs: verifiedAtMs,
      });

    const minted = await stub.mint({
      subject: 'user-wm-coalesce',
      service: 'db',
      name: 'WM Coalesce',
      ttlDays: 7,
      permissionGeneration: 1,
      nowMs: now,
    });
    if (minted.status !== 'minted') throw new Error('expected minted');
    const tokenId = minted.summary.tokenId;
    expect(await watermarkOf(tokenId)).toBeUndefined();

    // First verified check persists the watermark immediately.
    expect(await sweepOk(tokenId, now + 5_000)).toEqual({ revoked: 0 });
    expect(await watermarkOf(tokenId)).toBe(now + 5_000);

    // Checks within the interval skip KV writes.
    expect(await sweepOk(tokenId, now + 20_000)).toEqual({ revoked: 0 });
    expect(await watermarkOf(tokenId)).toBe(now + 5_000);

    // A check at stored + interval advances the watermark.
    expect(await sweepOk(tokenId, now + 65_000)).toEqual({ revoked: 0 });
    expect(await watermarkOf(tokenId)).toBe(now + 65_000);

    // Coverage gaps remain fail-closed and revoke, even after coalescing.
    expect(await sweepOk(tokenId, now + 65_000 + 60 * 60 * 1000 + 1)).toEqual({ revoked: 1 });
    expect(
      await stub.authenticateAndConsumeRate({
        tokenHash: await sha256Hex(minted.token),
        service: 'db',
        nowMs: now + 65_000,
      })
    ).toEqual({ status: 'unauthorized' });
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
      await stub.applyFeedSweepBatch({
        service: 'db',
        checks: [{ tokenId: m1.summary.tokenId, kind: 'ok', verifiedAtMs: now + 5_000 }],
        nowMs: now + 5_000,
      })
    ).toEqual({ revoked: 0 });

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
      await stub.applyFeedSweepBatch({
        service: 'db',
        checks: [{ tokenId: m2.summary.tokenId, kind: 'ok', verifiedAtMs: past + 10_000 }],
        nowMs: past + 10_000,
      })
    ).toEqual({ revoked: 0 });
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
      await stub.applyFeedSweepBatch({
        service: 'db',
        checks: [{ tokenId: m2Alarm.summary.tokenId, kind: 'ok', verifiedAtMs: past + 10_000 }],
        nowMs: past + 10_000,
      })
    ).toEqual({ revoked: 0 });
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
    await stub.applyFeedSweepBatch({
      service: 'db',
      checks: [{ tokenId: m3.summary.tokenId, kind: 'ok', verifiedAtMs: now + 1000 }],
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
    await stub.applyFeedSweepBatch({
      service: 'db',
      checks: [{ tokenId: m4.summary.tokenId, kind: 'ok', verifiedAtMs: now + 1000 }],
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

  it('bounds alarm retention deletes and drains remaining rows on follow-up alarms', async () => {
    const stub = ledgerStub('test-ledger-retention-batch');
    const expiredAt = Date.now() - 31 * 24 * 60 * 60 * 1000;
    const batch = RETENTION_DELETE_BATCH_SIZE;
    const total = batch + 5;
    const lastTokenId = `retention-token-${String(total - 1).padStart(4, '0')}`;

    await runInDurableObject(stub, (_inst, state) => {
      for (let i = 0; i < total; i += 1) {
        const tokenId = `retention-token-${String(i).padStart(4, '0')}`;
        const expiresAt = expiredAt - total + i;
        state.storage.sql.exec(
          `INSERT INTO read_proxy_token
             (token_id, token_hash, subject, service, name, last_four, permission_generation, created_at, expires_at)
           VALUES (?, ?, ?, 'db', 'Retention', '0000', 1, ?, ?)`,
          tokenId,
          `retention-hash-${i}`,
          `retention-subject-${i}`,
          expiresAt - 1000,
          expiresAt
        );
        state.storage.kv.put(`feed_verified:${tokenId}`, expiresAt);
        state.storage.sql.exec(
          `INSERT INTO revocation_operation (operation_id, subject, max_generation, applied_at)
           VALUES (?, ?, 1, ?)`,
          `retention-op-${i}`,
          `retention-subject-${i}`,
          expiredAt
        );
        state.storage.sql.exec(
          `INSERT INTO token_rate_window (token_id, window_start_ms, count) VALUES (?, ?, 1)`,
          `retention-window-${i}`,
          expiredAt
        );
      }
    });

    const counts = () =>
      runInDurableObject(stub, (_inst, state) => ({
        tokens: state.storage.sql
          .exec<{ n: number }>('SELECT COUNT(*) AS n FROM read_proxy_token')
          .one().n,
        operations: state.storage.sql
          .exec<{ n: number }>('SELECT COUNT(*) AS n FROM revocation_operation')
          .one().n,
        rateWindows: state.storage.sql
          .exec<{ n: number }>('SELECT COUNT(*) AS n FROM token_rate_window')
          .one().n,
      }));

    const beforeFirstAlarm = Date.now();
    const firstAlarm = await runInDurableObject(stub, async (inst, state) => {
      await inst.alarm();
      return {
        pending: state.storage.kv.get<boolean>('retention-prune-pending'),
        alarm: await state.storage.getAlarm(),
        firstWatermark: state.storage.kv.get<number>('feed_verified:retention-token-0000'),
        lastWatermark: state.storage.kv.get<number>(`feed_verified:${lastTokenId}`),
      };
    });
    expect(await counts()).toEqual({ tokens: 5, operations: 5, rateWindows: 5 });
    expect(firstAlarm.pending).toBe(true);
    expect(firstAlarm.firstWatermark).toBeUndefined();
    expect(firstAlarm.lastWatermark).toBe(expiredAt - 1);
    expect(firstAlarm.alarm).not.toBeNull();
    expect(firstAlarm.alarm as number).toBeGreaterThanOrEqual(
      beforeFirstAlarm + AUDIT_RELAY_RETRY_MS
    );
    expect(firstAlarm.alarm as number).toBeLessThanOrEqual(Date.now() + AUDIT_RELAY_RETRY_MS);

    const secondAlarm = await runInDurableObject(stub, async (inst, state) => {
      await inst.alarm();
      return {
        pending: state.storage.kv.get<boolean>('retention-prune-pending'),
        lastWatermark: state.storage.kv.get<number>(`feed_verified:${lastTokenId}`),
      };
    });
    expect(await counts()).toEqual({ tokens: 0, operations: 0, rateWindows: 0 });
    expect(secondAlarm.pending).toBeUndefined();
    expect(secondAlarm.lastWatermark).toBeUndefined();
  });

  it('uses the expires_at index for retention deletes and skips no-op watermark cutoff writes', async () => {
    const stub = ledgerStub('test-ledger-retention-plan-cutoff');
    const now = Date.now();
    const outcome = await runInDurableObject(stub, async (inst, state) => {
      const kv = state.storage.kv;
      const originalPut = kv.put.bind(kv) as unknown as (key: string, value: unknown) => void;
      const writes: string[] = [];
      (kv as unknown as { put: (key: string, value: unknown) => void }).put = (key, value) => {
        writes.push(key);
        originalPut(key, value);
      };
      await inst.alarm();
      const cutoff = kv.get<number>('watermark-prune-cutoff');
      const plan = state.storage.sql
        .exec<{ detail: string }>(
          `EXPLAIN QUERY PLAN ${RETENTION_TOKEN_DELETE_SQL}`,
          now,
          RETENTION_DELETE_BATCH_SIZE
        )
        .toArray()
        .map(row => row.detail)
        .join('\n');
      return { writes, cutoff, plan };
    });
    expect(outcome.cutoff).toBeUndefined();
    expect(outcome.writes).not.toContain('watermark-prune-cutoff');
    expect(outcome.plan).toContain('idx_read_proxy_token_expires_at');
    expect(outcome.plan).not.toContain('SCAN read_proxy_token');
  });

  it('skips KV writes on concurrency-cap refusal when no expired lease was pruned', async () => {
    const stub = ledgerStub('test-ledger-lease-refusal-kv');
    const now = Date.UTC(2026, 11, 10, 15, 0, 0);

    const outcome = await runInDurableObject(stub, async (inst, state) => {
      state.storage.kv.put('ledger-service', 'db');
      state.storage.kv.put('workload-inflight:noop-refusal', {
        liveA: now + 60_000,
        liveB: now + 60_000,
      });
      state.storage.kv.put('workload-inflight:pruned-refusal', {
        expired: now - 1,
        liveA: now + 60_000,
        liveB: now + 60_000,
      });
      const kv = state.storage.kv;
      const originalPut = kv.put.bind(kv) as unknown as (key: string, value: unknown) => void;
      const writes: string[] = [];
      (kv as unknown as { put: (key: string, value: unknown) => void }).put = (key, value) => {
        writes.push(key);
        originalPut(key, value);
      };

      const noopRefusal = await inst.admitWorkloadExecution({
        workload: 'noop-refusal',
        service: 'db',
        nowMs: now,
      });
      const noopWrites = [...writes];

      writes.length = 0;
      const prunedRefusal = await inst.admitWorkloadExecution({
        workload: 'pruned-refusal',
        service: 'db',
        nowMs: now,
      });
      return { noopRefusal, noopWrites, prunedRefusal, prunedWrites: writes };
    });

    expect(outcome.noopRefusal).toEqual({ status: 'rate_limited', retryAfterSeconds: 2 });
    expect(outcome.noopWrites).toEqual([]);
    expect(outcome.prunedRefusal).toEqual({ status: 'rate_limited', retryAfterSeconds: 2 });
    expect(outcome.prunedWrites).toEqual(['workload-inflight:pruned-refusal']);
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
    // Watermark is recorded by the first successful admission and coalesced within the interval.
    expect(
      await runInDurableObject(stub, (_inst, state) =>
        state.storage.kv.get<number>(`feed_verified:${m1.summary.tokenId}`)
      )
    ).toBe(now + 1_000);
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

    // Retaining the lease on outcome commit keeps the concurrency slot held until the follow-up
    // release, preserving the per-subject connection cap while transport teardown drains.
    const mRetain = await stub.mint({
      subject: 'user-admit-retain',
      service: 'db',
      name: 'Admit Retain',
      ttlDays: 7,
      permissionGeneration: 1,
      nowMs: now,
    });
    if (mRetain.status !== 'minted') throw new Error('expected minted');
    const retainLeases: string[] = [];
    for (const offset of [1_000, 2_000]) {
      const admitted = await stub.admitExecution({
        tokenId: mRetain.summary.tokenId,
        subject: 'user-admit-retain',
        service: 'db',
        verifiedPermissionGeneration: 1,
        verifiedAtMs: now + offset,
        nowMs: now + offset,
      });
      if (admitted.status !== 'acquired') throw new Error('expected acquired');
      retainLeases.push(admitted.leaseId);
    }
    const retainedLeaseId = retainLeases[0];
    if (retainedLeaseId === undefined) throw new Error('expected retained lease');
    const retainEvent: AuditEvent = {
      specversion: '1.0',
      id: crypto.randomUUID(),
      source: 'kilo:internal-read-proxy:development',
      type: 'ai.kilo.internal_read_proxy.query.executed',
      time: new Date(now + 3_000).toISOString(),
      datacontenttype: 'application/json',
      data: {
        classUid: OCSF_CLASS.apiActivity,
        activityId: OCSF_API_ACTIVITY.read,
        outcome: 'success',
        actor: { kind: 'user', id: 'user-admit-retain' },
        attributes: {
          service: 'db',
          tokenId: mRetain.summary.tokenId,
          operation: 'query',
          sqlSha256: 'a'.repeat(64),
          sqlLength: 8,
          sqlPreview: 'SELECT 1',
          resultStatus: 'ok',
          durationMs: 5,
          bytesOut: 0,
        },
      },
    };
    expect(
      await stub.releaseConcurrencyLease({
        subject: 'user-admit-retain',
        leaseId: retainedLeaseId,
        service: 'db',
        outcomeEvent: retainEvent,
        retainLease: true,
        nowMs: now + 3_000,
      })
    ).toEqual({ outcomeRecorded: true });
    expect(
      await stub.admitExecution({
        tokenId: mRetain.summary.tokenId,
        subject: 'user-admit-retain',
        service: 'db',
        verifiedPermissionGeneration: 1,
        verifiedAtMs: now + 3_100,
        nowMs: now + 3_100,
      })
    ).toEqual({ status: 'rate_limited', retryAfterSeconds: 2 });
    expect(
      await stub.releaseConcurrencyLease({
        subject: 'user-admit-retain',
        leaseId: retainedLeaseId,
        nowMs: now + 3_200,
      })
    ).toEqual({ outcomeRecorded: false });
    expect(
      (
        await stub.admitExecution({
          tokenId: mRetain.summary.tokenId,
          subject: 'user-admit-retain',
          service: 'db',
          verifiedPermissionGeneration: 1,
          verifiedAtMs: now + 3_300,
          nowMs: now + 3_300,
        })
      ).status
    ).toBe('acquired');

    // Lease completion re-checks liveness: a token revoked mid-query loses delivery.
    const mLive = await stub.mint({
      subject: 'user-admit-live',
      service: 'db',
      name: 'Admit Live',
      ttlDays: 7,
      permissionGeneration: 1,
      nowMs: now,
    });
    if (mLive.status !== 'minted') throw new Error('expected minted');
    const liveA = await stub.admitExecution({
      tokenId: mLive.summary.tokenId,
      subject: 'user-admit-live',
      service: 'db',
      verifiedPermissionGeneration: 1,
      verifiedAtMs: now + 1_000,
      nowMs: now + 1_000,
    });
    expect(liveA.status).toBe('acquired');
    if (liveA.status === 'acquired') {
      expect(
        await stub.releaseConcurrencyLease({
          subject: 'user-admit-live',
          leaseId: liveA.leaseId,
          service: 'db',
          tokenId: mLive.summary.tokenId,
          permissionGeneration: 1,
          nowMs: now + 2_000,
        })
      ).toEqual({ outcomeRecorded: false, live: true });
    }
    const liveB = await stub.admitExecution({
      tokenId: mLive.summary.tokenId,
      subject: 'user-admit-live',
      service: 'db',
      verifiedPermissionGeneration: 1,
      verifiedAtMs: now + 3_000,
      nowMs: now + 3_000,
    });
    expect(liveB.status).toBe('acquired');
    await stub.revoke({
      subject: 'user-admit-live',
      tokenId: mLive.summary.tokenId,
      service: 'db',
      nowMs: now + 4_000,
    });
    if (liveB.status === 'acquired') {
      expect(
        await stub.releaseConcurrencyLease({
          subject: 'user-admit-live',
          leaseId: liveB.leaseId,
          service: 'db',
          tokenId: mLive.summary.tokenId,
          permissionGeneration: 1,
          nowMs: now + 5_000,
        })
      ).toEqual({ outcomeRecorded: false, live: false });
    }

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

  it('admits 8 Axiom executions per subject and keeps DB executions at 2', async () => {
    const axiomStub = ledgerStub('test-ledger-axiom-limit');
    const dbStub = ledgerStub('test-ledger-db-limit');
    const now = Date.UTC(2026, 11, 10, 15, 0, 0);
    const subject = 'user-inflight-limit';

    const axiomMint = await axiomStub.mint({
      subject,
      service: 'axiom',
      name: 'Axiom limit',
      ttlDays: 7,
      permissionGeneration: 1,
      nowMs: now,
    });
    if (axiomMint.status !== 'minted') throw new Error('expected minted');
    const admitAxiom = (atMs: number) =>
      axiomStub.admitExecution({
        tokenId: axiomMint.summary.tokenId,
        subject,
        service: 'axiom',
        verifiedPermissionGeneration: 1,
        verifiedAtMs: atMs,
        nowMs: atMs,
      });
    const leases: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      const admission = await admitAxiom(now + 1_000 + i);
      expect(admission.status).toBe('acquired');
      if (admission.status === 'acquired') leases.push(admission.leaseId);
    }
    expect(await admitAxiom(now + 2_000)).toEqual({
      status: 'rate_limited',
      retryAfterSeconds: 2,
    });
    // A released slot frees up immediately.
    await axiomStub.releaseConcurrencyLease({
      subject,
      leaseId: leases[0] as string,
      service: 'axiom',
    });
    expect((await admitAxiom(now + 2_100)).status).toBe('acquired');

    // Workload executions on the Axiom ledger get the same limit.
    const admitWorkload = (atMs: number) =>
      axiomStub.admitWorkloadExecution({
        workload: 'limit-test-workload',
        service: 'axiom',
        nowMs: atMs,
      });
    for (let i = 0; i < 8; i += 1) {
      expect((await admitWorkload(now + 3_000 + i)).status).toBe('acquired');
    }
    expect(await admitWorkload(now + 4_000)).toEqual({
      status: 'rate_limited',
      retryAfterSeconds: 2,
    });

    // The DB ledger keeps its limit of 2 for the same subject.
    const dbMint = await dbStub.mint({
      subject,
      service: 'db',
      name: 'DB limit',
      ttlDays: 7,
      permissionGeneration: 1,
      nowMs: now,
    });
    if (dbMint.status !== 'minted') throw new Error('expected minted');
    const admitDb = (atMs: number) =>
      dbStub.admitExecution({
        tokenId: dbMint.summary.tokenId,
        subject,
        service: 'db',
        verifiedPermissionGeneration: 1,
        verifiedAtMs: atMs,
        nowMs: atMs,
      });
    expect((await admitDb(now + 1_000)).status).toBe('acquired');
    expect((await admitDb(now + 1_100)).status).toBe('acquired');
    expect(await admitDb(now + 1_200)).toEqual({ status: 'rate_limited', retryAfterSeconds: 2 });
  });

  it('admitExecution commits the admitted event atomically and rolls back an invalid event', async () => {
    const stub = ledgerStub('test-ledger-admission-audit');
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
    const base = {
      tokenId,
      subject: 'user-confirm',
      service: 'db' as const,
      verifiedPermissionGeneration: 1,
    };
    const admission = await stub.admitExecution({
      ...base,
      nowMs: now + 2000,
      admittedEvent: admittedFor('user-confirm', tokenId, now + 2000),
    });
    expect(admission).toMatchObject({ status: 'acquired', admittedRecorded: true });
    if (admission.status !== 'acquired') throw new Error('expected acquired');
    expect(await admittedRows(tokenId)).toHaveLength(1);

    const invalid = admittedFor('user-confirm', tokenId, now + 2200);
    delete invalid.data.attributes.sqlSha256;
    await runInDurableObject(stub, async (instance, state) => {
      await expect(
        instance.admitExecution({ ...base, nowMs: now + 2200, admittedEvent: invalid })
      ).rejects.toThrow(/audit event failed/);
      expect(state.storage.kv.get('inflight:user-confirm')).toEqual({
        [admission.leaseId]: admission.expiresAtMs,
      });
      expect(state.storage.kv.get(`feed_verified:${tokenId}`)).toBe(now + 2000);
    });
    expect(await admittedRows(tokenId)).toHaveLength(1);
    // The token itself is untouched by the failed admission.
    expect(
      (
        await stub.authenticateAndConsumeRate({
          tokenHash: await sha256Hex(minted.token),
          service: 'db',
          nowMs: now + 2300,
        })
      ).status
    ).toBe('ok');

    // A revoked token is refused before writing another admitted event.
    const minted2 = await stub.mint({
      subject: 'user-confirm-revoked',
      service: 'db',
      name: 'Confirm Revoked',
      ttlDays: 7,
      permissionGeneration: 1,
      nowMs: now,
    });
    if (minted2.status !== 'minted') throw new Error('expected minted');
    await stub.revoke({
      subject: 'user-confirm-revoked',
      tokenId: minted2.summary.tokenId,
      service: 'db',
      nowMs: now + 3000,
    });
    expect(
      await stub.admitExecution({
        tokenId: minted2.summary.tokenId,
        subject: 'user-confirm-revoked',
        service: 'db',
        verifiedPermissionGeneration: 1,
        nowMs: now + 3100,
        admittedEvent: admittedFor('user-confirm-revoked', minted2.summary.tokenId, now + 3100),
      })
    ).toEqual({ status: 'unauthorized' });
    expect(await admittedRows(minted2.summary.tokenId)).toEqual([]);
  });

  it('replays a rolled-back sweep batch without losing other tokens or double-auditing a revocation', async () => {
    const stub = ledgerStub('test-sweep-rollback');
    const now = Date.now();
    const mint = async (subject: string) => {
      const result = await stub.mint({
        subject,
        service: 'db',
        name: 'Sweep test',
        ttlDays: 1,
        permissionGeneration: 1,
        nowMs: now,
      });
      if (result.status !== 'minted') throw new Error('expected minted');
      return result.summary.tokenId;
    };
    const revoked = await mint('sweep-revoke');
    const failing = await mint('sweep-fail');
    const covered = await mint('sweep-cover');
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(`
        CREATE TRIGGER reject_one_sweep BEFORE UPDATE OF revoked_at ON read_proxy_token
        WHEN OLD.subject = 'sweep-fail'
        BEGIN SELECT RAISE(ABORT, 'fixture rejects this revocation'); END
      `);
    });

    const feedHeadAt = now + 500;
    expect(
      await stub.applyFeedSweepBatch({
        service: 'db',
        nowMs: now + 1000,
        checks: [
          { tokenId: revoked, kind: 'revoked_session' },
          { tokenId: failing, kind: 'revoked_session' },
          { tokenId: covered, kind: 'ok', verifiedAtMs: feedHeadAt },
        ],
      })
    ).toEqual({ revoked: 1 });
    const active = await stub.listActiveTokensForRevocationSweep({ nowMs: now + 1000 });
    expect(new Set(active.map(token => token.tokenId))).toEqual(new Set([failing, covered]));
    await runInDurableObject(stub, (_instance, state) => {
      expect(state.storage.kv.get(`feed_verified:${covered}`)).toBe(feedHeadAt);
      const events = state.storage.sql
        .exec<{ event: string }>('SELECT event FROM audit_event')
        .toArray()
        .map(row => AuditEventSchema.parse(JSON.parse(row.event)))
        .filter(event => event.type === 'ai.kilo.internal_read_proxy.subject.revoked');
      expect(events.map(event => event.data.attributes.operationId)).toEqual([revoked]);
    });
  });

  it('lists an older active token behind more than 200 revoked history rows', async () => {
    const stub = ledgerStub('test-ledger-history-cap');
    const now = Date.now();
    await runInDurableObject(stub, (_instance, state) => {
      const rows: [string, number, number | null][] = [['active-older', now, null]];
      for (let i = 0; i < 205; i += 1) {
        rows.push([`revoked-${i}`, now + 1000 * (i + 1), now + 1000 * (i + 1) + 1]);
      }
      for (const [tokenId, createdAt, revokedAt] of rows) {
        state.storage.sql.exec(
          `INSERT INTO read_proxy_token
             (token_id, token_hash, subject, service, name, last_four, permission_generation,
              created_at, expires_at, last_used_at, revoked_at, revoked_reason, allowed_resources)
           VALUES (?, ?, 'history-user', 'db', ?, 'abcd', 1, ?, ?, NULL, ?, NULL, NULL)`,
          tokenId,
          `hash-${tokenId}`,
          tokenId,
          createdAt,
          now + 30 * 24 * 60 * 60 * 1000,
          revokedAt
        );
      }
    });
    const listed = await stub.list({ subject: 'history-user', service: 'db' });
    expect(listed.status).toBe('listed');
    if (listed.status !== 'listed') throw new Error('expected listed');
    expect(listed.tokens).toHaveLength(200);
    expect(listed.tokens[0]?.tokenId).toBe('active-older');
    expect(listed.tokens.map(token => token.tokenId)).toContain('active-older');
  });

  it('pages past null-summary history rows to fill the page with valid older history', async () => {
    const stub = ledgerStub('test-ledger-history-paging');
    const now = Date.now();
    await runInDurableObject(stub, (_instance, state) => {
      const insert = (
        tokenId: string,
        service: string,
        createdAt: number,
        allowedResources: string | null
      ) => {
        state.storage.sql.exec(
          `INSERT INTO read_proxy_token
             (token_id, token_hash, subject, service, name, last_four, permission_generation,
              created_at, expires_at, last_used_at, revoked_at, revoked_reason, allowed_resources)
           VALUES (?, ?, 'paging-user', ?, ?, 'abcd', 1, ?, ?, NULL, ?, NULL, ?)`,
          tokenId,
          `hash-${tokenId}`,
          service,
          tokenId,
          createdAt,
          now + 30 * 24 * 60 * 60 * 1000,
          createdAt + 1,
          allowedResources
        );
      };
      // Eight valid history rows, then five newer null-summary rows (legacy restricted R2)
      // that fill a whole newest-first page of five on their own.
      for (let i = 0; i < 8; i += 1) insert(`valid-${i}`, 'db', now - 10_000 + i * 1000, null);
      for (let i = 0; i < 5; i += 1) {
        insert(`null-${i}`, 'r2', now + i * 1000, '["kilo-audit-archive"]');
      }
    });
    const listed = await stub.list({ subject: 'paging-user', limit: 5 });
    expect(listed.status).toBe('listed');
    if (listed.status !== 'listed') throw new Error('expected listed');
    expect(listed.tokens.map(token => token.tokenId)).toEqual([
      'valid-7',
      'valid-6',
      'valid-5',
      'valid-4',
      'valid-3',
    ]);
  });

  it('does not count unusable legacy restricted-bucket R2 rows against the active cap or break summary schema', async () => {
    const stub = ledgerStub('test-ledger-restricted-r2');
    const now = Date.now();
    await runInDurableObject(stub, (_instance, state) => {
      for (let i = 0; i < 10; i++) {
        state.storage.sql.exec(
          `INSERT INTO read_proxy_token
             (token_id, token_hash, subject, service, name, last_four, permission_generation,
              created_at, expires_at, last_used_at, revoked_at, revoked_reason, allowed_resources)
           VALUES (?, ?, 'r2-user', 'r2', ?, 'wxyz', 1,
             ?, ?, NULL, NULL, NULL, '["kilo-audit-archive"]')`,
          `legacy-restricted-${i}`,
          `hash-legacy-restricted-${i}`,
          `Legacy ${i}`,
          now - i * 1000,
          now + 7 * 24 * 60 * 60 * 1000
        );
      }
    });
    // Legacy unusable rows do not strand the user at INTERNAL_READ_PROXY_MAX_ACTIVE_PER_SERVICE
    const minted = await stub.mint({
      subject: 'r2-user',
      service: 'r2',
      name: 'Fresh R2',
      ttlDays: 7,
      permissionGeneration: 1,
      allowedBuckets: ['cloud-agent-runtime'],
    });
    expect(minted.status).toBe('minted');
    const listed = await stub.list({ subject: 'r2-user', service: 'r2' });
    expect(listed.status).toBe('listed');
    if (listed.status !== 'listed') throw new Error('expected listed');
    expect(listed.tokens).toHaveLength(1);
    expect(listed.tokens[0]?.name).toBe('Fresh R2');
    expect(listed.tokens[0]?.allowedBuckets).toEqual(['cloud-agent-runtime']);
  });

  it('parses legacy bucket arrays and v2 grant envelopes, failing closed on corrupt rows', () => {
    expect(readAllowedGrants('["cloud-agent-runtime","kilocode-sessions"]')).toEqual([
      { bucket: 'cloud-agent-runtime', prefixes: [''] },
      { bucket: 'kilocode-sessions', prefixes: [''] },
    ]);
    expect(
      readAllowedGrants(
        JSON.stringify({
          v: 2,
          grants: [{ bucket: 'kilocode-sessions', prefixes: ['sessions/org-1/', ''] }],
        })
      )
    ).toEqual([{ bucket: 'kilocode-sessions', prefixes: ['sessions/org-1/', ''] }]);
    for (const raw of [
      null,
      'not-json{',
      '{"v":3,"grants":[{"bucket":"kilocode-sessions","prefixes":[""]}]}',
      '{"v":2,"grants":[{"bucket":"kilo-audit-archive","prefixes":[""]}]}',
      '{"v":2,"grants":[{"bucket":"user-data-export","prefixes":[""]}]}',
      '{"v":2,"grants":[{"bucket":"kilocode-sessions","prefixes":["ab"]}]}',
      '{"v":2,"grants":[{"bucket":"kilocode-sessions","prefixes":["a/../b/"]}]}',
      '{"v":2,"grants":[{"bucket":"kilocode-sessions","prefixes":[""]},{"bucket":"kilocode-sessions","prefixes":["x/"]}]}',
      '{"v":2}',
      '{"grants":[{"bucket":"kilocode-sessions","prefixes":[""]}]}',
      '["kilo-audit-archive"]',
      '[]',
      '42',
      '"kilocode-sessions"',
    ]) {
      expect(readAllowedGrants(raw)).toBeUndefined();
    }
  });

  it('round-trips v2 allowedGrants through mint, list, and authenticate with derived buckets', async () => {
    const stub = ledgerStub('test-ledger-r2-grants-v2');
    const now = Date.UTC(2026, 11, 10, 12, 0, 0);
    const allowedGrants = [
      { bucket: 'kilocode-sessions' as const, prefixes: ['sessions/org-1/'] },
      { bucket: 'cloud-agent-runtime' as const, prefixes: [''] },
    ];
    const minted = await stub.mint({
      subject: 'grants-user',
      service: 'r2',
      name: 'Scoped R2',
      ttlDays: 7,
      permissionGeneration: 1,
      allowedGrants,
      nowMs: now,
    });
    expect(minted.status).toBe('minted');
    if (minted.status !== 'minted') throw new Error('expected minted');
    expect(minted.summary.allowedBuckets).toEqual(['kilocode-sessions', 'cloud-agent-runtime']);
    expect(minted.summary.allowedGrants).toEqual(allowedGrants);

    const listed = await stub.list({ subject: 'grants-user', service: 'r2' });
    expect(listed.status).toBe('listed');
    if (listed.status !== 'listed') throw new Error('expected listed');
    expect(listed.tokens).toHaveLength(1);
    expect(listed.tokens[0]?.allowedBuckets).toEqual(['kilocode-sessions', 'cloud-agent-runtime']);
    expect(listed.tokens[0]?.allowedGrants).toEqual(allowedGrants);

    const persisted = await runInDurableObject(stub, (_instance, state) => {
      const allowedResources = state.storage.sql
        .exec<{ allowedResources: string | null }>(
          'SELECT allowed_resources AS allowedResources FROM read_proxy_token'
        )
        .one().allowedResources;
      const issued = state.storage.sql
        .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
        .toArray()
        .map(row => AuditEventSchema.parse(JSON.parse(row.event)))
        .find(event => event.type === 'ai.kilo.internal_read_proxy.token.issued');
      return { allowedResources, issued };
    });
    expect(persisted.allowedResources).toBe(JSON.stringify({ v: 2, grants: allowedGrants }));
    expect(persisted.issued?.data.attributes.allowedGrantSpecs).toEqual([
      'kilocode-sessions:sessions/org-1/',
      'cloud-agent-runtime:',
    ]);

    const auth = await stub.authenticateAndConsumeRate({
      tokenHash: await sha256Hex(minted.token),
      service: 'r2',
      nowMs: now + 1000,
    });
    expect(auth.status).toBe('ok');
    if (auth.status !== 'ok') throw new Error('expected ok');
    expect(auth.allowedBuckets).toEqual(['kilocode-sessions', 'cloud-agent-runtime']);
    expect(auth.allowedGrants).toEqual(allowedGrants);
  });

  it('keeps legacy allowedBuckets mints on the v1 row shape without allowedGrants', async () => {
    const stub = ledgerStub('test-ledger-r2-grants-v1');
    const now = Date.UTC(2026, 11, 10, 12, 0, 0);
    const minted = await stub.mint({
      subject: 'legacy-grants-user',
      service: 'r2',
      name: 'Legacy R2',
      ttlDays: 7,
      permissionGeneration: 1,
      allowedBuckets: ['cloud-agent-runtime'],
      nowMs: now,
    });
    expect(minted.status).toBe('minted');
    if (minted.status !== 'minted') throw new Error('expected minted');
    expect(minted.summary.allowedBuckets).toEqual(['cloud-agent-runtime']);
    expect(minted.summary).not.toHaveProperty('allowedGrants');

    const stored = await runInDurableObject(stub, (_instance, state) => {
      const rows = state.storage.sql
        .exec<{ allowedResources: string | null }>(
          'SELECT allowed_resources AS allowedResources FROM read_proxy_token'
        )
        .toArray();
      return rows.map(row => row.allowedResources);
    });
    expect(stored).toEqual(['["cloud-agent-runtime"]']);

    const listed = await stub.list({ subject: 'legacy-grants-user', service: 'r2' });
    expect(listed.status).toBe('listed');
    if (listed.status !== 'listed') throw new Error('expected listed');
    expect(listed.tokens[0]?.allowedBuckets).toEqual(['cloud-agent-runtime']);
    expect(listed.tokens[0]).not.toHaveProperty('allowedGrants');

    // The data-plane principal still carries whole-bucket grants derived from the v1 row.
    const auth = await stub.authenticateAndConsumeRate({
      tokenHash: await sha256Hex(minted.token),
      service: 'r2',
      nowMs: now + 1000,
    });
    expect(auth.status).toBe('ok');
    if (auth.status !== 'ok') throw new Error('expected ok');
    expect(auth.allowedBuckets).toEqual(['cloud-agent-runtime']);
    expect(auth.allowedGrants).toEqual([{ bucket: 'cloud-agent-runtime', prefixes: [''] }]);
  });

  it('refuses mints binding both allowedBuckets and allowedGrants, or grants on non-R2 services', async () => {
    const stub = ledgerStub('test-ledger-r2-grants-xor');
    const base = {
      subject: 'xor-user',
      name: 'XOR R2',
      ttlDays: 7 as const,
      permissionGeneration: 1,
    };
    expect(
      await stub.mint({
        ...base,
        service: 'r2',
        allowedBuckets: ['cloud-agent-runtime'],
        allowedGrants: [{ bucket: 'cloud-agent-runtime', prefixes: ['sessions/'] }],
      })
    ).toEqual({ status: 'invalid_request', message: 'invalid R2 bucket binding' });
    expect(
      await stub.mint({
        ...base,
        service: 'db',
        allowedGrants: [{ bucket: 'cloud-agent-runtime', prefixes: ['sessions/'] }],
      })
    ).toEqual({ status: 'invalid_request', message: 'invalid R2 bucket binding' });
    expect(
      await stub.mint({
        ...base,
        service: 'r2',
        // Runtime boundary test for a restricted bucket passed across RPC.
        allowedGrants: [{ bucket: 'kilo-audit-archive' as never, prefixes: [''] }],
      })
    ).toEqual({ status: 'invalid_request', message: 'invalid R2 bucket binding' });
  });

  it('refuses unmintable grant sets as invalid_request instead of failing the audit append', async () => {
    const stub = ledgerStub('test-ledger-r2-grants-unmintable');
    const base = {
      subject: 'unmintable-user',
      name: 'Unmintable R2',
      ttlDays: 7 as const,
      permissionGeneration: 1,
      service: 'r2' as const,
    };
    // 112 max-length 3-byte prefixes: inside every char cap, past the serialized
    // spec byte cap. The ledger re-parses the grants before its transaction, so
    // this answers invalid_request rather than throwing into LEDGER_UNAVAILABLE.
    const unicodeGrants = [
      'cloud-agent-runtime',
      'kilocode-sessions',
      'cloud-agent-workspace-artifacts',
      'cloud-agent-attachments',
      'session-sync',
      'kilo-chat-media',
      'pages-dev-assets',
    ].map(bucket => ({
      bucket: bucket as never,
      prefixes: Array.from(
        { length: 16 },
        (_, index) => `${'€'.repeat(219)}${String(index).padStart(4, '0')}/`
      ),
    }));
    expect(await stub.mint({ ...base, allowedGrants: unicodeGrants })).toEqual({
      status: 'invalid_request',
      message: 'invalid R2 bucket binding',
    });
    // A credential-like prefix would poison the token.issued audit event; same refusal.
    expect(
      await stub.mint({
        ...base,
        allowedGrants: [
          { bucket: 'kilocode-sessions', prefixes: [`${['sk', 'a'.repeat(16)].join('-')}/`] },
        ],
      })
    ).toEqual({ status: 'invalid_request', message: 'invalid R2 bucket binding' });
    expect(
      await stub.mint({
        ...base,
        allowedGrants: [{ bucket: 'kilocode-sessions', prefixes: [`kilo_irp_${'a'.repeat(16)}/`] }],
      })
    ).toEqual({ status: 'invalid_request', message: 'invalid R2 bucket binding' });

    // Under the byte cap, the same 3-byte prefixes mint and commit their audit event.
    const minted = await stub.mint({
      ...base,
      allowedGrants: [
        {
          bucket: 'kilocode-sessions',
          prefixes: Array.from(
            { length: 16 },
            (_, index) => `${'€'.repeat(219)}${String(index).padStart(4, '0')}/`
          ),
        },
      ],
    });
    expect(minted.status).toBe('minted');
  });

  it('fails closed on a corrupt stored grant row: no summary, no authentication', async () => {
    const stub = ledgerStub('test-ledger-r2-grants-corrupt');
    const now = Date.UTC(2026, 11, 10, 12, 0, 0);
    const tokenHashRow = await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO read_proxy_token
           (token_id, token_hash, subject, service, name, last_four, permission_generation,
            created_at, expires_at, last_used_at, revoked_at, revoked_reason, allowed_resources)
         VALUES (?, ?, 'corrupt-user', 'r2', ?, 'wxyz', 1,
           ?, ?, NULL, NULL, NULL, ?)`,
        'corrupt-grants',
        'hash-corrupt-grants',
        'Corrupt R2',
        now,
        now + 7 * 24 * 60 * 60 * 1000,
        'not-json{'
      );
      return 'hash-corrupt-grants';
    });
    const listed = await stub.list({ subject: 'corrupt-user', service: 'r2' });
    expect(listed.status).toBe('listed');
    if (listed.status !== 'listed') throw new Error('expected listed');
    expect(listed.tokens).toEqual([]);
    const auth = await stub.authenticateAndConsumeRate({
      tokenHash: tokenHashRow,
      service: 'r2',
      nowMs: now + 1000,
    });
    expect(auth.status).toBe('unauthorized');
  });

  it('refuses a corrupt R2 storage binding in both authentication flows', async () => {
    const stub = ledgerStub('test-ledger-r2-binding-corrupt-both');
    const now = Date.UTC(2026, 11, 10, 12, 0, 0);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO read_proxy_token
           (token_id, token_hash, subject, service, name, last_four, permission_generation,
            created_at, expires_at, last_used_at, revoked_at, revoked_reason, allowed_resources)
         VALUES (?, ?, 'corrupt-both-user', 'r2', ?, 'wxyz', 1,
           ?, ?, NULL, NULL, NULL, ?)`,
        'corrupt-both-token',
        'hash-corrupt-both',
        'Corrupt Both R2',
        now,
        now + 7 * 24 * 60 * 60 * 1000,
        ''
      );
    });

    expect(
      await stub.authenticateAndConsumeRate({
        tokenHash: 'hash-corrupt-both',
        service: 'r2',
        nowMs: now + 1000,
      })
    ).toEqual({ status: 'unauthorized' });

    expect(
      await stub.authenticateAdmitAndConfirm({
        tokenHash: 'hash-corrupt-both',
        service: 'r2',
        expectedTokenId: 'corrupt-both-token',
        expectedSubject: 'corrupt-both-user',
        expectedPermissionGeneration: 1,
        verifiedPermissionGeneration: 1,
        nowMs: now + 1000,
        verifiedAtMs: now + 1000,
      })
    ).toEqual({ status: 'unauthorized' });
  });

  it('returns a valid older history row behind null-summary rows at limit 1 via cursor pagination', async () => {
    const stub = ledgerStub('test-ledger-history-cursor-limit1');
    const now = Date.now();
    await runInDurableObject(stub, (_instance, state) => {
      const insert = (
        tokenId: string,
        service: string,
        createdAt: number,
        allowedResources: string | null
      ) => {
        state.storage.sql.exec(
          `INSERT INTO read_proxy_token
             (token_id, token_hash, subject, service, name, last_four, permission_generation,
              created_at, expires_at, last_used_at, revoked_at, revoked_reason, allowed_resources)
           VALUES (?, ?, 'cursor-user', ?, ?, 'abcd', 1, ?, ?, NULL, ?, NULL, ?)`,
          tokenId,
          `hash-${tokenId}`,
          service,
          tokenId,
          createdAt,
          now + 30 * 24 * 60 * 60 * 1000,
          createdAt + 1,
          allowedResources
        );
      };
      insert('valid-older', 'db', now - 10_000, null);
      for (let i = 0; i < 3; i += 1) {
        insert(`null-${i}`, 'r2', now - i * 1000, '["kilo-audit-archive"]');
      }
    });
    const listed = await stub.list({ subject: 'cursor-user', limit: 1 });
    expect(listed.status).toBe('listed');
    if (listed.status !== 'listed') throw new Error('expected listed');
    expect(listed.tokens.map(token => token.tokenId)).toEqual(['valid-older']);
  });

  it('paginates createdAt ties deterministically by tokenId across cursor batches without duplicates or skips', async () => {
    const stub = ledgerStub('test-ledger-history-cursor-ties');
    const now = Date.now();
    await runInDurableObject(stub, (_instance, state) => {
      const insert = (tokenId: string, service: string, allowedResources: string | null) => {
        state.storage.sql.exec(
          `INSERT INTO read_proxy_token
             (token_id, token_hash, subject, service, name, last_four, permission_generation,
              created_at, expires_at, last_used_at, revoked_at, revoked_reason, allowed_resources)
           VALUES (?, ?, 'tie-user', ?, ?, 'abcd', 1, ?, ?, NULL, ?, NULL, ?)`,
          tokenId,
          `hash-${tokenId}`,
          service,
          tokenId,
          now,
          now + 30 * 24 * 60 * 60 * 1000,
          now + 1,
          allowedResources
        );
      };
      // 150 rows share one createdAt, so the 100-row cursor batches split inside the tie
      // group and only the tokenId cursor predicate can carry the scan across without
      // duplicating or skipping a row.
      for (let i = 0; i < 120; i += 1) {
        insert(`tie-valid-${String(i).padStart(3, '0')}`, 'db', null);
      }
      for (let i = 0; i < 30; i += 1) {
        insert(`tie-null-${String(i).padStart(3, '0')}`, 'r2', '["kilo-audit-archive"]');
      }
    });
    const listed = await stub.list({ subject: 'tie-user', limit: 200 });
    expect(listed.status).toBe('listed');
    if (listed.status !== 'listed') throw new Error('expected listed');
    const expected = Array.from(
      { length: 120 },
      (_, i) => `tie-valid-${String(119 - i).padStart(3, '0')}`
    );
    expect(listed.tokens.map(token => token.tokenId)).toEqual(expected);
    expect(new Set(listed.tokens.map(token => token.tokenId)).size).toBe(120);
  });

  it('stops scanning at the history scan budget instead of scanning unbounded null-summary rows', async () => {
    const stub = ledgerStub('test-ledger-history-scan-budget');
    const now = Date.now();
    await runInDurableObject(stub, (_instance, state) => {
      const insert = (
        tokenId: string,
        service: string,
        createdAt: number,
        allowedResources: string | null
      ) => {
        state.storage.sql.exec(
          `INSERT INTO read_proxy_token
             (token_id, token_hash, subject, service, name, last_four, permission_generation,
              created_at, expires_at, last_used_at, revoked_at, revoked_reason, allowed_resources)
           VALUES (?, ?, 'budget-user', ?, ?, 'abcd', 1, ?, ?, NULL, ?, NULL, ?)`,
          tokenId,
          `hash-${tokenId}`,
          service,
          tokenId,
          createdAt,
          now + 30 * 24 * 60 * 60 * 1000,
          createdAt + 1,
          allowedResources
        );
      };
      // 850 null-summary rows sit ahead of the one valid row: the 800-row scan budget
      // (MAX_HISTORY_SCAN_ROWS) stops the scan cleanly before reaching it.
      for (let i = 0; i < 850; i += 1) {
        insert(
          `budget-null-${String(i).padStart(3, '0')}`,
          'r2',
          now - i * 10,
          '["kilo-audit-archive"]'
        );
      }
      insert('valid-beyond-budget', 'db', now - 100_000, null);
    });
    const listed = await stub.list({ subject: 'budget-user', limit: 1 });
    expect(listed.status).toBe('listed');
    if (listed.status !== 'listed') throw new Error('expected listed');
    expect(listed.tokens).toEqual([]);
  });

  it('seeks active tokens for the revocation sweep through the partial active expiry index', async () => {
    const stub = ledgerStub('test-ledger-revocation-sweep-plan');
    const now = Date.UTC(2026, 11, 10, 12, 0, 0);
    const rows: Array<{
      tokenId: string;
      service: 'db' | 'r2';
      revokedAt: number | null;
      expiresAt: number;
      createdAt: number;
    }> = [
      {
        tokenId: 'active-db',
        service: 'db',
        revokedAt: null,
        expiresAt: now + 60_000,
        createdAt: now - 5000,
      },
      {
        tokenId: 'active-r2',
        service: 'r2',
        revokedAt: null,
        expiresAt: now + 120_000,
        createdAt: now - 4000,
      },
      {
        tokenId: 'revoked-unexpired',
        service: 'db',
        revokedAt: now - 1000,
        expiresAt: now + 60_000,
        createdAt: now - 3000,
      },
      {
        tokenId: 'expired-unrevoked',
        service: 'r2',
        revokedAt: null,
        expiresAt: now - 1,
        createdAt: now - 2000,
      },
      {
        tokenId: 'revoked-expired',
        service: 'db',
        revokedAt: now - 2000,
        expiresAt: now - 1,
        createdAt: now - 1000,
      },
    ];
    await runInDurableObject(stub, (_instance, state) => {
      for (const row of rows) {
        state.storage.sql.exec(
          `INSERT INTO read_proxy_token
             (token_id, token_hash, subject, service, name, last_four, permission_generation,
              created_at, expires_at, last_used_at, revoked_at, revoked_reason, allowed_resources)
           VALUES (?, ?, 'sweep-index-user', ?, ?, 'abcd', 1, ?, ?, NULL, ?, NULL, NULL)`,
          row.tokenId,
          `hash-${row.tokenId}`,
          row.service,
          row.tokenId,
          row.createdAt,
          row.expiresAt,
          row.revokedAt
        );
      }
    });
    const plan = await runInDurableObject(stub, (_instance, state) => {
      const built = buildActiveTokensForRevocationSweepQuery(
        drizzle(state.storage, { schema: tokenLedgerSchema }),
        now
      ).toSQL();
      return state.storage.sql
        .exec<{ detail: string }>(
          `EXPLAIN QUERY PLAN ${built.sql}`,
          ...(built.params as (string | number | null)[])
        )
        .toArray()
        .map(row => row.detail)
        .join('\n');
    });
    expect(plan).toContain(
      'SEARCH read_proxy_token USING INDEX idx_read_proxy_token_active_expires_at'
    );
    const activePlan = await runInDurableObject(stub, (_instance, state) => {
      const t = tokenLedgerSchema.readProxyToken;
      const built = drizzle(state.storage, { schema: tokenLedgerSchema })
        .select()
        .from(t)
        .where(
          and(
            eq(t.subject, 'sweep-index-user'),
            eq(t.service, 'db'),
            isNull(t.revokedAt),
            gt(t.expiresAt, now)
          )
        )
        .orderBy(desc(t.createdAt))
        .toSQL();
      return state.storage.sql
        .exec<{ detail: string }>(
          `EXPLAIN QUERY PLAN ${built.sql}`,
          ...(built.params as (string | number | null)[])
        )
        .toArray()
        .map(row => row.detail)
        .join('\n');
    });
    expect(activePlan).toContain(
      'SEARCH read_proxy_token USING INDEX idx_read_proxy_token_active_subject_service_expires_at'
    );
    const partialIndexDefinitions = await runInDurableObject(stub, (_instance, state) => {
      return state.storage.sql
        .exec<{ sql: string }>(
          `SELECT sql FROM sqlite_master WHERE type = 'index' AND name IN ('idx_read_proxy_token_active_expires_at', 'idx_read_proxy_token_active_subject_service_expires_at')`
        )
        .toArray()
        .map(row => row.sql);
    });
    expect(partialIndexDefinitions).toHaveLength(2);
    for (const definition of partialIndexDefinitions) {
      expect(definition).toContain('WHERE "read_proxy_token"."revoked_at" IS NULL');
    }
    const active = await stub.listActiveTokensForRevocationSweep({ nowMs: now });
    expect(active).toHaveLength(2);
    expect(new Set(active.map(token => token.tokenId))).toEqual(
      new Set(['active-db', 'active-r2'])
    );
    expect(active).toEqual(
      expect.arrayContaining([
        {
          tokenId: 'active-db',
          subject: 'sweep-index-user',
          service: 'db',
          createdAt: now - 5000,
        },
        {
          tokenId: 'active-r2',
          subject: 'sweep-index-user',
          service: 'r2',
          createdAt: now - 4000,
        },
      ])
    );
  });

  it('seeks the history cursor through the composite indexes without sorting', async () => {
    const stub = ledgerStub('test-ledger-history-plan');
    const now = Date.UTC(2026, 11, 10, 12, 0, 0);
    await runInDurableObject(stub, (_instance, state) => {
      const insert = (tokenId: string, subject: string, service: string, createdAt: number) => {
        state.storage.sql.exec(
          `INSERT INTO read_proxy_token
             (token_id, token_hash, subject, service, name, last_four, permission_generation,
              created_at, expires_at, last_used_at, revoked_at, revoked_reason, allowed_resources)
           VALUES (?, ?, ?, ?, ?, 'abcd', 1, ?, ?, NULL, ?, NULL, NULL)`,
          tokenId,
          `hash-${tokenId}`,
          subject,
          service,
          tokenId,
          createdAt,
          now + 30 * 24 * 60 * 60 * 1000,
          createdAt + 1
        );
      };
      for (let i = 0; i < 300; i += 1) {
        insert(
          `plan-${String(i).padStart(3, '0')}`,
          'plan-user',
          i % 2 === 0 ? 'db' : 'r2',
          now - i * 1000
        );
      }
      for (let i = 0; i < 50; i += 1) {
        insert(`plan-other-${String(i).padStart(3, '0')}`, 'other-user', 'db', now - i * 1000);
      }
    });
    const explainProductionBatch = (input: {
      service?: 'db';
      cursor: { createdAt: number; tokenId: string } | null;
    }) =>
      runInDurableObject(stub, (_instance, state) => {
        const built = buildTokenHistoryBatchQuery(
          drizzle(state.storage, { schema: tokenLedgerSchema }),
          {
            subject: 'plan-user',
            service: input.service,
            now,
            cursor: input.cursor,
            batchSize: 100,
          }
        ).toSQL();
        return state.storage.sql
          .exec<{ detail: string }>(
            `EXPLAIN QUERY PLAN ${built.sql}`,
            ...(built.params as (string | number | null)[])
          )
          .toArray()
          .map(row => row.detail)
          .join('\n');
      });
    const cursor = { createdAt: now - 150_000, tokenId: 'plan-150' };
    const cases = [
      {
        index: 'idx_read_proxy_token_subject_service_created_token',
        hasCursor: true,
        detail: await explainProductionBatch({ service: 'db', cursor }),
      },
      {
        index: 'idx_read_proxy_token_subject_created_token',
        hasCursor: true,
        detail: await explainProductionBatch({ cursor }),
      },
      {
        index: 'idx_read_proxy_token_subject_service_created_token',
        hasCursor: false,
        detail: await explainProductionBatch({ service: 'db', cursor: null }),
      },
      {
        index: 'idx_read_proxy_token_subject_created_token',
        hasCursor: false,
        detail: await explainProductionBatch({ cursor: null }),
      },
    ];
    for (const { index, hasCursor, detail } of cases) {
      expect(detail).toContain(`SEARCH read_proxy_token USING INDEX ${index}`);
      expect(detail).not.toContain('USE TEMP B-TREE FOR ORDER BY');
      if (hasCursor) {
        // Row-value cursor must seek directly by `(created_at,token_id)<(?,?)` on the
        // composite index, not scan from the newest row and post-filter an OR expression.
        expect(detail).toContain('(created_at,token_id)<(?,?)');
      }
    }
  });
});

describe('Durable Object schema migrations', () => {
  it('records applied migrations only in __drizzle_migrations for TokenLedgerDO', async () => {
    const stub = ledgerStub('test-token-ledger-migration-source');
    const snapshot = await runInDurableObject(stub, (_instance, state) => {
      const applied = state.storage.sql
        .exec<{ count: number }>('SELECT count(*) AS count FROM __drizzle_migrations')
        .one();
      return {
        legacyCounter: state.storage.kv.get<unknown>('schema-migration-count'),
        appliedMigrations: applied.count,
      };
    });

    expect(snapshot.legacyCounter).toBeUndefined();
    expect(snapshot.appliedMigrations).toBe(tokenLedgerMigrations.journal.entries.length);
  });

  it('records applied migrations only in __drizzle_migrations for AuditDO', async () => {
    const stub = env.AUDIT_DO.get(env.AUDIT_DO.idFromName('test-audit-migration-source'));
    const snapshot = await runInDurableObject(stub, (_instance, state) => {
      const applied = state.storage.sql
        .exec<{ count: number }>('SELECT count(*) AS count FROM __drizzle_migrations')
        .one();
      return {
        legacyCounter: state.storage.kv.get<unknown>('schema-migration-count'),
        appliedMigrations: applied.count,
      };
    });

    expect(snapshot.legacyCounter).toBeUndefined();
    expect(snapshot.appliedMigrations).toBe(auditMigrations.journal.entries.length);
  });
});

describe('in-flight DB lease TTL', () => {
  it('strictly exceeds the worst-case DB hard budget plus deadline margin', () => {
    expect(IN_FLIGHT_LEASE_TTL_MS).toBe(45_000);
    expect(IN_FLIGHT_LEASE_TTL_MS).toBeGreaterThan(
      DB_MAX_HARD_BUDGET_MS + LEASE_HARD_DEADLINE_MARGIN_MS
    );
  });
});
