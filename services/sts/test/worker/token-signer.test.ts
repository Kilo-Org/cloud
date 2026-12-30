import { SELF, createExecutionContext, runInDurableObject } from 'cloudflare:test';
import {
  AUDIT_BATCH_MAX_EVENTS,
  JWKS_PATH,
  MlDsa87PublicJwkSchema,
  ServiceTokenClaimsSchema,
  type MintRequest,
} from '@kilocode/sts-contracts';
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tokenIssuedEvent } from '../../src/audit/events';
import { AuditLog } from '../../src/audit/log';
import { RELAY_DELAY_MS, RELAY_RETRY_MS, TOKEN_AUDIT_RETENTION_MS } from '../../src/constants';
import { getTokenSignerStub } from '../../src/dos/stubs';
import { TokenSignerDO, type TokenSignRequest } from '../../src/dos/TokenSignerDO';
import { handleRequest } from '../../src/http';
import { serveMint } from '../../src/tokens/mint';
import { loadPolicyDocuments } from '../../src/policy/load';
import type { KeyRing } from '../../src/tokens/key-ring';
import { stubOfflineNetwork } from './manager';
import { resetTokenSignerObject } from './reset';
import { config, env, workerBindingDigest } from './test-env';

type StoredEvent = { type: string; data: { attributes: Record<string, unknown> } };

const signer = () => getTokenSignerStub(env, config, 0);

beforeEach(async () => {
  stubOfflineNetwork();
  await resetTokenSignerObject(signer());
  const probeAudiences = Array.from({ length: 8 }, (_, index) => `aud-${index + 1}`);
  const probeScopes = probeAudiences.map(aud => `${aud}:read`);
  const scopeRegistry = Object.fromEntries(
    probeAudiences.map(aud => [aud, { scopes: [`${aud}:read`] }])
  );
  TokenSignerDO.scopeRegistryOverride = scopeRegistry;
  TokenSignerDO.policyIndexOverride = loadPolicyDocuments(
    {
      'probe.yaml': {
        workload: 'probe',
        environments: ['development', 'production'],
        identity: { kind: 'worker-binding' },
        secrets: [],
        scopes: probeScopes,
      },
    },
    { scopeRegistry }
  );
  TokenSignerDO.maxUnrelayedRows = 250_000;
});

afterEach(() => {
  TokenSignerDO.policyIndexOverride = null;
  TokenSignerDO.scopeRegistryOverride = null;
  TokenSignerDO.maxUnrelayedRows = 250_000;
  vi.restoreAllMocks();
});
function entries(count: number): MintRequest['tokens'] {
  return Array.from({ length: count }, (_, index) => ({
    audience: `aud-${index + 1}`,
    scope: `aud-${index + 1}:read`,
  }));
}

type PolicyTokenSignRequest = Extract<TokenSignRequest, { policyIdentityDigest: string }>;

function signRequest(overrides: Partial<PolicyTokenSignRequest> = {}): PolicyTokenSignRequest {
  return {
    environment: config.environment,
    workload: 'probe',
    policyIdentityDigest: workerBindingDigest,
    identity: 'worker-binding',
    attestationExp: null,
    request: { tokens: entries(1) },
    ...overrides,
  };
}

function auditEvents(): Promise<StoredEvent[]> {
  return runInDurableObject(signer(), (_instance, state) =>
    state.storage.sql
      .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
      .toArray()
      .map(row => JSON.parse(row.event) as StoredEvent)
  );
}

async function issuedEvents(): Promise<StoredEvent[]> {
  return (await auditEvents()).filter(event => event.type === 'ai.kilo.sts.token.issued');
}

async function keySet() {
  const jwks = await signer().getJwks();
  return createLocalJWKSet({ keys: jwks.keys.map(key => ({ ...key })) });
}

