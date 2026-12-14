import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createDoRpcAuthToken } from '../../src/do-rpc-auth';
import { sha256Hex } from '../../src/token-ledger';

// Mirrors the `IRP_DO_RPC_HMAC_KEY` var in wrangler.test.jsonc.
const TEST_KEY = 'irp-do-rpc-test-hmac-key-0123456789';
const WRONG_KEY = 'irp-do-rpc-wrong-hmac-key-9876543210';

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

describe('DO RPC HMAC caller authentication (dual-accept)', () => {
  it('accepts a valid HMAC token and an absent token on TokenLedgerDO', async () => {
    const stub = ledgerStub('rpc-auth-valid');
    const minted = await stub.mint({ ...MINT, nowMs: Date.now() }, await ledgerToken(stub, 'mint'));
    expect(minted.status).toBe('minted');

    // Dual-accept: an un-updated caller presenting no token still works.
    const legacy = await stub.list({ subject: MINT.subject, service: 'db' });
    expect(legacy.status).toBe('listed');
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
    await expect(stub.record(0, event, forged)).rejects.toThrow();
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
});
