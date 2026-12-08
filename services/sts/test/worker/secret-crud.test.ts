import { SELF } from 'cloudflare:test';
import {
  SECRET_CRUD_PATHS,
  STS_SECRET_CRUD_APPROVE_PATH,
  STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
  STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
  STS_SECRET_CRUD_LIST_METADATA_PATH,
  STS_SECRET_CRUD_OPEN_SLOT_PATH,
  STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
} from '@kilocode/sts-contracts';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { describe, expect, it } from 'vitest';
import { getSecretCrudStub } from '../../src/dos/stubs';
import type { ManagerEntry } from '../../src/infisical/client';
import { loadPolicies } from '../../src/policy/load';
import { checkAxiomZeroReads, readsFromAxiomResponse } from '../../src/secret-crud/axiom';
import {
  checkProductionWriteTarget,
  checkZeroPolicyRefs,
  duplicateOfShared,
  referencedByInfisicalValue,
} from '../../src/secret-crud/gates';
import { serveSecretCrud, type SecretCrudDeps } from '../../src/secret-crud/serve';
import {
  approverRefusal,
  verifyStaffTokenWith,
  type StaffIdentity,
} from '../../src/secret-crud/staff-token';
import {
  applyApproval,
  applyConsumeSlot,
  applyOpenSlot,
  type SecretChangeRow,
} from '../../src/secret-crud/state';
import { config, env } from './test-env';

const policies = loadPolicies({
  'fly-app.yaml': `
workload: fly-app
environments: [production]
identity:
  kind: fly-oidc
  org: acme
  orgId: '1111'
  app: fly-app
  appId: '2222'
secrets: [APP_SECRET, SHARED_KEY, ORPHAN_CANDIDATE]
`,
}).forEnvironment('production');

const entry = (path: string, name: string, value: string): ManagerEntry => ({
  path,
  name,
  id: `${path}/${name}`,
  version: 3,
  value,
  updatedAt: '2026-12-01T00:00:00.000Z',
});

