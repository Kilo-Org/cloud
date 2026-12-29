import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import {
  createDoRpcAuthToken,
  invalidateDoRpcAuthCaches,
  signDoRpcCall,
  verifyDoRpcAuth,
} from '../../src/do-rpc-auth';
import type { Env } from '../../src/env';
import { sha256Hex } from '../../src/token-ledger';
import { readDoRpcHmacSecrets } from '../../src/upstream';

// Mirrors the keys of the rpc-auth test project.
const TEST_KEY = 'irp-do-rpc-test-hmac-key-0123456789';
const PREVIOUS_KEY = 'irp-do-rpc-prev-hmac-key-0123456789';
const WRONG_KEY = 'irp-do-rpc-wrong-hmac-key-9876543210';
const ROTATED_KEY = 'irp-do-rpc-rotated-hmac-key-0123456789';

const keylessEnv: Env = {
  ...env,
  STS: undefined,
  IRP_DO_RPC_HMAC_KEY: undefined,
  IRP_DO_RPC_HMAC_KEY_PREVIOUS: undefined,
};
const keyedEnv: Env = { ...keylessEnv, IRP_DO_RPC_HMAC_KEY: TEST_KEY };

function ledgerStub(name: string) {
  return env.TOKEN_LEDGER_DO.get(env.TOKEN_LEDGER_DO.idFromName(name));
}

function auditStub(name: string) {
  return env.AUDIT_DO.get(env.AUDIT_DO.idFromName(name));
}

function ledgerToken(
  stub: ReturnType<typeof ledgerStub>,
  method: string,
  secret: string = TEST_KEY
) {
  return createDoRpcAuthToken(secret, 'TokenLedgerDO', method, stub.id.toString());
}

async function ledgerCounts(stub: ReturnType<typeof ledgerStub>) {
  return await runInDurableObject(stub, (_inst, state) => ({
    tokens: state.storage.sql.exec('SELECT token_id FROM read_proxy_token').toArray().length,
    auditRows: state.storage.sql.exec('SELECT seq FROM audit_event').toArray().length,
  }));
}

const MINT = {
  subject: 'user-rpc-auth',
  service: 'db' as const,
  name: 'RPC auth',
  ttlDays: 7 as const,
  permissionGeneration: 1,
};

