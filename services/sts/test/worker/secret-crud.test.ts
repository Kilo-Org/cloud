import { SELF } from 'cloudflare:test';
import {
  SECRET_CRUD_PATHS,
  STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
  STS_SECRET_CRUD_APPROVE_PATH,
  STS_SECRET_CRUD_DEV_WRITE_PATH,
  STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
  STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
  STS_SECRET_CRUD_LIST_METADATA_PATH,
  STS_SECRET_CRUD_OPEN_SLOT_PATH,
  STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
  type SecretCrudPath,
} from '@kilocode/sts-contracts';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { describe, expect, it, vi } from 'vitest';
import { SecretsBroker } from '../../src/broker';
import { FolderCopySchema } from '../../src/bundle/resolve';
import { getSecretCrudStub } from '../../src/dos/stubs';
import type { CrudEntry, ManagerEntry } from '../../src/infisical/client';
import { loadPolicies } from '../../src/policy/load';
import {
  checkAxiomZeroReads,
  readsFromAxiomResponse,
  watermarkFromAxiomResponse,
} from '../../src/secret-crud/axiom';
import {
  checkProductionValue,
  checkProductionWriteTarget,
  checkZeroPolicyRefs,
  duplicateOfShared,
  readerWorkloads,
  sha256Hex,
  valueReferencesSecret,
} from '../../src/secret-crud/gates';
import { serveSecretCrud, type SecretCrudDeps } from '../../src/secret-crud/serve';
import {
  approverRefusal,
  verifyStaffTokenWith,
  type StaffIdentity,
} from '../../src/secret-crud/staff-token';
import {
  applyApproval,
  applyClaimDelete,
  applyConsumeSlot,
  applyOpenSlot,
  applyReleaseExecution,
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

const entry = (path: string, name: string, value: string): CrudEntry => ({
  path,
  name,
  id: `${path}/${name}`,
  version: 3,
  value,
  updatedAt: '2026-12-01T00:00:00.000Z',
});

/** The single-environment bulk form of the reference grammar, for the grammar pins below. */
const referencedByInfisicalValue = (
  entries: readonly ManagerEntry[],
  folder: string,
  key: string,
  environmentSlug: string
): boolean =>
  entries.some(candidate =>
    valueReferencesSecret({
      entryEnvironmentSlug: environmentSlug,
      entry: candidate,
      targetEnvironmentSlug: environmentSlug,
      targetFolder: folder,
      targetKey: key,
    })
  );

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
    slotOpenCount: 0,
    slotExpiresAt: null,
    slotConsumedAt: null,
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

  it('folder ownership is bundleFolder-exact: /ci and /workloads are not interchangeable', () => {
    // fly-app is a Fly workload: its own folder is /workloads/fly-app, never /ci/fly-app.
    expect(checkProductionWriteTarget(policies, '/ci/fly-app', 'APP_SECRET')).toEqual({
      ok: false,
      reason: 'folder_not_canonical_owner',
    });
    expect(checkZeroPolicyRefs(policies, '/ci/fly-app', 'APP_SECRET')).toEqual({ ok: true });
  });

  it('delete gate refuses keys still referenced in policy or Infisical values', () => {
    expect(checkZeroPolicyRefs(policies, '/workloads/fly-app', 'APP_SECRET')).toEqual({
      ok: false,
      reason: 'still_referenced_in_policy',
    });
    expect(checkZeroPolicyRefs(policies, '/workloads/fly-app', 'UNDECLARED_KEY')).toEqual({
      ok: true,
    });
    const bare = [entry('/workloads/other', 'ALIAS', '${UNDECLARED_KEY}')];
    expect(
      referencedByInfisicalValue(bare, '/workloads/fly-app', 'UNDECLARED_KEY', 'production')
    ).toBe(true);
    const dotSyntax = [entry('/workloads/other', 'ALIAS', '${production.shared.UNDECLARED_KEY}')];
    expect(referencedByInfisicalValue(dotSyntax, '/shared', 'UNDECLARED_KEY', 'production')).toBe(
      true
    );
    expect(referencedByInfisicalValue(bare, '/workloads/fly-app', 'OTHER_KEY', 'production')).toBe(
      false
    );
  });

  it('parses the full absolute reference grammar across folders', () => {
    const dotWorkloads = [entry('/templates', 'TPL', '${production.workloads.fly-app.APP_SECRET}')];
    expect(
      referencedByInfisicalValue(dotWorkloads, '/workloads/fly-app', 'APP_SECRET', 'production')
    ).toBe(true);
    expect(
      referencedByInfisicalValue(dotWorkloads, '/ci/fly-app', 'APP_SECRET', 'production')
    ).toBe(false);
    const dotCi = [entry('/templates', 'TPL', 'prefix-${production.ci.ci-release.CI_KEY}-suffix')];
    expect(referencedByInfisicalValue(dotCi, '/ci/ci-release', 'CI_KEY', 'production')).toBe(true);
    // Another environment's grammar names a different environment's secret, not this one.
    expect(
      referencedByInfisicalValue(dotWorkloads, '/workloads/fly-app', 'APP_SECRET', 'staging')
    ).toBe(false);
  });

  it('cross-environment references count only in the env-qualified form', () => {
    const target = {
      targetEnvironmentSlug: 'production',
      targetFolder: '/shared',
      targetKey: 'SHARED_KEY',
    };
    // A dev secret expanding the production target blocks the production delete.
    expect(
      valueReferencesSecret({
        entryEnvironmentSlug: 'dev',
        entry: entry('/workloads/web', 'ALIAS', '${production.shared.SHARED_KEY}'),
        ...target,
      })
    ).toBe(true);
    // A bare name in dev names dev's own secret, not the production one.
    expect(
      valueReferencesSecret({
        entryEnvironmentSlug: 'dev',
        entry: entry('/workloads/web', 'ALIAS', '${SHARED_KEY}'),
        ...target,
      })
    ).toBe(false);
    expect(
      valueReferencesSecret({
        entryEnvironmentSlug: 'production',
        entry: entry('/workloads/web', 'ALIAS', '${SHARED_KEY}'),
        ...target,
      })
    ).toBe(true);
    // The target's own value never counts as a reference to itself.
    expect(
      valueReferencesSecret({
        entryEnvironmentSlug: 'production',
        entry: entry('/shared', 'SHARED_KEY', '${SHARED_KEY}'),
        ...target,
      })
    ).toBe(false);
  });

  it('the delete tail always covers the canonical owner and historical shared readers', () => {
    // fly-app no longer declaring a key must not drop its own delivery tail.
    expect(readerWorkloads(policies, '/workloads/fly-app')).toEqual(['fly-app']);
    expect(readerWorkloads(policies, '/workloads/ghost')).toEqual(['ghost']);
    // /shared: current production workloads plus historically filled ones, deduped.
    expect(readerWorkloads(policies, '/shared', ['gone-app', 'fly-app']).sort()).toEqual([
      'fly-app',
      'gone-app',
    ]);
  });

  it('a local-only alias key refuses a plain value, accepts only its approved reference', () => {
    const aliasPolicies = loadPolicies({
      'alias-app.yaml': `
workload: alias-app
environments: [production]
identity:
  kind: fly-oidc
  org: acme
  orgId: '1111'
  app: alias-app
  appId: '3333'
secrets: [ALIASED_KEY]
localOnlySecrets: [ALIASED_KEY]
environmentGrants:
  production:
    aliases: { ALIASED_KEY: SHARED_KEY }
`,
    }).forEnvironment('production');
    const shared = [entry('/shared', 'SHARED_KEY', 'plain')];
    const base = {
      folder: '/workloads/alias-app',
      key: 'ALIASED_KEY',
      environmentSlug: 'production',
    };
    expect(
      checkProductionValue(aliasPolicies, shared, { ...base, value: 'rotated-plain' })
    ).toEqual({
      ok: false,
      reason: 'invalid_reference_value',
    });
    expect(
      checkProductionValue(aliasPolicies, shared, {
        ...base,
        value: '${production.shared.SHARED_KEY}',
      })
    ).toEqual({ ok: true });
  });

  it('production values follow the resolver reference rules', () => {
    const shared = [entry('/shared', 'SHARED_KEY', 'plain')];
    const base = { folder: '/workloads/fly-app', key: 'APP_SECRET', environmentSlug: 'production' };
    expect(checkProductionValue(policies, shared, { ...base, value: 'plain-value' })).toEqual({
      ok: true,
    });
    // A reference without an approved alias in the owning policy is refused.
    expect(
      checkProductionValue(policies, shared, { ...base, value: '${production.shared.SHARED_KEY}' })
    ).toEqual({ ok: false, reason: 'invalid_reference_value' });
    // Bare and partial reference forms never resolve at serve time.
    expect(checkProductionValue(policies, shared, { ...base, value: '${SHARED_KEY}' })).toEqual({
      ok: false,
      reason: 'invalid_reference_value',
    });
    expect(
      checkProductionValue(policies, shared, {
        ...base,
        value: 'x-${production.shared.SHARED_KEY}',
      })
    ).toEqual({ ok: false, reason: 'invalid_reference_value' });
    // A reference stored in /shared itself is never served.
    expect(
      checkProductionValue(policies, shared, {
        folder: '/shared',
        key: 'SHARED_KEY',
        value: '${production.shared.SHARED_KEY}',
        environmentSlug: 'production',
      })
    ).toEqual({ ok: false, reason: 'invalid_reference_value' });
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

  it('folder snapshots keep the strict entry shape (no CRUD-only fields)', () => {
    const plain: ManagerEntry = { path: '/shared', name: 'K', id: '1', version: 1, value: 'v' };
    expect(FolderCopySchema.safeParse({ entries: [plain], refused: [] }).success).toBe(true);
    expect(
      FolderCopySchema.safeParse({
        entries: [{ ...plain, updatedAt: '2026-12-01T00:00:00.000Z' }],
        refused: [],
      }).success
    ).toBe(false);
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

  it('slot is requester-bound, single-use, claims executing, and expires after 15 minutes', () => {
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
    const claimed = applyConsumeSlot(opened.row, 'requester', 'hash-1', now);
    if (!claimed.ok) throw new Error('consume refused');
    expect(claimed.row.status).toBe('executing');
    // While executing, no second slot opens and no second claim starts.
    expect(applyOpenSlot(claimed.row, 'requester', 'hash-2', now)).toEqual({
      ok: false,
      reason: 'already_executing',
    });
    expect(applyConsumeSlot(claimed.row, 'requester', 'hash-1', now)).toEqual({
      ok: false,
      reason: 'already_executing',
    });
    // A confirmed no-write outcome releases the claim back to awaiting write.
    const released = applyReleaseExecution(claimed.row, now);
    if (!released.ok) throw new Error('release refused');
    expect(released.row.status).toBe('approved_awaiting_write');
    expect(released.row.slotTokenHash).toBeNull();
    expect(applyOpenSlot(approved, 'requester', 'hash-2', now + 16 * 60 * 1000)).toEqual({
      ok: false,
      reason: 'slot_expired',
    });
  });

  it('a delete approval can never open or claim a write slot, and vice versa', () => {
    const deleteApproved = baseRow({
      operation: 'delete',
      status: 'approved_awaiting_write',
      approver1Sub: 'admin-1',
      approver2Sub: 'admin-2',
      slotExpiresAt: now + 15 * 60 * 1000,
      slotTokenHash: 'hash-1',
    });
    expect(applyOpenSlot(deleteApproved, 'requester', 'hash', now)).toEqual({
      ok: false,
      reason: 'operation_mismatch',
    });
    expect(applyConsumeSlot(deleteApproved, 'requester', 'hash-1', now)).toEqual({
      ok: false,
      reason: 'operation_mismatch',
    });
    const writeApproved = baseRow({
      status: 'approved_awaiting_write',
      slotExpiresAt: now + 15 * 60 * 1000,
    });
    expect(applyClaimDelete(writeApproved, 'requester', now)).toEqual({
      ok: false,
      reason: 'operation_mismatch',
    });
    // Delete claims are requester-bound.
    expect(applyClaimDelete(deleteApproved, 'admin-1', now)).toEqual({
      ok: false,
      reason: 'not_requester',
    });
    const claimed = applyClaimDelete(deleteApproved, 'requester', now);
    if (!claimed.ok) throw new Error('delete claim refused');
    expect(claimed.row.status).toBe('executing');
    expect(applyClaimDelete(deleteApproved, 'requester', now + 16 * 60 * 1000)).toEqual({
      ok: false,
      reason: 'slot_expired',
    });
  });
});

describe('axiom delete gate', () => {
  const NOW = Date.parse('2026-12-08T12:00:00.000Z');
  const tabular = (field: string, value: unknown) =>
    JSON.stringify({
      status: { isPartial: false },
      tables: [{ name: '0', fields: [{ name: field }], columns: [[value]] }],
    });
  const fetcherFor =
    (reads: number, latestMs: number, signals = 0, freshCleanSweeps = 1) =>
    async (_url: string, init?: RequestInit) => {
      const parsedBody: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
      const apl =
        typeof parsedBody === 'object' && parsedBody !== null && 'apl' in parsedBody
          ? String(parsedBody.apl)
          : '';
      return new Response(
        apl.includes('fresh_clean_sweeps')
          ? tabular('fresh_clean_sweeps', freshCleanSweeps)
          : apl.includes('summarize signals')
            ? tabular('signals', signals)
            : apl.includes('summarize reads')
              ? tabular('reads', reads)
              : tabular('latest', new Date(latestMs).toISOString()),
        { status: 200 }
      );
    };

  it('parses the explicit reads aggregate and the watermark, failing closed', async () => {
    expect(readsFromAxiomResponse(JSON.parse(tabular('reads', 0)))).toBe(0);
    expect(readsFromAxiomResponse(JSON.parse(tabular('reads', 7)))).toBe(7);
    expect(readsFromAxiomResponse({})).toBeNull();
    expect(
      readsFromAxiomResponse({
        status: { isPartial: true },
        tables: [{ name: '0', fields: [{ name: 'reads' }], columns: [[0]] }],
      })
    ).toBeNull();
    expect(
      watermarkFromAxiomResponse(JSON.parse(tabular('latest', new Date(NOW).toISOString())))
    ).toBe(NOW);

    await expect(
      checkAxiomZeroReads({
        endpoint: 'https://axiom.test/v1/query/_apl',
        token: null,
        folder: '/shared',
        key: 'K',
        stsEnvironment: 'production',
        now: NOW,
      })
    ).resolves.toEqual({ ok: false, reason: 'axiom_unavailable' });
    await expect(
      checkAxiomZeroReads({
        endpoint: 'https://axiom.test/v1/query/_apl',
        token: 't',
        folder: '/shared',
        key: 'K',
        stsEnvironment: 'production',
        fetcher: fetcherFor(0, NOW - 60_000) as never,
        now: NOW,
      })
    ).resolves.toEqual({
      ok: true,
      reads: 0,
      watermarkMs: NOW - 60_000,
      axiomMaxSeqByWorkload: {},
    });
    await expect(
      checkAxiomZeroReads({
        endpoint: 'https://axiom.test/v1/query/_apl',
        token: 't',
        folder: '/shared',
        key: 'K',
        stsEnvironment: 'production',
        fetcher: fetcherFor(2, NOW - 60_000) as never,
        now: NOW,
      })
    ).resolves.toEqual({ ok: false, reason: 'recent_reads_in_axiom', reads: 2 });
    // No fresh clean custody sweep inside 2h also fails closed at zero reads.
    await expect(
      checkAxiomZeroReads({
        endpoint: 'https://axiom.test/v1/query/_apl',
        token: 't',
        folder: '/shared',
        key: 'K',
        stsEnvironment: 'production',
        fetcher: fetcherFor(0, NOW - 60_000, 0, 0) as never,
        now: NOW,
      })
    ).resolves.toEqual({ ok: false, reason: 'axiom_unavailable' });
    // Any audit-relay R2-only fallback signal in the window fails closed at zero reads:
    // the missing deliveries are in the archive, not in Axiom.
    await expect(
      checkAxiomZeroReads({
        endpoint: 'https://axiom.test/v1/query/_apl',
        token: 't',
        folder: '/shared',
        key: 'K',
        stsEnvironment: 'production',
        fetcher: fetcherFor(0, NOW - 60_000, 1) as never,
        now: NOW,
      })
    ).resolves.toEqual({ ok: false, reason: 'axiom_unavailable' });
    // A stale watermark (relay lagging/down) fails closed even at zero reads.
    await expect(
      checkAxiomZeroReads({
        endpoint: 'https://axiom.test/v1/query/_apl',
        token: 't',
        folder: '/shared',
        key: 'K',
        stsEnvironment: 'production',
        fetcher: fetcherFor(0, NOW - 16 * 60_000) as never,
        now: NOW,
      })
    ).resolves.toEqual({ ok: false, reason: 'axiom_unavailable' });
    const downFetch = async () => {
      throw new Error('down');
    };
    await expect(
      checkAxiomZeroReads({
        endpoint: 'https://axiom.test/v1/query/_apl',
        token: 't',
        folder: '/shared',
        key: 'K',
        stsEnvironment: 'production',
        fetcher: downFetch as never,
        now: NOW,
      })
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
      .setJti('jti-1')
      .setIssuedAt(nowSeconds)
      .setExpirationTime(nowSeconds + 300)
      .sign(pair.privateKey);

    const verified = await verifyStaffTokenWith(token, {
      issuer: 'https://uts.test',
      resolveJwks: async () => jwks,
    });
    if (!verified.ok) throw new Error('staff token refused');
    expect(verified.staff.sub).toBe('admin-1');
    expect(verified.staff.jti).toBe('jti-1');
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
  let jtiCounter = 0;
  const staff = (sub: string, scope = 'sts:secret-crud'): StaffIdentity => ({
    sub,
    jti: `jti-${++jtiCounter}`,
    scope,
    authTimeSeconds: Math.floor(NOW / 1000) - 30,
    amr: ['passkey'],
  });

  function deps(
    entries: CrudEntry[],
    opts: {
      hidden?: number;
      imported?: boolean;
      knownWorkloads?: string[] | null;
      indexedSinceMs?: number;
    } = {}
  ): SecretCrudDeps {
    const folderRead = async (folder: string) =>
      ({
        status: 'fresh',
        entries: entries.filter(e => e.path === folder || e.path.startsWith(`${folder}/`)),
        hidden: opts.hidden ?? 0,
      }) as const;
    return {
      crud: {
        baseUrl: 'https://manager.test',
        projectId: 'project',
        environmentSlug: 'production',
        identityId: 'crud-identity',
        login: { issuer: 'i', audience: 'a', subject: 's' },
      },
      client: {
        scanForDelete: async params =>
          ({
            status: 'fresh',
            referenced: entries.some(e => params.isReference('production', e)),
            imported: opts.imported ?? false,
            hidden: opts.hidden ?? 0,
          }) as const,
        readFolderForCrud: async (_env: string, folder: string) => folderRead(folder),
        listMetadataForCrud: async () =>
          ({
            status: 'fresh',
            secrets: entries.map(e => ({
              folder: e.path,
              key: e.name,
              version: e.version,
              updatedAt: e.updatedAt,
            })),
            hidden: 0,
          }) as const,
        writeSecretForCrud: async params => {
          entries.push(entry(params.folder, params.key, params.value));
          return { status: 'ok', version: 9 } as const;
        },
        deleteSecretForCrud: async () => ({ status: 'ok', version: 1 }) as const,
      },
      deliveryTail: async () => ({
        deliveriesNamingKey: 0,
        unrelayed: 0,
        scannedAll: true,
        producerHighSeq: 0,
        scannedFromSeq: 1,
        scannedMaxSeq: 0,
      }),
      knownWorkloads: async () =>
        opts.knownWorkloads === null
          ? null
          : { workloads: opts.knownWorkloads ?? [], indexedSinceMs: opts.indexedSinceMs ?? 0 },
      ledger: getSecretCrudStub(env, config),
      policies,
      superAdmins: ['admin-1', 'admin-2'],
      staff: ['requester-serve', 'requester-delete', 'requester-replay'],
      axiomToken: null,
      axiomEdgeUrl: 'https://axiom.test/v1/query/_apl',
      stsEnvironment: 'production',
      now: () => NOW,
    };
  }

  async function approveVia(
    d: SecretCrudDeps,
    sub: string,
    requestId: string,
    identity?: StaffIdentity
  ) {
    const who = identity ?? staff(sub, 'sts:secret-crud.approve');
    const challenge = await serveSecretCrud(
      STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
      { requestId, decision: 'approve' },
      who,
      d
    );
    if (challenge.status !== 'ok' || challenge.approvalNonce === undefined) return challenge;
    return serveSecretCrud(
      STS_SECRET_CRUD_APPROVE_PATH,
      { requestId, approvalNonce: challenge.approvalNonce },
      {
        ...who,
        decisionBinding: {
          action: 'secret_crud_approve',
          request_id: requestId,
          nonce: challenge.approvalNonce,
        },
      },
      d
    );
  }

  it('refuses a verified UTS subject that is not on the STS staff allowlist', async () => {
    const d = deps([]);
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
        {
          environment: 'production',
          operation: 'update',
          folder: '/workloads/fly-app',
          key: 'APP_SECRET',
          reasonCode: 'key_rotation',
          ticketRef: 'PR#1',
        },
        staff('ordinary-customer'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'not_staff' });
  });

  it('runs submit -> 2/2 approvals -> blind write -> executed, and refuses slot reuse', async () => {
    const entries: CrudEntry[] = [entry('/shared', 'SHARED_KEY', 'shared-value')];
    const d = deps(entries);
    const submitted = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        operation: 'update',
        folder: '/workloads/fly-app',
        key: 'APP_SECRET',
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

    d.superAdmins = ['admin-1', 'admin-2', 'requester-serve'];
    await expect(approveVia(d, 'requester-serve', requestId)).resolves.toEqual({
      status: 'refused',
      reason: 'self_approval',
    });

    const one = await approveVia(d, 'admin-1', requestId);
    if (one.status !== 'ok') throw new Error(`first approval failed: ${JSON.stringify(one)}`);
    expect(one.request?.approvals).toBe(1);
    await expect(approveVia(d, 'admin-1', requestId)).resolves.toEqual({
      status: 'refused',
      reason: 'duplicate_approver',
    });
    const two = await approveVia(d, 'admin-2', requestId);
    if (two.status !== 'ok') throw new Error('second approval failed');
    expect(two.request?.status).toBe('approved_awaiting_write');

    const slot = await serveSecretCrud(
      STS_SECRET_CRUD_OPEN_SLOT_PATH,
      { requestId },
      staff('requester-serve'),
      d
    );
    if (slot.status !== 'ok' || slot.slotToken === undefined) throw new Error('open slot failed');

    // A value duplicating /shared is refused before the slot is claimed.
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

    // The slot is non-renewable: the duplicate refusal settles the request as failed, and
    // no new slot can open on it. A fresh approved request is the only retry.
    await expect(
      serveSecretCrud(STS_SECRET_CRUD_OPEN_SLOT_PATH, { requestId }, staff('requester-serve'), d)
    ).resolves.toEqual({ status: 'refused', reason: 'slot_consumed' });
    const resubmitted = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        operation: 'update',
        folder: '/workloads/fly-app',
        key: 'APP_SECRET',
        reasonCode: 'key_rotation',
        ticketRef: 'PR#100',
      },
      staff('requester-serve'),
      d
    );
    if (resubmitted.status !== 'ok' || resubmitted.request === undefined) {
      throw new Error('resubmit failed');
    }
    const requestId2 = resubmitted.request.id;
    await approveVia(d, 'admin-1', requestId2);
    await approveVia(d, 'admin-2', requestId2);
    const slot2 = await serveSecretCrud(
      STS_SECRET_CRUD_OPEN_SLOT_PATH,
      { requestId: requestId2 },
      staff('requester-serve'),
      d
    );
    if (slot2.status !== 'ok' || slot2.slotToken === undefined) throw new Error('reopen failed');
    const written = await serveSecretCrud(
      STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
      {
        requestId: requestId2,
        slotToken: slot2.slotToken,
        value: 'brand-new-value',
        acknowledgeDuplicateOfShared: false,
      },
      staff('requester-serve'),
      d
    );
    if (written.status !== 'ok') throw new Error(`write failed: ${JSON.stringify(written)}`);
    expect(written.request?.status).toBe('executed');
    expect(written.version).toBe(9);
    expect(written.duplicateOfShared).toBe(false);
    // No hash of the value ever leaves STS.
    expect('blindFingerprint' in written).toBe(false);
    expect(JSON.stringify(written)).not.toContain('blindFingerprint');

    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
        {
          requestId: requestId2,
          slotToken: slot2.slotToken,
          value: 'again',
          acknowledgeDuplicateOfShared: false,
        },
        staff('requester-serve'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'request_not_awaiting_write' });
  });

  it('an approval nonce and a staff jti are each single-use', async () => {
    const d = deps([]);
    const submitted = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        operation: 'update',
        folder: '/workloads/fly-app',
        key: 'SHARED_KEY',
        reasonCode: 'config_fix',
        ticketRef: 'PR#5',
      },
      staff('requester-replay'),
      d
    );
    if (submitted.status !== 'ok' || submitted.request === undefined) {
      throw new Error('replay submit failed');
    }
    const requestId = submitted.request.id;
    const admin1 = staff('admin-1', 'sts:secret-crud.approve');
    const challenge = await serveSecretCrud(
      STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
      { requestId, decision: 'approve' },
      admin1,
      d
    );
    if (challenge.status !== 'ok' || challenge.approvalNonce === undefined) {
      throw new Error('challenge failed');
    }
    const nonce = challenge.approvalNonce;
    const first = await serveSecretCrud(
      STS_SECRET_CRUD_APPROVE_PATH,
      { requestId, approvalNonce: nonce },
      {
        ...admin1,
        decisionBinding: { action: 'secret_crud_approve', request_id: requestId, nonce },
      },
      d
    );
    if (first.status !== 'ok') throw new Error('first approval failed');
    // Same nonce again (even from its rightful approver) is refused.
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_APPROVE_PATH,
        { requestId, approvalNonce: nonce },
        {
          ...staff('admin-2', 'sts:secret-crud.approve'),
          decisionBinding: { action: 'secret_crud_approve', request_id: requestId, nonce },
        },
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'approval_challenge_invalid' });
    // A fresh challenge but the same staff-token jti is a replay.
    const admin2SameJti: StaffIdentity = {
      ...staff('admin-2', 'sts:secret-crud.approve'),
      jti: admin1.jti,
    };
    const challenge2 = await serveSecretCrud(
      STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
      { requestId, decision: 'approve' },
      admin2SameJti,
      d
    );
    if (challenge2.status !== 'ok' || challenge2.approvalNonce === undefined) {
      throw new Error('second challenge failed');
    }
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_APPROVE_PATH,
        { requestId, approvalNonce: challenge2.approvalNonce },
        {
          ...admin2SameJti,
          decisionBinding: {
            action: 'secret_crud_approve',
            request_id: requestId,
            nonce: challenge2.approvalNonce,
          },
        },
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'approval_replayed' });
  });

  it('delete is requester-bound and fails closed when Axiom is unconfigured', async () => {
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
    await approveVia(d, 'admin-1', requestId);
    await approveVia(d, 'admin-2', requestId);
    // A super-admin who is not the requester cannot execute the delete.
    await expect(
      serveSecretCrud(STS_SECRET_CRUD_EXECUTE_DELETE_PATH, { requestId }, staff('admin-1'), d)
    ).resolves.toEqual({ status: 'refused', reason: 'not_requester' });
    // Nor can the delete approval authorize a blind write.
    await expect(
      serveSecretCrud(STS_SECRET_CRUD_OPEN_SLOT_PATH, { requestId }, staff('requester-delete'), d)
    ).resolves.toEqual({ status: 'refused', reason: 'operation_mismatch' });
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
        { requestId },
        staff('requester-delete'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'axiom_unavailable' });
  });

  /** Answers both Axiom queries of the delete gate with zero reads and a fresh watermark. */
  function stubAxiomOk(): void {
    const tabular = (field: string, value: unknown) =>
      JSON.stringify({
        status: { isPartial: false },
        tables: [{ name: '0', fields: [{ name: field }], columns: [[value]] }],
      });
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      const parsedBody: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
      const apl =
        typeof parsedBody === 'object' && parsedBody !== null && 'apl' in parsedBody
          ? String(parsedBody.apl)
          : '';
      return new Response(
        apl.includes('fresh_clean_sweeps')
          ? tabular('fresh_clean_sweeps', 1)
          : apl.includes('summarize signals')
            ? tabular('signals', 0)
            : apl.includes('summarize reads')
              ? tabular('reads', 0)
              : tabular('latest', new Date(NOW - 60_000).toISOString()),
        { status: 200 }
      );
    });
  }

  async function approvedDelete(d: SecretCrudDeps, folder: string, key: string): Promise<string> {
    const submitted = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        operation: 'delete',
        folder,
        key,
        reasonCode: 'decommission',
        ticketRef: 'PR#8',
      },
      staff('requester-delete'),
      d
    );
    if (submitted.status !== 'ok' || submitted.request === undefined) {
      throw new Error(`delete submit failed: ${JSON.stringify(submitted)}`);
    }
    await approveVia(d, 'admin-1', submitted.request.id);
    await approveVia(d, 'admin-2', submitted.request.id);
    return submitted.request.id;
  }

  it('delete scans, proves the 24h local tail of the canonical owner, then executes', async () => {
    const d = deps([entry('/workloads/fly-app', 'TAIL_KEY', 'stale-value')]);
    d.axiomToken = 't';
    const tails: Array<{ workload: string; sinceMs: number }> = [];
    d.deliveryTail = async (workload, _key, sinceMs) => {
      tails.push({ workload, sinceMs });
      return {
        deliveriesNamingKey: 0,
        unrelayed: 0,
        scannedAll: true,
        producerHighSeq: 0,
        scannedFromSeq: 1,
        scannedMaxSeq: 0,
      };
    };
    stubAxiomOk();
    try {
      const requestId = await approvedDelete(d, '/workloads/fly-app', 'TAIL_KEY');
      const result = await serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
        { requestId },
        staff('requester-delete'),
        d
      );
      expect(result.status).toBe('ok');
    } finally {
      vi.unstubAllGlobals();
    }
    // fly-app no longer declares the key, yet its own tail is still proven — over the
    // fixed 24 h local window, not Axiom's aggregate watermark.
    expect(tails).toEqual([{ workload: 'fly-app', sinceMs: NOW - 24 * 60 * 60 * 1000 }]);
  });

  it('a /shared delete also proves tails of workloads whose policies were removed', async () => {
    const d = deps([entry('/shared', 'ORPHAN_KEY', 'stale-value')], {
      knownWorkloads: ['gone-app'],
    });
    d.axiomToken = 't';
    const tailed: string[] = [];
    d.deliveryTail = async workload => {
      tailed.push(workload);
      return {
        deliveriesNamingKey: 0,
        unrelayed: 0,
        scannedAll: true,
        producerHighSeq: 0,
        scannedFromSeq: 1,
        scannedMaxSeq: 0,
      };
    };
    stubAxiomOk();
    try {
      const requestId = await approvedDelete(d, '/shared', 'ORPHAN_KEY');
      const result = await serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
        { requestId },
        staff('requester-delete'),
        d
      );
      expect(result.status).toBe('ok');
    } finally {
      vi.unstubAllGlobals();
    }
    expect(tailed.sort()).toEqual(['fly-app', 'gone-app']);
  });

  it('delete refuses when a scanned value still references the key', async () => {
    const entries = [
      entry('/templates', 'TPL', '${production.workloads.fly-app.REFERENCED_KEY}'),
      entry('/workloads/fly-app', 'REFERENCED_KEY', 'stale-value'),
    ];
    const d = deps(entries);
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'REFERENCED_KEY');
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
        { requestId },
        staff('requester-delete'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'still_referenced_in_policy' });
  });

  it('delete refuses when another folder imports the target folder', async () => {
    const d = deps([entry('/shared', 'ORPHAN_KEY', 'stale-value')], { imported: true });
    d.axiomToken = 't';
    stubAxiomOk();
    try {
      const requestId = await approvedDelete(d, '/shared', 'ORPHAN_KEY');
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
          { requestId },
          staff('requester-delete'),
          d
        )
      ).resolves.toEqual({ status: 'refused', reason: 'imported_by_folder' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a challenge issued for one decision cannot settle the other', async () => {
    const d = deps([]);
    const submitted = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        operation: 'update',
        folder: '/workloads/fly-app',
        key: 'APP_SECRET',
        reasonCode: 'key_rotation',
        ticketRef: 'PR#11',
      },
      staff('requester-replay'),
      d
    );
    if (submitted.status !== 'ok' || submitted.request === undefined) {
      throw new Error('decision submit failed');
    }
    const requestId = submitted.request.id;
    const admin = staff('admin-1', 'sts:secret-crud.approve');
    const challenge = await serveSecretCrud(
      STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
      { requestId, decision: 'reject' },
      admin,
      d
    );
    if (challenge.status !== 'ok' || challenge.approvalNonce === undefined) {
      throw new Error('decision challenge failed');
    }
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_APPROVE_PATH,
        { requestId, approvalNonce: challenge.approvalNonce },
        {
          ...admin,
          decisionBinding: {
            action: 'secret_crud_approve',
            request_id: requestId,
            nonce: challenge.approvalNonce,
          },
        },
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'approval_challenge_invalid' });
  });

  it('the broker answers the canonical challenge only to the uts caller', async () => {
    const d = deps([]);
    const submitted = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        operation: 'update',
        folder: '/workloads/fly-app',
        key: 'ORPHAN_CANDIDATE',
        reasonCode: 'key_rotation',
        ticketRef: 'PR#12',
      },
      staff('requester-replay'),
      d
    );
    if (submitted.status !== 'ok' || submitted.request === undefined) {
      throw new Error('broker submit failed');
    }
    const requestId = submitted.request.id;
    const admin = staff('admin-1', 'sts:secret-crud.approve');
    const challenge = await serveSecretCrud(
      STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
      { requestId, decision: 'reject' },
      admin,
      d
    );
    if (challenge.status !== 'ok' || challenge.approvalNonce === undefined) {
      throw new Error('broker challenge failed');
    }
    const nonceHash = await sha256Hex(challenge.approvalNonce);
    const bindingContext = (caller: string): ExecutionContext => {
      const ctx: Pick<ExecutionContext, 'props' | 'waitUntil' | 'passThroughOnException'> = {
        props: { caller },
        waitUntil: () => undefined,
        passThroughOnException: () => undefined,
      };
      return ctx as ExecutionContext;
    };
    await expect(
      new SecretsBroker(bindingContext('uts'), env).secretCrudChallenge({
        requestId,
        nonceHash,
      })
    ).resolves.toEqual({
      decision: 'reject',
      operation: 'update',
      environment: 'production',
      folder: '/workloads/fly-app',
      key: 'ORPHAN_CANDIDATE',
      approverSub: 'admin-1',
    });
    await expect(
      new SecretsBroker(bindingContext('o11y'), env).secretCrudChallenge({
        requestId,
        nonceHash,
      })
    ).resolves.toBeNull();
  });

  it('a /shared delete fails closed while the historical index is warming up', async () => {
    const d = deps([entry('/shared', 'ORPHAN_KEY_2', 'stale-value')], {
      knownWorkloads: ['gone-app'],
      indexedSinceMs: NOW,
    });
    d.axiomToken = 't';
    stubAxiomOk();
    try {
      const requestId = await approvedDelete(d, '/shared', 'ORPHAN_KEY_2');
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
          { requestId },
          staff('requester-delete'),
          d
        )
      ).resolves.toEqual({ status: 'refused', reason: 'historical_index_warming_up' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('writes are fenced out while a delete scan is in flight', async () => {
    const entries: CrudEntry[] = [entry('/workloads/fly-app', 'FENCE_KEY', 'stale-value')];
    const d = deps(entries);
    const gate = Promise.withResolvers<{
      status: 'fresh';
      referenced: boolean;
      imported: boolean;
      hidden: number;
    }>();
    let scanStarted = false;
    if (d.client === null) throw new Error('fence test needs a client');
    d.client.scanForDelete = () => {
      scanStarted = true;
      return gate.promise;
    };
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'FENCE_KEY');
    const deleting = serveSecretCrud(
      STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
      { requestId },
      staff('requester-delete'),
      d
    );
    for (let spins = 0; !scanStarted && spins < 200; spins += 1) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    expect(scanStarted).toBe(true);
    const devInput = {
      environment: 'dev' as const,
      folder: '/workloads/web',
      key: 'DEV_FENCE_KEY',
      value: 'plain-value',
      operation: 'create' as const,
    };
    await expect(
      serveSecretCrud(STS_SECRET_CRUD_DEV_WRITE_PATH, devInput, staff('requester-serve'), d)
    ).resolves.toEqual({ status: 'refused', reason: 'delete_in_progress' });
    gate.resolve({ status: 'fresh', referenced: false, imported: false, hidden: 0 });
    // The delete itself then fails closed at Axiom (unconfigured here); the fence is gone.
    await expect(deleting).resolves.toEqual({ status: 'refused', reason: 'axiom_unavailable' });
    await expect(
      serveSecretCrud(STS_SECRET_CRUD_DEV_WRITE_PATH, devInput, staff('requester-serve'), d)
    ).resolves.toMatchObject({ status: 'ok' });
  });

  it('an admitted in-flight write blocks the delete fence until it settles', async () => {
    const entries: CrudEntry[] = [entry('/workloads/fly-app', 'FENCE2_KEY', 'stale-value')];
    const d = deps(entries);
    const gate = Promise.withResolvers<{ status: 'ok'; version: number }>();
    let writeStarted = false;
    if (d.client === null) throw new Error('write fence test needs a client');
    d.client.writeSecretForCrud = () => {
      writeStarted = true;
      return gate.promise;
    };
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'FENCE2_KEY');
    const devInput = {
      environment: 'dev' as const,
      folder: '/workloads/web',
      key: 'DEV_FENCE2_KEY',
      value: 'plain',
      operation: 'create' as const,
    };
    const writing = serveSecretCrud(
      STS_SECRET_CRUD_DEV_WRITE_PATH,
      devInput,
      staff('requester-serve'),
      d
    );
    for (let spins = 0; !writeStarted && spins < 200; spins += 1) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    expect(writeStarted).toBe(true);
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
        { requestId },
        staff('requester-delete'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'write_in_progress' });
    gate.resolve({ status: 'ok', version: 1 });
    await expect(writing).resolves.toMatchObject({ status: 'ok' });
    // Claim released: the delete now gets past the fence (and fails closed at Axiom).
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
        { requestId },
        staff('requester-delete'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'axiom_unavailable' });
  });

  it('an uncertain write outcome holds its claim until the TTL expires', async () => {
    const entries: CrudEntry[] = [entry('/workloads/fly-app', 'FENCE3_KEY', 'stale-value')];
    const d = deps(entries);
    let currentNow = NOW;
    d.now = () => currentNow;
    if (d.client === null) throw new Error('uncertain test needs a client');
    d.client.writeSecretForCrud = async () => ({
      status: 'unreachable',
      detail: 'manager request timed out',
      uncertain: true,
    });
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'FENCE3_KEY');
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_DEV_WRITE_PATH,
        {
          environment: 'dev',
          folder: '/workloads/web',
          key: 'DEV_FENCE3_KEY',
          value: 'plain',
          operation: 'create',
        },
        staff('requester-serve'),
        d
      )
    ).resolves.toMatchObject({ status: 'unavailable' });
    // The write may still commit: its claim stays held, fencing the delete out.
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
        { requestId },
        staff('requester-delete'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'unresolved_write_pending' });
    // Even after the claim TTL expires, the persisted unresolved write blocks the delete.
    currentNow += 61_000;
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
        { requestId },
        staff('requester-delete'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'unresolved_write_pending' });
    // Infisical metadata now proves the write landed (version beyond versionBefore):
    // reconciliation clears the row and the delete proceeds to its Axiom gate.
    entries.push(entry('/workloads/web', 'DEV_FENCE3_KEY', 'landed'));
    currentNow += 61_000;
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
        { requestId },
        staff('requester-delete'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'axiom_unavailable' });
  });

  it('dev writes reject reference syntax before any Infisical call', async () => {
    const d = deps([]);
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_DEV_WRITE_PATH,
        {
          environment: 'dev',
          folder: '/workloads/web',
          key: 'DEV_REF_KEY',
          value: '${production.shared.SOME_KEY}',
          operation: 'create',
        },
        staff('requester-serve'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'reference_not_allowed' });
  });

  it('answers not_configured when the CRUD identity is unset', async () => {
    const d = deps([]);
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_LIST_METADATA_PATH,
        { environment: 'production' },
        staff('requester-serve'),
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

  it('never compares values before the slot claim (no equality oracle)', async () => {
    const entries: CrudEntry[] = [entry('/shared', 'SHARED_KEY', 'shared-value')];
    const d = deps(entries);
    const submitted = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        operation: 'create',
        folder: '/workloads/fly-app',
        key: 'ORPHAN_CANDIDATE',
        reasonCode: 'new_integration',
        ticketRef: 'PR#3',
      },
      staff('requester-serve'),
      d
    );
    if (submitted.status !== 'ok' || submitted.request === undefined) {
      throw new Error('oracle submit failed');
    }
    const requestId = submitted.request.id;
    await approveVia(d, 'admin-1', requestId);
    await approveVia(d, 'admin-2', requestId);
    // A wrong slot token must learn nothing about whether the value duplicates /shared.
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
        {
          requestId,
          slotToken: 'x'.repeat(43),
          value: 'shared-value',
          acknowledgeDuplicateOfShared: false,
        },
        staff('requester-serve'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'slot_invalid' });
  });

  it('approval decisions require the UTS step-up approve scope', async () => {
    const d = deps([]);
    const submitted = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        operation: 'create',
        folder: '/workloads/fly-app',
        key: 'SHARED_KEY',
        reasonCode: 'config_fix',
        ticketRef: 'PR#4',
      },
      staff('requester-serve'),
      d
    );
    if (submitted.status !== 'ok' || submitted.request === undefined) {
      throw new Error('scope submit failed');
    }
    // The challenge may ride the base staff scope, but the decision itself needs the
    // step-up-gated approve scope: a base-scope token is refused before the ledger moves.
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_APPROVE_PATH,
        { requestId: submitted.request.id, approvalNonce: 'x'.repeat(43) },
        staff('admin-1'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'step_up_stale' });
  });

  it('routes every declared path type', () => {
    const paths: SecretCrudPath[] = [...SECRET_CRUD_PATHS];
    expect(paths).toContain('/v1/internal/secret-crud/dev-export');
    expect(paths).toContain('/v1/internal/secret-crud/requests/approval-challenge');
  });
});