function baseRow(overrides: Partial<SecretChangeRow> = {}): SecretChangeRow {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    operation: 'update',
    folder: '/workloads/fly-app',
    key: 'APP_SECRET',
    reasonCode: 'key_rotation',
    ticketRef: 'PR#1',
    requesterSub: 'requester',
    status: 'pending_approvals',
    approver1Sub: null,
    approver1At: null,
    approver2Sub: null,
    approver2At: null,
    slotTokenHash: null,
    slotExpiresAt: null,
    slotConsumedAt: null,
    blindFingerprint: null,
    infisicalVersion: null,
    failureCode: null,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

describe('secret-crud production gates', () => {
  it('hard-blocks /ci/minting and everything below it', () => {
    expect(checkProductionWriteTarget(policies, '/ci/minting', 'APP_SECRET')).toEqual({
      ok: false,
      reason: 'minting_folder_blocked',
    });
    expect(checkZeroPolicyRefs(policies, '/ci/minting', 'APP_SECRET')).toEqual({
      ok: false,
      reason: 'minting_folder_blocked',
    });
  });

  it('refuses undeclared keys and unknown folder owners, accepts declared ones', () => {
    expect(checkProductionWriteTarget(policies, '/workloads/fly-app', 'NOPE_KEY')).toEqual({
      ok: false,
      reason: 'undeclared_in_production_policy',
    });
    expect(checkProductionWriteTarget(policies, '/workloads/ghost', 'APP_SECRET')).toEqual({
      ok: false,
      reason: 'folder_not_canonical_owner',
    });
    expect(checkProductionWriteTarget(policies, '/workloads/fly-app', 'APP_SECRET')).toEqual({
      ok: true,
    });
    expect(checkProductionWriteTarget(policies, '/shared', 'SHARED_KEY')).toEqual({ ok: true });
    expect(checkProductionWriteTarget(policies, '/shared', 'NOPE_KEY')).toEqual({
      ok: false,
      reason: 'undeclared_in_production_policy',
    });
  });

  it('delete gate refuses keys still referenced in policy or Infisical values', () => {
    expect(checkZeroPolicyRefs(policies, '/workloads/fly-app', 'APP_SECRET')).toEqual({
      ok: false,
      reason: 'still_referenced_in_policy',
    });
    expect(checkZeroPolicyRefs(policies, '/workloads/fly-app', 'UNDECLARED_KEY')).toEqual({
      ok: true,
    });
    const entries = [entry('/workloads/other', 'ALIAS', '${UNDECLARED_KEY}')];
    expect(referencedByInfisicalValue(entries, '/workloads/fly-app', 'UNDECLARED_KEY')).toBe(true);
    expect(referencedByInfisicalValue(entries, '/workloads/fly-app', 'OTHER_KEY')).toBe(false);
  });

  it('blind-hash dedup finds the /shared key with the same value', async () => {
    const entries = [entry('/shared', 'SHARED_KEY', 'same-value'), entry('/shared', 'OTHER', 'x')];
    await expect(duplicateOfShared(entries, 'same-value')).resolves.toBe('SHARED_KEY');
    await expect(duplicateOfShared(entries, 'different')).resolves.toBeNull();
  });

  it('exposes no production value-read route', () => {
    const reads = SECRET_CRUD_PATHS.filter(path => path.includes('read'));
    expect(reads).toEqual(['/v1/internal/secret-crud/dev-read']);
  });
});

describe('secret-crud approval state machine', () => {
  const now = 100_000;

  it('refuses self-approval and duplicate approvers; 1/2 is not enough, 2/2 opens the slot window', () => {
    expect(applyApproval(baseRow(), 'requester', now)).toEqual({
      ok: false,
      reason: 'self_approval',
    });
    const first = applyApproval(baseRow(), 'admin-1', now);
    if (!first.ok) throw new Error('first approval refused');
    expect(first.row.status).toBe('pending_approvals');
    expect(applyApproval(first.row, 'admin-1', now)).toEqual({
      ok: false,
      reason: 'duplicate_approver',
    });
    const second = applyApproval(first.row, 'admin-2', now);
    if (!second.ok) throw new Error('second approval refused');
    expect(second.row.status).toBe('approved_awaiting_write');
    expect(second.row.slotExpiresAt).toBe(now + 15 * 60 * 1000);
  });

  it('slot is requester-bound, single-use and expires after 15 minutes', () => {
    const approved = baseRow({
      status: 'approved_awaiting_write',
      approver1Sub: 'admin-1',
      approver2Sub: 'admin-2',
      slotExpiresAt: now + 15 * 60 * 1000,
    });
    expect(applyOpenSlot(approved, 'someone-else', 'hash', now)).toEqual({
      ok: false,
      reason: 'not_requester',
    });
    const opened = applyOpenSlot(approved, 'requester', 'hash-1', now);
    if (!opened.ok) throw new Error('open refused');
    const consumed = applyConsumeSlot(opened.row, 'requester', 'hash-1', now);
    if (!consumed.ok) throw new Error('consume refused');
    expect(applyConsumeSlot(consumed.row, 'requester', 'hash-1', now)).toEqual({
      ok: false,
      reason: 'slot_consumed',
    });
    expect(applyOpenSlot(approved, 'requester', 'hash-2', now + 16 * 60 * 1000)).toEqual({
      ok: false,
      reason: 'slot_expired',
    });
  });
});

describe('axiom delete gate', () => {
  it('parses the reads count and fails closed', async () => {
    expect(readsFromAxiomResponse({ tables: [{ rows: [[0]] }] })).toBe(0);
    expect(readsFromAxiomResponse({ tables: [{ rows: [[7]] }] })).toBe(7);
    expect(readsFromAxiomResponse({})).toBeNull();

    await expect(
      checkAxiomZeroReads({ token: null, folder: '/shared', key: 'K' })
    ).resolves.toEqual({ ok: false, reason: 'axiom_unavailable' });
    const okFetch = async () =>
      new Response(JSON.stringify({ tables: [{ rows: [[0]] }] }), { status: 200 });
    await expect(
      checkAxiomZeroReads({ token: 't', folder: '/shared', key: 'K', fetcher: okFetch as never })
    ).resolves.toEqual({ ok: true, reads: 0 });
    const readsFetch = async () =>
      new Response(JSON.stringify({ tables: [{ rows: [[2]] }] }), { status: 200 });
    await expect(
      checkAxiomZeroReads({
        token: 't',
        folder: '/shared',
        key: 'K',
        fetcher: readsFetch as never,
      })
    ).resolves.toEqual({ ok: false, reason: 'recent_reads_in_axiom', reads: 2 });
    const downFetch = async () => {
      throw new Error('down');
    };
    await expect(
      checkAxiomZeroReads({ token: 't', folder: '/shared', key: 'K', fetcher: downFetch as never })
    ).resolves.toEqual({ ok: false, reason: 'axiom_unavailable' });
  });
});

describe('UTS staff token verification', () => {
  it('verifies signature and claims; approver needs allowlist + fresh passkey auth_time', async () => {
    const pair = await generateKeyPair('EdDSA', { extractable: true });
    const publicJwk = { ...(await exportJWK(pair.publicKey)), kid: 'uts-test-1', alg: 'EdDSA' };
    const jwks = createLocalJWKSet({ keys: [publicJwk] });
    const nowSeconds = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({
      scope: 'sts:secret-crud',
      client_id: 'kilo-web',
      sid: 'session-1',
      auth_time: nowSeconds - 60,
      amr: ['passkey'],
      env: 'production',
    })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'uts-test-1', typ: 'at+jwt' })
      .setIssuer('https://uts.test')
      .setAudience('sts')
      .setSubject('admin-1')
      .setIssuedAt(nowSeconds)
      .setExpirationTime(nowSeconds + 300)
      .sign(pair.privateKey);

    const verified = await verifyStaffTokenWith(token, {
      issuer: 'https://uts.test',
      resolveJwks: async () => jwks,
    });
    if (!verified.ok) throw new Error('staff token refused');
    expect(verified.staff.sub).toBe('admin-1');
    expect(approverRefusal(verified.staff, ['admin-1', 'admin-2'], nowSeconds)).toBeNull();
    expect(approverRefusal(verified.staff, ['admin-2'], nowSeconds)).toBe('not_super_admin');
    const stale: StaffIdentity = { ...verified.staff, authTimeSeconds: nowSeconds - 11 * 60 };
    expect(approverRefusal(stale, ['admin-1'], nowSeconds)).toBe('step_up_stale');
    const noPasskey: StaffIdentity = { ...verified.staff, amr: ['sso'] };
    expect(approverRefusal(noPasskey, ['admin-1'], nowSeconds)).toBe('step_up_stale');

    await expect(
      verifyStaffTokenWith(`${token}x`, {
        issuer: 'https://uts.test',
        resolveJwks: async () => jwks,
      })
    ).resolves.toEqual({ ok: false, kind: 'rejected' });
  });
});