describe('DO RPC HMAC caller authentication', () => {
  it('requires a valid HMAC token on TokenLedgerDO', async () => {
    const stub = ledgerStub('rpc-auth-valid');
    const minted = await stub.mint({ ...MINT, nowMs: Date.now() }, await ledgerToken(stub, 'mint'));
    expect(minted.status).toBe('minted');

    expect(await stub.list({ subject: MINT.subject, service: 'db' })).toEqual({
      status: 'forbidden',
      reason: 'do_rpc_auth_refused',
    });
    const signed = await stub.list(
      { subject: MINT.subject, service: 'db' },
      await ledgerToken(stub, 'list')
    );
    expect(signed.status).toBe('listed');
  });

  it('refuses a forged HMAC token on mint with zero token rows and zero audit rows', async () => {
    const stub = ledgerStub('rpc-auth-forged-mint');
    const forged = await createDoRpcAuthToken(
      WRONG_KEY,
      'TokenLedgerDO',
      'mint',
      stub.id.toString()
    );
    const result = await stub.mint({ ...MINT, nowMs: Date.now() }, forged);
    expect(result).toEqual({ status: 'forbidden', reason: 'do_rpc_auth_refused' });
    expect(await ledgerCounts(stub)).toEqual({ tokens: 0, auditRows: 0 });
  });

  it('refuses cross-method and cross-object replay on mint', async () => {
    const stub = ledgerStub('rpc-auth-replay');
    const crossMethod = await ledgerToken(stub, 'list');
    expect(await stub.mint({ ...MINT, nowMs: Date.now() }, crossMethod)).toEqual({
      status: 'forbidden',
      reason: 'do_rpc_auth_refused',
    });

    const other = ledgerStub('rpc-auth-replay-other-object');
    const crossObject = await ledgerToken(other, 'mint');
    expect(await stub.mint({ ...MINT, nowMs: Date.now() }, crossObject)).toEqual({
      status: 'forbidden',
      reason: 'do_rpc_auth_refused',
    });
    expect(await ledgerCounts(stub)).toEqual({ tokens: 0, auditRows: 0 });
  });

  it('refuses a forged authenticateAdmitAndConfirm with no lease, then accepts a valid token', async () => {
    const stub = ledgerStub('rpc-auth-admit');
    const now = Date.now();
    const minted = await stub.mint({ ...MINT, nowMs: now }, await ledgerToken(stub, 'mint'));
    if (minted.status !== 'minted') throw new Error('expected minted');
    const input = {
      tokenHash: await sha256Hex(minted.token),
      service: 'db' as const,
      expectedTokenId: minted.summary.tokenId,
      expectedSubject: MINT.subject,
      expectedPermissionGeneration: 1,
      verifiedPermissionGeneration: 1,
      nowMs: now + 1000,
    };
    const forged = await createDoRpcAuthToken(
      WRONG_KEY,
      'TokenLedgerDO',
      'authenticateAdmitAndConfirm',
      stub.id.toString()
    );
    expect(await stub.authenticateAdmitAndConfirm(input, forged)).toEqual({
      status: 'unauthorized',
    });
    const leaseAfterRefusal = await runInDurableObject(stub, (_inst, state) =>
      state.storage.kv.get<Record<string, number>>(`inflight:${MINT.subject}`)
    );
    expect(leaseAfterRefusal).toBeUndefined();

    const admitted = await stub.authenticateAdmitAndConfirm(
      input,
      await ledgerToken(stub, 'authenticateAdmitAndConfirm')
    );
    expect(admitted.status).toBe('acquired');
    const leaseAfterAccept = await runInDurableObject(stub, (_inst, state) =>
      state.storage.kv.get<Record<string, number>>(`inflight:${MINT.subject}`)
    );
    expect(Object.keys(leaseAfterAccept ?? {})).toHaveLength(1);
  });

  it('accepts a valid HMAC token on AuditDO and refuses a forged one without appending', async () => {
    const stub = auditStub('rpc-auth-audit');
    const event = {
      specversion: '1.0' as const,
      id: crypto.randomUUID(),
      source: 'kilo:internal-read-proxy:development',
      type: 'ai.kilo.internal_read_proxy.query.denied' as const,
      time: new Date().toISOString(),
      datacontenttype: 'application/json' as const,
      data: {
        classUid: 6003,
        activityId: 1,
        outcome: 'denied' as const,
        actor: { kind: 'user' as const, id: 'admin-1' },
        attributes: {
          service: 'db',
          tokenId: crypto.randomUUID(),
          operation: 'query',
          reason: 'rpc_auth_test',
        },
      },
    };
    const forged = await createDoRpcAuthToken(WRONG_KEY, 'AuditDO', 'record', stub.id.toString());
    // A result union, not a throw across the RPC boundary (workerd reports RPC throws as
    // unhandled exceptions even when the client catches them).
    expect(await stub.record(0, event, forged)).toEqual({
      ok: false,
      reason: 'do_rpc_auth_refused',
    });
    const rowsAfterRefusal = await runInDurableObject(stub, (_inst, state) =>
      state.storage.sql.exec('SELECT seq FROM audit_event').toArray()
    );
    expect(rowsAfterRefusal).toHaveLength(0);

    const valid = await createDoRpcAuthToken(TEST_KEY, 'AuditDO', 'record', stub.id.toString());
    expect(await stub.record(0, event, valid)).toEqual({ ok: true });
    const rowsAfterAccept = await runInDurableObject(stub, (_inst, state) =>
      state.storage.sql.exec('SELECT seq FROM audit_event').toArray()
    );
    expect(rowsAfterAccept).toHaveLength(1);
  });

  it('accepts a previous-key token during rotation and refuses an expired-bucket token', async () => {
    const stub = ledgerStub('rpc-auth-rotation');
    const previous = await createDoRpcAuthToken(
      PREVIOUS_KEY,
      'TokenLedgerDO',
      'mint',
      stub.id.toString()
    );
    expect((await stub.mint({ ...MINT, nowMs: Date.now() }, previous)).status).toBe('minted');

    const expiredStub = ledgerStub('rpc-auth-expired');
    const base = Math.floor(Date.now() / 30_000) * 30_000;
    const expired = await createDoRpcAuthToken(
      TEST_KEY,
      'TokenLedgerDO',
      'mint',
      expiredStub.id.toString(),
      base - 120_000
    );
    expect(await expiredStub.mint({ ...MINT, nowMs: Date.now() }, expired)).toEqual({
      status: 'forbidden',
      reason: 'do_rpc_auth_refused',
    });
    expect(await ledgerCounts(expiredStub)).toEqual({ tokens: 0, auditRows: 0 });
  });

  it('refuses delivery on the lease-release fence for forged auth and for a revoked token', async () => {
    const stub = ledgerStub('rpc-auth-fence');
    const now = Date.now();
    const minted = await stub.mint({ ...MINT, nowMs: now }, await ledgerToken(stub, 'mint'));
    if (minted.status !== 'minted') throw new Error('expected minted');
    const release = {
      subject: MINT.subject,
      leaseId: 'lease-fence',
      service: 'db' as const,
      tokenId: minted.summary.tokenId,
      permissionGeneration: 1,
      nowMs: now + 1_000,
    };
    const forged = await createDoRpcAuthToken(
      WRONG_KEY,
      'TokenLedgerDO',
      'releaseConcurrencyLease',
      stub.id.toString()
    );
    // Regression: auth-refused release must carry `live: false`, never fail open to deliver.
    expect(await stub.releaseConcurrencyLease(release, forged)).toEqual({
      outcomeRecorded: false,
      live: false,
    });

    await stub.revoke(
      {
        subject: MINT.subject,
        tokenId: minted.summary.tokenId,
        service: 'db',
        nowMs: now + 2_000,
      },
      await ledgerToken(stub, 'revoke')
    );
    expect(
      await stub.releaseConcurrencyLease(
        { ...release, nowMs: now + 3_000 },
        await ledgerToken(stub, 'releaseConcurrencyLease')
      )
    ).toEqual({ outcomeRecorded: false, live: false });
  });

  it('returns a distinct authFailure for feed revocation and sweep on forged auth', async () => {
    const stub = ledgerStub('rpc-auth-feed');
    const forgedRevoke = await createDoRpcAuthToken(
      WRONG_KEY,
      'TokenLedgerDO',
      'revokeTokenFromFeed',
      stub.id.toString()
    );
    expect(
      await stub.revokeTokenFromFeed(
        { tokenId: crypto.randomUUID(), service: 'db', reason: 'revoked_session' },
        forgedRevoke
      )
    ).toEqual({ revoked: false, authFailure: 'refused' });
    const forgedSweep = await createDoRpcAuthToken(
      WRONG_KEY,
      'TokenLedgerDO',
      'applyFeedSweepBatch',
      stub.id.toString()
    );
    expect(await stub.applyFeedSweepBatch({ service: 'db', checks: [] }, forgedSweep)).toEqual({
      revoked: 0,
      authFailure: 'refused',
    });
  });
});