describe('token signer', () => {
  it('signs a batch of 8 under one key and appends one audit row listing every token', async () => {
    const result = await signer().mint(signRequest({ request: { tokens: entries(8) } }));
    if (result.status !== 'signed') throw new Error(`expected signed, got ${result.status}`);
    expect(result.tokens).toHaveLength(8);

    const jwks = await keySet();
    const kids = new Set<string>();
    for (const [index, issued] of result.tokens.entries()) {
      expect(issued).toMatchObject({ status: 'issued', audience: `aud-${index + 1}` });
      const header = decodeProtectedHeader(issued.token);
      expect(header).toMatchObject({ alg: 'ML-DSA-87', typ: 'at+jwt' });
      kids.add(String(header.kid));
      const { payload } = await jwtVerify(issued.token, jwks, {
        issuer: config.issuer,
        audience: `aud-${index + 1}`,
        typ: 'at+jwt',
        algorithms: ['ML-DSA-87', 'EdDSA'],
      });
      const claims = ServiceTokenClaimsSchema.parse(payload);
      expect(claims).toMatchObject({
        sub: 'service:probe',
        client_id: 'probe',
        req: 'probe',
        env: 'development',
        scope: `aud-${index + 1}:read`,
        jti: issued.jti,
        exp: issued.expiresAt,
      });
      expect(claims.exp - claims.iat).toBe(300);
    }
    expect(kids.size).toBe(1);

    const rows = await issuedEvents();
    expect(rows).toHaveLength(1);
    const attributes = rows[0].data.attributes;
    expect(attributes).toMatchObject({
      workload: 'probe',
      identity: 'worker-binding',
      kid: [...kids][0],
      lifetimeSeconds: 300,
      attestationCapped: false,
      tokenCount: 8,
      jtis: result.tokens.map(token => token.jti),
      audiences: entries(8).map(entry => entry.audience),
      scopes: entries(8).map(entry => entry.scope),
    });
    // The row lists references, never a token.
    expect(JSON.stringify(rows)).not.toContain(result.tokens[0].token);
  });

  it('caps exp at the attestation exp', async () => {
    const attestationExp = Math.floor(Date.now() / 1000) + 120;
    const result = await signer().mint(signRequest({ attestationExp }));
    if (result.status !== 'signed') throw new Error(`expected signed, got ${result.status}`);
    expect(result.tokens[0].expiresAt).toBe(attestationExp);
    const { payload } = await jwtVerify(result.tokens[0].token, await keySet(), {
      audience: 'aud-1',
    });
    expect(payload.exp).toBe(attestationExp);
    expect((await issuedEvents())[0].data.attributes).toMatchObject({ attestationCapped: true });
  });

  it('refuses when the attestation leaves under 60 seconds, and signs nothing', async () => {
    const attestationExp = Math.floor(Date.now() / 1000) + 30;
    expect(await signer().mint(signRequest({ attestationExp }))).toEqual({
      status: 'attestation_expiring',
    });
    expect(await issuedEvents()).toEqual([]);
  });

  it('returns no token when the audit append fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await signer().getJwks();
    vi.spyOn(AuditLog.prototype, 'append').mockRejectedValueOnce(new Error('append failed'));
    expect(await signer().mint(signRequest({ request: { tokens: entries(3) } }))).toEqual({
      status: 'unavailable',
    });
    expect(await issuedEvents()).toEqual([]);
  });

  it('schedules prune alarms for oldest-row expiry instead of polling on idle rows', async () => {
    const retention = { retentionMs: 10_000, pruneIntervalMs: 2_000 };
    await runInDurableObject(signer(), (_instance, state) => {
      const { sql } = state.storage;
      const log = new AuditLog(state.storage, env.AUDIT_QUEUE, retention);
      const insert = (createdAt: number): number =>
        sql
          .exec<{ seq: number }>(
            'INSERT INTO audit_event (event, created_at) VALUES (?, ?) RETURNING seq',
            '{}',
            createdAt
          )
          .one().seq;
      const relayThrough = (seq: number): void => {
        sql.exec(
          `INSERT INTO audit_watermark (id, relayed_seq) VALUES (1, ?)
           ON CONFLICT (id) DO UPDATE SET relayed_seq = excluded.relayed_seq`,
          seq
        );
      };
      const recordPrune = (prunedAt: number): void => {
        sql.exec(
          `INSERT INTO audit_prune (id, pruned_at) VALUES (1, ?)
           ON CONFLICT (id) DO UPDATE SET pruned_at = excluded.pruned_at`,
          prunedAt
        );
      };

      expect(log.nextAlarmAt(10_000, false)).toBeNull();

      const firstSeq = insert(5_000);
      expect(log.nextAlarmAt(10_000, false)).toBe(10_000 + RELAY_DELAY_MS);
      expect(log.nextAlarmAt(10_000, true)).toBe(10_000 + RELAY_RETRY_MS);
      relayThrough(firstSeq);

      const expiry = 5_000 + retention.retentionMs + 1;
      expect(log.nextAlarmAt(10_000, false)).toBe(expiry);
      recordPrune(5_000);
      expect(log.nextAlarmAt(10_000, false)).toBe(expiry);
      recordPrune(14_000);
      expect(log.nextAlarmAt(14_000, false)).toBe(16_000);
      recordPrune(0);
      expect(log.nextAlarmAt(20_000, false)).toBe(21_000);

      const secondSeq = insert(8_000);
      relayThrough(secondSeq);
      recordPrune(0);
      expect(log.nextAlarmAt(10_000, false)).toBe(expiry);
      log.pruneIfDue(expiry);
      expect(
        sql.exec<{ seq: number }>('SELECT seq FROM audit_event ORDER BY seq').toArray()
      ).toEqual([{ seq: secondSeq }]);
      expect(log.nextAlarmAt(expiry, false)).toBe(8_000 + retention.retentionMs + 1);
      log.pruneIfDue(8_000 + retention.retentionMs + 1);
      expect(log.nextAlarmAt(8_000 + retention.retentionMs + 1, false)).toBeNull();
    });
  });

  it('counts only committed rows after a prepareAppend transaction rolls back', async () => {
    const signed = await signer().mint(signRequest());
    if (signed.status !== 'signed') throw new Error(`expected signed, got ${signed.status}`);
    await runInDurableObject(signer(), async (_instance, state) => {
      const log = new AuditLog(state.storage, env.AUDIT_QUEUE);
      // Initial mint commits both key-ring creation and token-issued audit rows.
      const before = log.unrelayedCount();
      expect(before).toBe(2);
      const nowSeconds = Math.floor(Date.now() / 1000);
      const rolledBack = (jti: string) =>
        tokenIssuedEvent({
          environment: 'development',
          workload: 'probe',
          identity: 'worker-binding',
          kid: 'rolled-back-key',
          issuedAt: nowSeconds,
          expiresAt: nowSeconds + 300,
          attestationCapped: false,
          tokens: [{ jti, audience: 'aud-1', scope: 'aud-1:read' }],
        });
      const append = await log.prepareAppend('sts:development:tokens:0', [
        rolledBack('rolled-back-1'),
        rolledBack('rolled-back-2'),
      ]);
      expect(() =>
        state.storage.transactionSync(() => {
          append();
          throw new Error('rollback');
        })
      ).toThrow('rollback');
      // The rolled-back inserts must not leave a phantom latest sequence behind.
      expect(log.unrelayedCount()).toBe(before);
      expect(
        state.storage.sql.exec<{ count: number }>('SELECT count(*) AS count FROM audit_event').one()
          .count
      ).toBe(before);
    });
  });

  it('requires a matching policy identity digest and refuses omitted or mismatched digests', async () => {
    const withoutDigest = {
      environment: config.environment,
      workload: 'probe',
      identity: 'worker-binding',
      attestationExp: null,
      request: { tokens: entries(1) },
    };
    expect(await signer().mint(withoutDigest as unknown as TokenSignRequest)).toEqual({
      status: 'unavailable',
    });
    expect(await signer().mint(signRequest({ policyIdentityDigest: 'A'.repeat(43) }))).toEqual({
      status: 'unavailable',
    });
    expect(await auditEvents()).toEqual([]);
    expect(
      await signer().mint(signRequest({ policyIdentityDigest: workerBindingDigest }))
    ).toMatchObject({ status: 'signed' });
  });

  it('refuses a call for another environment', async () => {
    expect(await signer().mint(signRequest({ environment: 'production' }))).toEqual({
      status: 'unavailable',
    });
  });

  it('keeps its key across an object restart and records the key creation once', async () => {
    const before = await signer().getJwks();
    expect(before.keys).toHaveLength(1);
    await runInDurableObject(signer(), (_instance, state) => state.abort('restart')).catch(
      () => undefined
    );
    const after = await signer().getJwks();
    expect(after.keys.map(key => key.kid)).toEqual(before.keys.map(key => key.kid));
    const created = (await auditEvents()).filter(
      event => event.type === 'ai.kilo.sts.token_key.rotated'
    );
    expect(created).toHaveLength(1);
    expect(created[0].data.attributes).toMatchObject({
      change: 'created',
      kid: before.keys[0].kid,
    });
  });

  it('loads a ring stored with a retired private key, drops that key at load and signs with the current key', async () => {
    const [{ kid: currentKid }] = (await signer().getJwks()).keys;
    const retiredKid = 'r'.repeat(43);
    const after = await runInDurableObject(signer(), async (_instance, state) => {
      const stored = await state.storage.get<KeyRing>('token-key-ring');
      if (stored === undefined) throw new Error('expected a stored ring');
      const now = Date.now();
      // As an earlier build stored it: the retired key kept its PKCS#8.
      await state.storage.put('token-key-ring', {
        keys: [
          ...stored.keys,
          {
            kid: retiredKid,
            pkcs8: 'legacy-private-key',
            x: 'x'.repeat(43),
            state: 'retired',
            createdAt: now - 60_000,
            activatesAt: now - 60_000,
            retiredAt: now - 1_000,
            maxExp: Math.floor(now / 1000) + 300,
          },
        ],
      });
      const restarted = new TokenSignerDO(state, env);
      const jwks = await restarted.getJwks();
      const loaded = (await state.storage.get<KeyRing>('token-key-ring'))?.keys;
      const minted = await restarted.mint(signRequest());
      return { jwks, loaded, minted };
    });
    expect(after.jwks.keys.map(key => key.kid)).toEqual([currentKid, retiredKid]);
    expect(
      after.loaded?.map(key => [key.kid, 'alg' in key ? key.priv === null : key.pkcs8 === null])
    ).toEqual([
      [currentKid, false],
      [retiredKid, true],
    ]);
    if (after.minted.status !== 'signed') throw new Error(`got ${after.minted.status}`);
    expect(decodeProtectedHeader(after.minted.tokens[0].token).kid).toBe(currentKid);
  });

  it('drops a revoked current key from the key set, promotes a fresh one and audits the removal', async () => {
    const [revoked] = (await signer().getJwks()).keys;
    // A deploy that lists the kid restarts the object with the new var; this instance has it.
    const after = await runInDurableObject(signer(), async (_instance, state) => {
      const restarted = new TokenSignerDO(state, {
        ...env,
        TOKEN_SIGNING_KIDS_REVOKED: revoked.kid,
      });
      const jwks = await restarted.getJwks();
      const minted = await restarted.mint(signRequest());
      return { jwks, minted };
    });
    expect(after.jwks.keys.map(key => key.kid)).not.toContain(revoked.kid);
    expect(after.jwks.keys).toHaveLength(1);
    if (after.minted.status !== 'signed') throw new Error(`got ${after.minted.status}`);
    const kid = decodeProtectedHeader(after.minted.tokens[0].token).kid;
    expect(kid).toBe(after.jwks.keys[0].kid);
    expect(kid).not.toBe(revoked.kid);

    const removal = (await auditEvents()).filter(
      event => event.type === 'ai.kilo.sts.token_key.revoked'
    );
    expect(removal).toHaveLength(1);
    expect(removal[0].data.attributes).toMatchObject({
      kid: revoked.kid,
      state: 'current',
      cause: 'listed',
      replacementKid: kid,
    });
  });

  it('drains cold rows one page at a time without skipping a malformed next page', async () => {
    expect((await signer().mint(signRequest())).status).toBe('signed');
    await runInDurableObject(signer(), (_instance, state) => {
      const sql = state.storage.sql;
      const { event, seq } = sql
        .exec<{ event: string; seq: number }>(
          'SELECT event, seq FROM audit_event ORDER BY seq DESC LIMIT 1'
        )
        .one();
      for (let i = seq; i < AUDIT_BATCH_MAX_EVENTS; i++) {
        sql.exec('INSERT INTO audit_event (event, created_at) VALUES (?, ?)', event, Date.now());
      }
      sql.exec('INSERT INTO audit_event (event, created_at) VALUES (?, ?)', '{}', Date.now());
    });
    await runInDurableObject(signer(), (_instance, state) => state.abort('restart')).catch(
      () => undefined
    );

    await runInDurableObject(signer(), async (instance, state) => {
      const watermark = () =>
        state.storage.sql
          .exec<{ seq: number }>('SELECT relayed_seq AS seq FROM audit_watermark WHERE id = 1')
          .one().seq;
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      await instance.alarm();
      expect(watermark()).toBe(AUDIT_BATCH_MAX_EVENTS);
      expect(await state.storage.getAlarm()).toBe(now + 1_000);
      expect((await instance.mint(signRequest())).status).toBe('signed');

      clock.mockReturnValue(now + 1_000);
      await instance.alarm();
      expect(watermark()).toBe(AUDIT_BATCH_MAX_EVENTS);
      expect(await state.storage.getAlarm()).toBe(now + 1_000 + RELAY_RETRY_MS);
      expect(new AuditLog(state.storage, env.AUDIT_QUEUE).unrelayedCount()).toBe(2);

      state.storage.sql.exec(
        'UPDATE audit_event SET event = (SELECT event FROM audit_event WHERE seq = 2) WHERE seq = ?',
        AUDIT_BATCH_MAX_EVENTS + 1
      );
      clock.mockReturnValue(now + 1_000 + RELAY_RETRY_MS);
      await instance.alarm();
      expect(watermark()).toBe(AUDIT_BATCH_MAX_EVENTS + 2);
    });
  });

  it('prunes relayed rows past the token retention window and keeps unrelayed ones', async () => {
    await signer().mint(signRequest());
    await signer().mint(signRequest());
    const old = Date.now() - TOKEN_AUDIT_RETENTION_MS - 60_000;
    const kept = await runInDurableObject(signer(), (_instance, state) => {
      const seqs = state.storage.sql
        .exec<{ seq: number }>('SELECT seq FROM audit_event ORDER BY seq')
        .toArray()
        .map(row => row.seq);
      // Every row is old; all but the last were relayed.
      state.storage.sql.exec('UPDATE audit_event SET created_at = ?', old);
      state.storage.sql.exec(
        'INSERT OR REPLACE INTO audit_watermark (id, relayed_seq) VALUES (1, ?)',
        seqs[seqs.length - 2]
      );
      state.storage.sql.exec('DELETE FROM audit_prune');
      return seqs[seqs.length - 1];
    });
    // The relay fails, so the alarm only prunes.
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(AuditLog.prototype, 'relay').mockRejectedValueOnce(new Error('queue down'));
    await runInDurableObject(signer(), instance => instance.alarm());
    const left = await runInDurableObject(signer(), (_instance, state) =>
      state.storage.sql
        .exec<{ seq: number }>('SELECT seq FROM audit_event ORDER BY seq')
        .toArray()
        .map(row => row.seq)
    );
    expect(left).toEqual([kept]);
  });

  it('keeps a latest exp a mint records while a rotation is writing its audit rows', async () => {
    const [{ kid }] = (await signer().getJwks()).keys;
    const after = await runInDurableObject(signer(), async (instance, state) => {
      const mintInAudit = Promise.withResolvers<void>();
      const finishMint = Promise.withResolvers<void>();
      const rotationInAudit = Promise.withResolvers<void>();
      const finishRotation = Promise.withResolvers<void>();
      const append = AuditLog.prototype.append;
      const prepareAppend = AuditLog.prototype.prepareAppend;
      vi.spyOn(AuditLog.prototype, 'append').mockImplementationOnce(async function (
        this: AuditLog,
        ...args
      ) {
        mintInAudit.resolve();
        await finishMint.promise;
        return await append.apply(this, args);
      });
      vi.spyOn(AuditLog.prototype, 'prepareAppend').mockImplementationOnce(async function (
        this: AuditLog,
        ...args
      ) {
        rotationInAudit.resolve();
        await finishRotation.promise;
        return await prepareAppend.apply(this, args);
      });
      const mint = instance.mint(signRequest());
      await mintInAudit.promise;
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 24 * 24 * 60 * 60 * 1_000);
      const rotation = instance.getJwks();
      await rotationInAudit.promise;
      finishMint.resolve();
      const minted = await mint;
      finishRotation.resolve();
      await rotation;
      return { minted, keys: state.storage.kv.get<KeyRing>('token-key-ring')?.keys };
    });
    if (after.minted?.status !== 'signed') throw new Error('expected the racing mint to sign');
    const [token] = after.minted.tokens;
    expect(decodeProtectedHeader(token.token).kid).toBe(kid);
    expect(after.keys?.map(key => key.state)).toEqual(['current', 'next']);
    expect(after.keys?.find(key => key.kid === kid)?.maxExp).toBe(
      Math.ceil(token.expiresAt / 60) * 60
    );
  });

  it('rolls back rotation audit rows if the ring transition cannot commit', async () => {
    await signer().getJwks();
    const prepareAppend = AuditLog.prototype.prepareAppend;
    vi.spyOn(AuditLog.prototype, 'prepareAppend').mockImplementationOnce(async function (
      this: AuditLog,
      ...args
    ) {
      const append = await prepareAppend.apply(this, args);
      return () => {
        append();
        throw new Error('rotation interrupted after audit insert');
      };
    });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 24 * 24 * 60 * 60 * 1_000);
    await runInDurableObject(signer(), async (instance, state) => {
      await expect(instance.getJwks()).rejects.toThrow('rotation interrupted');
      expect(state.storage.kv.get<KeyRing>('token-key-ring')?.keys).toHaveLength(1);
    });
    expect((await auditEvents()).map(event => event.data.attributes.change)).toEqual(['created']);

    expect((await signer().getJwks()).keys).toHaveLength(2);
    expect((await auditEvents()).map(event => event.data.attributes.change)).toEqual([
      'created',
      'published',
    ]);
  });

  it('keeps the relay failure backoff when the alarm also rotates the ring', async () => {
    await signer().getJwks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const now = Date.now() + 24 * 24 * 60 * 60 * 1_000;
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const alarm = await runInDurableObject(signer(), async (instance, state) => {
      await state.storage.deleteAlarm();
      vi.spyOn(AuditLog.prototype, 'relay').mockImplementationOnce(async () => {
        // A read can arrive while the alarm is relaying the rotation event.
        await instance.getJwks();
        throw new Error('queue down');
      });
      await instance.alarm();
      expect(state.storage.kv.get<KeyRing>('token-key-ring')?.keys).toHaveLength(2);
      return await state.storage.getAlarm();
    });
    expect(alarm).toBe(now + RELAY_RETRY_MS);
  });

  it('refuses scopes not granted to the workload policy and enforces unrelayed backlog cap', async () => {
    const denied = await signer().mint(
      signRequest({ request: { tokens: [{ audience: 'aud-1', scope: 'aud-1:write' }] } })
    );
    expect(denied).toEqual({ status: 'unavailable' });
    expect(await issuedEvents()).toHaveLength(0);

    TokenSignerDO.maxUnrelayedRows = 1;
    const ok = await signer().mint(signRequest());
    expect(ok.status).toBe('signed');
    const capped = await signer().mint(signRequest());
    expect(capped).toEqual({ status: 'unavailable' });
  });

  it('keeps the 60 s relay retry backoff when mints are refused at the ceiling', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    TokenSignerDO.maxUnrelayedRows = 1;
    expect((await signer().mint(signRequest())).status).toBe('signed');
    const backoffAlarm = await runInDurableObject(signer(), async (instance, state) => {
      const relaySpy = vi
        .spyOn(AuditLog.prototype, 'relay')
        .mockRejectedValueOnce(new Error('queue down'));
      const pending: Promise<unknown>[] = [];
      const origWaitUntil = state.waitUntil.bind(state);
      const waitUntilSpy = vi.spyOn(state, 'waitUntil').mockImplementation(promise => {
        pending.push(promise);
        origWaitUntil(promise);
      });
      try {
        await instance.alarm();
        const alarm = await state.storage.getAlarm();
        expect(alarm).not.toBeNull();
        expect(alarm! - Date.now()).toBeGreaterThanOrEqual(50_000);

        expect(await instance.mint(signRequest())).toEqual({ status: 'unavailable' });
        expect(pending.length).toBeGreaterThan(0);
        await Promise.all(pending);
        expect(await state.storage.getAlarm()).toBe(alarm);
        return alarm!;
      } finally {
        relaySpy.mockRestore();
        waitUntilSpy.mockRestore();
      }
    });
    // Backoff must also survive a DO restart (eviction/deploy) before another ceiling refusal.
    await runInDurableObject(signer(), (_instance, state) => state.abort('test restart')).catch(
      () => undefined
    );
    await runInDurableObject(signer(), async (instance, state) => {
      const pending: Promise<unknown>[] = [];
      const origWaitUntil = state.waitUntil.bind(state);
      const waitUntilSpy = vi.spyOn(state, 'waitUntil').mockImplementation(promise => {
        pending.push(promise);
        origWaitUntil(promise);
      });
      try {
        expect(await instance.mint(signRequest())).toEqual({ status: 'unavailable' });
        expect(pending.length).toBeGreaterThan(0);
        await Promise.all(pending);
        expect(await state.storage.getAlarm()).toBe(backoffAlarm);
      } finally {
        waitUntilSpy.mockRestore();
      }
    });
  });
});