describe('secret-crud serve flow', () => {
  const NOW = Date.now();
  const staff = (sub: string): StaffIdentity => ({
    sub,
    authTimeSeconds: Math.floor(NOW / 1000) - 30,
    amr: ['passkey'],
  });

  function deps(entries: ManagerEntry[]): SecretCrudDeps {
    return {
      crud: {
        baseUrl: 'https://manager.test',
        projectId: 'project',
        environmentSlug: 'production',
        identityId: 'crud-identity',
        login: { issuer: 'i', audience: 'a', subject: 's' },
      },
      client: {
        readAllForCrud: async () =>
          ({ status: 'fresh', entries: [...entries], hidden: 0, etag: null }) as const,
        writeSecretForCrud: async params => {
          entries.push(entry(params.folder, params.key, params.value));
          return { status: 'ok', version: 9 } as const;
        },
        deleteSecretForCrud: async () => ({ status: 'ok', version: 0 }) as const,
      },
      ledger: getSecretCrudStub(env, config),
      policies,
      superAdmins: ['admin-1', 'admin-2'],
      axiomToken: null,
      now: () => NOW,
    };
  }

  it('runs submit -> 2/2 approvals -> blind write -> executed, and refuses slot reuse', async () => {
    const entries: ManagerEntry[] = [entry('/shared', 'SHARED_KEY', 'shared-value')];
    const d = deps(entries);
    const uniqueKey = `APP_SECRET`;
    const submitted = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        operation: 'update',
        folder: '/workloads/fly-app',
        key: uniqueKey,
        reasonCode: 'key_rotation',
        ticketRef: 'PR#99',
      },
      staff('requester-serve'),
      d
    );
    if (submitted.status !== 'ok' || submitted.request === undefined) {
      throw new Error(`submit failed: ${JSON.stringify(submitted)}`);
    }
    const requestId = submitted.request.id;
    expect(submitted.request.approvals).toBe(0);

    // The requester cannot approve their own request even if allowlisted.
    d.superAdmins = ['admin-1', 'admin-2', 'requester-serve'];
    await expect(
      serveSecretCrud(STS_SECRET_CRUD_APPROVE_PATH, { requestId }, staff('requester-serve'), d)
    ).resolves.toEqual({ status: 'refused', reason: 'self_approval' });

    const one = await serveSecretCrud(
      STS_SECRET_CRUD_APPROVE_PATH,
      { requestId },
      staff('admin-1'),
      d
    );
    if (one.status !== 'ok') throw new Error('first approval failed');
    expect(one.request?.approvals).toBe(1);
    await expect(
      serveSecretCrud(STS_SECRET_CRUD_APPROVE_PATH, { requestId }, staff('admin-1'), d)
    ).resolves.toEqual({ status: 'refused', reason: 'duplicate_approver' });
    const two = await serveSecretCrud(
      STS_SECRET_CRUD_APPROVE_PATH,
      { requestId },
      staff('admin-2'),
      d
    );
    if (two.status !== 'ok') throw new Error('second approval failed');
    expect(two.request?.status).toBe('approved_awaiting_write');

    const slot = await serveSecretCrud(
      STS_SECRET_CRUD_OPEN_SLOT_PATH,
      { requestId },
      staff('requester-serve'),
      d
    );
    if (slot.status !== 'ok' || slot.slotToken === undefined) throw new Error('open slot failed');

    // A value duplicating /shared is refused until explicitly acknowledged.
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
        {
          requestId,
          slotToken: slot.slotToken,
          value: 'shared-value',
          acknowledgeDuplicateOfShared: false,
        },
        staff('requester-serve'),
        d
      )
    ).resolves.toMatchObject({ status: 'refused', reason: 'duplicate_of_shared' });

    const slot2 = await serveSecretCrud(
      STS_SECRET_CRUD_OPEN_SLOT_PATH,
      { requestId },
      staff('requester-serve'),
      d
    );
    if (slot2.status !== 'ok' || slot2.slotToken === undefined) throw new Error('reopen failed');
    const written = await serveSecretCrud(
      STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
      {
        requestId,
        slotToken: slot2.slotToken,
        value: 'brand-new-value',
        acknowledgeDuplicateOfShared: false,
      },
      staff('requester-serve'),
      d
    );
    if (written.status !== 'ok') throw new Error(`write failed: ${JSON.stringify(written)}`);
    expect(written.request?.status).toBe('executed');
    expect(written.blindFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(written.version).toBe(9);

    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
        {
          requestId,
          slotToken: slot2.slotToken,
          value: 'again',
          acknowledgeDuplicateOfShared: false,
        },
        staff('requester-serve'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'request_not_awaiting_write' });
  });

  it('delete fails closed when Axiom is unconfigured', async () => {
    const d = deps([]);
    const submitted = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        operation: 'delete',
        folder: '/workloads/fly-app',
        key: 'UNDECLARED_KEY',
        reasonCode: 'decommission',
        ticketRef: 'PR#7',
      },
      staff('requester-delete'),
      d
    );
    if (submitted.status !== 'ok' || submitted.request === undefined) {
      throw new Error('delete submit failed');
    }
    const requestId = submitted.request.id;
    await serveSecretCrud(STS_SECRET_CRUD_APPROVE_PATH, { requestId }, staff('admin-1'), d);
    await serveSecretCrud(STS_SECRET_CRUD_APPROVE_PATH, { requestId }, staff('admin-2'), d);
    await expect(
      serveSecretCrud(STS_SECRET_CRUD_EXECUTE_DELETE_PATH, { requestId }, staff('admin-1'), d)
    ).resolves.toEqual({ status: 'refused', reason: 'axiom_unavailable' });
  });

  it('answers not_configured when the CRUD identity is unset', async () => {
    const d = deps([]);
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_LIST_METADATA_PATH,
        { environment: 'production' },
        staff('anyone'),
        { ...d, crud: null, client: null }
      )
    ).resolves.toEqual({ status: 'not_configured' });
  });

  it('HTTP route answers 503 not_configured before provisioning', async () => {
    const response = await SELF.fetch(`${config.issuer}${STS_SECRET_CRUD_LIST_METADATA_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ environment: 'production' }),
    });
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ status: 'not_configured' });
  });
});