describe('verifyDoRpcAuth / signDoRpcCall units', () => {
  const input = {
    className: 'TokenLedgerDO' as const,
    method: 'mint',
    objectIdentity: 'object-unit-1',
  };

  it('accepts ±1 bucket and refuses ±2 buckets', async () => {
    const base = Math.floor(Date.now() / 30_000) * 30_000;
    const token = await createDoRpcAuthToken(
      TEST_KEY,
      'TokenLedgerDO',
      'mint',
      'object-unit-1',
      base
    );
    for (const nowMs of [base - 30_000, base, base + 30_000]) {
      expect(await verifyDoRpcAuth(keyedEnv, { ...input, auth: token, nowMs })).toEqual({
        mode: 'verified',
      });
    }
    for (const nowMs of [base - 60_000, base + 60_000]) {
      expect(await verifyDoRpcAuth(keyedEnv, { ...input, auth: token, nowMs })).toEqual({
        mode: 'refused',
      });
    }
  });

  it('refuses malformed tokens and never accepts a presented token without a key', async () => {
    expect(await verifyDoRpcAuth(keyedEnv, { ...input, auth: 'not-a-token' })).toEqual({
      mode: 'refused',
    });
    expect(await verifyDoRpcAuth(keyedEnv, { ...input, auth: 'A'.repeat(43) })).toEqual({
      mode: 'refused',
    });
    expect(await verifyDoRpcAuth(keylessEnv, { ...input, auth: 'A'.repeat(43) })).toEqual({
      mode: 'unavailable',
    });
    expect(await verifyDoRpcAuth(keylessEnv, { ...input })).toEqual({
      mode: 'legacy',
      reason: 'secret_missing',
    });
  });

  it('refuses an absent token once keyed', async () => {
    expect(await verifyDoRpcAuth(keyedEnv, input)).toEqual({ mode: 'refused' });
  });

  it.each(['production', 'staging', ''])(
    'reports unavailable when there is no key in %j',
    async ENVIRONMENT => {
      expect(await verifyDoRpcAuth({ ...keylessEnv, ENVIRONMENT }, input)).toEqual({
        mode: 'unavailable',
      });
    }
  );

  it('fails closed as unavailable on a present-but-malformed key (incl. the old 16-char floor)', async () => {
    for (const bad of ['short', '0123456789abcdef', ' '.repeat(40)]) {
      const badEnv: Env = { ...keylessEnv, IRP_DO_RPC_HMAC_KEY: bad };
      expect(await verifyDoRpcAuth(badEnv, { ...input })).toEqual({ mode: 'unavailable' });
      expect(await verifyDoRpcAuth(badEnv, { ...input, auth: 'A'.repeat(43) })).toEqual({
        mode: 'unavailable',
      });
      expect((await readDoRpcHmacSecrets(badEnv)).invalid).toEqual(['IRP_DO_RPC_HMAC_KEY']);
    }
  });

  it('round-trips signDoRpcCall, including previous-only provisioning', async () => {
    const signed = await signDoRpcCall(keyedEnv, 'TokenLedgerDO', 'mint', 'object-unit-1');
    if (signed === undefined) throw new Error('expected signed token');
    expect(await verifyDoRpcAuth(keyedEnv, { ...input, auth: signed })).toEqual({
      mode: 'verified',
    });
    const previousOnly: Env = { ...keylessEnv, IRP_DO_RPC_HMAC_KEY_PREVIOUS: PREVIOUS_KEY };
    const signedPrevious = await signDoRpcCall(
      previousOnly,
      'TokenLedgerDO',
      'mint',
      'object-unit-1'
    );
    if (signedPrevious === undefined) throw new Error('expected previous-signed token');
    expect(await verifyDoRpcAuth(previousOnly, { ...input, auth: signedPrevious })).toEqual({
      mode: 'verified',
    });
    expect(
      await signDoRpcCall(keylessEnv, 'TokenLedgerDO', 'mint', 'object-unit-1')
    ).toBeUndefined();
  });

  it('keeps a direct current key usable when the bundle read for previous fails', async () => {
    const bundleDown: Env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      ...keylessEnv,
      IRP_DO_RPC_HMAC_KEY: TEST_KEY,
      STS: {
        mintTokens: vi.fn(async () => {
          throw new Error('no mint expected');
        }),
        getBundle: vi.fn(async () => {
          throw new Error('bundle down');
        }),
      },
    };
    expect(await readDoRpcHmacSecrets(bundleDown)).toEqual({ current: TEST_KEY });
    expect(bundleDown.STS?.getBundle).not.toHaveBeenCalled();
    const token = await createDoRpcAuthToken(TEST_KEY, 'TokenLedgerDO', 'mint', 'object-unit-1');
    expect(await verifyDoRpcAuth(bundleDown, { ...input, auth: token })).toEqual({
      mode: 'verified',
    });
    expect(bundleDown.STS?.getBundle).not.toHaveBeenCalled();
  });

  it('bounds a slow bundle read and answers unavailable instead of stalling', async () => {
    // Deliberately exercises the real 500ms platform-clock race in readSecretsBounded against
    // a bundle that never answers; fake timers cannot drive workerd's isolate clock here.
    const slow: Env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      ...keylessEnv,
      STS: {
        mintTokens: vi.fn(async () => {
          throw new Error('no mint expected');
        }),
        getBundle: vi.fn(async () => await Promise.withResolvers<never>().promise),
      },
    };
    const started = Date.now();
    expect(await verifyDoRpcAuth(slow, { ...input, auth: 'A'.repeat(43) })).toEqual({
      mode: 'unavailable',
    });
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it('performs zero WebCrypto work on warm-path sign and verify within one bucket', async () => {
    invalidateDoRpcAuthCaches();
    const base = Math.floor(Date.now() / 30_000) * 30_000 + 1_000;
    const objectIdentity = 'object-warm-path';
    const token = await createDoRpcAuthToken(
      TEST_KEY,
      'TokenLedgerDO',
      'mint',
      objectIdentity,
      base
    );
    const warmInput = {
      className: 'TokenLedgerDO' as const,
      method: 'mint',
      objectIdentity,
      auth: token,
      nowMs: base,
    };
    expect(await verifyDoRpcAuth(keyedEnv, warmInput)).toEqual({ mode: 'verified' });
    expect(await signDoRpcCall(keyedEnv, 'TokenLedgerDO', 'mint', objectIdentity, base)).toBe(
      token
    );

    const digest = vi.spyOn(crypto.subtle, 'digest');
    const importKey = vi.spyOn(crypto.subtle, 'importKey');
    const sign = vi.spyOn(crypto.subtle, 'sign');
    try {
      for (let i = 0; i < 10; i += 1) {
        const signed = await signDoRpcCall(keyedEnv, 'TokenLedgerDO', 'mint', objectIdentity, base);
        expect(signed).toBe(token);
        expect(await verifyDoRpcAuth(keyedEnv, { ...warmInput, auth: signed })).toEqual({
          mode: 'verified',
        });
      }
      expect(digest).not.toHaveBeenCalled();
      expect(importKey).not.toHaveBeenCalled();
      expect(sign).not.toHaveBeenCalled();
    } finally {
      digest.mockRestore();
      importKey.mockRestore();
      sign.mockRestore();
    }
  });

  it('evicts retired keys and cached bucket signatures on rotation, clear, and invalidation', async () => {
    invalidateDoRpcAuthCaches();
    const base = Math.floor(Date.now() / 30_000) * 30_000 + 1_000;
    const objectIdentity = 'object-rotation-eviction';
    const rotatedEnv: Env = { ...keylessEnv, IRP_DO_RPC_HMAC_KEY: ROTATED_KEY };
    const signFor = (target: Env) =>
      signDoRpcCall(target, 'TokenLedgerDO', 'mint', objectIdentity, base);

    const token = await signFor(keyedEnv);
    if (token === undefined) throw new Error('expected signed token');
    expect(
      await verifyDoRpcAuth(keyedEnv, {
        className: 'TokenLedgerDO',
        method: 'mint',
        objectIdentity,
        auth: token,
        nowMs: base,
      })
    ).toEqual({ mode: 'verified' });

    const importKey = vi.spyOn(crypto.subtle, 'importKey');
    const sign = vi.spyOn(crypto.subtle, 'sign');
    try {
      // Rotating to a new active key evicts the retired key and its cached signature.
      const rotatedToken = await signFor(rotatedEnv);
      expect(rotatedToken).toBeDefined();
      expect(rotatedToken).not.toBe(token);
      expect(importKey.mock.calls.length).toBeGreaterThan(0);
      expect(sign.mock.calls.length).toBeGreaterThan(0);

      // Rotating back to the original key must re-import and re-sign, not reuse the retired key.
      importKey.mockClear();
      sign.mockClear();
      expect(await signFor(keyedEnv)).toBe(token);
      expect(importKey.mock.calls.length).toBeGreaterThan(0);
      expect(sign.mock.calls.length).toBeGreaterThan(0);

      // Explicit invalidation drops cached signatures too.
      invalidateDoRpcAuthCaches();
      importKey.mockClear();
      sign.mockClear();
      expect(await signFor(keyedEnv)).toBe(token);
      expect(importKey.mock.calls.length).toBeGreaterThan(0);
      expect(sign.mock.calls.length).toBeGreaterThan(0);

      // Clearing the active key evicts it; re-provisioning re-imports and re-signs.
      importKey.mockClear();
      sign.mockClear();
      expect(await signFor(keylessEnv)).toBeUndefined();
      importKey.mockClear();
      sign.mockClear();
      expect(await signFor(keyedEnv)).toBe(token);
      expect(importKey.mock.calls.length).toBeGreaterThan(0);
      expect(sign.mock.calls.length).toBeGreaterThan(0);
    } finally {
      importKey.mockRestore();
      sign.mockRestore();
      invalidateDoRpcAuthCaches();
    }
  });

  type CapturedAuthLog = Record<string, unknown>;

  async function captureAuthLogs(run: () => Promise<unknown>): Promise<CapturedAuthLog[]> {
    const logs: CapturedAuthLog[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      for (const arg of args) {
        if (typeof arg !== 'string') continue;
        try {
          const parsed: unknown = JSON.parse(arg);
          if (
            typeof parsed === 'object' &&
            parsed !== null &&
            (parsed as { event?: unknown }).event === 'irp.do_rpc.auth'
          ) {
            logs.push(parsed as CapturedAuthLog);
          }
        } catch {
          // Non-JSON warning output is not an auth log.
        }
      }
    });
    try {
      for (let i = 0; i < 100; i += 1) await run();
    } finally {
      warn.mockRestore();
    }
    return logs;
  }

  function failingStsEnv(message: string, name: string): Env {
    const failure = Object.assign(new Error(message), { name });
    return {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      ...keylessEnv,
      STS: {
        mintTokens: vi.fn(async () => {
          throw new Error('no mint expected');
        }),
        getBundle: vi.fn(async () => {
          throw failure;
        }),
      },
    };
  }

  it('logs bounded reasons and never raw exception text when the STS bundle read fails', async () => {
    invalidateDoRpcAuthCaches();
    const rawMessage = 'synthetic transport detail';
    const rawName = 'SyntheticTransportError';
    const failing = failingStsEnv(rawMessage, rawName);
    const signLogs = await captureAuthLogs(() =>
      signDoRpcCall(failing, 'TokenLedgerDO', 'mint', 'object-log-sts-sign')
    );
    expect(signLogs).toHaveLength(1);
    expect(signLogs[0]).toMatchObject({
      event: 'irp.do_rpc.auth',
      mode: 'sign_failed',
      reason: 'unavailable',
    });
    const verifyLogs = await captureAuthLogs(() =>
      verifyDoRpcAuth(failing, { ...input, auth: 'A'.repeat(43) })
    );
    expect(verifyLogs).toHaveLength(1);
    expect(verifyLogs[0]).toMatchObject({
      event: 'irp.do_rpc.auth',
      mode: 'unavailable',
      reason: 'unavailable',
    });
    const serialized = JSON.stringify([...signLogs, ...verifyLogs]);
    expect(serialized).not.toContain(rawMessage);
    expect(serialized).not.toContain(rawName);
    expect(serialized).not.toContain('STS did not return a usable bundle');
  });

  it('logs bounded reasons and never raw exception text on crypto failures', async () => {
    invalidateDoRpcAuthCaches();
    const rawMessage = 'synthetic crypto detail';
    const rawName = 'SyntheticCryptoError';
    const failure = Object.assign(new Error(rawMessage), { name: rawName });
    const sign = vi.spyOn(crypto.subtle, 'sign').mockRejectedValue(failure);
    try {
      const signLogs = await captureAuthLogs(() =>
        signDoRpcCall(keyedEnv, 'TokenLedgerDO', 'mint', 'object-log-crypto-sign')
      );
      expect(signLogs).toHaveLength(1);
      expect(signLogs[0]).toMatchObject({
        event: 'irp.do_rpc.auth',
        mode: 'sign_failed',
        reason: 'crypto_error',
      });
      const verifyLogs = await captureAuthLogs(() =>
        verifyDoRpcAuth(keyedEnv, {
          ...input,
          auth: 'A'.repeat(43),
          objectIdentity: 'object-log-crypto-verify',
        })
      );
      expect(verifyLogs).toHaveLength(1);
      expect(verifyLogs[0]).toMatchObject({
        event: 'irp.do_rpc.auth',
        mode: 'unavailable',
        reason: 'crypto_error',
      });
      const serialized = JSON.stringify([...signLogs, ...verifyLogs]);
      expect(serialized).not.toContain(rawMessage);
      expect(serialized).not.toContain(rawName);
    } finally {
      sign.mockRestore();
      invalidateDoRpcAuthCaches();
    }
  });

  it('logs the bounded timeout reason when the bundle read exceeds its bound', async () => {
    invalidateDoRpcAuthCaches();
    const slow: Env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      ...keylessEnv,
      STS: {
        mintTokens: vi.fn(async () => {
          throw new Error('no mint expected');
        }),
        getBundle: vi.fn(async () => await Promise.withResolvers<never>().promise),
      },
    };
    const realSetTimeout = globalThis.setTimeout;
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      handler: () => void,
      delay?: number,
      ...args: []
    ) => {
      if (delay === 500 && typeof handler === 'function') {
        handler(...args);
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }
      return realSetTimeout(handler, delay, ...args);
    }) as typeof setTimeout);
    try {
      const signLogs = await captureAuthLogs(() =>
        signDoRpcCall(slow, 'TokenLedgerDO', 'mint', 'object-log-timeout-sign')
      );
      expect(signLogs).toHaveLength(1);
      expect(signLogs[0]).toMatchObject({
        event: 'irp.do_rpc.auth',
        mode: 'sign_failed',
        reason: 'do_rpc_keys_read_timeout',
      });
      const verifyLogs = await captureAuthLogs(() =>
        verifyDoRpcAuth(slow, { ...input, auth: 'A'.repeat(43) })
      );
      expect(verifyLogs).toHaveLength(1);
      expect(verifyLogs[0]).toMatchObject({
        event: 'irp.do_rpc.auth',
        mode: 'unavailable',
        reason: 'do_rpc_keys_read_timeout',
      });
      const serialized = JSON.stringify([...signLogs, ...verifyLogs]);
      expect(serialized).not.toContain('DoRpcKeysReadTimeoutError');
    } finally {
      timeoutSpy.mockRestore();
      invalidateDoRpcAuthCaches();
    }
  });
});