describe('service-token key set route', () => {
  it('serves the public keys with no-store and no private material', async () => {
    const response = await SELF.fetch(`${config.issuer}${JWKS_PATH}`);
    expect(response.status).toBe(200);
    // No HTTP cache may hold the set or serve it stale; only the verifier's own 5-minute copy counts.
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-type')).toBe('application/json');
    const body = await response.json<{ keys: Array<Record<string, unknown>> }>();
    expect(body.keys.length).toBeGreaterThan(0);
    for (const key of body.keys) {
      expect(MlDsa87PublicJwkSchema.parse(key)).toMatchObject({ alg: 'ML-DSA-87', use: 'sig' });
      expect(Object.keys(key).sort()).toEqual(['alg', 'kid', 'kty', 'pub', 'use']);
    }
  });

  it('leaves the manager login key set as it was', async () => {
    const response = await SELF.fetch(`${config.issuer}/manager-auth/.well-known/jwks.json`);
    expect(response.headers.get('cache-control')).toBe('public, max-age=300');
    const body = await response.json<{ keys: Array<{ alg: string }> }>();
    expect(body.keys.map(key => key.alg)).toEqual(['ES256']);
  });

  it('rebuilds its isolate copy when the revoked-kid list changes', async () => {
    const ctx = createExecutionContext();
    const fetchKids = async (revoked: string) => {
      const response = await handleRequest(
        new Request(`${config.issuer}${JWKS_PATH}`),
        { ...env, TOKEN_SIGNING_KIDS_REVOKED: revoked },
        ctx
      );
      return (await response.json<{ keys: Array<{ kid: string }> }>()).keys.map(key => key.kid);
    };
    await fetchKids('A'.repeat(43));
    // Shard 0 gets a fresh key (as after an emergency removal); a deploy changes the list.
    await resetTokenSignerObject(signer());
    const [{ kid: fresh }] = (await signer().getJwks()).keys;
    expect(await fetchKids('B'.repeat(43))).toContain(fresh);
  });

  it('mints cnf.jkt sender-constrained STS service tokens through serveMint when dpopJkt is supplied', async () => {
    const jkt = 'A'.repeat(43);
    const authority = {
      policies: TokenSignerDO.policyIndexOverride!,
      scopes: TokenSignerDO.scopeRegistryOverride!,
    };
    const result = await serveMint(env, config, {
      caller: {
        channel: 'worker-binding',
        workload: 'probe',
        identity: 'worker-binding',
        attestationExp: null,
        claims: {},
      },
      request: { tokens: entries(1), dpopJkt: jkt },
      waitUntil: () => {},
      authority,
    });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    const first = result.tokens[0];
    expect(first.status).toBe('issued');
    if (first.status !== 'issued') return;
    const [, payloadB64] = first.token.split('.');
    const payload = JSON.parse(atob(payloadB64.replace(/-/g, '+').replace(/_/g, '/'))) as {
      cnf?: { jkt?: string };
    };
    expect(payload.cnf).toEqual({ jkt });
  });
});
