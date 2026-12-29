import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import type * as StsContractsModule from '@kilocode/sts-contracts';
import {
  OCSF_API_ACTIVITY,
  SECRET_CRUD_EXECUTE_WRITE_ACTION,
  SECRET_CRUD_PATHS,
  SecretFolderSchema,
  secretCrudResultHttpStatus,
  STS_SECRET_CRUD,
  STS_SECRET_CRUD_APPROVE,
  STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
  STS_SECRET_CRUD_APPROVE_PATH,
  STS_SECRET_CRUD_DEV_DELETE_PATH,
  STS_SECRET_CRUD_DEV_EXPORT_PATH,
  STS_SECRET_CRUD_DEV_LIST_PATH,
  STS_SECRET_CRUD_DEV_READ_PATH,
  STS_SECRET_CRUD_DEV_WRITE_PATH,
  STS_SECRET_CRUD_REJECT_PATH,
  STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
  STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
  STS_SECRET_CRUD_LIST_METADATA_PATH,
  STS_SECRET_CRUD_LIST_REQUESTS_PATH,
  STS_SECRET_CRUD_OPEN_SLOT_PATH,
  STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
  STS_SECRET_CRUD_VALIDATE_CREATE_PATH,
  TOKEN_CLOCK_SKEW_SECONDS,
  type SecretCrudPath,
} from '@kilocode/sts-contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ACCESS_TOKEN_ALGORITHM, ACCESS_TOKEN_TYPE } from '@kilocode/sts-contracts';
import {
  FEED_HEAD_TYPE,
  UTS_FEED_KID_PREFIX,
  UTS_TOKEN_KID_PREFIX,
  type JwksSource,
  type RevocationFeedSource,
} from '@kilocode/verify';
import { UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { sha256Hex } from '@kilocode/worker-utils/sha256';
import { SignJWT, base64url, decodeJwt, exportJWK, generateKeyPair } from 'jose';
import { sql } from 'drizzle-orm';
import {
  getTableConfig,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from 'drizzle-orm/sqlite-core';
import { SecretsBroker } from '../../src/broker';
import {
  FolderCopySchema,
  ReferenceRowSchema,
  RefusedReferenceSchema,
} from '../../src/bundle/resolve';
import { SecretCrudDO, type CrudDoResult } from '../../src/dos/SecretCrudDO';
import { getBundleStub, getSecretCrudStub } from '../../src/dos/stubs';
import type { CrudEntry, ManagerEntry } from '../../src/infisical/client';
import { signManagerAssertion } from '../../src/infisical/sign-manager-assertion';
import type { Env, ManagerConfig, StsConfig } from '../../src/env';
import { loadPolicies } from '../../src/policy/load';
import { PublicTokenJwkSchema, type TokenJwk } from '../../src/tokens/key-ring';
import { handleSecretCrudRequest } from '../../src/secret-crud/http';
import type * as SecretCrudHttpModule from '../../src/secret-crud/http';
import type * as SecretCrudServeModule from '../../src/secret-crud/serve';
import type * as DosStubsModule from '../../src/dos/stubs';
import type * as StaffTokenModule from '../../src/secret-crud/staff-token';
import type * as AxiomModule from '../../src/secret-crud/axiom';
import type * as ConstantsModule from '../../src/constants';
import {
  axiomMaxSeqApl,
  checkAxiomZeroReads,
  deleteGateApl,
  readsFromAxiomResponse,
  relaySignalsApl,
  relaySweepApl,
  watermarkApl,
  watermarkFromAxiomResponse,
} from '../../src/secret-crud/axiom';
import {
  checkProductionValue,
  checkProductionWriteTarget,
  checkZeroPolicyRefs,
  gateForOperation,
  duplicateOfShared,
  readerWorkloads,
  valueReferencesSecret,
} from '../../src/secret-crud/gates';
import {
  BUNDLE_DELIVERED_EVENT_TYPE,
  bundleAuditStreamPrefix,
  bundleDeliveredEvent,
  bundleDeliveredSource,
  secretCrudEvent,
  stsSource,
  type SecretCrudAuditAction,
} from '../../src/audit/events';
import { projectBundleDeliveredKeys } from '../../src/audit/log';
import {
  formatSharedRefSource,
  parseSharedRefSource,
  UNKNOWN_SECRET_SOURCE,
} from '../../src/types';
import {
  AUDIT_TABLE_SPECS,
  auditEvent,
  auditPrune,
  auditWatermark,
  sqliteTableSpec,
} from '../../src/db/audit-tables';
import {
  secretCrudAttemptedAction,
  secretCrudRequiredScope,
  secretCrudTargetEnvironment,
  serveSecretCrud,
  type SecretCrudDeps,
} from '../../src/secret-crud/serve';
import {
  STAFF_SCOPES,
  approverRefusal,
  isStaffScope,
  staffScopeRequiresDecisionBinding,
  verifyStaffTokenWith,
  type StaffIdentity,
} from '../../src/secret-crud/staff-token';
import {
  applyApproval,
  applyClaimDelete,
  applyConsumeSlot,
  applyExecuted,
  applyOpenSlot,
  applyReject,
  decisionRefusal,
  expireIfStale,
  applyReleaseDeleteClaim,
  applyReleaseExecution,
  type SecretChangeRow,
} from '../../src/secret-crud/state';
import { runWithTraceContext } from '../../src/trace';
import { resetBundleObject, resetSecretCrudObject } from './reset';
import {
  createSecretCrudHarness,
  ledgerWith,
  makeSigner,
  signToken,
  type TestSigner,
} from './secret-crud-support';
import { config, env, fixtureBrokerEnv, fixtureBrokerProof } from './test-env';

const policiesIndex = loadPolicies({
  'fly-app.yaml': `
workload: fly-app
environments: [production]
identity:
  kind: fly-oidc
  org: acme
  orgId: '1111'
  app: fly-app
  appId: '2222'
secrets: [APP_SECRET, SHARED_KEY, ORPHAN_CANDIDATE, BROKER_KEY, SCOPE_KEY, APPROVE_SCOPE_KEY, REVOKED_APPROVER_KEY]
`,
});
const policies = policiesIndex.forEnvironment('production');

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
    rejectedBySub: null,
    claimAttemptId: null,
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

  it('shared folder: refuses every automated mutation on the reserved group folder, member or not', () => {
    // Proposal goes through gateForOperation; execution re-checks checkZeroPolicyRefs for
    // deletes and checkProductionWriteTarget for writes. The group folder has no owning
    // workload, so zero references can never be proven for it.
    expect(checkZeroPolicyRefs(policies, '/workloads/kwf', 'KWF_GITHUB_REPO_TOKEN')).toEqual({
      ok: false,
      reason: 'still_referenced_in_policy',
    });
    expect(checkZeroPolicyRefs([], '/workloads/kwf', 'KWF_GITHUB_REPO_TOKEN')).toEqual({
      ok: false,
      reason: 'still_referenced_in_policy',
    });
    expect(gateForOperation(policies, 'delete', '/workloads/kwf', 'KWF_GITHUB_REPO_TOKEN')).toEqual(
      {
        ok: false,
        reason: 'still_referenced_in_policy',
      }
    );
    expect(checkProductionWriteTarget(policies, '/workloads/kwf', 'KWF_GITHUB_REPO_TOKEN')).toEqual(
      {
        ok: false,
        reason: 'folder_not_canonical_owner',
      }
    );
    expect(gateForOperation(policies, 'create', '/workloads/kwf', 'KWF_GITHUB_REPO_TOKEN')).toEqual(
      {
        ok: false,
        reason: 'folder_not_canonical_owner',
      }
    );
    expect(gateForOperation(policies, 'update', '/workloads/kwf', 'KWF_GITHUB_REPO_TOKEN')).toEqual(
      {
        ok: false,
        reason: 'folder_not_canonical_owner',
      }
    );
  });

  it('shared folder: a group source is delivered as group and projects out of own-folder evidence only', () => {
    const event = bundleDeliveredEvent({
      environment: 'production',
      workload: 'kwf-janitor',
      etag: '"etag"',
      stale: false,
      secrets: [
        { name: 'GROUP_KEY', version: 1, source: 'group' },
        { name: 'OWN_KEY', version: 1, source: 'own' },
        { name: 'SHARED_KEY', version: 1, source: 'shared' },
        { name: 'LEGACY_KEY', version: 1 },
      ],
      missing: [],
      run: null,
    });
    expect(event.data.attributes).toMatchObject({
      sources: ['group', 'own', 'shared', 'unknown'],
    });
    // Group (like shared) is not own-folder evidence; absent provenance still is (fail
    // closed). The broad tier keeps every key, group included.
    expect(projectBundleDeliveredKeys(event)).toEqual(
      expect.arrayContaining([
        { key: 'GROUP_KEY', ownFolder: 0 },
        { key: 'OWN_KEY', ownFolder: 1 },
        { key: 'SHARED_KEY', ownFolder: 0 },
        { key: 'LEGACY_KEY', ownFolder: 1 },
      ])
    );
  });

  it('accepts a shared key only if a declaring policy permits shared storage', () => {
    const local = policies.map(policy => ({ ...policy, localOnlySecrets: ['SHARED_KEY'] }));
    expect(checkProductionWriteTarget(local, '/shared', 'SHARED_KEY')).toMatchObject({ ok: false });
    expect(checkProductionWriteTarget([...local, ...policies], '/shared', 'SHARED_KEY')).toEqual({
      ok: true,
    });
  });

  it.each(['/ci/', '/workloads/'])('bounds the folder segment under %s', prefix => {
    expect(SecretFolderSchema.safeParse(prefix + 'a'.repeat(63)).success).toBe(true);
    expect(SecretFolderSchema.safeParse(prefix + 'a'.repeat(64)).success).toBe(false);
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
      referencedByInfisicalValue(dotWorkloads, '/workloads/fly-app', 'APP_SECRET', 'development')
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

  it('normalizes empty folder segments and unclosed earlier references', () => {
    const target = {
      targetEnvironmentSlug: 'production',
      targetFolder: '/shared',
      targetKey: 'TEST_KEY',
    } as const;
    // `${production..shared.TEST_KEY}` and `${production.shared..TEST_KEY}` normalize the way
    // Infisical's `path.posix.join` normalizes empty dot segments.
    for (const value of ['${production..shared.TEST_KEY}', '${production.shared...TEST_KEY}']) {
      expect(
        valueReferencesSecret({
          entryEnvironmentSlug: 'dev',
          entry: entry('/workloads/web', 'ALIAS', value),
          ...target,
        })
      ).toBe(true);
    }
    // An unclosed earlier `${` must not swallow the later, valid reference.
    expect(
      valueReferencesSecret({
        entryEnvironmentSlug: 'dev',
        entry: entry('/workloads/web', 'ALIAS', '${x ${production.shared.TEST_KEY}'),
        ...target,
      })
    ).toBe(true);
    // A trailing dot names the empty key after it, not TEST_KEY: the key segment is read
    // before empty segments are dropped, so this is not a reference to the target.
    expect(
      valueReferencesSecret({
        entryEnvironmentSlug: 'dev',
        entry: entry('/workloads/web', 'ALIAS', '${production.shared.TEST_KEY.}'),
        ...target,
      })
    ).toBe(false);
  });

  it.each([
    ['${shared.TEST_KEY}', '/shared', true],
    ['${shared/TEST_KEY}', '/shared', true],
    ['${/shared/TEST_KEY}', '/shared', true],
    ['${/shared.TEST_KEY}', '/shared', true],
    ['${workloads.web.TEST_KEY}', '/workloads/web', true],
    ['${workloads.other.TEST_KEY}', '/workloads/web', false],
    ['${shared.TEST_KEY_2}', '/shared', false],
  ])('reads the bare folder reference %s against %s', (value, folder, expected) => {
    expect(
      referencedByInfisicalValue(
        [entry('/workloads/api', 'ALIAS', value)],
        folder,
        'TEST_KEY',
        'production'
      )
    ).toBe(expected);
  });

  it('counts the bare grammar in another environment only for an importing folder', () => {
    const target = {
      targetEnvironmentSlug: 'production',
      targetFolder: '/shared',
      targetKey: 'TEST_KEY',
    } as const;
    const entryPoint = entry('/workloads/web', 'HOST', '${TEST_KEY}');
    expect(
      valueReferencesSecret({
        entryEnvironmentSlug: 'dev',
        entry: entryPoint,
        ...target,
      })
    ).toBe(false);
    expect(
      valueReferencesSecret({
        entryEnvironmentSlug: 'dev',
        entry: entryPoint,
        ...target,
        relativeToTargetFolder: true,
      })
    ).toBe(true);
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

  it('a local-only alias key refuses every CRUD write; references are never written', () => {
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
    const base = { folder: '/workloads/alias-app', key: 'ALIASED_KEY' };
    // A plain value would change what the resolver serves for the alias.
    expect(checkProductionValue(aliasPolicies, { ...base, value: 'rotated-plain' })).toEqual({
      ok: false,
      reason: 'invalid_reference_value',
    });
    // And CRUD never writes a reference: rotating the alias means rotating /shared.
    expect(
      checkProductionValue(aliasPolicies, { ...base, value: '${production.shared.SHARED_KEY}' })
    ).toEqual({ ok: false, reason: 'reference_not_allowed' });
  });

  it('a /shared alias target cannot be written into a workload folder that does not declare it', () => {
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
environmentGrants:
  production:
    aliases: { ALIASED_KEY: SHARED_ONLY_KEY }
`,
    }).forEnvironment('production');
    // SHARED_ONLY_KEY is only an alias TARGET: writable at /shared, never as an own-folder key.
    expect(
      checkProductionWriteTarget(aliasPolicies, '/workloads/alias-app', 'SHARED_ONLY_KEY')
    ).toEqual({ ok: false, reason: 'undeclared_in_production_policy' });
    expect(checkProductionWriteTarget(aliasPolicies, '/shared', 'SHARED_ONLY_KEY')).toEqual({
      ok: true,
    });
    // The alias NAME stays an own-folder key and never authorizes a `/shared` write or delete block.
    expect(
      checkProductionWriteTarget(aliasPolicies, '/workloads/alias-app', 'ALIASED_KEY')
    ).toEqual({ ok: true });
    expect(checkProductionWriteTarget(aliasPolicies, '/shared', 'ALIASED_KEY')).toEqual({
      ok: false,
      reason: 'undeclared_in_production_policy',
    });
    expect(checkZeroPolicyRefs(aliasPolicies, '/shared', 'ALIASED_KEY')).toEqual({ ok: true });
  });

  it('production values are literals only', () => {
    const base = { folder: '/workloads/fly-app', key: 'APP_SECRET' };
    expect(checkProductionValue(policies, { ...base, value: 'plain-value' })).toEqual({
      ok: true,
    });
    for (const value of [
      '${production.shared.SHARED_KEY}',
      '${SHARED_KEY}',
      'x-${production.shared.SHARED_KEY}',
    ]) {
      expect(checkProductionValue(policies, { ...base, value })).toEqual({
        ok: false,
        reason: 'reference_not_allowed',
      });
    }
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
    const refused = { path: '/workloads', name: 'REF', version: 1 };
    expect(RefusedReferenceSchema.safeParse(refused).success).toBe(true);
    expect(RefusedReferenceSchema.safeParse({ ...refused, extra: true }).success).toBe(false);
    const row = { ...refused, target: null };
    expect(ReferenceRowSchema.safeParse(row).success).toBe(true);
    expect(ReferenceRowSchema.safeParse({ ...row, updatedAt: 'x' }).success).toBe(false);
  });
});

describe('secret-crud approval state machine', () => {
  const now = 100_000;
  const ADMINS = ['admin-1', 'admin-2', 'admin-3'] as const;

  it('refuses self-approval; one approval from another super-admin opens the slot window', () => {
    expect(applyApproval(baseRow(), 'requester', now, ADMINS)).toEqual({
      ok: false,
      reason: 'self_approval',
    });
    const first = applyApproval(baseRow(), 'admin-1', now, ADMINS);
    if (!first.ok) throw new Error('first approval refused');
    expect(first.fullyApproved).toBe(true);
    expect(first.row).toMatchObject({
      approver1Sub: 'admin-1',
      approver1At: now,
      approver2Sub: null,
      approver2At: null,
    });
    expect(first.row.status).toBe('approved_awaiting_write');
    expect(first.row.slotExpiresAt).toBe(now + 8 * 60 * 60 * 1000);
    // A second approval lands on a settled row, not a duplicate vote.
    expect(applyApproval(first.row, 'admin-2', now, ADMINS)).toEqual({
      ok: false,
      reason: 'request_not_pending',
    });
  });

  it('a live super-admin completes a legacy pending row whose first voter was removed', () => {
    const legacy = baseRow({ approver1Sub: 'admin-1', approver1At: now });
    // admin-1 is no longer an admin: admin-2's vote replaces their void vote and, under
    // the one-approval quorum, completes the request instead of leaving it pending.
    const completed = applyApproval(legacy, 'admin-2', now, ['admin-2', 'admin-3']);
    if (!completed.ok) throw new Error('replacement approval refused');
    expect(completed.fullyApproved).toBe(true);
    expect(completed.row).toMatchObject({
      status: 'approved_awaiting_write',
      approver1Sub: 'admin-2',
      approver2Sub: null,
      approver2At: null,
    });
    expect(completed.row.slotExpiresAt).toBe(now + 8 * 60 * 60 * 1000);
  });

  it('refuses every execution path once a recorded approver leaves the allowlist', () => {
    const approved = baseRow({
      status: 'approved_awaiting_write',
      approver1Sub: 'admin-1',
      approver2Sub: 'admin-2',
      slotExpiresAt: now + 8 * 60 * 60 * 1000,
    });
    const onlyAdmin2 = ['admin-2', 'admin-3'];
    expect(applyOpenSlot(approved, 'requester', 'hash', now, onlyAdmin2)).toEqual({
      ok: false,
      reason: 'approver_revoked',
    });
    const opened = applyOpenSlot(approved, 'requester', 'hash', now, ADMINS);
    if (!opened.ok) throw new Error('open refused');
    expect(applyConsumeSlot(opened.row, 'requester', 'hash', now, onlyAdmin2)).toEqual({
      ok: false,
      reason: 'approver_revoked',
    });
    const deleteApproved = baseRow({
      operation: 'delete',
      status: 'approved_awaiting_write',
      approver1Sub: 'admin-1',
      approver2Sub: 'admin-2',
      slotExpiresAt: now + 8 * 60 * 60 * 1000,
    });
    expect(applyClaimDelete(deleteApproved, 'requester', now, 'attempt-1', onlyAdmin2)).toEqual({
      ok: false,
      reason: 'approver_revoked',
    });
    // The same refusal binds a row approved under the one-approval quorum, where the
    // sole approver is the only recorded vote.
    const soleApproved = baseRow({
      status: 'approved_awaiting_write',
      approver1Sub: 'admin-1',
      approver2Sub: null,
      slotExpiresAt: now + 8 * 60 * 60 * 1000,
    });
    expect(applyOpenSlot(soleApproved, 'requester', 'hash', now, onlyAdmin2)).toEqual({
      ok: false,
      reason: 'approver_revoked',
    });
    const soleDelete = baseRow({
      operation: 'delete',
      status: 'approved_awaiting_write',
      approver1Sub: 'admin-1',
      approver2Sub: null,
      slotExpiresAt: now + 8 * 60 * 60 * 1000,
    });
    expect(applyClaimDelete(soleDelete, 'requester', now, 'attempt-1', onlyAdmin2)).toEqual({
      ok: false,
      reason: 'approver_revoked',
    });
  });

  it('reopening an unconsumed slot replaces the token hash and keeps one consumption', () => {
    const approved = baseRow({
      status: 'approved_awaiting_write',
      approver1Sub: 'admin-1',
      approver2Sub: 'admin-2',
      slotExpiresAt: now + 8 * 60 * 60 * 1000,
    });
    const first = applyOpenSlot(approved, 'requester', 'hash-1', now, ADMINS);
    if (!first.ok) throw new Error('first open refused');
    const second = applyOpenSlot(first.row, 'requester', 'hash-2', now, ADMINS);
    if (!second.ok) throw new Error('reopen refused');
    expect(second.row.slotTokenHash).toBe('hash-2');
    expect(second.row.slotOpenCount).toBe(2);
    // Only the newest token works; the replaced token is dead.
    expect(applyConsumeSlot(second.row, 'requester', 'hash-1', now, ADMINS)).toEqual({
      ok: false,
      reason: 'slot_invalid',
    });
    const claimed = applyConsumeSlot(second.row, 'requester', 'hash-2', now, ADMINS);
    if (!claimed.ok) throw new Error('consume refused');
    expect(claimed.row.status).toBe('executing');
    // After the one execution, no later open can reissue a slot.
    const executed = applyExecuted(claimed.row, { infisicalVersion: 7 }, now);
    expect(applyOpenSlot(executed, 'requester', 'hash-3', now, ADMINS)).toEqual({
      ok: false,
      reason: 'slot_consumed',
    });
  });

  it('slot is requester-bound, single-use, claims executing, and expires after 8 hours', () => {
    const approved = baseRow({
      status: 'approved_awaiting_write',
      approver1Sub: 'admin-1',
      approver2Sub: 'admin-2',
      slotExpiresAt: now + 8 * 60 * 60 * 1000,
    });
    expect(applyOpenSlot(approved, 'someone-else', 'hash', now, ADMINS)).toEqual({
      ok: false,
      reason: 'not_requester',
    });
    const opened = applyOpenSlot(approved, 'requester', 'hash-1', now, ADMINS);
    if (!opened.ok) throw new Error('open refused');
    const claimed = applyConsumeSlot(opened.row, 'requester', 'hash-1', now, ADMINS);
    if (!claimed.ok) throw new Error('consume refused');
    expect(claimed.row.status).toBe('executing');
    // While executing, no second slot opens and no second claim starts.
    expect(applyOpenSlot(claimed.row, 'requester', 'hash-2', now, ADMINS)).toEqual({
      ok: false,
      reason: 'already_executing',
    });
    expect(applyConsumeSlot(claimed.row, 'requester', 'hash-1', now, ADMINS)).toEqual({
      ok: false,
      reason: 'already_executing',
    });
    // Only the attempt that owns the claim can release it back to awaiting write.
    const claimedRow = { ...claimed.row, claimAttemptId: 'attempt-1' };
    expect(applyReleaseExecution(claimedRow, 'attempt-2', now)).toEqual({
      ok: false,
      reason: 'request_not_awaiting_write',
    });
    expect(applyReleaseExecution(claimedRow, '', now)).toEqual({
      ok: false,
      reason: 'request_not_awaiting_write',
    });
    expect(
      applyReleaseExecution({ ...claimedRow, claimAttemptId: null }, 'attempt-1', now)
    ).toEqual({
      ok: false,
      reason: 'request_not_awaiting_write',
    });
    const released = applyReleaseExecution(claimedRow, 'attempt-1', now);
    if (!released.ok) throw new Error('release refused');
    expect(released.row.status).toBe('approved_awaiting_write');
    expect(released.row.slotTokenHash).toBeNull();
    // The slot stays open until the last millisecond of the 8-hour window, then expires.
    const slotEnd = now + 8 * 60 * 60 * 1000;
    expect(applyOpenSlot(approved, 'requester', 'hash-2', slotEnd - 1, ADMINS).ok).toBe(true);
    expect(applyOpenSlot(approved, 'requester', 'hash-2', slotEnd, ADMINS)).toEqual({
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
      slotExpiresAt: now + 8 * 60 * 60 * 1000,
      slotTokenHash: 'hash-1',
    });
    expect(applyOpenSlot(deleteApproved, 'requester', 'hash', now, ADMINS)).toEqual({
      ok: false,
      reason: 'operation_mismatch',
    });
    expect(applyConsumeSlot(deleteApproved, 'requester', 'hash-1', now, ADMINS)).toEqual({
      ok: false,
      reason: 'operation_mismatch',
    });
    const writeApproved = baseRow({
      status: 'approved_awaiting_write',
      slotExpiresAt: now + 8 * 60 * 60 * 1000,
    });
    expect(applyClaimDelete(writeApproved, 'requester', now, 'attempt-1', ADMINS)).toEqual({
      ok: false,
      reason: 'operation_mismatch',
    });
    // Delete claims are requester-bound.
    expect(applyClaimDelete(deleteApproved, 'admin-1', now, 'attempt-1', ADMINS)).toEqual({
      ok: false,
      reason: 'not_requester',
    });
    const claimed = applyClaimDelete(deleteApproved, 'requester', now, 'attempt-1', ADMINS);
    if (!claimed.ok) throw new Error('delete claim refused');
    expect(claimed.row.status).toBe('executing');
    expect(
      applyClaimDelete(deleteApproved, 'requester', now + 8 * 60 * 60 * 1000, 'attempt-1', ADMINS)
    ).toEqual({
      ok: false,
      reason: 'slot_expired',
    });
    // Only the attempt that owns the claim can release an unstarted execution.
    expect(applyReleaseDeleteClaim(claimed.row, 'attempt-2', now)).toEqual({
      ok: false,
      reason: 'request_not_awaiting_write',
    });
    const released = applyReleaseDeleteClaim(claimed.row, 'attempt-1', now);
    if (!released.ok) throw new Error('release refused');
    expect(released.row.status).toBe('approved_awaiting_write');
    expect(released.row.claimAttemptId).toBeNull();
  });

  it('decisionRefusal is the single eligibility rule for approve and reject', () => {
    const pending = baseRow({ requesterSub: 'requester' });
    const approved = baseRow({ status: 'approved_awaiting_write', requesterSub: 'requester' });
    const claimed = baseRow({ status: 'executing', requesterSub: 'requester' });
    expect(decisionRefusal(pending, 'admin-1', 'approve', ADMINS)).toBeNull();
    expect(decisionRefusal(approved, 'admin-1', 'approve', ADMINS)).toBe('request_not_pending');
    expect(decisionRefusal(approved, 'admin-1', 'reject')).toBeNull();
    expect(decisionRefusal(claimed, 'admin-1', 'reject')).toBe('request_not_pending');
    expect(decisionRefusal(pending, 'requester', 'approve', ADMINS)).toBe('self_approval');
    expect(decisionRefusal(approved, 'requester', 'reject')).toBe('self_approval');
    expect(decisionRefusal(pending, 'admin-removed', 'approve', ADMINS)).toBe('not_super_admin');
  });

  it('a rejection records the rejecting super-admin', () => {
    const rejected = applyReject(baseRow(), 'admin-2', now);
    if (!rejected.ok) throw new Error('reject refused');
    expect(rejected.row.status).toBe('rejected');
    expect(rejected.row.rejectedBySub).toBe('admin-2');
    expect(applyReject(baseRow(), 'requester', now)).toEqual({
      ok: false,
      reason: 'self_approval',
    });
  });

  it('a super-admin other than the requester revokes an approved slot before its claim', () => {
    const approved = baseRow({
      status: 'approved_awaiting_write',
      approver1Sub: 'admin-1',
      slotExpiresAt: now + 8 * 60 * 60 * 1000,
      slotTokenHash: 'hash-1',
      slotOpenCount: 1,
    });
    expect(applyReject(approved, 'requester', now)).toEqual({
      ok: false,
      reason: 'self_approval',
    });
    const revoked = applyReject(approved, 'admin-2', now);
    if (!revoked.ok) throw new Error('revoke refused');
    expect(revoked.row).toMatchObject({
      status: 'rejected',
      rejectedBySub: 'admin-2',
      slotTokenHash: null,
      slotExpiresAt: null,
    });
    // The revoked slot is dead: no reopen and no claim with the token issued before.
    expect(applyOpenSlot(revoked.row, 'requester', 'hash-2', now, ADMINS)).toEqual({
      ok: false,
      reason: 'request_not_awaiting_write',
    });
    expect(applyConsumeSlot(revoked.row, 'requester', 'hash-1', now, ADMINS)).toEqual({
      ok: false,
      reason: 'request_not_awaiting_write',
    });
    // Once the write is claimed, the approval can no longer be revoked.
    const claimed = applyConsumeSlot(approved, 'requester', 'hash-1', now, ADMINS);
    if (!claimed.ok) throw new Error('consume refused');
    expect(applyReject(claimed.row, 'admin-2', now)).toEqual({
      ok: false,
      reason: 'request_not_pending',
    });
  });

  it('expires a legacy delete approval 8 hours after its approval when it stores no slot expiry', () => {
    const legacyDelete = baseRow({
      operation: 'delete',
      status: 'approved_awaiting_write',
      approver1Sub: 'admin-1',
      approver1At: now,
      slotExpiresAt: null,
    });
    const deadline = now + 8 * 60 * 60 * 1000;
    expect(expireIfStale(legacyDelete, deadline - 1).status).toBe('approved_awaiting_write');
    expect(expireIfStale(legacyDelete, deadline).status).toBe('expired');
    expect(applyClaimDelete(legacyDelete, 'requester', deadline, 'attempt-1', ADMINS)).toEqual({
      ok: false,
      reason: 'slot_expired',
    });
    // A stored slot expiry later than the approval window never extends it either.
    const extended = { ...legacyDelete, slotExpiresAt: deadline + 60_000 };
    expect(expireIfStale(extended, deadline).status).toBe('expired');
  });

  it('expires exactly at the shared boundary (slotExpiresAt === now)', () => {
    const awaiting = baseRow({
      status: 'approved_awaiting_write',
      approver1Sub: 'admin-1',
      approver2Sub: 'admin-2',
      slotExpiresAt: now,
    });
    expect(expireIfStale(awaiting, now).status).toBe('expired');
    expect(expireIfStale(awaiting, now - 1).status).toBe('approved_awaiting_write');
    // A stuck execution fails 15 minutes after its claim, however much slot time remains.
    const executing = baseRow({
      status: 'executing',
      updatedAt: now,
      slotExpiresAt: now + 8 * 60 * 60 * 1000,
    });
    expect(expireIfStale(executing, now + 15 * 60 * 1000 - 1).status).toBe('executing');
    expect(expireIfStale(executing, now + 15 * 60 * 1000)).toMatchObject({
      status: 'failed',
      failureCode: 'execution_interrupted',
    });
    // A claim made at the end of the slot window still gets the whole grace from its claim.
    const lateClaim = now + 8 * 60 * 60 * 1000 - 1;
    const opened = applyOpenSlot(
      { ...executing, status: 'approved_awaiting_write', approver1Sub: 'admin-1' },
      'requester',
      'hash-late',
      lateClaim,
      ADMINS
    );
    if (!opened.ok) throw new Error('late open refused');
    const claimed = applyConsumeSlot(opened.row, 'requester', 'hash-late', lateClaim, ADMINS);
    if (!claimed.ok) throw new Error('late consume refused');
    expect(expireIfStale(claimed.row, lateClaim + 15 * 60 * 1000 - 1).status).toBe('executing');
    expect(expireIfStale(claimed.row, lateClaim + 15 * 60 * 1000).status).toBe('failed');
    // The slot claim itself refuses at the same boundary.
    expect(applyOpenSlot(awaiting, 'requester', 'hash', now, ADMINS)).toEqual({
      ok: false,
      reason: 'slot_expired',
    });
  });

  it('expires a pending request after 72h, with no shorter lone-approval expiry', () => {
    const pending = baseRow({ createdAt: now });
    expect(expireIfStale(pending, now + 72 * 60 * 60 * 1000).status).toBe('expired');
    expect(expireIfStale(pending, now + 72 * 60 * 60 * 1000 - 1).status).toBe('pending_approvals');
    // A legacy pending row carrying one early vote stays live until the same 72h bound.
    const first = baseRow({ createdAt: now, approver1Sub: 'admin-1', approver1At: now });
    expect(expireIfStale(first, now + 24 * 60 * 60 * 1000).status).toBe('pending_approvals');
    const completed = applyApproval(first, 'admin-2', now + 24 * 60 * 60 * 1000, ADMINS);
    if (!completed.ok) throw new Error('approval after 24h refused');
    expect(completed.row.status).toBe('approved_awaiting_write');
    // An approval landing at the 72h boundary is refused as no longer pending.
    expect(applyApproval(first, 'admin-2', now + 72 * 60 * 60 * 1000, ADMINS)).toEqual({
      ok: false,
      reason: 'request_not_pending',
    });
  });
});

describe('axiom delete gate', () => {
  it('derives DELETE_EVIDENCE_WINDOW_HOURS from REVALIDATION_AUDIT_INTERVAL_MS', async () => {
    const customIntervalMs = 48 * 60 * 60 * 1000;
    const actual = await vi.importActual<typeof ConstantsModule>('../../src/constants');
    vi.doMock('../../src/constants', () => ({
      ...actual,
      REVALIDATION_AUDIT_INTERVAL_MS: customIntervalMs,
    }));
    try {
      const moduleSpecifier = '../../src/secret-crud/axiom?revalidation-interval-drift';
      const mockedAxiom = (await import(/* @vite-ignore */ moduleSpecifier)) as typeof AxiomModule;
      expect(mockedAxiom.DELETE_EVIDENCE_WINDOW_HOURS).toBe(768);
      expect(mockedAxiom.deleteGateApl('/team', 'KEY', 'production')).toContain('ago(768h)');
      expect(mockedAxiom.relaySignalsApl('production')).toContain('ago(768h)');
    } finally {
      vi.doUnmock('../../src/constants');
    }
  });

  it('counts terminal relay signals across 744h and custody registration failures across 3h', () => {
    expect(relaySignalsApl('production')).toBe(
      [
        `['cloudflare-logpush']`,
        `| where _time > ago(744h)`,
        `| where ScriptName == 'audit-relay'`,
        `| project _time, Logs`,
        `| mv-expand Logs`,
        `| extend raw_message = tostring(Logs.Message[0]), log_time = _time`,
        `| where contains_cs(raw_message, 'sts:production:bundle:')`,
        `| where contains_cs(raw_message, 'audit_relay.dead_letter_axiom_owed') or contains_cs(raw_message, 'audit_relay.sequence_hole') or contains_cs(raw_message, 'audit_relay.hole_check_failed') or contains_cs(raw_message, 'audit_relay.batch_delivery_lost') or contains_cs(raw_message, 'audit_relay.dead_letter_archived') or contains_cs(raw_message, 'audit_relay.dead_letter_backup_held') or contains_cs(raw_message, 'audit_relay.custody_register_failed')`,
        `| extend event = parse_json(raw_message)`,
        `| where tostring(event.stream) startswith 'sts:production:bundle:'`,
        `| summarize signals = countif(tostring(event.event) in ('audit_relay.dead_letter_axiom_owed', 'audit_relay.sequence_hole', 'audit_relay.hole_check_failed', 'audit_relay.batch_delivery_lost', 'audit_relay.dead_letter_archived', 'audit_relay.dead_letter_backup_held') or (tostring(event.event) == 'audit_relay.custody_register_failed' and log_time > ago(3h)))`,
      ].join(' ')
    );
  });

  it('checks freshness and cleanliness on the newest sweep by event time, not ingestion time', async () => {
    const cutoff = Date.parse('2026-12-08T10:00:00.000Z');
    const expected = [
      `['cloudflare-logpush']`,
      `| where _time > ago(3h)`,
      `| where ScriptName == 'audit-relay'`,
      `| project Logs`,
      `| mv-expand Logs`,
      `| extend raw_message = tostring(Logs.Message[0]), sweep_ms = tolong(Logs.TimestampMs)`,
      `| where contains_cs(raw_message, 'audit_relay.hole_sweep')`,
      `| extend event = parse_json(raw_message)`,
      `| where tostring(event.event) == 'audit_relay.hole_sweep'`,
      `| where isnotnull(sweep_ms)`,
      `| top 1 by sweep_ms desc`,
      `| extend clean = sweep_ms >= ${cutoff} and toint(event.failures) == 0 and toint(event.hot_copy_parked) == 0 and toint(event.dead_letter_axiom_owed) == 0 and toint(event.direct_axiom_pending) == 0 and toint(event.incomplete_scans) == 0 and toint(event.sequence_holes) == 0`,
      `| summarize fresh_clean_sweeps = countif(clean)`,
    ].join(' ');
    const clean = fetcherFor(0, NOW - 60_000);
    const fetcher = vi.fn<typeof fetch>((_input, init) => clean('', init));
    await expect(
      checkAxiomZeroReads({
        endpoint: 'https://axiom.test/v1/query/_apl',
        token: 't',
        folder: '/shared',
        key: 'K',
        stsEnvironment: 'production',
        fetcher,
        now: NOW,
      })
    ).resolves.toMatchObject({ ok: true });
    const bodies = fetcher.mock.calls.map(([, init]) =>
      JSON.parse(typeof init?.body === 'string' ? init.body : '{}')
    );
    expect(bodies).toContainEqual(expect.objectContaining({ apl: expected }));
  });

  it('parameterizes dataset and relay script by deployment and matches array elements exactly', () => {
    const delivered = bundleDeliveredEvent({
      environment: 'production',
      workload: 'fly-app',
      etag: 'etag-1',
      stale: false,
      secrets: [],
      missing: [],
      run: null,
    });
    expect(delivered.source).toBe(stsSource('production'));
    expect(delivered.type).toBe(BUNDLE_DELIVERED_EVENT_TYPE);

    const prod = deleteGateApl('/shared', 'SHARED_KEY', 'production');
    expect(prod).toContain(`['kilo-audit']`);
    expect(prod).toContain(`source == '${delivered.source}'`);
    expect(prod).toContain(`type == '${delivered.type}'`);
    expect(watermarkApl('production')).toContain(`source == '${delivered.source}'`);
    expect(watermarkApl('production')).toContain(`type == '${delivered.type}'`);
    expect(axiomMaxSeqApl('production')).toContain(`source == '${delivered.source}'`);
    expect(axiomMaxSeqApl('production')).toContain(`type == '${delivered.type}'`);
    expect(prod).toContain('mv-expand named');
    expect(prod).toContain(`tostring(named) startswith 'SHARED_KEY:'`);
    expect(prod).toContain(`tostring(named) == 'ref:/shared/SHARED_KEY'`);
    expect(prod).not.toContain(`contains '"SHARED_KEY:'`);

    const development = deleteGateApl('/shared', 'SHARED_KEY', 'development');
    expect(development).toContain(`['kilo-audit-development']`);
    expect(development).toContain(`source == 'kilo:sts:development'`);
    expect(relaySignalsApl('development')).toContain(`ScriptName == 'audit-relay-development'`);
    // Deletion-gate filters stay aligned with the bundle streams producers emit.
    for (const environment of ['development', 'production'] as const) {
      const prefix = bundleAuditStreamPrefix(environment);
      expect(prefix).toBe(`sts:${environment}:bundle:`);
      const apl = relaySignalsApl(environment);
      expect(apl).toContain(`contains_cs(raw_message, '${prefix}')`);
      expect(apl).toContain(`tostring(event.stream) startswith '${prefix}'`);
    }
    expect(relaySignalsApl('production')).toContain(`ScriptName == 'audit-relay'`);
    expect(relaySweepApl('development')).toContain(`ScriptName == 'audit-relay-development'`);
    expect(watermarkApl('development')).toContain(`['kilo-audit-development']`);
    expect(axiomMaxSeqApl('development')).toContain(`['kilo-audit-development']`);

    // An explicit override (local/test deployments) wins over the derived names, so a
    // local run never queries a derived dataset or script.
    expect(deleteGateApl('/shared', 'SHARED_KEY', 'development', 'kilo-audit-local')).toContain(
      `['kilo-audit-local']`
    );
    expect(relaySignalsApl('development', 'audit-relay-local')).toContain(
      `ScriptName == 'audit-relay-local'`
    );
    expect(relaySweepApl('development', 'audit-relay-local')).not.toContain(
      'audit-relay-development'
    );
  });

  it('shares the canonical shared-reference and unknown-provenance encoding across producer, projection, and delete gate', () => {
    const sharedRef = formatSharedRefSource('POSTGRES_URL');
    expect(sharedRef).toBe('ref:/shared/POSTGRES_URL');
    expect(parseSharedRefSource(sharedRef)).toBe('POSTGRES_URL');
    expect(parseSharedRefSource('ref:/shared/')).toBe('');
    expect(parseSharedRefSource('shared')).toBeUndefined();
    expect(parseSharedRefSource(undefined)).toBeUndefined();
    expect(bundleDeliveredSource({ sharedTarget: 'POSTGRES_URL' })).toBe(sharedRef);
    expect(bundleDeliveredSource({})).toBe(UNKNOWN_SECRET_SOURCE);
    expect(UNKNOWN_SECRET_SOURCE).toBe('unknown');

    const event = bundleDeliveredEvent({
      environment: 'production',
      workload: 'fly-app',
      etag: '"etag"',
      stale: false,
      secrets: [
        { name: 'ALIAS_KEY', version: 1, sharedTarget: 'POSTGRES_URL' },
        { name: 'LEGACY_KEY', version: 1 },
      ],
      missing: [],
      run: null,
    });
    expect(event.data.attributes).toMatchObject({
      sources: [sharedRef, UNKNOWN_SECRET_SOURCE],
    });
    expect(projectBundleDeliveredKeys(event)).toEqual(
      expect.arrayContaining([
        { key: 'ALIAS_KEY', ownFolder: 1 },
        { key: 'POSTGRES_URL', ownFolder: 0 },
        { key: 'LEGACY_KEY', ownFolder: 1 },
      ])
    );
    expect(deleteGateApl('/shared', 'POSTGRES_URL', 'production')).toContain(
      `tostring(named) == '${sharedRef}'`
    );
  });

  it('scopes an own-folder delete gate to the owning workload, never for /shared', () => {
    const own = deleteGateApl('/workloads/fly-app', 'POSTGRES_URL', 'production', null, 'fly-app');
    expect(own).toContain(`data.attributes.workload', '')) == 'fly-app'`);
    // Secrets and sources are matched index-aligned in the form Axiom APL supports: only a
    // direct shared fallback (src == 'shared') is excluded, so an own-folder local alias
    // row (ref:/shared/...) still counts as a read of that row, and a short or missing
    // sources array reads as empty provenance, which counts too (fail closed). The scanned
    // window carries the 24 h revalidation-sample margin on top of 720 h.
    expect(own).toContain('mv-expand with_itemindex=idx secrets_arr');
    expect(own).toContain('extend src = tostring(sources_arr[toint(idx)])');
    expect(own).toContain(`src != 'shared'`);
    expect(own).toContain(`src != 'group'`);
    expect(own).not.toContain('zip(');
    expect(own).not.toContain('repeat(');
    expect(own).not.toContain('mv-expand pair');
    expect(own).toContain('ago(744h)');
    const unscoped = deleteGateApl('/workloads/fly-app', 'POSTGRES_URL', 'production');
    expect(unscoped).not.toContain('data.attributes.workload');
    const shared = deleteGateApl('/shared', 'POSTGRES_URL', 'production', null, 'fly-app');
    expect(shared).not.toContain('data.attributes.workload');
    expect(shared).not.toContain('with_itemindex');
  });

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

  it.each([
    'audit_relay.batch_delivery_lost',
    'audit_relay.dead_letter_archived',
    'audit_relay.dead_letter_backup_held',
  ])('fails closed when the relay logs %s', async event => {
    const clean = fetcherFor(0, NOW - 60_000);
    await expect(
      checkAxiomZeroReads({
        endpoint: 'https://axiom.test/v1/query/_apl',
        token: 't',
        folder: '/shared',
        key: 'K',
        stsEnvironment: 'production',
        fetcher: async (_input, init) => {
          const body: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
          const apl =
            typeof body === 'object' && body !== null && 'apl' in body ? String(body.apl) : '';
          if (apl.includes('summarize signals')) {
            // Mirror Axiom countif: only count the emitted terminal event name.
            return new Response(tabular('signals', apl.includes(`'${event}'`) ? 1 : 0));
          }
          return clean('', init);
        },
        now: NOW,
      })
    ).resolves.toEqual({ ok: false, reason: 'axiom_unavailable' });
  });

  it('refuses a fresh custody registration failure even when the latest sweep looks clean', async () => {
    const freshFailure = `(tostring(event.event) == 'audit_relay.custody_register_failed' and log_time > ago(3h))`;

    const clean = fetcherFor(0, NOW - 60_000);
    await expect(
      checkAxiomZeroReads({
        endpoint: 'https://axiom.test/v1/query/_apl',
        token: 't',
        folder: '/shared',
        key: 'K',
        stsEnvironment: 'production',
        fetcher: async (_input, init) => {
          const body: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
          if (
            typeof body === 'object' &&
            body !== null &&
            'apl' in body &&
            String(body.apl).includes(freshFailure)
          ) {
            return new Response(tabular('signals', 1));
          }
          return clean('', init);
        },
        now: NOW,
      })
    ).resolves.toEqual({ ok: false, reason: 'axiom_unavailable' });
  });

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

    const combinedBody = (rows: { workload: unknown; axiom_max_seq: unknown; latest: unknown }[]) =>
      JSON.stringify({
        status: { isPartial: false },
        tables: [
          {
            name: '0',
            fields: [{ name: 'workload' }, { name: 'axiom_max_seq' }, { name: 'latest' }],
            columns: [
              rows.map(row => row.workload),
              rows.map(row => row.axiom_max_seq),
              rows.map(row => row.latest),
            ],
          },
        ],
      });
    const combinedFetcher = (body: string, queries: unknown[] = []) =>
      vi.fn<typeof fetch>(async (_url, init) => {
        const parsedBody: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
        queries.push(parsedBody);
        const apl =
          typeof parsedBody === 'object' && parsedBody !== null && 'apl' in parsedBody
            ? String(parsedBody.apl)
            : '';
        return new Response(
          apl.includes('axiom_max_seq')
            ? body
            : apl.includes('fresh_clean_sweeps')
              ? tabular('fresh_clean_sweeps', 1)
              : apl.includes('summarize signals')
                ? tabular('signals', 0)
                : tabular('reads', 0),
          { status: 200 }
        );
      });
    const combinedQueries: unknown[] = [];
    await expect(
      checkAxiomZeroReads({
        endpoint: 'https://axiom.test/v1/query/_apl',
        token: 't',
        folder: '/shared',
        key: 'K',
        stsEnvironment: 'production',
        workloads: ['fly-app'],
        fetcher: combinedFetcher(
          combinedBody([
            {
              workload: 'fly-app',
              axiom_max_seq: 10,
              latest: new Date(NOW - 120_000).toISOString(),
            },
            { workload: '', axiom_max_seq: 0, latest: new Date(NOW - 60_000).toISOString() },
          ]),
          combinedQueries
        ) as never,
        now: NOW,
      })
    ).resolves.toEqual({
      ok: true,
      reads: 0,
      watermarkMs: NOW - 60_000,
      axiomMaxSeqByWorkload: { 'fly-app': 10 },
    });
    expect(combinedQueries).toHaveLength(4);
    expect(combinedQueries).not.toContainEqual(
      expect.objectContaining({ apl: watermarkApl('production') })
    );
    expect(axiomMaxSeqApl('production')).toContain('latest = max(_time)');

    for (const badBody of [
      combinedBody([]),
      combinedBody([
        { workload: 'fly-app', axiom_max_seq: 10, latest: new Date(NOW - 60_000).toISOString() },
        { workload: '', axiom_max_seq: 0, latest: null },
      ]),
      combinedBody([{ workload: 'fly-app', axiom_max_seq: 10, latest: 'not-a-timestamp' }]),
      JSON.stringify({
        status: { isPartial: true },
        tables: [
          {
            name: '0',
            fields: [{ name: 'workload' }, { name: 'axiom_max_seq' }, { name: 'latest' }],
            columns: [['fly-app'], [10], [new Date(NOW - 60_000).toISOString()]],
          },
        ],
      }),
      combinedBody([
        {
          workload: 'fly-app',
          axiom_max_seq: 10,
          latest: new Date(NOW - 16 * 60_000).toISOString(),
        },
      ]),
    ]) {
      await expect(
        checkAxiomZeroReads({
          endpoint: 'https://axiom.test/v1/query/_apl',
          token: 't',
          folder: '/shared',
          key: 'K',
          stsEnvironment: 'production',
          workloads: ['fly-app'],
          fetcher: combinedFetcher(badBody) as never,
          now: NOW,
        })
      ).resolves.toEqual({ ok: false, reason: 'axiom_unavailable' });
    }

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

  it('logs bounded diagnostics for HTTP errors without leaking response details', async () => {
    const clean = fetcherFor(0, NOW - 60_000);
    const sentinel = 'SECRET_RESPONSE_BODY_SENTINEL';
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(
        checkAxiomZeroReads({
          endpoint: 'https://axiom.test/v1/query/_apl',
          token: 'secret-token',
          folder: '/shared',
          key: 'SECRET_KEY',
          stsEnvironment: 'production',
          fetcher: async (input, init) => {
            const body: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
            const apl =
              typeof body === 'object' && body !== null && 'apl' in body ? String(body.apl) : '';
            if (apl.includes('summarize reads')) {
              return new Response(sentinel, { status: 503 });
            }
            return clean(input as string, init);
          },
          now: NOW,
        })
      ).resolves.toEqual({ ok: false, reason: 'axiom_unavailable' });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith('sts: secret-crud delete gate dependency failed', {
        dependency: 'axiom',
        stage: 'reads',
        outcome: 'http_error',
        status: 503,
        reason: 'AxiomQueryError',
        stsEnvironment: 'production',
      });
      const serialized = JSON.stringify(warnSpy.mock.calls);
      expect(serialized).not.toContain(sentinel);
      expect(serialized).not.toContain('secret-token');
      expect(serialized).not.toContain('SECRET_KEY');
      expect(serialized).not.toContain('axiom.test');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('logs bounded diagnostics for rejected fetches without leaking error messages', async () => {
    const clean = fetcherFor(0, NOW - 60_000);
    const sentinel = 'SECRET_FETCH_MESSAGE_SENTINEL';
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(
        checkAxiomZeroReads({
          endpoint: 'https://axiom.test/v1/query/_apl',
          token: 't',
          folder: '/shared',
          key: 'K',
          stsEnvironment: 'production',
          fetcher: async (input, init) => {
            const body: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
            const apl =
              typeof body === 'object' && body !== null && 'apl' in body ? String(body.apl) : '';
            if (apl.includes('summarize reads')) throw new TypeError(sentinel);
            return clean(input as string, init);
          },
          now: NOW,
        })
      ).resolves.toEqual({ ok: false, reason: 'axiom_unavailable' });
      expect(warnSpy).toHaveBeenCalledWith('sts: secret-crud delete gate dependency failed', {
        dependency: 'axiom',
        stage: 'reads',
        outcome: 'fetch_failed',
        reason: 'TypeError',
        stsEnvironment: 'production',
      });
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(sentinel);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('logs deadline exhaustion without calling the fetcher', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(
        checkAxiomZeroReads({
          endpoint: 'https://axiom.test/v1/query/_apl',
          token: 't',
          folder: '/shared',
          key: 'K',
          stsEnvironment: 'production',
          fetcher,
          now: NOW,
          deadlineMs: 0,
        })
      ).resolves.toEqual({ ok: false, reason: 'axiom_unavailable' });
      expect(fetcher).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith('sts: secret-crud delete gate dependency failed', {
        dependency: 'axiom',
        stage: 'reads',
        outcome: 'deadline_exceeded',
        reason: 'AxiomQueryError',
        stsEnvironment: 'production',
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('classifies fetch TimeoutError as deadline_exceeded', async () => {
    const clean = fetcherFor(0, NOW - 60_000);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(
        checkAxiomZeroReads({
          endpoint: 'https://axiom.test/v1/query/_apl',
          token: 't',
          folder: '/shared',
          key: 'K',
          stsEnvironment: 'production',
          fetcher: async (input, init) => {
            const body: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
            const apl =
              typeof body === 'object' && body !== null && 'apl' in body ? String(body.apl) : '';
            if (apl.includes('summarize reads')) {
              const error = new Error('timed out');
              error.name = 'TimeoutError';
              throw error;
            }
            return clean(input as string, init);
          },
          now: NOW,
        })
      ).resolves.toEqual({ ok: false, reason: 'axiom_unavailable' });
      expect(warnSpy).toHaveBeenCalledWith('sts: secret-crud delete gate dependency failed', {
        dependency: 'axiom',
        stage: 'reads',
        outcome: 'deadline_exceeded',
        reason: 'TimeoutError',
        stsEnvironment: 'production',
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('logs invalid JSON as invalid_json with status and correlates ambient trace id', async () => {
    const clean = fetcherFor(0, NOW - 60_000);
    const sentinel = 'SECRET_BODY_NOT_JSON_SENTINEL';
    const traceId = '4'.repeat(32);
    const traceparent = `00-${traceId}-${'5'.repeat(16)}-01`;
    const tracestate = 'congo=t61rcWkgMzE';
    let observedTraceparent: string | null = null;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(
        runWithTraceContext({ traceparent, tracestate, traceId }, () =>
          checkAxiomZeroReads({
            endpoint: 'https://axiom.test/v1/query/_apl',
            token: 't',
            folder: '/shared',
            key: 'K',
            stsEnvironment: 'production',
            fetcher: async (input, init) => {
              const body: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
              const apl =
                typeof body === 'object' && body !== null && 'apl' in body ? String(body.apl) : '';
              if (apl.includes('summarize reads')) {
                observedTraceparent = new Headers(init?.headers).get('traceparent');
                return new Response(sentinel, { status: 200 });
              }
              return clean(input as string, init);
            },
            now: NOW,
          })
        )
      ).resolves.toEqual({ ok: false, reason: 'axiom_unavailable' });
      expect(observedTraceparent).toBe(traceparent);
      expect(warnSpy).toHaveBeenCalledWith('sts: secret-crud delete gate dependency failed', {
        dependency: 'axiom',
        stage: 'reads',
        outcome: 'invalid_json',
        reason: 'SyntaxError',
        status: 200,
        stsEnvironment: 'production',
        traceId,
      });
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(sentinel);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('logs structured, redacted attribution for every axiom_unavailable exit', async () => {
    const run = async (params: Partial<Parameters<typeof checkAxiomZeroReads>[0]>) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const result = await checkAxiomZeroReads({
          endpoint: 'https://axiom.test/v1/query/_apl',
          token: 't',
          folder: '/shared',
          key: 'K',
          stsEnvironment: 'production',
          now: NOW,
          ...params,
        } as Parameters<typeof checkAxiomZeroReads>[0]);
        const logs = warn.mock.calls.map(call => call[1] as Record<string, unknown>);
        return { result, logs, raw: JSON.stringify(warn.mock.calls) };
      } finally {
        warn.mockRestore();
      }
    };
    const clean = fetcherFor(0, NOW - 60_000);
    const failReads =
      (makeResponse: () => Response) => async (_input: string, init?: RequestInit) => {
        const body: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
        const apl =
          typeof body === 'object' && body !== null && 'apl' in body ? String(body.apl) : '';
        if (apl.includes('summarize reads')) return makeResponse();
        return clean('', init);
      };

    const httpError = await run({
      token: 't',
      fetcher: failReads(
        () => new Response('top-secret-upstream-detail', { status: 429 })
      ) as never,
    });
    expect(httpError.result).toEqual({ ok: false, reason: 'axiom_unavailable' });
    expect(httpError.logs).toContainEqual(
      expect.objectContaining({
        dependency: 'axiom',
        stage: 'reads',
        outcome: 'http_error',
        status: 429,
        reason: 'AxiomQueryError',
        stsEnvironment: 'production',
      })
    );
    expect(httpError.raw).not.toContain('top-secret-upstream-detail');

    const fetchFailed = await run({
      token: 't',
      fetcher: failReads(() => {
        throw new TypeError('secret-endpoint-token');
      }) as never,
    });
    expect(fetchFailed.result).toEqual({ ok: false, reason: 'axiom_unavailable' });
    expect(fetchFailed.logs).toContainEqual(
      expect.objectContaining({
        stage: 'reads',
        outcome: 'fetch_failed',
        reason: 'TypeError',
      })
    );
    expect(fetchFailed.raw).not.toContain('secret-endpoint-token');

    const timeout = await run({
      token: 't',
      fetcher: failReads(() => {
        throw Object.assign(new Error('secret-timeout-detail'), { name: 'TimeoutError' });
      }) as never,
    });
    expect(timeout.logs).toContainEqual(
      expect.objectContaining({
        stage: 'reads',
        outcome: 'deadline_exceeded',
        reason: 'TimeoutError',
      })
    );
    expect(timeout.raw).not.toContain('secret-timeout-detail');

    const invalidJson = await run({
      token: 't',
      fetcher: failReads(() => new Response('{secret-body', { status: 200 })) as never,
    });
    expect(invalidJson.logs).toContainEqual(
      expect.objectContaining({
        stage: 'reads',
        outcome: 'invalid_json',
        status: 200,
        reason: 'SyntaxError',
      })
    );
    expect(invalidJson.raw).not.toContain('secret-body');

    const deadline = await run({
      token: 't',
      deadlineMs: Date.now() - 1,
      fetcher: fetcherFor(0, NOW - 60_000) as never,
    });
    expect(deadline.logs).toContainEqual(
      expect.objectContaining({
        stage: 'reads',
        outcome: 'deadline_exceeded',
        reason: 'AxiomQueryError',
      })
    );

    const missingToken = await run({ token: null, fetcher: fetcherFor(0, NOW - 60_000) as never });
    expect(missingToken.logs).toContainEqual(
      expect.objectContaining({
        dependency: 'axiom',
        stage: 'token',
        outcome: 'missing_token',
        stsEnvironment: 'production',
      })
    );

    for (const body of [
      '{}',
      JSON.stringify({
        status: { isPartial: true },
        tables: [],
      }),
    ]) {
      const malformed = await run({
        token: 't',
        fetcher: failReads(() => new Response(body, { status: 200 })) as never,
      });
      expect(malformed.logs).toContainEqual(
        expect.objectContaining({ stage: 'reads', outcome: 'invalid_response' })
      );
    }

    const malformedMaxSeq = await run({
      token: 't',
      workloads: ['fly-app'],
      fetcher: (async (_input: string, init?: RequestInit) => {
        const body: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
        const apl =
          typeof body === 'object' && body !== null && 'apl' in body ? String(body.apl) : '';
        if (apl.includes('axiom_max_seq')) return new Response('{}', { status: 200 });
        return clean('', init);
      }) as never,
    });
    expect(malformedMaxSeq.result).toEqual({ ok: false, reason: 'axiom_unavailable' });
    expect(malformedMaxSeq.logs).toContainEqual(
      expect.objectContaining({ stage: 'axiom_max_seq', outcome: 'invalid_response' })
    );

    const stale = await run({
      token: 't',
      fetcher: fetcherFor(0, NOW - 16 * 60_000) as never,
    });
    expect(stale.logs).toContainEqual(
      expect.objectContaining({ stage: 'watermark', outcome: 'stale_watermark' })
    );

    const signals = await run({
      token: 't',
      fetcher: fetcherFor(0, NOW - 60_000, 1) as never,
    });
    expect(signals.logs).toContainEqual(
      expect.objectContaining({ stage: 'relay_signals', outcome: 'signals_present' })
    );

    const sweep = await run({
      token: 't',
      fetcher: fetcherFor(0, NOW - 60_000, 0, 0) as never,
    });
    expect(sweep.logs).toContainEqual(
      expect.objectContaining({ stage: 'relay_sweep', outcome: 'unclean_sweep' })
    );
  });

  it('logs structured RPC failure attribution for BundleDO and RefresherDO delete-gate callbacks', async () => {
    const { privateKey, publicKey } = await generateKeyPair('EdDSA', {
      crv: 'Ed25519',
      extractable: true,
    });
    const exported = await exportJWK(publicKey);
    const kid = 'sts-delete-gate-logging-1';
    const workloadJwk = PublicTokenJwkSchema.parse({ ...exported, kid, alg: 'EdDSA', use: 'sig' });
    const nowSeconds = Math.floor(Date.now() / 1000);
    const workloadToken = await new SignJWT({
      iss: config.issuer,
      aud: STS_SECRET_CRUD.audience,
      sub: 'service:web',
      client_id: 'web',
      req: 'web',
      scope: STS_SECRET_CRUD.scope,
      env: config.environment,
      iat: nowSeconds,
      exp: nowSeconds + 120,
      jti: 'delete-gate-logging',
    })
      .setProtectedHeader({ alg: 'EdDSA', typ: ACCESS_TOKEN_TYPE, kid })
      .sign(privateKey);

    const actualServe = await vi.importActual<typeof SecretCrudServeModule>(
      '../../src/secret-crud/serve'
    );
    const actualStubs = await vi.importActual<typeof DosStubsModule>('../../src/dos/stubs');
    const actualStaffToken = await vi.importActual<typeof StaffTokenModule>(
      '../../src/secret-crud/staff-token'
    );
    vi.doMock('../../src/secret-crud/serve', () => ({
      ...actualServe,
      serveSecretCrud: async (
        _path: unknown,
        _body: unknown,
        _staff: unknown,
        deps: {
          knownWorkloads: () => Promise<unknown>;
          deliveryTail: (...args: unknown[]) => Promise<unknown>;
        }
      ) => {
        await deps.knownWorkloads();
        await deps.deliveryTail('fly-app', 'KEY', 1, true);
        return { status: 'unavailable', retryAfterSeconds: 30 };
      },
    }));
    vi.doMock('../../src/secret-crud/staff-token', () => ({
      ...actualStaffToken,
      verifyUtsStaffToken: async () => ({ ok: true, staff: { sub: 'staff-logging' } }),
    }));
    vi.doMock('../../src/dos/capability-auth', () => ({
      mintDoCapability: async () => 'capability',
    }));
    vi.doMock('../../src/dos/stubs', () => ({
      ...actualStubs,
      getSecretCrudStub: () => ({}),
      getBundleStub: () => ({
        secretCrudDeliveryTail: async () => {
          throw new RangeError('bundle secret detail');
        },
      }),
      getRefresherStub: () => ({
        knownWorkloads: async () => {
          throw new TypeError('refresher secret detail');
        },
      }),
    }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const staffAuthorization = ['Bearer', 'staff-token'].join(' ');
    try {
      const moduleSpecifier = '../../src/secret-crud/http?delete-gate-logging';
      const { handleSecretCrudRequest: mockedHandleSecretCrudRequest } = (await import(
        /* @vite-ignore */ moduleSpecifier
      )) as typeof SecretCrudHttpModule;
      const response = await mockedHandleSecretCrudRequest({
        request: new Request(`${config.issuer}${STS_SECRET_CRUD_LIST_METADATA_PATH}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${workloadToken}`,
            'x-uts-staff-authorization': staffAuthorization,
          },
          body: '{}',
        }),
        env,
        config,
        policies: loadPolicies({}),
        loadTokenJwks: async () => [workloadJwk],
        readBody: async () => ({ status: 'ok', text: '{}' }),
        waitUntil: () => undefined,
      });
      expect(response.status).toBe(503);
      const logs = warn.mock.calls.map(call => call[1] as Record<string, unknown>);
      expect(logs).toContainEqual(
        expect.objectContaining({
          dependency: 'bundle_do',
          stage: 'delivery_tail',
          outcome: 'rpc_failed',
          workload: 'fly-app',
          reason: 'RangeError',
          stsEnvironment: config.environment,
        })
      );
      expect(logs).toContainEqual(
        expect.objectContaining({
          dependency: 'refresher_do',
          stage: 'known_workloads',
          outcome: 'rpc_failed',
          reason: 'TypeError',
          stsEnvironment: config.environment,
        })
      );
      const known = logs.find(entry => entry.stage === 'known_workloads');
      expect(known).not.toHaveProperty('workload');
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret detail');
    } finally {
      warn.mockRestore();
      vi.doUnmock('../../src/secret-crud/serve');
      vi.doUnmock('../../src/secret-crud/staff-token');
      vi.doUnmock('../../src/dos/capability-auth');
      vi.doUnmock('../../src/dos/stubs');
    }
  });
});

describe('UTS staff token verification', () => {
  const ISSUER = 'https://uts.test';
  type MutableRevocationList = {
    revokedBefore: Map<string, number>;
    revokedSids: Set<string>;
    revokedKids: Set<string>;
    blockedAccounts: Set<string>;
  };
  type Sources = {
    tokenSigner: TestSigner;
    feed: {
      list: MutableRevocationList;
      mode: 'ok' | 'fail';
      headAgeMs: number;
      source: RevocationFeedSource;
    };
    jwks: { source: JwksSource };
  };

  /** A signed UTS key set (token key + feed key) and a signed revocation feed, both in memory. */
  async function staffSources(): Promise<Sources> {
    const tokenSigner = await makeSigner(`${UTS_TOKEN_KID_PREFIX}test-1`);
    const feedSigner = await makeSigner(`${UTS_FEED_KID_PREFIX}test-1`);
    const list: MutableRevocationList = {
      revokedBefore: new Map(),
      revokedSids: new Set(),
      revokedKids: new Set(),
      blockedAccounts: new Set(),
    };
    const feedState: Sources['feed'] = {
      list,
      mode: 'ok',
      headAgeMs: 0,
      source: {
        async head() {
          if (feedState.mode === 'fail') throw new Error('feed down');
          const bytes = new TextEncoder().encode(
            JSON.stringify({
              revoked_before: Object.fromEntries(list.revokedBefore),
              revoked_sids: [...list.revokedSids],
              revoked_kids: [...list.revokedKids],
              revoked_pat_ids: [],
              blocked_accounts: [...list.blockedAccounts],
            })
          );
          const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
          const listHash = base64url.encode(digest);
          const iat = Math.floor((Date.now() - feedState.headAgeMs) / 1000);
          return new SignJWT({ iat, list_hash: listHash })
            .setProtectedHeader({
              alg: ACCESS_TOKEN_ALGORITHM,
              typ: FEED_HEAD_TYPE,
              kid: feedSigner.kid,
            })
            .sign(feedSigner.privateKey);
        },
        async list() {
          if (feedState.mode === 'fail') throw new Error('feed down');
          const raw = new TextEncoder().encode(
            JSON.stringify({
              revoked_before: Object.fromEntries(list.revokedBefore),
              revoked_sids: [...list.revokedSids],
              revoked_kids: [...list.revokedKids],
              revoked_pat_ids: [],
              blocked_accounts: [...list.blockedAccounts],
            })
          );
          const buf = new ArrayBuffer(raw.byteLength);
          const out = new Uint8Array(buf);
          out.set(raw);
          return out;
        },
        async lists(listHashes) {
          if (feedState.mode === 'fail') throw new Error('feed down');
          return listHashes.map(() => {
            const raw = new TextEncoder().encode(
              JSON.stringify({
                revoked_before: Object.fromEntries(list.revokedBefore),
                revoked_sids: [...list.revokedSids],
                revoked_kids: [...list.revokedKids],
                revoked_pat_ids: [],
                blocked_accounts: [...list.blockedAccounts],
              })
            );
            const out = new Uint8Array(new ArrayBuffer(raw.byteLength));
            out.set(raw);
            return out;
          });
        },
      },
    };
    return {
      tokenSigner,
      feed: feedState,
      jwks: {
        source: async () => ({
          body: { keys: [tokenSigner.jwk, feedSigner.jwk] },
          age: 0,
          oldestAge: 0,
        }),
      },
    };
  }
  function staffClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    const now = Math.floor(Date.now() / 1000);
    return {
      iss: ISSUER,
      aud: STS_SECRET_CRUD.audience,
      sub: 'admin-1',
      client_id: 'kilo-web',
      iat: now,
      exp: now + 300,
      jti: '00000000-0000-4000-8000-000000000001',
      scope: STS_SECRET_CRUD.scope,
      sid: '00000000-0000-4000-8000-000000000002',
      env: 'production',
      auth_time: now - 60,
      amr: ['passkey'],
      ...overrides,
    };
  }

  async function verify(token: string, sources: Sources, scope: string = STS_SECRET_CRUD.scope) {
    return verifyStaffTokenWith(token, {
      environment: 'production',
      issuer: ISSUER,
      sources: { jwks: sources.jwks.source, revocation: sources.feed.source },
      scope,
    });
  }

  it('verifies signature and claims; approver needs allowlist + fresh passkey auth_time', async () => {
    const sources = await staffSources();
    const nowSeconds = Math.floor(Date.now() / 1000);
    const token = await signToken(sources.tokenSigner, staffClaims());

    const verified = await verify(token, sources);
    if (!verified.ok) throw new Error('staff token refused');
    expect(verified.staff.sub).toBe('admin-1');
    expect(verified.staff.jti).toBe('00000000-0000-4000-8000-000000000001');
    expect(verified.staff.sid).toBe('00000000-0000-4000-8000-000000000002');
    expect(approverRefusal(verified.staff, ['admin-1', 'admin-2'], nowSeconds)).toBeNull();
    expect(approverRefusal(verified.staff, ['admin-2'], nowSeconds)).toBe('not_super_admin');
    const stale: StaffIdentity = { ...verified.staff, authTimeSeconds: nowSeconds - 11 * 60 };
    expect(approverRefusal(stale, ['admin-1'], nowSeconds)).toBe('step_up_stale');
    const noPasskey: StaffIdentity = { ...verified.staff, amr: ['sso'] };
    expect(approverRefusal(noPasskey, ['admin-1'], nowSeconds)).toBe('step_up_stale');

    await expect(verify(`${token}x`, sources)).resolves.toEqual({
      ok: false,
      kind: 'rejected',
    });
  });

  it('admits only canonical staff scopes and binds decision_binding to the approve scope', async () => {
    expect(STAFF_SCOPES).toEqual([STS_SECRET_CRUD.scope, STS_SECRET_CRUD_APPROVE.scope]);
    expect(isStaffScope(STS_SECRET_CRUD.scope)).toBe(true);
    expect(isStaffScope(STS_SECRET_CRUD_APPROVE.scope)).toBe(true);
    expect(isStaffScope('sts:secret-crud.other')).toBe(false);
    expect(staffScopeRequiresDecisionBinding(STS_SECRET_CRUD.scope)).toBe(false);
    expect(staffScopeRequiresDecisionBinding(STS_SECRET_CRUD_APPROVE.scope)).toBe(true);

    const sources = await staffSources();
    const binding = {
      action: 'secret_crud_approve',
      request_id: '00000000-0000-4000-8000-000000000000',
      nonce: 'x'.repeat(43),
    };
    const baseWithBinding = await signToken(
      sources.tokenSigner,
      staffClaims({ decision_binding: binding })
    );
    await expect(verify(baseWithBinding, sources)).resolves.toEqual({
      ok: false,
      kind: 'rejected',
    });

    const approveWithoutBinding = await signToken(
      sources.tokenSigner,
      staffClaims({ scope: STS_SECRET_CRUD_APPROVE.scope })
    );
    await expect(
      verify(approveWithoutBinding, sources, STS_SECRET_CRUD_APPROVE.scope)
    ).resolves.toEqual({ ok: false, kind: 'rejected' });

    const approveWithBinding = await signToken(
      sources.tokenSigner,
      staffClaims({ scope: STS_SECRET_CRUD_APPROVE.scope, decision_binding: binding })
    );
    const verified = await verify(approveWithBinding, sources, STS_SECRET_CRUD_APPROVE.scope);
    expect(verified.ok).toBe(true);
    if (verified.ok) expect(verified.staff.decisionBinding).toEqual(binding);

    const writeBinding = {
      action: SECRET_CRUD_EXECUTE_WRITE_ACTION,
      request_id: '00000000-0000-4000-8000-000000000000',
      value_sha256: await sha256Hex('bound-secret-value'),
    };
    const baseWithWriteBinding = await signToken(
      sources.tokenSigner,
      staffClaims({ decision_binding: writeBinding })
    );
    const verifiedWrite = await verify(baseWithWriteBinding, sources);
    expect(verifiedWrite.ok).toBe(true);
    if (verifiedWrite.ok) expect(verifiedWrite.staff.decisionBinding).toEqual(writeBinding);

    const approveWithWriteBinding = await signToken(
      sources.tokenSigner,
      staffClaims({ scope: STS_SECRET_CRUD_APPROVE.scope, decision_binding: writeBinding })
    );
    await expect(
      verify(approveWithWriteBinding, sources, STS_SECRET_CRUD_APPROVE.scope)
    ).resolves.toEqual({ ok: false, kind: 'rejected' });
  });

  it('rejects staff tokens with a non-canonical client id or malformed decision bindings', async () => {
    const sources = await staffSources();
    const approveScope = STS_SECRET_CRUD_APPROVE.scope;
    const requestId = '00000000-0000-4000-8000-000000000000';

    const wrongClient = await signToken(
      sources.tokenSigner,
      staffClaims({ client_id: 'kilo-cli' })
    );
    await expect(verify(wrongClient, sources)).resolves.toEqual({
      ok: false,
      kind: 'rejected',
    });

    for (const malformed of [{ jti: 'jti-1' }, { sid: 'session-1' }]) {
      const token = await signToken(sources.tokenSigner, staffClaims(malformed));
      await expect(verify(token, sources)).resolves.toEqual({
        ok: false,
        kind: 'rejected',
      });
    }

    for (const decision_binding of [
      { action: 'secret_crud_approve', request_id: 'not-a-uuid', nonce: 'n'.repeat(43) },
      { action: 'secret_crud_approve', request_id: requestId, nonce: 'n'.repeat(31) },
      { action: 'secret_crud_approve', request_id: requestId, nonce: 'n'.repeat(129) },
      { action: 'secret_crud_approve', request_id: requestId, nonce: 'n'.repeat(43), extra: true },
    ]) {
      const token = await signToken(
        sources.tokenSigner,
        staffClaims({ scope: approveScope, decision_binding })
      );
      await expect(verify(token, sources, approveScope)).resolves.toEqual({
        ok: false,
        kind: 'rejected',
      });
    }

    for (const decision_binding of [
      {
        action: SECRET_CRUD_EXECUTE_WRITE_ACTION,
        request_id: 'not-a-uuid',
        value_sha256: 'a'.repeat(64),
      },
      {
        action: SECRET_CRUD_EXECUTE_WRITE_ACTION,
        request_id: requestId,
        value_sha256: 'a'.repeat(63),
      },
      {
        action: SECRET_CRUD_EXECUTE_WRITE_ACTION,
        request_id: requestId,
        value_sha256: 'A'.repeat(64),
      },
      {
        action: SECRET_CRUD_EXECUTE_WRITE_ACTION,
        request_id: requestId,
        value_sha256: 'a'.repeat(64),
        extra: true,
      },
    ]) {
      const token = await signToken(sources.tokenSigner, staffClaims({ decision_binding }));
      await expect(verify(token, sources)).resolves.toEqual({
        ok: false,
        kind: 'rejected',
      });
    }
  });

  it.each<[string, (sources: Sources, iat: number) => void]>([
    [
      'a revoked session',
      sources => sources.feed.list.revokedSids.add('00000000-0000-4000-8000-000000000002'),
    ],
    [
      'a subject revoked at the token issue time',
      (sources, iat) => sources.feed.list.revokedBefore.set('admin-1', iat),
    ],
    [
      'a revoked signing key',
      sources => sources.feed.list.revokedKids.add(sources.tokenSigner.kid),
    ],
    ['a blocked account', sources => sources.feed.list.blockedAccounts.add('admin-1')],
  ])('refuses %s from the signed revocation feed', async (_name, mutate) => {
    const sources = await staffSources();
    // ONE `iat` for the revocation cut-off and the token: a second boundary between two
    // `Date.now()` reads would issue the token after the time it is revoked from.
    const iat = Math.floor(Date.now() / 1000);
    mutate(sources, iat);
    const token = await signToken(sources.tokenSigner, staffClaims({ iat }));
    await expect(verify(token, sources)).resolves.toEqual({ ok: false, kind: 'rejected' });
  });

  it('answers unavailable when the feed is unreachable or its head is stale', async () => {
    const sources = await staffSources();
    sources.feed.mode = 'fail';
    await expect(
      verify(await signToken(sources.tokenSigner, staffClaims()), sources)
    ).resolves.toEqual({
      ok: false,
      kind: 'unavailable',
    });

    const stale = await staffSources();
    stale.feed.headAgeMs = 60_000;
    await expect(verify(await signToken(stale.tokenSigner, staffClaims()), stale)).resolves.toEqual(
      {
        ok: false,
        kind: 'unavailable',
      }
    );
  });
});

describe('secret-crud serve flow', () => {
  let NOW = Date.now();
  const { staff, executeWriteStaff, approveVia, approvedDelete, stubAxiomOk } =
    createSecretCrudHarness({ jtiPrefix: '', now: () => NOW, ticketRef: 'PR#8' });

  // The ledger is shared across this file; clearing it per test keeps the DO's
  // per-requester active-request cap from counting another test's leftovers.
  beforeEach(async () => {
    // Refresh the fixture clock so a long-running suite cannot leave the caller's timestamp
    // behind the Durable Object's authoritative wall clock used for claim deadlines.
    NOW = Date.now();
    SecretCrudDO.policyIndexOverride = policiesIndex;
    await resetSecretCrudObject(getSecretCrudStub(env, config));
  });

  function deps(
    entries: CrudEntry[],
    opts: {
      hidden?: number;
      imported?: boolean;
      knownWorkloads?: string[] | null;
      indexedSinceMs?: number;
      production?: CrudEntry[];
    } = {}
  ): SecretCrudDeps {
    const prodEntries = opts.production ?? entries;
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
        hasSecretForCrud: async (_env: string, folder: string, key: string) =>
          ({
            status: 'fresh',
            exists: prodEntries.some(e => e.path === folder && e.name === key),
          }) as const,
      },
      devClient: {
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
        ensureFolderForCrud: async () => ({ status: 'ok' }) as const,
      },
      deliveryTail: async () => ({
        deliveriesNamingKey: 0,
        unrelayedCount: 0,
        scannedAll: true,
        producerHighSeq: 0,
        producerLastEventAt: null,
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

  const bindingContext = (caller: string): ExecutionContext => {
    const ctx: Pick<ExecutionContext, 'props' | 'waitUntil' | 'passThroughOnException'> = {
      props: { caller },
      waitUntil: () => undefined,
      passThroughOnException: () => undefined,
    };
    return ctx as ExecutionContext;
  };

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

  it('runs submit -> 1/1 approval -> blind write -> executed, and refuses slot reuse', async () => {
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
    if (one.status !== 'ok') throw new Error(`approval failed: ${JSON.stringify(one)}`);
    expect(one.request?.approvals).toBe(1);
    expect(one.request?.status).toBe('approved_awaiting_write');
    expect(one.fullyApproved).toBe(true);
    // The request already settled: any further approval is refused as not pending.
    await expect(approveVia(d, 'admin-2', requestId)).resolves.toEqual({
      status: 'refused',
      reason: 'request_not_pending',
    });

    const slot = await serveSecretCrud(
      STS_SECRET_CRUD_OPEN_SLOT_PATH,
      { requestId },
      staff('requester-serve'),
      d
    );
    if (slot.status !== 'ok' || slot.slotToken === undefined) throw new Error('open slot failed');

    // A value duplicating /shared is refused after the slot is claimed, and that claim is
    // burned: the refusal settles the request as failed.
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
        {
          requestId,
          slotToken: slot.slotToken,
          value: 'shared-value',
          acknowledgeDuplicateOfShared: false,
        },
        await executeWriteStaff('requester-serve', requestId, 'shared-value'),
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
      await executeWriteStaff('requester-serve', requestId2, 'brand-new-value'),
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
        await executeWriteStaff('requester-serve', requestId2, 'again'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'request_not_awaiting_write' });
  });

  it('executes a direct blind write with no slot token and settles it executed', async () => {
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
        ticketRef: 'PR#201',
      },
      staff('requester-serve'),
      d
    );
    if (submitted.status !== 'ok' || submitted.request === undefined) {
      throw new Error('direct submit failed');
    }
    const requestId = submitted.request.id;
    await approveVia(d, 'admin-1', requestId);

    // No openSlot and no slot token: the atomic claim in consumeSlot is the whole
    // authorization and reservation, exactly like the delete claim.
    const written = await serveSecretCrud(
      STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
      {
        requestId,
        value: 'direct-blind-value',
        acknowledgeDuplicateOfShared: false,
      },
      await executeWriteStaff('requester-serve', requestId, 'direct-blind-value'),
      d
    );
    if (written.status !== 'ok') throw new Error(`direct write failed: ${JSON.stringify(written)}`);
    expect(written.request?.status).toBe('executed');
    expect(written.version).toBe(9);
    expect(written.duplicateOfShared).toBe(false);
    expect(entries.some(e => e.name === 'APP_SECRET' && e.value === 'direct-blind-value')).toBe(
      true
    );
  });

  it('binds blind-write staff tokens to request_id and value_sha256, rejecting replay with a different value without burning the slot', async () => {
    const entries: CrudEntry[] = [entry('/shared', 'SHARED_KEY', 'shared-value')];
    const d = deps(entries);
    const submittedA = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        operation: 'update',
        folder: '/workloads/fly-app',
        key: 'APP_SECRET',
        reasonCode: 'key_rotation',
        ticketRef: 'PR#201A',
      },
      staff('requester-serve'),
      d
    );
    if (submittedA.status !== 'ok' || submittedA.request === undefined) {
      throw new Error('submit A failed');
    }
    const requestIdA = submittedA.request.id;
    await approveVia(d, 'admin-1', requestIdA);

    const submittedB = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        operation: 'create',
        folder: '/workloads/fly-app',
        key: 'BROKER_KEY',
        reasonCode: 'new_integration',
        ticketRef: 'PR#201B',
      },
      staff('requester-serve'),
      d
    );
    if (submittedB.status !== 'ok' || submittedB.request === undefined) {
      throw new Error('submit B failed');
    }
    const requestIdB = submittedB.request.id;
    await approveVia(d, 'admin-1', requestIdB);

    const boundStaff = await executeWriteStaff(
      'requester-serve',
      requestIdA,
      'approved-secret-value'
    );

    // Replaying the bound token with a different secret value refuses with 403 before claiming.
    const wrongValue = await serveSecretCrud(
      STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
      {
        requestId: requestIdA,
        value: 'tampered-secret-value',
        acknowledgeDuplicateOfShared: false,
      },
      boundStaff,
      d
    );
    expect(wrongValue).toEqual({ status: 'refused', reason: 'decision_binding_mismatch' });
    expect(secretCrudResultHttpStatus(wrongValue)).toBe(403);
    expect(entries.some(e => e.name === 'APP_SECRET')).toBe(false);

    // Replaying the bound token against another request refuses with 403 before claiming.
    const wrongRequest = await serveSecretCrud(
      STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
      {
        requestId: requestIdB,
        value: 'approved-secret-value',
        acknowledgeDuplicateOfShared: false,
      },
      boundStaff,
      d
    );
    expect(wrongRequest).toEqual({ status: 'refused', reason: 'decision_binding_mismatch' });
    expect(secretCrudResultHttpStatus(wrongRequest)).toBe(403);
    expect(entries.some(e => e.name === 'BROKER_KEY')).toBe(false);

    // A blind-write-bound token cannot be used on any other sts:secret-crud route.
    const wrongRoute = await serveSecretCrud(
      STS_SECRET_CRUD_LIST_METADATA_PATH,
      { environment: 'production' },
      boundStaff,
      d
    );
    expect(wrongRoute).toEqual({ status: 'refused', reason: 'scope_mismatch' });
    expect(secretCrudResultHttpStatus(wrongRoute)).toBe(403);

    // Because mismatches failed pre-claim, presenting the matching value and request still succeeds.
    const written = await serveSecretCrud(
      STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
      {
        requestId: requestIdA,
        value: 'approved-secret-value',
        acknowledgeDuplicateOfShared: false,
      },
      boundStaff,
      d
    );
    if (written.status !== 'ok') {
      throw new Error(`bound write failed: ${JSON.stringify(written)}`);
    }
    expect(written.request?.status).toBe('executed');
    expect(entries.some(e => e.name === 'APP_SECRET' && e.value === 'approved-secret-value')).toBe(
      true
    );
  });

  it('refuses an unbound blind-write staff token without burning the approval slot', async () => {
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
        ticketRef: 'PR#201C',
      },
      staff('requester-serve'),
      d
    );
    if (submitted.status !== 'ok' || submitted.request === undefined) {
      throw new Error('unbound submit failed');
    }
    const requestId = submitted.request.id;
    await approveVia(d, 'admin-1', requestId);

    const secretValue = 'rollout-unbound-secret-value';
    const refusedUnbound = await serveSecretCrud(
      STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
      {
        requestId,
        value: secretValue,
        acknowledgeDuplicateOfShared: false,
      },
      staff('requester-serve'),
      d
    );
    expect(refusedUnbound).toEqual({ status: 'refused', reason: 'decision_binding_mismatch' });

    // Approval remains intact and succeeds once a properly bound token is presented.
    const written = await serveSecretCrud(
      STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
      {
        requestId,
        value: secretValue,
        acknowledgeDuplicateOfShared: false,
      },
      await executeWriteStaff('requester-serve', requestId, secretValue),
      d
    );
    if (written.status !== 'ok') {
      throw new Error(`bound write after unbound refusal failed: ${JSON.stringify(written)}`);
    }
    expect(written.request?.status).toBe('executed');
  });

  it('refuses a direct blind write from anyone but the requester without burning the approval', async () => {
    const d = deps([entry('/shared', 'SHARED_KEY', 'shared-value')]);
    const submitted = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        operation: 'update',
        folder: '/workloads/fly-app',
        key: 'APP_SECRET',
        reasonCode: 'key_rotation',
        ticketRef: 'PR#202',
      },
      staff('requester-serve'),
      d
    );
    if (submitted.status !== 'ok' || submitted.request === undefined) {
      throw new Error('mismatch submit failed');
    }
    const requestId = submitted.request.id;
    await approveVia(d, 'admin-1', requestId);

    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
        {
          requestId,
          value: 'requester-value',
          acknowledgeDuplicateOfShared: false,
        },
        await executeWriteStaff('requester-delete', requestId, 'requester-value'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'not_requester' });
    // The refused claim reserved nothing: the rightful requester still writes directly.
    const written = await serveSecretCrud(
      STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
      {
        requestId,
        value: 'requester-value',
        acknowledgeDuplicateOfShared: false,
      },
      await executeWriteStaff('requester-serve', requestId, 'requester-value'),
      d
    );
    if (written.status !== 'ok') throw new Error(`retry write failed: ${JSON.stringify(written)}`);
    expect(written.request?.status).toBe('executed');
  });

  it('refuses a second direct blind write on the same approval', async () => {
    const d = deps([]);
    const submitted = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        operation: 'update',
        folder: '/workloads/fly-app',
        key: 'APP_SECRET',
        reasonCode: 'key_rotation',
        ticketRef: 'PR#203',
      },
      staff('requester-serve'),
      d
    );
    if (submitted.status !== 'ok' || submitted.request === undefined) {
      throw new Error('single-use submit failed');
    }
    const requestId = submitted.request.id;
    await approveVia(d, 'admin-1', requestId);
    if (d.client === null) throw new Error('client required');
    const client = d.client;
    let infisicalWrites = 0;
    d.client = {
      ...client,
      writeSecretForCrud: async params => {
        infisicalWrites += 1;
        return client.writeSecretForCrud(params);
      },
    };

    const first = await serveSecretCrud(
      STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
      {
        requestId,
        value: 'first-direct-value',
        acknowledgeDuplicateOfShared: false,
      },
      await executeWriteStaff('requester-serve', requestId, 'first-direct-value'),
      d
    );
    if (first.status !== 'ok')
      throw new Error(`first direct write failed: ${JSON.stringify(first)}`);
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
        {
          requestId,
          value: 'second-direct-value',
          acknowledgeDuplicateOfShared: false,
        },
        await executeWriteStaff('requester-serve', requestId, 'second-direct-value'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'request_not_awaiting_write' });
    expect(infisicalWrites).toBe(1);
  });

  it('refuses a reference value before the direct claim, so a literal retry still executes', async () => {
    const d = deps([]);
    const submitted = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        operation: 'update',
        folder: '/workloads/fly-app',
        key: 'APP_SECRET',
        reasonCode: 'key_rotation',
        ticketRef: 'PR#204',
      },
      staff('requester-serve'),
      d
    );
    if (submitted.status !== 'ok' || submitted.request === undefined) {
      throw new Error('reference submit failed');
    }
    const requestId = submitted.request.id;
    await approveVia(d, 'admin-1', requestId);

    // The syntax gate runs before the claim: the approval is not reserved or burned.
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
        {
          requestId,
          value: 'literal-${SHARED_KEY}',
          acknowledgeDuplicateOfShared: false,
        },
        await executeWriteStaff('requester-serve', requestId, 'literal-${SHARED_KEY}'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'reference_not_allowed' });
    await expect(
      getSecretCrudStub(env, config).target({
        requestId,
        staffSub: 'requester-serve',
        now: Date.now(),
      })
    ).resolves.toMatchObject({ status: 'approved_awaiting_write' });

    const written = await serveSecretCrud(
      STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
      {
        requestId,
        value: 'literal-after-refusal',
        acknowledgeDuplicateOfShared: false,
      },
      await executeWriteStaff('requester-serve', requestId, 'literal-after-refusal'),
      d
    );
    if (written.status !== 'ok')
      throw new Error(`literal retry failed: ${JSON.stringify(written)}`);
    expect(written.request?.status).toBe('executed');
  });

  it('a lost markExecuted reply keeps executed and never settles it as failed', async () => {
    const entries: CrudEntry[] = [entry('/shared', 'SHARED_KEY', 'shared-value')];
    const d = deps(entries);
    const real = getSecretCrudStub(env, config);
    // The object commits `executed`, then its reply is lost in transit.
    d.ledger = ledgerWith(real, {
      markExecuted: async (params: Parameters<typeof real.markExecuted>[0]) => {
        await real.markExecuted(params);
        throw new Error('lost RPC reply');
      },
    });
    const submitted = await serveSecretCrud(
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
    if (submitted.status !== 'ok' || submitted.request === undefined) {
      throw new Error('submit failed');
    }
    const requestId = submitted.request.id;
    await approveVia(d, 'admin-1', requestId);
    const slot = await serveSecretCrud(
      STS_SECRET_CRUD_OPEN_SLOT_PATH,
      { requestId },
      staff('requester-serve'),
      d
    );
    if (slot.status !== 'ok' || slot.slotToken === undefined) throw new Error('open failed');
    const written = await serveSecretCrud(
      STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
      {
        requestId,
        slotToken: slot.slotToken,
        value: 'new-value',
        acknowledgeDuplicateOfShared: false,
      },
      await executeWriteStaff('requester-serve', requestId, 'new-value'),
      d
    );
    // The re-read proves the commit, so the caller still gets the token's success.
    if (written.status !== 'ok') throw new Error('expected ok after re-read');
    expect(written.request?.status).toBe('executed');
    await expect(
      real.markFailed({
        requestId,
        requesterSub: 'requester-serve',
        failureCode: 'execution_error',
        now: NOW,
      })
    ).resolves.toEqual({ ok: false, reason: 'request_not_awaiting_write' });
    await expect(
      real.target({ requestId, staffSub: 'requester-serve', now: NOW })
    ).resolves.toMatchObject({ status: 'executed' });
  });

  it('retries only the ledger settlement when markExecuted fails before committing', async () => {
    const entries: CrudEntry[] = [entry('/shared', 'SHARED_KEY', 'shared-value')];
    const d = deps(entries);
    const real = getSecretCrudStub(env, config);
    let settlements = 0;
    let infisicalWrites = 0;
    const client = d.client;
    if (client === null) throw new Error('client required');
    d.client = {
      ...client,
      writeSecretForCrud: async params => {
        infisicalWrites += 1;
        return client.writeSecretForCrud(params);
      },
    };
    // The first settlement rejects before the object ever sees it; the retry commits.
    d.ledger = ledgerWith(real, {
      markExecuted: async (params: Parameters<typeof real.markExecuted>[0]) => {
        settlements += 1;
        if (settlements === 1) throw new Error('RPC transport failure');
        return real.markExecuted(params);
      },
    });
    const submitted = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        operation: 'update',
        folder: '/workloads/fly-app',
        key: 'APP_SECRET',
        reasonCode: 'key_rotation',
        ticketRef: 'PR#101',
      },
      staff('requester-serve'),
      d
    );
    if (submitted.status !== 'ok' || submitted.request === undefined) {
      throw new Error('submit failed');
    }
    const requestId = submitted.request.id;
    await approveVia(d, 'admin-1', requestId);
    const slot = await serveSecretCrud(
      STS_SECRET_CRUD_OPEN_SLOT_PATH,
      { requestId },
      staff('requester-serve'),
      d
    );
    if (slot.status !== 'ok' || slot.slotToken === undefined) throw new Error('open failed');
    const written = await serveSecretCrud(
      STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
      {
        requestId,
        slotToken: slot.slotToken,
        value: 'new-value',
        acknowledgeDuplicateOfShared: false,
      },
      await executeWriteStaff('requester-serve', requestId, 'new-value'),
      d
    );
    if (written.status !== 'ok') throw new Error('expected ok after the settlement retry');
    expect(written.request?.status).toBe('executed');
    // Infisical ran exactly once: only the ledger RPC is retried.
    expect(infisicalWrites).toBe(1);
    expect(settlements).toBe(2);
    await expect(
      real.target({ requestId, staffSub: 'requester-serve', now: NOW })
    ).resolves.toMatchObject({ status: 'executed' });
  });

  it('settles with a fresh ledger stub after the original stub keeps failing', async () => {
    const entries: CrudEntry[] = [entry('/shared', 'SHARED_KEY', 'shared-value')];
    const d = deps(entries);
    const real = getSecretCrudStub(env, config);
    let wedgedCalls = 0;
    // The cached stub throws on every call, as a Cloudflare transport failure can leave it.
    d.ledger = ledgerWith(real, {
      markExecuted: async () => {
        wedgedCalls += 1;
        throw new Error('cached stub is wedged');
      },
    });
    d.freshLedger = () => real;
    const submitted = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        operation: 'update',
        folder: '/workloads/fly-app',
        key: 'APP_SECRET',
        reasonCode: 'key_rotation',
        ticketRef: 'PR#102',
      },
      staff('requester-serve'),
      d
    );
    if (submitted.status !== 'ok' || submitted.request === undefined) {
      throw new Error('submit failed');
    }
    const requestId = submitted.request.id;
    await approveVia(d, 'admin-1', requestId);
    const slot = await serveSecretCrud(
      STS_SECRET_CRUD_OPEN_SLOT_PATH,
      { requestId },
      staff('requester-serve'),
      d
    );
    if (slot.status !== 'ok' || slot.slotToken === undefined) throw new Error('open failed');
    const written = await serveSecretCrud(
      STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
      {
        requestId,
        slotToken: slot.slotToken,
        value: 'new-value',
        acknowledgeDuplicateOfShared: false,
      },
      await executeWriteStaff('requester-serve', requestId, 'new-value'),
      d
    );
    if (written.status !== 'ok') throw new Error('expected ok after the fresh-stub settlement');
    expect(written.request?.status).toBe('executed');
    // The wedged stub saw the first attempt only; the fresh one read back and committed.
    expect(wedgedCalls).toBe(1);
    await expect(
      real.target({ requestId, staffSub: 'requester-serve', now: NOW })
    ).resolves.toMatchObject({ status: 'executed' });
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
    const admin1 = staff('admin-1');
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
        scope: 'sts:secret-crud.approve',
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
          ...staff('admin-1', 'sts:secret-crud.approve'),
          decisionBinding: { action: 'secret_crud_approve', request_id: requestId, nonce },
        },
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'approval_challenge_invalid' });
    // One approval settled that request, so the jti replay runs on a second pending one.
    const resubmitted = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        operation: 'update',
        folder: '/workloads/fly-app',
        key: 'APP_SECRET',
        reasonCode: 'config_fix',
        ticketRef: 'PR#5',
      },
      staff('requester-replay'),
      d
    );
    if (resubmitted.status !== 'ok' || resubmitted.request === undefined) {
      throw new Error('replay resubmit failed');
    }
    const requestId2 = resubmitted.request.id;
    // A fresh challenge but the same staff-token jti is a replay.
    const admin2SameJti: StaffIdentity = {
      ...staff('admin-2'),
      jti: admin1.jti,
    };
    const challenge2 = await serveSecretCrud(
      STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
      { requestId: requestId2, decision: 'approve' },
      admin2SameJti,
      d
    );
    if (challenge2.status !== 'ok' || challenge2.approvalNonce === undefined) {
      throw new Error('second challenge failed');
    }
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_APPROVE_PATH,
        { requestId: requestId2, approvalNonce: challenge2.approvalNonce },
        {
          ...admin2SameJti,
          scope: 'sts:secret-crud.approve',
          decisionBinding: {
            action: 'secret_crud_approve',
            request_id: requestId2,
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

  it('delete scans, proves the 24h local tail of the canonical owner, then executes', async () => {
    const d = deps([entry('/workloads/fly-app', 'TAIL_KEY', 'stale-value')]);
    d.axiomToken = 't';
    const tails: Array<{ workload: string; sinceMs: number }> = [];
    d.deliveryTail = async (workload, _key, sinceMs) => {
      tails.push({ workload, sinceMs });
      return {
        deliveriesNamingKey: 0,
        unrelayedCount: 0,
        scannedAll: true,
        producerHighSeq: 0,
        producerLastEventAt: null,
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
        unrelayedCount: 0,
        scannedAll: true,
        producerHighSeq: 0,
        producerLastEventAt: null,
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

  /**
   * Seeds 6,000 unrelated deliveries into the real fly-app BundleDO (past the old
   * 5,000-row capped tail), optionally plus one exact `ref:/shared/<key>` delivery,
   * then restarts the object and runs its alarm so bounded backfill indexes them all.
   */
  async function seedBundleDeliveries6000(extraRefKey: string | null) {
    await resetBundleObject(getBundleStub(env, config, 'fly-app'));
    const seedStub = getBundleStub(env, config, 'fly-app');
    await runInDurableObject(seedStub, (_instance, state) => {
      state.storage.transactionSync(() => {
        for (let i = 0; i < 6_000; i += 1) {
          state.storage.sql.exec(
            'INSERT INTO audit_event (event, created_at) VALUES (?, ?)',
            JSON.stringify({
              type: 'ai.kilo.sts.bundle.delivered',
              data: {
                attributes: { secrets: [`UNRELATED_${i}:1`], sources: ['own'] },
              },
            }),
            NOW
          );
        }
        if (extraRefKey !== null) {
          state.storage.sql.exec(
            'INSERT INTO audit_event (event, created_at) VALUES (?, ?)',
            JSON.stringify({
              type: 'ai.kilo.sts.bundle.delivered',
              data: {
                attributes: {
                  secrets: ['LOCAL_ALIAS:1'],
                  sources: [`ref:/shared/${extraRefKey}`],
                },
              },
            }),
            NOW
          );
        }
      });
    });
    await runInDurableObject(seedStub, (_instance, state) => state.abort('test restart')).catch(
      () => undefined
    );
    const expectedHighSeq = extraRefKey === null ? 6_000 : 6_001;
    const freshStub = getBundleStub(env, config, 'fly-app');
    // First RPC re-instantiates the object: its startup slice indexes the first bounded
    // batch and schedules the alarm; bounded alarm ticks finish the remaining rows.
    await freshStub.secretCrudDeliveryTail('__warm__', NOW);
    let alarmsRun = 0;
    while (alarmsRun < 25 && (await runDurableObjectAlarm(freshStub))) {
      alarmsRun += 1;
      if ((await freshStub.secretCrudDeliveryTail('__warm__', NOW)).scannedAll) break;
    }
    expect(alarmsRun).toBeGreaterThan(0);
    const warmed = await freshStub.secretCrudDeliveryTail('__warm__', NOW);
    expect(warmed.scannedAll).toBe(true);
    expect(warmed.producerHighSeq).toBe(expectedHighSeq);
    await runInDurableObject(freshStub, (_instance, state) => {
      expect(state.storage.kv.get<number>('bundle-delivered-key-index-v1-through-seq')).toBe(
        expectedHighSeq
      );
    });
    return freshStub;
  }

  it('B2-M01: a /shared delete succeeds past 6,000 unrelated deliveries via the real indexed tail', async () => {
    const d = deps([entry('/shared', 'UNREAD_SHARED_KEY', 'stale-value')]);
    d.axiomToken = 't';
    await seedBundleDeliveries6000(null);
    d.deliveryTail = async (workload, key, sinceMs, ownFolderOnly) =>
      await getBundleStub(env, config, workload).secretCrudDeliveryTail(
        key,
        sinceMs,
        ownFolderOnly
      );
    if (d.client === null) throw new Error('missing CRUD client');
    const deleted = vi.spyOn(d.client, 'deleteSecretForCrud');
    stubAxiomOk();
    try {
      const requestId = await approvedDelete(d, '/shared', 'UNREAD_SHARED_KEY');
      const result = await serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
        { requestId },
        staff('requester-delete'),
        d
      );
      expect(result.status).toBe('ok');
      expect(deleted).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('B2-M01: a /shared delete is refused when an exact reference sits after 6,000 deliveries', async () => {
    const d = deps([entry('/shared', 'READ_SHARED_KEY', 'stale-value')]);
    d.axiomToken = 't';
    await seedBundleDeliveries6000('READ_SHARED_KEY');
    d.deliveryTail = async (workload, key, sinceMs, ownFolderOnly) =>
      await getBundleStub(env, config, workload).secretCrudDeliveryTail(
        key,
        sinceMs,
        ownFolderOnly
      );
    if (d.client === null) throw new Error('missing CRUD client');
    const deleted = vi.spyOn(d.client, 'deleteSecretForCrud');
    stubAxiomOk();
    try {
      const requestId = await approvedDelete(d, '/shared', 'READ_SHARED_KEY');
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
          { requestId },
          staff('requester-delete'),
          d
        )
      ).resolves.toEqual({ status: 'refused', reason: 'recent_reads_in_axiom' });
      expect(deleted).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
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

  it('a retired workload needs a producer stamp older than the 744h evidence window', async () => {
    const d = deps([entry('/shared', 'RETIRED_KEY', 'stale-value')], {
      knownWorkloads: ['gone-app'],
    });
    d.axiomToken = 't';
    let producerLastEventAt = NOW - 744 * 60 * 60 * 1000;
    d.deliveryTail = async () => ({
      deliveriesNamingKey: 0,
      unrelayedCount: 0,
      scannedAll: true,
      producerHighSeq: 50,
      producerLastEventAt,
      scannedFromSeq: 51,
      scannedMaxSeq: 50,
    });
    // In-window Axiom max(seq) is 0 for every workload: silence, not a dropped suffix.
    stubAxiomOk();
    try {
      const requestId = await approvedDelete(d, '/shared', 'RETIRED_KEY');
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
          { requestId },
          staff('requester-delete'),
          d
        )
      ).resolves.toEqual({ status: 'refused', reason: 'axiom_unavailable' });

      producerLastEventAt -= 1;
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
  });

  it('an active workload with a dropped suffix still fails the delete gate closed', async () => {
    const d = deps([entry('/workloads/fly-app', 'ACTIVE_KEY', 'stale-value')]);
    d.axiomToken = 't';
    d.deliveryTail = async () => ({
      deliveriesNamingKey: 0,
      unrelayedCount: 0,
      scannedAll: true,
      producerHighSeq: 50,
      producerLastEventAt: NOW - 60_000,
      scannedFromSeq: 51,
      scannedMaxSeq: 50,
    });
    stubAxiomOk({ 'fly-app': 49 });
    try {
      const requestId = await approvedDelete(d, '/workloads/fly-app', 'ACTIVE_KEY');
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
          { requestId },
          staff('requester-delete'),
          d
        )
      ).resolves.toEqual({ status: 'refused', reason: 'axiom_unavailable' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('legacy unstamped workloads in every wave heal together on the shared 745h index clock', async () => {
    // fly-app (from policy) plus 17 historical workloads = 18 tails in waves of 8.
    const legacy = Array.from(
      { length: 17 },
      (_v, i) => `legacy-${String(i + 1).padStart(2, '0')}`
    );
    const unstamped = {
      deliveriesNamingKey: 0,
      unrelayedCount: 0,
      scannedAll: true,
      producerHighSeq: 50,
      producerLastEventAt: null,
      scannedFromSeq: 51,
      scannedMaxSeq: 50,
    };
    const entries = [
      entry('/shared', 'LEGACY_KEY', 'stale-value'),
      entry('/shared', 'LEGACY_KEY_2', 'stale-value'),
    ];
    stubAxiomOk();
    try {
      // Exactly 744h since deploy: the 1h isolate-drain margin has not elapsed.
      const warming = deps(entries, {
        knownWorkloads: legacy,
        indexedSinceMs: NOW - 744 * 60 * 60 * 1000,
      });
      warming.axiomToken = 't';
      warming.deliveryTail = async () => ({ ...unstamped });
      const warmingId = await approvedDelete(warming, '/shared', 'LEGACY_KEY');
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
          { requestId: warmingId },
          staff('requester-delete'),
          warming
        )
      ).resolves.toEqual({ status: 'refused', reason: 'axiom_unavailable' });

      // 745h since the one deploy-time stamp: every wave passes in the same window.
      const healed = deps(entries, {
        knownWorkloads: legacy,
        indexedSinceMs: NOW - 745 * 60 * 60 * 1000,
      });
      healed.axiomToken = 't';
      const tailed: string[] = [];
      healed.deliveryTail = async workload => {
        tailed.push(workload);
        return { ...unstamped };
      };
      const healedId = await approvedDelete(healed, '/shared', 'LEGACY_KEY_2');
      const result = await serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
        { requestId: healedId },
        staff('requester-delete'),
        healed
      );
      expect(result.status).toBe('ok');
      expect(new Set(tailed).size).toBe(18);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('delete refuses an imported folder on the scan alone, before workload discovery or Axiom', async () => {
    const d = deps([entry('/shared', 'ORPHAN_KEY', 'stale-value')], { imported: true });
    d.axiomToken = 't';
    let discoveries = 0;
    d.knownWorkloads = async () => {
      discoveries += 1;
      return { workloads: [], indexedSinceMs: 0 };
    };
    const axiomQuery = vi.fn(async () => new Response('{}', { status: 500 }));
    vi.stubGlobal('fetch', axiomQuery);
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
      expect(discoveries).toBe(0);
      expect(axiomQuery).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('dev export refuses a folder with secrets the dev identity cannot see', async () => {
    const d = deps([entry('/workloads/fly-app', 'APP_SECRET', 'dev-val')], { hidden: 1 });
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_DEV_EXPORT_PATH,
        { environment: 'dev', folder: '/workloads/fly-app' },
        staff('requester-serve'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'incomplete_visibility' });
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
    const admin = staff('admin-1');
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
          scope: 'sts:secret-crud.approve',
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
        key: 'BROKER_KEY',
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
    const admin = staff('admin-1');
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
    await expect(
      new SecretsBroker(bindingContext('uts'), fixtureBrokerEnv('uts')).secretCrudChallenge(
        { requestId, nonceHash },
        undefined,
        await fixtureBrokerProof('secretCrudChallenge', 'uts')
      )
    ).resolves.toEqual({
      decision: 'reject',
      operation: 'update',
      environment: 'production',
      folder: '/workloads/fly-app',
      key: 'BROKER_KEY',
      approverSub: 'admin-1',
    });
    await expect(
      new SecretsBroker(bindingContext('o11y'), fixtureBrokerEnv('o11y')).secretCrudChallenge(
        { requestId, nonceHash },
        undefined,
        await fixtureBrokerProof('secretCrudChallenge', 'o11y')
      )
    ).resolves.toBeNull();
  });

  it('broker challenge lookup emits requester context only with the opt-in', async () => {
    const d = deps([]);
    const submitted = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        operation: 'update',
        folder: '/workloads/fly-app',
        key: 'BROKER_KEY',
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
    const challenge = await serveSecretCrud(
      STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
      { requestId, decision: 'approve' },
      staff('admin-1'),
      d
    );
    if (challenge.status !== 'ok' || challenge.approvalNonce === undefined) {
      throw new Error('broker challenge failed');
    }
    const nonceHash = await sha256Hex(challenge.approvalNonce);
    const broker = new SecretsBroker(bindingContext('uts'), fixtureBrokerEnv('uts'));
    const proof = await fixtureBrokerProof('secretCrudChallenge', 'uts');
    const legacy = {
      decision: 'approve',
      operation: 'update',
      environment: 'production',
      folder: '/workloads/fly-app',
      key: 'BROKER_KEY',
      approverSub: 'admin-1',
    };
    // Without the opt-in (and with a malformed one) the answer stays on the legacy
    // six-field shape an older UTS strict-object schema accepts.
    await expect(
      broker.secretCrudChallenge({ requestId, nonceHash }, undefined, proof)
    ).resolves.toEqual(legacy);
    await expect(
      broker.secretCrudChallenge({ requestId, nonceHash }, { includeContext: 'yes' }, proof)
    ).resolves.toEqual(legacy);
    // With the opt-in the canonical requester, reason and ticket ride along end-to-end.
    await expect(
      broker.secretCrudChallenge({ requestId, nonceHash }, { includeContext: true }, proof)
    ).resolves.toEqual({
      ...legacy,
      requesterSub: 'requester-replay',
      reasonCode: 'key_rotation',
      ticketRef: 'PR#12',
    });
  });

  it('a super-admin revokes an approved request before its claim, releasing its key at once', async () => {
    const d = deps([]);
    d.superAdmins = ['admin-1', 'admin-2', 'requester-serve'];
    const submitBody = {
      environment: 'production',
      operation: 'update',
      folder: '/workloads/fly-app',
      key: 'APP_SECRET',
      reasonCode: 'key_rotation',
      ticketRef: 'PR#14410',
    } as const;
    const submitted = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      submitBody,
      staff('requester-serve'),
      d
    );
    if (submitted.status !== 'ok' || submitted.request === undefined) {
      throw new Error('revoke submit failed');
    }
    const requestId = submitted.request.id;
    await expect(approveVia(d, 'admin-1', requestId)).resolves.toMatchObject({
      status: 'ok',
      request: { status: 'approved_awaiting_write' },
    });
    // An approved request takes no further approval challenge.
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
        { requestId, decision: 'approve' },
        staff('admin-2'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'request_not_pending' });
    const rejectChallenge = async (sub: string): Promise<string> => {
      const challenge = await serveSecretCrud(
        STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
        { requestId, decision: 'reject' },
        staff(sub),
        d
      );
      if (challenge.status !== 'ok' || challenge.approvalNonce === undefined) {
        throw new Error(`reject challenge refused: ${JSON.stringify(challenge)}`);
      }
      expect(challenge.request?.status).toBe('approved_awaiting_write');
      return challenge.approvalNonce;
    };
    const reject = (sub: string, nonce: string) =>
      serveSecretCrud(
        STS_SECRET_CRUD_REJECT_PATH,
        { requestId, approvalNonce: nonce },
        {
          ...staff(sub, 'sts:secret-crud.approve'),
          decisionBinding: { action: 'secret_crud_reject', request_id: requestId, nonce },
        },
        d
      );
    // The requester can never even obtain a revoke challenge for their own approved request.
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
        { requestId, decision: 'reject' },
        staff('requester-serve'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'self_approval' });
    const nonce = await rejectChallenge('admin-2');
    // UTS confirms the canonical revocation read back from the ledger.
    await expect(
      new SecretsBroker(bindingContext('uts'), fixtureBrokerEnv('uts')).secretCrudChallenge(
        { requestId, nonceHash: await sha256Hex(nonce) },
        undefined,
        await fixtureBrokerProof('secretCrudChallenge', 'uts')
      )
    ).resolves.toEqual({
      decision: 'reject',
      operation: 'update',
      environment: 'production',
      folder: '/workloads/fly-app',
      key: 'APP_SECRET',
      approverSub: 'admin-2',
    });
    await expect(reject('admin-2', nonce)).resolves.toMatchObject({
      status: 'ok',
      request: { status: 'rejected', slotExpiresAt: null },
    });
    await expect(
      serveSecretCrud(STS_SECRET_CRUD_OPEN_SLOT_PATH, { requestId }, staff('requester-serve'), d)
    ).resolves.toEqual({ status: 'refused', reason: 'request_not_awaiting_write' });
    // The per-key lock is free at once, not when the 8-hour slot would have ended.
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
        { ...submitBody, ticketRef: 'PR#14411' },
        staff('requester-serve'),
        d
      )
    ).resolves.toMatchObject({ status: 'ok', request: { status: 'pending_approvals' } });
  });

  it('omits rejectedBySub from reject and list views without the opt-in header (legacy strict-object compatibility)', async () => {
    const d = deps([]);
    const submit = async (ticketRef: string): Promise<string> => {
      const submitted = await serveSecretCrud(
        STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
        {
          environment: 'production',
          operation: 'update',
          folder: '/workloads/fly-app',
          key: 'APP_SECRET',
          reasonCode: 'key_rotation',
          ticketRef,
        },
        staff('requester-serve'),
        d
      );
      if (submitted.status !== 'ok' || submitted.request === undefined) {
        throw new Error(`submit failed: ${JSON.stringify(submitted)}`);
      }
      return submitted.request.id;
    };
    const rejectVia = async (sub: string, requestId: string) => {
      const challenge = await serveSecretCrud(
        STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
        { requestId, decision: 'reject' },
        staff(sub),
        d
      );
      if (challenge.status !== 'ok' || challenge.approvalNonce === undefined) {
        throw new Error(`reject challenge refused: ${JSON.stringify(challenge)}`);
      }
      const nonce = challenge.approvalNonce;
      return serveSecretCrud(
        STS_SECRET_CRUD_REJECT_PATH,
        { requestId, approvalNonce: nonce },
        {
          ...staff(sub, 'sts:secret-crud.approve'),
          decisionBinding: { action: 'secret_crud_reject', request_id: requestId, nonce },
        },
        d
      );
    };
    const listRequests = async () => {
      const listed = await serveSecretCrud(
        STS_SECRET_CRUD_LIST_REQUESTS_PATH,
        {},
        staff('requester-serve'),
        d
      );
      if (listed.status !== 'ok') throw new Error(`list failed: ${JSON.stringify(listed)}`);
      return listed.requests ?? [];
    };

    const pendingId = await submit('PR#20001');
    const rejected = await rejectVia('admin-2', pendingId);
    if (rejected.status !== 'ok' || rejected.request === undefined) {
      throw new Error(`reject failed: ${JSON.stringify(rejected)}`);
    }
    expect(rejected.request.status).toBe('rejected');
    expect('rejectedBySub' in rejected.request).toBe(false);

    const approvedId = await submit('PR#20002');
    await approveVia(d, 'admin-1', approvedId);
    const revoked = await rejectVia('admin-2', approvedId);
    if (revoked.status !== 'ok' || revoked.request === undefined) {
      throw new Error(`revoke failed: ${JSON.stringify(revoked)}`);
    }
    expect(revoked.request.status).toBe('rejected');
    expect(revoked.request.approver1Sub).toBe('admin-1');
    expect('rejectedBySub' in revoked.request).toBe(false);

    const listed = await listRequests();
    for (const id of [pendingId, approvedId]) {
      const row = listed.find(request => request.id === id);
      if (row === undefined) throw new Error(`request ${id} missing from list`);
      expect('rejectedBySub' in row).toBe(false);
    }
  });

  it('includes rejectedBySub in reject and list views with the opt-in header', async () => {
    const d = deps([]);
    d.includeRejectedBy = true;
    const submit = async (ticketRef: string): Promise<string> => {
      const submitted = await serveSecretCrud(
        STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
        {
          environment: 'production',
          operation: 'update',
          folder: '/workloads/fly-app',
          key: 'APP_SECRET',
          reasonCode: 'key_rotation',
          ticketRef,
        },
        staff('requester-serve'),
        d
      );
      if (submitted.status !== 'ok' || submitted.request === undefined) {
        throw new Error(`submit failed: ${JSON.stringify(submitted)}`);
      }
      return submitted.request.id;
    };
    const rejectVia = async (sub: string, requestId: string) => {
      const challenge = await serveSecretCrud(
        STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
        { requestId, decision: 'reject' },
        staff(sub),
        d
      );
      if (challenge.status !== 'ok' || challenge.approvalNonce === undefined) {
        throw new Error(`reject challenge refused: ${JSON.stringify(challenge)}`);
      }
      const nonce = challenge.approvalNonce;
      return serveSecretCrud(
        STS_SECRET_CRUD_REJECT_PATH,
        { requestId, approvalNonce: nonce },
        {
          ...staff(sub, 'sts:secret-crud.approve'),
          decisionBinding: { action: 'secret_crud_reject', request_id: requestId, nonce },
        },
        d
      );
    };
    const listRequests = async () => {
      const listed = await serveSecretCrud(
        STS_SECRET_CRUD_LIST_REQUESTS_PATH,
        {},
        staff('requester-serve'),
        d
      );
      if (listed.status !== 'ok') throw new Error(`list failed: ${JSON.stringify(listed)}`);
      return listed.requests ?? [];
    };

    const pendingId = await submit('PR#20011');
    const pendingRow = (await listRequests()).find(request => request.id === pendingId);
    if (pendingRow === undefined) throw new Error('pending request missing from list');
    expect('rejectedBySub' in pendingRow).toBe(true);
    expect(pendingRow.rejectedBySub).toBeNull();

    const rejected = await rejectVia('admin-2', pendingId);
    if (rejected.status !== 'ok' || rejected.request === undefined) {
      throw new Error(`reject failed: ${JSON.stringify(rejected)}`);
    }
    expect('rejectedBySub' in rejected.request).toBe(true);
    expect(rejected.request.rejectedBySub).toBe('admin-2');

    const approvedId = await submit('PR#20012');
    await approveVia(d, 'admin-1', approvedId);
    const revoked = await rejectVia('admin-2', approvedId);
    if (revoked.status !== 'ok' || revoked.request === undefined) {
      throw new Error(`revoke failed: ${JSON.stringify(revoked)}`);
    }
    expect(revoked.request.approver1Sub).toBe('admin-1');
    expect('rejectedBySub' in revoked.request).toBe(true);
    expect(revoked.request.rejectedBySub).toBe('admin-2');

    const listed = await listRequests();
    const listedRejected = listed.find(request => request.id === pendingId);
    const listedRevoked = listed.find(request => request.id === approvedId);
    if (listedRejected === undefined || listedRevoked === undefined) {
      throw new Error('rejected or revoked request missing from list');
    }
    expect(listedRejected.rejectedBySub).toBe('admin-2');
    expect(listedRevoked.rejectedBySub).toBe('admin-2');
  });

  it('list fails a stuck execution 15 minutes after its claim, long before its slot ends', async () => {
    const d = deps([entry('/workloads/fly-app', 'STUCK_KEY', 'stale-value')]);
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'STUCK_KEY');
    const claimed = await d.ledger.claimDelete({
      requestId,
      requesterSub: 'requester-delete',
      attemptId: 'attempt-stuck',
      deadlineMs: Date.now() + 10_000,
      now: Date.now(),
    });
    if (!claimed.ok) throw new Error(`stuck claim refused: ${JSON.stringify(claimed)}`);
    const graceEnd = Date.parse(claimed.request.updatedAt) + 15 * 60 * 1000;
    const listAt = async (now: number) => {
      const listed = await d.ledger.list({ staffSub: 'requester-delete', now, limit: 50 });
      if ('reason' in listed) throw new Error(`list refused: ${listed.reason}`);
      const view = listed.requests.find(request => request.id === requestId);
      if (view === undefined) throw new Error('stuck request missing from list');
      return view;
    };
    const resubmit = (now: number) =>
      d.ledger.submit({
        id: crypto.randomUUID(),
        operation: 'delete',
        folder: '/workloads/fly-app',
        key: 'STUCK_KEY',
        reasonCode: 'decommission',
        ticketRef: 'PR#14412',
        requesterSub: 'requester-delete',
        now,
      });
    await expect(listAt(graceEnd - 1)).resolves.toMatchObject({ status: 'executing' });
    await expect(resubmit(graceEnd - 1)).resolves.toEqual({
      ok: false,
      reason: 'duplicate_pending_request',
    });
    const failed = await listAt(graceEnd);
    expect(failed).toMatchObject({ status: 'failed', failureCode: 'execution_interrupted' });
    expect(Date.parse(failed.slotExpiresAt ?? '') - graceEnd).toBeGreaterThan(7 * 60 * 60 * 1000);
    const stored = await runInDurableObject(getSecretCrudStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ status: string; failure_code: string | null }>(
          'SELECT status, failure_code FROM secret_change_requests WHERE id = ?',
          requestId
        )
        .one()
    );
    expect(stored).toEqual({ status: 'failed', failure_code: 'execution_interrupted' });
    await expect(resubmit(graceEnd)).resolves.toMatchObject({
      ok: true,
      request: { status: 'pending_approvals' },
    });
  });

  it('list bulk-expires legacy null-slot and extended-slot approvals before paging', async () => {
    const currentNow = NOW;
    const d = deps([
      entry('/workloads/fly-app', 'LEGACY_LIST_KEY', 'stale-value'),
      entry('/workloads/fly-app', 'EXTENDED_LIST_KEY', 'stale-value'),
      entry('/workloads/fly-app', 'FRESH_LIST_KEY', 'stale-value'),
    ]);
    d.now = () => currentNow;
    const stub = getSecretCrudStub(env, config);
    const legacyId = await approvedDelete(d, '/workloads/fly-app', 'LEGACY_LIST_KEY');
    const extendedId = await approvedDelete(d, '/workloads/fly-app', 'EXTENDED_LIST_KEY');
    const freshId = await approvedDelete(d, '/workloads/fly-app', 'FRESH_LIST_KEY');
    const deadline = currentNow + 8 * 60 * 60 * 1000;
    await runInDurableObject(stub, (_instance, state) => {
      // Legacy delete approvals store no slot expiry: the approval window alone bounds them.
      state.storage.sql.exec(
        'UPDATE secret_change_requests SET slot_expires_at = NULL WHERE id = ?',
        legacyId
      );
      // A stored slot expiry later than the approval window must not extend it.
      state.storage.sql.exec(
        'UPDATE secret_change_requests SET slot_expires_at = ? WHERE id = ?',
        deadline + 4 * 60 * 60 * 1000,
        extendedId
      );
      // Approve the third request one hour later so it stays inside its own window.
      state.storage.sql.exec(
        `UPDATE secret_change_requests
         SET approver1_at = ?, slot_expires_at = ?, updated_at = ?
         WHERE id = ?`,
        currentNow + 60 * 60 * 1000,
        deadline + 60 * 60 * 1000,
        currentNow + 60 * 60 * 1000,
        freshId
      );
    });
    const auditEvents = () =>
      runInDurableObject(stub, (_instance, state) =>
        state.storage.sql
          .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
          .toArray()
          .map(row => JSON.parse(row.event))
      );

    // One millisecond before the inclusive boundary: both rows stay untouched.
    const before = await d.ledger.list({
      staffSub: 'requester-delete',
      now: deadline - 1,
      limit: 10,
    });
    if ('reason' in before) throw new Error(`list refused: ${before.reason}`);
    expect(before.requests.find(request => request.id === legacyId)).toMatchObject({
      status: 'approved_awaiting_write',
    });
    expect(before.requests.find(request => request.id === extendedId)).toMatchObject({
      status: 'approved_awaiting_write',
    });
    const storedBefore = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ id: string; status: string }>(
          'SELECT id, status FROM secret_change_requests WHERE id IN (?, ?)',
          legacyId,
          extendedId
        )
        .toArray()
    );
    expect(storedBefore).toEqual(
      expect.arrayContaining([
        { id: legacyId, status: 'approved_awaiting_write' },
        { id: extendedId, status: 'approved_awaiting_write' },
      ])
    );
    const expiredAuditsBefore = (await auditEvents()).filter(
      event =>
        event.type === 'ai.kilo.sts.secret_crud.expired' &&
        (event.data.attributes.requestId === legacyId ||
          event.data.attributes.requestId === extendedId)
    );
    expect(expiredAuditsBefore).toEqual([]);

    // At the boundary both rows settle before paging, so the single active slot goes to
    // the fresh row and activeHasMore/activeCursor stay accurate.
    const listed = await d.ledger.list({
      staffSub: 'requester-delete',
      now: deadline,
      limit: 1,
    });
    if ('reason' in listed) throw new Error(`list refused: ${listed.reason}`);
    expect(listed.activeHasMore).toBe(false);
    expect(listed.activeCursor).toBeNull();
    expect(listed.requests.find(request => request.id === freshId)).toMatchObject({
      status: 'approved_awaiting_write',
    });

    const storedAfter = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ id: string; status: string }>(
          'SELECT id, status FROM secret_change_requests WHERE id IN (?, ?)',
          legacyId,
          extendedId
        )
        .toArray()
    );
    expect(storedAfter).toEqual(
      expect.arrayContaining([
        { id: legacyId, status: 'expired' },
        { id: extendedId, status: 'expired' },
      ])
    );
    const expiredAuditsAfter = (await auditEvents()).filter(
      event =>
        event.type === 'ai.kilo.sts.secret_crud.expired' &&
        (event.data.attributes.requestId === legacyId ||
          event.data.attributes.requestId === extendedId)
    );
    expect(expiredAuditsAfter).toHaveLength(2);
    for (const event of expiredAuditsAfter) {
      expect(event.data.actor.kind).toBe('system');
      expect(event.data.attributes.status).toBe('expired');
    }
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

  it('an uncertain write outcome does not block a later delete', async () => {
    const entries: CrudEntry[] = [entry('/workloads/fly-app', 'UNCERTAIN_KEY', 'stale-value')];
    const d = deps(entries, {
      production: [...entries, entry('/workloads/web', 'DEV_UNCERTAIN_KEY', 'prod-value')],
    });
    if (d.devClient === null) throw new Error('uncertain test needs a devClient');
    d.devClient.writeSecretForCrud = async () => ({
      status: 'unreachable',
      detail: 'manager request timed out',
      mutationOutcome: 'unknown',
    });
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'UNCERTAIN_KEY');
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_DEV_WRITE_PATH,
        {
          environment: 'dev',
          folder: '/workloads/web',
          key: 'DEV_UNCERTAIN_KEY',
          value: 'plain',
          operation: 'create',
        },
        staff('requester-serve'),
        d
      )
    ).resolves.toMatchObject({ status: 'unavailable' });
    // The write may still commit — but it is a literal on another key, so the delete's
    // own gates (scan, Axiom, tails) remain the whole proof; here Axiom is unconfigured.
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

  it('a timed-out delete claim is released back to approved by its attempt', async () => {
    const d = deps([entry('/workloads/fly-app', 'CLAIM_TIMEOUT_KEY', 'stale-value')]);
    const currentNow = NOW;
    d.now = () => currentNow;
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'CLAIM_TIMEOUT_KEY');
    // The ledger claim lands, but the caller's clock reaches the deadline first: the
    // claim call times out and serve releases the committed claim by attempt id.
    let calls = 0;
    d.now = () => {
      calls += 1;
      return calls <= 2 ? currentNow : currentNow + 29_000;
    };
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
        { requestId },
        staff('requester-delete'),
        d
      )
    ).resolves.toMatchObject({ status: 'unavailable' });
    await expect(
      d.ledger.target({ requestId, staffSub: 'requester-delete', now: currentNow })
    ).resolves.toMatchObject({ status: 'approved_awaiting_write', claimAttemptId: null });
    const rows = await runInDurableObject(getSecretCrudStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
        .toArray()
    );
    const types = rows
      .map(
        row =>
          JSON.parse(row.event) as { type: string; data: { attributes: Record<string, unknown> } }
      )
      .filter(row => row.data.attributes.requestId === requestId)
      .map(row => row.type);
    expect(types).toContain('ai.kilo.sts.secret_crud.production_delete_claimed');
    expect(types).toContain('ai.kilo.sts.secret_crud.production_delete_claim_released');
  });

  it('a stale caller clock cannot claim an approval the ledger clock sees as expired', async () => {
    const d = deps([entry('/workloads/fly-app', 'CLOCK_KEY', 'stale-value')]);
    const currentNow = Date.now() - 8 * 60 * 60 * 1000 - 20 * 60 * 1000;
    d.now = () => currentNow;
    const submitted = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        operation: 'delete',
        folder: '/workloads/fly-app',
        key: 'CLOCK_KEY',
        reasonCode: 'decommission',
        ticketRef: 'PR#13',
      },
      staff('requester-delete'),
      d
    );
    if (submitted.status !== 'ok' || submitted.request === undefined) {
      throw new Error('clock submit failed');
    }
    const requestId = submitted.request.id;
    const pastStaff = (sub: string): StaffIdentity => ({
      ...staff(sub, 'sts:secret-crud.approve'),
      authTimeSeconds: Math.floor(currentNow / 1000) - 30,
    });
    await approveVia(d, 'admin-1', requestId, pastStaff('admin-1'));
    const claimed = await d.ledger.claimDelete({
      requestId,
      requesterSub: 'requester-delete',
      attemptId: 'attempt-stale-clock',
      deadlineMs: Date.now() + 60_000,
      now: currentNow,
    });
    expect(claimed).toEqual({ ok: false, reason: 'slot_expired' });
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

  it('HTTP route answers 503 not_configured before provisioning, without loading keys or reading the body', async () => {
    let loads = 0;
    let reads = 0;
    const response = await handleSecretCrudRequest({
      request: new Request(`${config.issuer}${STS_SECRET_CRUD_LIST_METADATA_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ environment: 'production' }),
      }),
      env,
      config: { ...config, crud: null },
      policies: loadPolicies({}),
      loadTokenJwks: async () => {
        loads += 1;
        return [];
      },
      readBody: async () => {
        reads += 1;
        return { status: 'ok', text: '{}' };
      },
      waitUntil: () => undefined,
    });
    expect(response.status).toBe(503);
    expect(response.headers.get('www-authenticate')).toBeNull();
    await expect(response.json()).resolves.toEqual({ status: 'not_configured' });
    expect(loads).toBe(0);
    expect(reads).toBe(0);
  });

  it('HTTP route rejects missing credentials without loading keys or reading the body', async () => {
    let loads = 0;
    let reads = 0;
    const response = await handleSecretCrudRequest({
      request: new Request(`${config.issuer}${STS_SECRET_CRUD_LIST_METADATA_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ environment: 'production' }),
      }),
      env,
      config,
      policies: loadPolicies({}),
      loadTokenJwks: async () => {
        loads += 1;
        return [];
      },
      readBody: async () => {
        reads += 1;
        return { status: 'ok', text: '{}' };
      },
      waitUntil: () => undefined,
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain(
      `Bearer resource_metadata="${config.issuer}/.well-known/oauth-protected-resource"`
    );
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ status: 'identity_rejected' });
    expect(loads).toBe(0);
    expect(reads).toBe(0);
  });

  it('HTTP route loads the token key set once both headers are present, still before the body', async () => {
    let loads = 0;
    let reads = 0;
    const response = await handleSecretCrudRequest({
      request: new Request(`${config.issuer}${STS_SECRET_CRUD_LIST_METADATA_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer workload-token',
          'x-uts-staff-authorization': 'Bearer staff-token',
        },
        body: JSON.stringify({ environment: 'production' }),
      }),
      env,
      config,
      policies: loadPolicies({}),
      loadTokenJwks: async () => {
        loads += 1;
        return [];
      },
      readBody: async () => {
        reads += 1;
        return { status: 'ok', text: '{}' };
      },
      waitUntil: () => undefined,
    });
    // No key verifies the workload token, so the route refuses before any body read.
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain(
      `Bearer resource_metadata="${config.issuer}/.well-known/oauth-protected-resource"`
    );
    expect(loads).toBe(1);
    expect(reads).toBe(0);
  });

  it.each(['EdDSA', 'ML-DSA-87'] as const)(
    'accepts %s with Bearer casing and spacing variants',
    async alg => {
      const { publicKey, privateKey } = await generateKeyPair(alg, { extractable: true });
      const exported = await exportJWK(publicKey);
      const kid = 'sts-http-bearer-scheme-1';
      const workloadJwk = PublicTokenJwkSchema.parse({ ...exported, kid, alg, use: 'sig' });
      const nowSeconds = Math.floor(Date.now() / 1000);
      const workloadToken = await new SignJWT({
        iss: config.issuer,
        aud: STS_SECRET_CRUD.audience,
        sub: 'service:web',
        client_id: 'web',
        req: 'web',
        scope: STS_SECRET_CRUD.scope,
        env: config.environment,
        iat: nowSeconds,
        exp: nowSeconds + 120,
        jti: 'http-bearer-scheme',
      })
        .setProtectedHeader({
          alg,
          typ: ACCESS_TOKEN_TYPE,
          kid,
        })
        .sign(privateKey);
      for (const scheme of ['Bearer', 'bearer', 'BEARER', 'BeArEr']) {
        for (const spacing of [' ', '   ']) {
          let loads = 0;
          let reads = 0;
          const response = await handleSecretCrudRequest({
            request: new Request(`${config.issuer}${STS_SECRET_CRUD_LIST_METADATA_PATH}`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: `${scheme}${spacing}${workloadToken}`,
                'x-uts-staff-authorization': `${scheme}${spacing}staff-token`,
              },
              body: JSON.stringify({ environment: 'production' }),
            }),
            env,
            config,
            policies: loadPolicies({}),
            loadTokenJwks: async () => {
              loads += 1;
              return [workloadJwk];
            },
            readBody: async () => {
              reads += 1;
              return { status: 'ok', text: '{}' };
            },
            waitUntil: () => undefined,
          });
          // The signed workload token verifies only if the extra spaces were stripped and
          // the case-variant scheme accepted; the staff token is parsed and reaches the
          // UTS verifier, which is unavailable without a feed binding.
          expect(response.status).toBe(503);
          expect(response.headers.get('www-authenticate')).toBeNull();
          expect(response.headers.get('content-type')).toBe('application/json');
          expect(response.headers.get('cache-control')).toBe('no-store');
          expect(response.headers.get('retry-after')).toBe('30');
          await expect(response.json()).resolves.toEqual({
            status: 'unavailable',
            retryAfterSeconds: 30,
          });
          expect(loads).toBe(1);
          expect(reads).toBe(0);
        }
      }
    }
  );

  it('HTTP route accepts a workload token expired within the clock skew and refuses one past it', async () => {
    const { privateKey, publicKey } = await generateKeyPair('EdDSA', {
      crv: 'Ed25519',
      extractable: true,
    });
    const exported = await exportJWK(publicKey);
    const kid = 'sts-http-clock-skew-1';
    const workloadJwk = PublicTokenJwkSchema.parse({ ...exported, kid, alg: 'EdDSA', use: 'sig' });
    const nowSeconds = Math.floor(Date.now() / 1000);
    const signWorkloadToken = async (exp: number) =>
      await new SignJWT({
        iss: config.issuer,
        aud: STS_SECRET_CRUD.audience,
        sub: 'service:web',
        client_id: 'web',
        req: 'web',
        scope: STS_SECRET_CRUD.scope,
        env: config.environment,
        iat: exp - 120,
        exp,
        jti: 'http-clock-skew',
      })
        .setProtectedHeader({ alg: 'EdDSA', typ: ACCESS_TOKEN_TYPE, kid })
        .sign(privateKey);
    const requestWith = async (workloadToken: string) =>
      await handleSecretCrudRequest({
        request: new Request(`${config.issuer}${STS_SECRET_CRUD_LIST_METADATA_PATH}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${workloadToken}`,
            'x-uts-staff-authorization': 'Bearer staff-token',
          },
          body: JSON.stringify({ environment: 'production' }),
        }),
        env,
        config,
        policies: loadPolicies({}),
        loadTokenJwks: async () => [workloadJwk],
        readBody: async () => ({ status: 'ok', text: '{}' }),
        waitUntil: () => undefined,
      });

    // Within the skew window the workload token verifies and the request reaches the staff
    // verifier, which is unavailable without a feed binding; past it the route refuses at 401.
    const withinSkew = await requestWith(
      await signWorkloadToken(nowSeconds - TOKEN_CLOCK_SKEW_SECONDS + 30)
    );
    expect(withinSkew.status).toBe(503);
    const pastSkew = await requestWith(
      await signWorkloadToken(nowSeconds - TOKEN_CLOCK_SKEW_SECONDS - 5)
    );
    expect(pastSkew.status).toBe(401);
    await expect(pastSkew.json()).resolves.toEqual({ status: 'identity_rejected' });
  });

  it('HTTP route follows TOKEN_CLOCK_SKEW_SECONDS from @kilocode/sts-contracts for workload tokens', async () => {
    const customSkew = 15;
    const actual = await vi.importActual<typeof StsContractsModule>('@kilocode/sts-contracts');
    vi.doMock('@kilocode/sts-contracts', () => ({
      ...actual,
      TOKEN_CLOCK_SKEW_SECONDS: customSkew,
    }));
    try {
      const moduleSpecifier = '../../src/secret-crud/http?clock-skew-drift';
      const { handleSecretCrudRequest: mockedHandleSecretCrudRequest } = (await import(
        /* @vite-ignore */ moduleSpecifier
      )) as typeof SecretCrudHttpModule;
      const { privateKey, publicKey } = await generateKeyPair('EdDSA', {
        crv: 'Ed25519',
        extractable: true,
      });
      const exported = await exportJWK(publicKey);
      const kid = 'sts-http-clock-skew-drift-1';
      const workloadJwk = PublicTokenJwkSchema.parse({
        ...exported,
        kid,
        alg: 'EdDSA',
        use: 'sig',
      });
      const nowSeconds = Math.floor(Date.now() / 1000);
      const signWorkloadToken = async (exp: number) =>
        await new SignJWT({
          iss: config.issuer,
          aud: STS_SECRET_CRUD.audience,
          sub: 'service:web',
          client_id: 'web',
          req: 'web',
          scope: STS_SECRET_CRUD.scope,
          env: config.environment,
          iat: exp - 120,
          exp,
          jti: 'http-clock-skew-drift',
        })
          .setProtectedHeader({ alg: 'EdDSA', typ: ACCESS_TOKEN_TYPE, kid })
          .sign(privateKey);
      const requestWith = async (workloadToken: string) =>
        await mockedHandleSecretCrudRequest({
          request: new Request(`${config.issuer}${STS_SECRET_CRUD_LIST_METADATA_PATH}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${workloadToken}`,
              'x-uts-staff-authorization': 'Bearer staff-token',
            },
            body: JSON.stringify({ environment: 'production' }),
          }),
          env,
          config,
          policies: loadPolicies({}),
          loadTokenJwks: async () => [workloadJwk],
          readBody: async () => ({ status: 'ok', text: '{}' }),
          waitUntil: () => undefined,
        });

      const withinSkew = await requestWith(await signWorkloadToken(nowSeconds - customSkew + 8));
      expect(withinSkew.status).toBe(503);
      const pastSkew = await requestWith(await signWorkloadToken(nowSeconds - customSkew - 10));
      expect(pastSkew.status).toBe(401);
      await expect(pastSkew.json()).resolves.toEqual({ status: 'identity_rejected' });
    } finally {
      vi.doUnmock('@kilocode/sts-contracts');
    }
  });

  it('HTTP route rejects a DPoP-bound (cnf.jkt) workload token presented as plain Bearer', async () => {
    const { privateKey, publicKey } = await generateKeyPair('EdDSA', {
      crv: 'Ed25519',
      extractable: true,
    });
    const exported = await exportJWK(publicKey);
    const kid = 'sts-http-dpop-bound-1';
    const workloadJwk = PublicTokenJwkSchema.parse({ ...exported, kid, alg: 'EdDSA', use: 'sig' });
    const nowSeconds = Math.floor(Date.now() / 1000);
    const boundWorkloadToken = await new SignJWT({
      iss: config.issuer,
      aud: STS_SECRET_CRUD.audience,
      sub: 'service:web',
      client_id: 'web',
      req: 'web',
      scope: STS_SECRET_CRUD.scope,
      env: config.environment,
      cnf: { jkt: 'A'.repeat(43) },
      iat: nowSeconds,
      exp: nowSeconds + 120,
      jti: 'http-dpop-bound',
    })
      .setProtectedHeader({ alg: 'EdDSA', typ: ACCESS_TOKEN_TYPE, kid })
      .sign(privateKey);

    const response = await handleSecretCrudRequest({
      request: new Request(`${config.issuer}${STS_SECRET_CRUD_LIST_METADATA_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${boundWorkloadToken}`,
          'x-uts-staff-authorization': 'Bearer staff-token',
        },
        body: JSON.stringify({ environment: 'production' }),
      }),
      env,
      config,
      policies: loadPolicies({}),
      loadTokenJwks: async () => [workloadJwk],
      readBody: async () => ({ status: 'ok', text: '{}' }),
      waitUntil: () => undefined,
    });
    expect(response.status).toBe(401);
  });

  it('HTTP route rejects malformed Bearer credentials without loading keys or reading the body', async () => {
    const malformed = [
      ['Basic workload-token', 'Bearer staff-token'],
      ['Bearer workload-token', 'Basic staff-token'],
      ['BearerX workload-token', 'Bearer staff-token'],
      ['Bearer workload-token', 'BearerX staff-token'],
      ['Bearer', 'Bearer staff-token'],
      ['Bearer workload-token', 'Bearer'],
      ['bearer   ', 'Bearer staff-token'],
      ['Bearer workload-token', 'bearer   '],
      ['Bearer tok en', 'Bearer staff-token'],
      ['Bearer workload-token', 'Bearer staff token'],
      ['Bearer workload-token', 'Bearer staff\ttoken'],
      ['Bearer\tworkload-token', 'Bearer staff-token'],
      ['bearer\tworkload-token', 'Bearer staff-token'],
      ['Bearer workload-token', 'Bearer\tstaff-token'],
      ['Bearer \tworkload-token', 'Bearer staff-token'],
      ['Bearer workload!token', 'Bearer staff-token'],
      ['Bearer workload-token', 'Bearer staff:token'],
      ['Bearer =', 'Bearer staff-token'],
    ];
    for (const [authorization, staffAuthorization] of malformed) {
      let loads = 0;
      let reads = 0;
      const response = await handleSecretCrudRequest({
        request: new Request(`${config.issuer}${STS_SECRET_CRUD_LIST_METADATA_PATH}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization,
            'x-uts-staff-authorization': staffAuthorization,
          },
          body: JSON.stringify({ environment: 'production' }),
        }),
        env,
        config,
        policies: loadPolicies({}),
        loadTokenJwks: async () => {
          loads += 1;
          return [];
        },
        readBody: async () => {
          reads += 1;
          return { status: 'ok', text: '{}' };
        },
        waitUntil: () => undefined,
      });
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toContain(
        `Bearer resource_metadata="${config.issuer}/.well-known/oauth-protected-resource"`
      );
      expect(response.headers.get('content-type')).toBe('application/json');
      expect(response.headers.get('cache-control')).toBe('no-store');
      await expect(response.json()).resolves.toEqual({ status: 'identity_rejected' });
      expect(loads).toBe(0);
      expect(reads).toBe(0);
    }
  });

  it('HTTP list omits rejectedBySub without the opt-in header and includes it with the header', async () => {
    const d = deps([]);
    const submitted = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        operation: 'update',
        folder: '/workloads/fly-app',
        key: 'APP_SECRET',
        reasonCode: 'key_rotation',
        ticketRef: 'PR#20021',
      },
      staff('requester-serve'),
      d
    );
    if (submitted.status !== 'ok' || submitted.request === undefined) {
      throw new Error(`submit failed: ${JSON.stringify(submitted)}`);
    }
    const requestId = submitted.request.id;
    const challenge = await serveSecretCrud(
      STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
      { requestId, decision: 'reject' },
      staff('admin-2'),
      d
    );
    if (challenge.status !== 'ok' || challenge.approvalNonce === undefined) {
      throw new Error(`reject challenge refused: ${JSON.stringify(challenge)}`);
    }
    const nonce = challenge.approvalNonce;
    const rejected = await serveSecretCrud(
      STS_SECRET_CRUD_REJECT_PATH,
      { requestId, approvalNonce: nonce },
      {
        ...staff('admin-2', 'sts:secret-crud.approve'),
        decisionBinding: { action: 'secret_crud_reject', request_id: requestId, nonce },
      },
      d
    );
    if (rejected.status !== 'ok') throw new Error(`reject failed: ${JSON.stringify(rejected)}`);

    const workloadSigner = await makeSigner('sts-http-workload-1');
    const utsTokenSigner = await makeSigner(`${UTS_TOKEN_KID_PREFIX}http-1`);
    const utsFeedSigner = await makeSigner(`${UTS_FEED_KID_PREFIX}http-1`);
    if (workloadSigner.jwk.x === undefined) throw new Error('workload key has no x');
    const workloadJwk: TokenJwk = {
      kty: 'OKP',
      crv: 'Ed25519',
      x: workloadSigner.jwk.x,
      kid: workloadSigner.kid,
      alg: ACCESS_TOKEN_ALGORITHM,
      use: 'sig',
    };
    const listBytes = new TextEncoder().encode(
      JSON.stringify({
        revoked_before: {},
        revoked_sids: [],
        revoked_kids: [],
        revoked_pat_ids: [],
        blocked_accounts: [],
      })
    );
    const nowSeconds = Math.floor(Date.now() / 1000);
    const listHash = base64url.encode(
      new Uint8Array(await crypto.subtle.digest('SHA-256', listBytes))
    );
    const head = await new SignJWT({ iat: nowSeconds, list_hash: listHash })
      .setProtectedHeader({
        alg: ACCESS_TOKEN_ALGORITHM,
        typ: FEED_HEAD_TYPE,
        kid: utsFeedSigner.kid,
      })
      .sign(utsFeedSigner.privateKey);
    const utsKeys = { keys: [utsTokenSigner.jwk, utsFeedSigner.jwk] };
    const feed = {
      head: async () => ({ status: 'ok', head }),
      list: async () => ({ status: 'ok', list: listBytes }),
      bootstrap: async () => ({
        status: 'ok',
        jwks: utsKeys,
        keyAges: { newest: 0, oldest: 0 },
        head,
        list: listBytes,
      }),
      jwks: async () => ({
        status: 'ok',
        jwks: utsKeys,
        keyAges: { newest: 0, oldest: 0 },
      }),
    };
    const workloadToken = await signToken(workloadSigner, {
      iss: config.issuer,
      aud: STS_SECRET_CRUD.audience,
      sub: 'service:web',
      client_id: 'web',
      req: 'web',
      scope: STS_SECRET_CRUD.scope,
      env: config.environment,
      iat: nowSeconds,
      exp: nowSeconds + 120,
      jti: 'http-workload-1',
    });
    const staffToken = await signToken(utsTokenSigner, {
      iss: UTS_ENDPOINTS[config.environment].issuer,
      aud: STS_SECRET_CRUD.audience,
      sub: 'requester-serve',
      client_id: 'kilo-web',
      scope: STS_SECRET_CRUD.scope,
      sid: '00000000-0000-4000-8000-000000000003',
      jti: '00000000-0000-4000-8000-000000000004',
      iat: nowSeconds,
      exp: nowSeconds + 300,
      env: config.environment,
      auth_time: nowSeconds - 60,
      amr: ['passkey'],
    });
    const callList = (extraHeaders: Record<string, string>) =>
      handleSecretCrudRequest({
        request: new Request(`${config.issuer}${STS_SECRET_CRUD_LIST_REQUESTS_PATH}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${workloadToken}`,
            'x-uts-staff-authorization': `Bearer ${staffToken}`,
            ...extraHeaders,
          },
          body: JSON.stringify({}),
        }),
        env: { ...env, UTS_FEED: feed },
        config,
        policies: policiesIndex,
        loadTokenJwks: async () => [workloadJwk],
        readBody: async () => ({ status: 'ok', text: '{}' }),
        waitUntil: () => undefined,
      });
    const listedRow = async (extraHeaders: Record<string, string>) => {
      const response = await callList(extraHeaders);
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        status: string;
        requests?: Array<Record<string, unknown>>;
      };
      expect(body.status).toBe('ok');
      const row = body.requests?.find(request => request.id === requestId);
      if (row === undefined) throw new Error('rejected request missing from HTTP list');
      return row;
    };

    const withoutHeader = await listedRow({});
    expect('rejectedBySub' in withoutHeader).toBe(false);
    const withHeader = await listedRow({ 'x-sts-secret-crud-include-rejected-by': '1' });
    expect('rejectedBySub' in withHeader).toBe(true);
    expect(withHeader.rejectedBySub).toBe('admin-2');

    // RFC 9470 HTTP boundary: a stale passkey approval token answers 401 with step-up challenge.
    const submitForStale = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        operation: 'update',
        folder: '/workloads/fly-app',
        key: 'APP_SECRET',
        reasonCode: 'config_fix',
        ticketRef: 'PR#9470',
      },
      staff('requester-serve'),
      d
    );
    if (submitForStale.status !== 'ok' || submitForStale.request === undefined) {
      throw new Error(`submit failed: ${JSON.stringify(submitForStale)}`);
    }
    const staleRequestId = submitForStale.request.id;
    const challengeForStale = await serveSecretCrud(
      STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
      { requestId: staleRequestId, decision: 'approve' },
      staff('admin-1'),
      d
    );
    if (challengeForStale.status !== 'ok' || challengeForStale.approvalNonce === undefined) {
      throw new Error(`challenge failed: ${JSON.stringify(challengeForStale)}`);
    }
    const staleApproveToken = await signToken(utsTokenSigner, {
      iss: UTS_ENDPOINTS[config.environment].issuer,
      aud: STS_SECRET_CRUD.audience,
      sub: 'admin-1',
      client_id: 'kilo-web',
      scope: 'sts:secret-crud.approve',
      sid: '00000000-0000-4000-8000-000000000005',
      jti: '00000000-0000-4000-8000-000000000006',
      iat: nowSeconds,
      exp: nowSeconds + 300,
      env: config.environment,
      auth_time: nowSeconds - 3600,
      amr: ['passkey'],
      decision_binding: {
        action: 'secret_crud_approve',
        request_id: staleRequestId,
        nonce: challengeForStale.approvalNonce,
      },
    });
    const staleBody = JSON.stringify({
      requestId: staleRequestId,
      approvalNonce: challengeForStale.approvalNonce,
    });
    const staleResponse = await handleSecretCrudRequest({
      request: new Request(`${config.issuer}${STS_SECRET_CRUD_APPROVE_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${workloadToken}`,
          'x-uts-staff-authorization': `Bearer ${staleApproveToken}`,
        },
        body: staleBody,
      }),
      env: { ...env, UTS_FEED: feed },
      config,
      policies: policiesIndex,
      loadTokenJwks: async () => [workloadJwk],
      readBody: async () => ({ status: 'ok', text: staleBody }),
      waitUntil: () => undefined,
    });
    expect(staleResponse.status).toBe(401);
    expect(staleResponse.headers.get('www-authenticate')).toBe(
      `Bearer error="insufficient_user_authentication", error_description="approver passkey step-up required", acr_values="urn:kilocode:acr:aal2", max_age="600", resource_metadata="${config.issuer}/.well-known/oauth-protected-resource"`
    );
    expect(await staleResponse.json()).toEqual({ status: 'refused', reason: 'step_up_stale' });
  });

  it('crud client cache validates full manager config and signer context', async () => {
    const created: Array<{
      manager: ManagerConfig;
      signer: () => Promise<string>;
      sharePendingLogin: boolean | undefined;
    }> = [];
    const signed: Array<{
      env: Record<string, unknown>;
      config: { environment: string; jurisdiction: string };
      principal: string;
    }> = [];
    vi.doMock('../../src/infisical/client', () => ({
      InfisicalClient: class {
        constructor(
          manager: ManagerConfig,
          signer: () => Promise<string>,
          options: { sharePendingLogin?: boolean } = {}
        ) {
          created.push({ manager, signer, sharePendingLogin: options.sharePendingLogin });
        }
      },
    }));
    vi.doMock('../../src/infisical/sign-manager-assertion', () => ({
      signManagerAssertion: async (
        signerEnv: Record<string, unknown>,
        signerConfig: { environment: string; jurisdiction: string },
        principal: string
      ) => {
        signed.push({ env: { ...signerEnv }, config: { ...signerConfig }, principal });
        return 'signed-assertion';
      },
    }));
    vi.doMock('../../src/secret-crud/staff-token', () => ({
      verifyUtsStaffToken: async () => ({
        ok: true,
        staff: {
          sub: 'requester-serve',
          jti: 'crud-cache-jti',
          sid: 'crud-cache-sid',
          scope: STS_SECRET_CRUD.scope,
          authTimeSeconds: 0,
          amr: ['passkey'],
        },
      }),
    }));
    vi.doMock('../../src/secret-crud/serve', () => ({
      secretCrudAttemptedAction: () => 'list_metadata',
      secretCrudTargetEnvironment: () => 'production',
      serveSecretCrud: async () => ({ status: 'ok' }),
    }));
    vi.doMock('../../src/dos/stubs', () => ({
      bundleObjectName: () => 'bundle',
      getBundleStub: () => ({}),
      getRefresherStub: () => ({}),
      getSecretCrudStub: () => ({}),
      secretCrudObjectName: () => 'secret-crud:test',
    }));
    try {
      const moduleSpecifier = '../../src/secret-crud/http?crud-client-cache';
      const { handleSecretCrudRequest: freshHandleSecretCrudRequest } = (await import(
        /* @vite-ignore */ moduleSpecifier
      )) as typeof SecretCrudHttpModule;
      const { privateKey, publicKey } = await generateKeyPair('EdDSA', {
        crv: 'Ed25519',
        extractable: true,
      });
      const exported = await exportJWK(publicKey);
      if (exported.x === undefined) throw new Error('workload key has no x');
      const workloadJwk = PublicTokenJwkSchema.parse({
        ...exported,
        kid: 'sts-http-crud-cache-1',
        alg: 'EdDSA',
        use: 'sig',
      });
      const baseManager = config.crud;
      if (baseManager === null) throw new Error('expected a crud manager config');
      const baseEnv: Env = {
        ...env,
        STS_DO_CAPABILITY_KEY: 'synthetic-capability-key-a',
        STS_DO_CAPABILITY_KEY_PREVIOUS: 'synthetic-capability-key-previous-a',
      };
      const baseConfig: StsConfig = {
        ...config,
        devCrud: null,
        crud: { ...baseManager, login: { ...baseManager.login } },
      };
      const call = async (requestEnv: Env, requestConfig: StsConfig) => {
        const nowSeconds = Math.floor(Date.now() / 1000);
        const workloadToken = await new SignJWT({
          iss: requestConfig.issuer,
          aud: STS_SECRET_CRUD.audience,
          sub: 'service:web',
          client_id: 'web',
          req: 'web',
          scope: STS_SECRET_CRUD.scope,
          env: requestConfig.environment,
          iat: nowSeconds,
          exp: nowSeconds + 120,
          jti: 'crud-client-cache',
        })
          .setProtectedHeader({ alg: 'EdDSA', typ: ACCESS_TOKEN_TYPE, kid: workloadJwk.kid })
          .sign(privateKey);
        const response = await freshHandleSecretCrudRequest({
          request: new Request(`${requestConfig.issuer}${STS_SECRET_CRUD_LIST_METADATA_PATH}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${workloadToken}`,
              'x-uts-staff-authorization': 'Bearer staff-token',
            },
            body: '{}',
          }),
          env: requestEnv,
          config: requestConfig,
          policies: loadPolicies({}),
          loadTokenJwks: async () => [workloadJwk],
          readBody: async () => ({ status: 'ok', text: '{}' }),
          waitUntil: () => undefined,
        });
        expect(response.status).toBe(200);
      };

      await call(baseEnv, baseConfig);
      expect(created).toHaveLength(1);
      expect(created[0]?.sharePendingLogin).toBe(false);
      expect(created[0]?.manager).toEqual(baseManager);
      expect(created[0]?.manager).not.toBe(baseConfig.crud);
      expect(created[0]?.manager.login).not.toBe(baseConfig.crud?.login);
      await call(baseEnv, baseConfig);
      expect(created).toHaveLength(1);

      const managerVariants: Array<{ label: string; patch: (manager: ManagerConfig) => void }> = [
        {
          label: 'baseUrl',
          patch: manager => {
            manager.baseUrl = `${manager.baseUrl}/drift`;
          },
        },
        {
          label: 'projectId',
          patch: manager => {
            manager.projectId = `${manager.projectId}-drift`;
          },
        },
        {
          label: 'environmentSlug',
          patch: manager => {
            manager.environmentSlug = `${manager.environmentSlug}-drift`;
          },
        },
        {
          label: 'identityId',
          patch: manager => {
            manager.identityId = `${manager.identityId}-drift`;
          },
        },
        {
          label: 'login.issuer',
          patch: manager => {
            manager.login.issuer = `${manager.login.issuer}/drift`;
          },
        },
        {
          label: 'login.subject',
          patch: manager => {
            manager.login.subject = `${manager.login.subject}-drift`;
          },
        },
        {
          label: 'login.audience',
          patch: manager => {
            manager.login.audience = `${manager.login.audience}-drift`;
          },
        },
      ];
      for (const variant of managerVariants) {
        await call(baseEnv, baseConfig);
        const before = created.length;
        const driftedManager: ManagerConfig = {
          ...baseManager,
          login: { ...baseManager.login },
        };
        variant.patch(driftedManager);
        const driftedConfig: StsConfig = { ...baseConfig, crud: driftedManager };
        await call(baseEnv, driftedConfig);
        expect(created).toHaveLength(before + 1);
        expect(created.at(-1)?.manager).toEqual(driftedManager);
        await call(baseEnv, driftedConfig);
        expect(created).toHaveLength(before + 1);
      }

      const toggledEnvironment = config.environment === 'production' ? 'development' : 'production';
      const signerVariants: Array<{ label: string; env: Env; config: StsConfig }> = [
        {
          label: 'config.environment',
          env: baseEnv,
          config: { ...baseConfig, environment: toggledEnvironment },
        },
        {
          label: 'config.jurisdiction',
          env: baseEnv,
          config: {
            ...baseConfig,
            jurisdiction: baseConfig.jurisdiction === 'eu' ? 'none' : 'eu',
          },
        },
        {
          label: 'env.STS_ENVIRONMENT',
          env: { ...baseEnv, STS_ENVIRONMENT: toggledEnvironment },
          config: baseConfig,
        },
        {
          label: 'env.STS_ISSUER',
          env: { ...baseEnv, STS_ISSUER: 'https://sts-drift.invalid' },
          config: baseConfig,
        },
        {
          label: 'env.STS_DO_CAPABILITY_KEY',
          env: { ...baseEnv, STS_DO_CAPABILITY_KEY: 'synthetic-capability-key-b' },
          config: baseConfig,
        },
        {
          label: 'env.STS_DO_CAPABILITY_KEY_PREVIOUS',
          env: { ...baseEnv, STS_DO_CAPABILITY_KEY_PREVIOUS: 'synthetic-key-previous-b' },
          config: baseConfig,
        },
      ];
      for (const variant of signerVariants) {
        await call(baseEnv, baseConfig);
        const before = created.length;
        await call(variant.env, variant.config);
        expect(created).toHaveLength(before + 1);
        await call(variant.env, variant.config);
        expect(created).toHaveLength(before + 1);
      }

      const mutableEnv: Env = { ...baseEnv };
      const mutableConfig: StsConfig = {
        ...baseConfig,
        crud: {
          ...baseManager,
          login: { ...baseManager.login },
        },
      };
      await call(mutableEnv, mutableConfig);
      const cachedClient = created.at(-1);
      if (cachedClient === undefined) throw new Error('expected a created client');
      const snapshotManager = cachedClient.manager;
      const originalSubject = mutableConfig.crud?.login.subject;
      const originalJurisdiction = mutableConfig.jurisdiction;
      if (mutableConfig.crud !== null) {
        mutableConfig.crud.baseUrl = `${mutableConfig.crud.baseUrl}/mutated`;
        mutableConfig.crud.login.subject = 'mutated-subject';
      }
      mutableConfig.jurisdiction = originalJurisdiction === 'eu' ? 'none' : 'eu';
      mutableEnv.STS_ENVIRONMENT = toggledEnvironment;
      expect(snapshotManager.baseUrl).toBe(baseManager.baseUrl);
      expect(snapshotManager.login.subject).toBe(originalSubject);
      await cachedClient.signer();
      expect(signed.at(-1)).toEqual({
        env: expect.objectContaining({
          STS_ENVIRONMENT: baseEnv.STS_ENVIRONMENT,
          STS_ISSUER: baseEnv.STS_ISSUER,
          STS_DO_CAPABILITY_KEY: baseEnv.STS_DO_CAPABILITY_KEY,
          STS_DO_CAPABILITY_KEY_PREVIOUS: baseEnv.STS_DO_CAPABILITY_KEY_PREVIOUS,
        }),
        config: expect.objectContaining({
          environment: baseConfig.environment,
          jurisdiction: originalJurisdiction,
        }),
        principal: 'crud',
      });
    } finally {
      vi.doUnmock('../../src/infisical/client');
      vi.doUnmock('../../src/infisical/sign-manager-assertion');
      vi.doUnmock('../../src/secret-crud/staff-token');
      vi.doUnmock('../../src/secret-crud/serve');
      vi.doUnmock('../../src/dos/stubs');
    }
  });

  it('enforces the RFC 9068 at+jwt typ header on workload tokens before reading the body', async () => {
    const { publicKey, privateKey } = await generateKeyPair('Ed25519', { extractable: true });
    const exported = await exportJWK(publicKey);
    if (exported.x === undefined) throw new Error('workload key has no x');
    const kid = 'sts-http-typ-workload-1';
    const workloadJwk: TokenJwk = {
      kty: 'OKP',
      crv: 'Ed25519',
      x: exported.x,
      kid,
      alg: ACCESS_TOKEN_ALGORITHM,
      use: 'sig',
    };
    const nowSeconds = Math.floor(Date.now() / 1000);
    const claims = {
      iss: config.issuer,
      aud: STS_SECRET_CRUD.audience,
      sub: 'service:web',
      client_id: 'web',
      req: 'web',
      scope: STS_SECRET_CRUD.scope,
      env: config.environment,
      iat: nowSeconds,
      exp: nowSeconds + 120,
      jti: 'http-workload-typ',
    };
    const signWorkload = (typ?: string) =>
      new SignJWT(claims)
        .setProtectedHeader(
          typ === undefined
            ? { alg: ACCESS_TOKEN_ALGORITHM, kid }
            : { alg: ACCESS_TOKEN_ALGORITHM, kid, typ }
        )
        .sign(privateKey);
    const callList = async (workloadToken: string) => {
      let reads = 0;
      const response = await handleSecretCrudRequest({
        request: new Request(`${config.issuer}${STS_SECRET_CRUD_LIST_REQUESTS_PATH}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${workloadToken}`,
            'x-uts-staff-authorization': 'Bearer staff-token',
          },
          body: '{}',
        }),
        env,
        config,
        policies: policiesIndex,
        loadTokenJwks: async () => [workloadJwk],
        readBody: async () => {
          reads += 1;
          return { status: 'ok', text: '{}' };
        },
        waitUntil: () => undefined,
      });
      return { response, reads };
    };

    for (const typ of [undefined, 'JWT', 'secevent+jwt', 'sts-jwks-snapshot+jws']) {
      const { response, reads } = await callList(await signWorkload(typ));
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toContain(
        `Bearer resource_metadata="${config.issuer}/.well-known/oauth-protected-resource"`
      );
      expect(response.headers.get('content-type')).toBe('application/json');
      expect(response.headers.get('cache-control')).toBe('no-store');
      await expect(response.json()).resolves.toEqual({ status: 'identity_rejected' });
      expect(reads).toBe(0);
    }

    // Correctly typed access tokens (including RFC 9068 equivalent application/at+jwt and
    // case-insensitive variants) pass workload verification and reach the next gate
    // (staff-token verification), which reports unavailable without a UTS_FEED binding.
    for (const typ of [ACCESS_TOKEN_TYPE, 'application/at+jwt', 'AT+JWT']) {
      const { response, reads } = await callList(await signWorkload(typ));
      expect(response.status).toBe(503);
      expect(response.headers.get('www-authenticate')).toBeNull();
      expect(response.headers.get('content-type')).toBe('application/json');
      expect(response.headers.get('cache-control')).toBe('no-store');
      await expect(response.json()).resolves.toEqual({
        status: 'unavailable',
        retryAfterSeconds: 30,
      });
      expect(reads).toBe(0);
    }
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
        await executeWriteStaff('requester-serve', requestId, 'shared-value'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'slot_invalid' });
  });

  it('aligns route descriptor scopes with the canonical staff scope allowlist', () => {
    expect(secretCrudRequiredScope(STS_SECRET_CRUD_APPROVE_PATH)).toBe(
      STS_SECRET_CRUD_APPROVE.scope
    );
    expect(secretCrudRequiredScope(STS_SECRET_CRUD_REJECT_PATH)).toBe(
      STS_SECRET_CRUD_APPROVE.scope
    );
    for (const path of SECRET_CRUD_PATHS) {
      const scope = secretCrudRequiredScope(path);
      expect(isStaffScope(scope)).toBe(true);
      if (path !== STS_SECRET_CRUD_APPROVE_PATH && path !== STS_SECRET_CRUD_REJECT_PATH) {
        expect(scope).toBe(STS_SECRET_CRUD.scope);
      }
    }
    expect([...new Set(SECRET_CRUD_PATHS.map(secretCrudRequiredScope))].sort()).toEqual(
      [...STAFF_SCOPES].sort()
    );
  });

  it('enforces each route scope from the descriptor across every secret-CRUD path', async () => {
    const d = deps([]);
    const base = staff('admin-1');
    const binding = {
      action: 'secret_crud_approve' as const,
      request_id: '00000000-0000-4000-8000-000000000000',
      nonce: 'x'.repeat(43),
    };
    const boundApprove = {
      ...staff('admin-1', STS_SECRET_CRUD_APPROVE.scope),
      decisionBinding: binding,
    };
    const decisionBody = { requestId: binding.request_id, approvalNonce: binding.nonce };
    for (const path of SECRET_CRUD_PATHS) {
      const required = secretCrudRequiredScope(path);
      if (required === STS_SECRET_CRUD_APPROVE.scope) {
        await expect(serveSecretCrud(path, decisionBody, base, d)).resolves.toEqual({
          status: 'refused',
          reason: 'scope_mismatch',
        });
        await expect(
          serveSecretCrud(path, decisionBody, staff('admin-1', STS_SECRET_CRUD_APPROVE.scope), d)
        ).resolves.toEqual({ status: 'refused', reason: 'approval_challenge_invalid' });
      } else {
        await expect(serveSecretCrud(path, {}, boundApprove, d)).resolves.toEqual({
          status: 'refused',
          reason: 'scope_mismatch',
        });
      }
    }
  });

  it('approval decisions require the UTS step-up approve scope', async () => {
    const d = deps([]);
    const submitted = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        operation: 'create',
        folder: '/workloads/fly-app',
        key: 'SCOPE_KEY',
        reasonCode: 'config_fix',
        ticketRef: 'PR#4',
      },
      staff('requester-serve'),
      d
    );
    if (submitted.status !== 'ok' || submitted.request === undefined) {
      throw new Error('scope submit failed');
    }
    // The decision itself needs the step-up-gated approve scope: a base-scope token is
    // refused before the ledger moves.
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_APPROVE_PATH,
        { requestId: submitted.request.id, approvalNonce: 'x'.repeat(43) },
        staff('admin-1'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'scope_mismatch' });
  });

  it('a stale or non-passkey super-admin may open a challenge but never decide on it', async () => {
    const d = deps([]);
    const submitted = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        operation: 'update',
        folder: '/workloads/fly-app',
        key: 'APP_SECRET',
        reasonCode: 'config_fix',
        ticketRef: 'PR#43',
      },
      staff('requester-serve'),
      d
    );
    if (submitted.status !== 'ok' || submitted.request === undefined) {
      throw new Error('stale step-up submit failed');
    }
    const requestId = submitted.request.id;
    const staleAuthTime = Math.floor(NOW / 1000) - 11 * 60;
    const stale = (sub: string): StaffIdentity => ({
      ...staff(sub),
      authTimeSeconds: staleAuthTime,
    });

    // The allowlist still gates the challenge, however fresh or stale the caller.
    for (const outsider of [staff('requester-delete'), stale('requester-delete')]) {
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
          { requestId, decision: 'approve' },
          outsider,
          d
        )
      ).resolves.toEqual({ status: 'refused', reason: 'not_super_admin' });
    }

    // A super-admin whose base token predates the UTS passkey ceremony gets a nonce, so
    // the browser can reach the confirmation page; the decision itself stays refused
    // until the approve-scope token carries a fresh passkey step-up.
    const decisions = [
      { path: STS_SECRET_CRUD_APPROVE_PATH, decision: 'approve', action: 'secret_crud_approve' },
      { path: STS_SECRET_CRUD_REJECT_PATH, decision: 'reject', action: 'secret_crud_reject' },
    ] as const;
    for (const { path, decision, action } of decisions) {
      for (const identity of [stale('admin-1'), { ...staff('admin-2'), amr: ['sso'] }]) {
        const challenge = await serveSecretCrud(
          STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
          { requestId, decision },
          identity,
          d
        );
        if (challenge.status !== 'ok' || challenge.approvalNonce === undefined) {
          throw new Error(`stale challenge refused: ${JSON.stringify(challenge)}`);
        }
        expect(challenge.request?.status).toBe('pending_approvals');
        await expect(
          serveSecretCrud(
            path,
            { requestId, approvalNonce: challenge.approvalNonce },
            {
              ...identity,
              scope: 'sts:secret-crud.approve',
              decisionBinding: { action, request_id: requestId, nonce: challenge.approvalNonce },
            },
            d
          )
        ).resolves.toEqual({ status: 'refused', reason: 'step_up_stale' });
      }
    }

    // The refused decisions moved nothing: a fresh passkey approval still completes it.
    const approved = await approveVia(d, 'admin-1', requestId);
    if (approved.status !== 'ok') {
      throw new Error(`fresh approval failed: ${JSON.stringify(approved)}`);
    }
    expect(approved.request?.status).toBe('approved_awaiting_write');
  });

  it('an approve-scope token never reaches a base staff route, before or after spending it', async () => {
    const d = deps([]);
    const submitted = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        operation: 'update',
        folder: '/workloads/fly-app',
        key: 'APPROVE_SCOPE_KEY',
        reasonCode: 'config_fix',
        ticketRef: 'PR#41',
      },
      staff('requester-serve'),
      d
    );
    if (submitted.status !== 'ok' || submitted.request === undefined) {
      throw new Error('scope submit failed');
    }
    const requestId = submitted.request.id;
    const approver = staff('admin-1', 'sts:secret-crud.approve');
    const baseRoutes: readonly SecretCrudPath[] = [
      STS_SECRET_CRUD_DEV_READ_PATH,
      STS_SECRET_CRUD_DEV_EXPORT_PATH,
      STS_SECRET_CRUD_DEV_WRITE_PATH,
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
    ];
    const refusedEverywhere = async () => {
      for (const path of baseRoutes) {
        await expect(serveSecretCrud(path, {}, approver, d)).resolves.toEqual({
          status: 'refused',
          reason: 'scope_mismatch',
        });
      }
    };
    await refusedEverywhere();
    // Spend the token's jti on a real decision: the route gate still refuses first, so a
    // spent approve token can never be probed against a plain CRUD route.
    const challenge = await serveSecretCrud(
      STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
      { requestId, decision: 'approve' },
      staff('admin-1'),
      d
    );
    if (challenge.status !== 'ok' || challenge.approvalNonce === undefined) {
      throw new Error('challenge failed');
    }
    const decided = await serveSecretCrud(
      STS_SECRET_CRUD_APPROVE_PATH,
      { requestId, approvalNonce: challenge.approvalNonce },
      {
        ...approver,
        decisionBinding: {
          action: 'secret_crud_approve',
          request_id: requestId,
          nonce: challenge.approvalNonce,
        },
      },
      d
    );
    expect(decided.status).toBe('ok');
    await refusedEverywhere();
  });

  it('a super-admin removed after approving blocks the slot', async () => {
    const d = deps([]);
    const submitted = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        operation: 'update',
        folder: '/workloads/fly-app',
        key: 'REVOKED_APPROVER_KEY',
        reasonCode: 'config_fix',
        ticketRef: 'PR#42',
      },
      staff('requester-serve'),
      d
    );
    if (submitted.status !== 'ok' || submitted.request === undefined) {
      throw new Error('submit failed');
    }
    const requestId = submitted.request.id;
    const approved = await approveVia(d, 'admin-1', requestId);
    if (approved.status !== 'ok') throw new Error('approval failed');
    expect(approved.request?.status).toBe('approved_awaiting_write');
    // The ledger's own allowlist decides: drive it with a deployment whose list no longer
    // holds the sole approver, then with one that still does.
    const openSlotWith = (superAdmins: string) =>
      runInDurableObject(getSecretCrudStub(env, config), async (_instance, state) =>
        new SecretCrudDO(state, { ...env, SECRET_CRUD_SUPER_ADMINS: superAdmins }).openSlot({
          requestId,
          requesterSub: 'requester-serve',
          slotTokenHash: 'slot-hash',
          now: Date.now(),
        })
      );
    await expect(openSlotWith('admin-2,admin-3')).resolves.toEqual({
      ok: false,
      reason: 'approver_revoked',
    });
    const opened = await openSlotWith('admin-1,admin-3');
    expect(opened.ok).toBe(true);
  });

  it('a reject from a super-admin outside the ledger allowlist is refused', async () => {
    // The HTTP isolate may still carry the removed admin in its cached list; the ledger's own
    // allowlist decides, so the rejection never lands.
    await expect(
      getSecretCrudStub(env, config).reject({
        requestId: 'request-from-a-stale-isolate',
        approverSub: 'admin-removed',
        nonceHash: 'nonce-hash',
        staffJti: 'jti-removed',
        now: Date.now(),
      })
    ).resolves.toEqual({ ok: false, reason: 'not_super_admin' });
  });

  it('the ledger itself refuses a non-staff submit and a non-super-admin challenge', async () => {
    const stub = getSecretCrudStub(env, config);
    await expect(
      stub.submit({
        id: crypto.randomUUID(),
        operation: 'update',
        folder: '/workloads/fly-app',
        key: 'APP_SECRET',
        reasonCode: 'key_rotation',
        ticketRef: 'PR#1',
        requesterSub: 'ordinary-customer',
        now: Date.now(),
      })
    ).resolves.toEqual({ ok: false, reason: 'not_staff' });
    await expect(
      stub.issueChallenge({
        requestId: crypto.randomUUID(),
        approverSub: 'requester-delete',
        decision: 'approve',
        nonceHash: 'nonce-hash',
        now: Date.now(),
      })
    ).resolves.toEqual({ ok: false, reason: 'not_super_admin' });
  });

  it('the ledger refuses a self-approval challenge before issuing it', async () => {
    const stub = getSecretCrudStub(env, config);
    const now = Date.now();
    const submitted = await stub.submit({
      id: crypto.randomUUID(),
      operation: 'update',
      folder: '/workloads/fly-app',
      key: 'SELF_APPROVAL_KEY',
      reasonCode: 'key_rotation',
      ticketRef: 'PR#1',
      requesterSub: 'admin-1',
      now,
    });
    if (!submitted.ok) throw new Error('submit failed');
    const requestId = submitted.request.id;
    for (const decision of ['approve', 'reject'] as const) {
      await expect(
        stub.issueChallenge({
          requestId,
          approverSub: 'admin-1',
          decision,
          nonceHash: 'self-approval-nonce',
          now,
        })
      ).resolves.toEqual({ ok: false, reason: 'self_approval' });
    }
    // No challenge row was stored for the doomed ceremony.
    await expect(
      stub.challengeView({ requestId, nonceHash: 'self-approval-nonce', now })
    ).resolves.toBeNull();
  });

  it('the ledger refuses every mutation while CRUD is disabled, ignoring any caller allowlist', async () => {
    const result = await runInDurableObject(
      getSecretCrudStub(env, config),
      async (_instance, state) =>
        new SecretCrudDO(state, { ...env, CRUD_MANAGER_IDENTITY_ID: '' }).submit({
          id: crypto.randomUUID(),
          operation: 'update',
          folder: '/workloads/fly-app',
          key: 'APP_SECRET',
          reasonCode: 'key_rotation',
          ticketRef: 'PR#1',
          requesterSub: 'requester-serve',
          now: Date.now(),
        })
    );
    expect(result).toEqual({ ok: false, reason: 'not_configured' });
  });

  it('cold-start audit tables match the canonical audit-tables schema', async () => {
    expect(AUDIT_TABLE_SPECS).toEqual([
      {
        name: 'audit_event',
        columns: [
          ['seq', 'INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL'],
          ['event', 'TEXT NOT NULL'],
          ['created_at', 'INTEGER NOT NULL'],
        ],
      },
      {
        name: 'audit_watermark',
        columns: [
          ['id', 'INTEGER PRIMARY KEY NOT NULL'],
          ['relayed_seq', 'INTEGER NOT NULL'],
        ],
      },
      {
        name: 'audit_prune',
        columns: [
          ['id', 'INTEGER PRIMARY KEY NOT NULL'],
          ['pruned_at', 'INTEGER NOT NULL'],
        ],
      },
    ]);

    const stub = getSecretCrudStub(env, config);
    const schema = await runInDurableObject(stub, (_instance, state) => {
      return Object.fromEntries(
        [auditEvent, auditWatermark, auditPrune].map(table => {
          const tableConfig = getTableConfig(table);
          const columns = tableConfig.columns as unknown as readonly {
            name: string;
            getSQLType(): string;
            notNull: boolean;
            primary: boolean;
            autoIncrement?: boolean;
          }[];
          const create = state.storage.sql
            .exec<{ sql: string }>(
              "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
              tableConfig.name
            )
            .toArray();
          const actualColumns = [
            ...state.storage.sql.exec<{
              name: string;
              type: string;
              notnull: number;
              pk: number;
            }>(`PRAGMA table_info(${tableConfig.name})`),
          ].map(({ name, type, notnull, pk }) => ({
            name,
            type: type.toUpperCase(),
            notnull: notnull === 1,
            primaryKey: pk > 0,
          }));
          return [
            tableConfig.name,
            {
              createSql: create[0]?.sql ?? null,
              actualColumns,
              expectedColumns: columns.map(column => ({
                name: column.name,
                type: column.getSQLType().toUpperCase(),
                notnull: column.notNull || column.primary,
                primaryKey: column.primary,
              })),
              requiresAutoIncrement: columns.some(column => column.autoIncrement === true),
            },
          ] as const;
        })
      );
    });

    for (const table of Object.values(schema)) {
      expect(table.createSql).not.toBeNull();
      expect(table.actualColumns).toEqual(table.expectedColumns);
      expect(/\bAUTOINCREMENT\b/i.test(table.createSql ?? '')).toBe(table.requiresAutoIncrement);
    }
    expect(schema.audit_event.createSql).toMatch(
      /\bseq\s+INTEGER\s+PRIMARY KEY\s+AUTOINCREMENT\s+NOT NULL\b/i
    );
  });

  it('sqliteTableSpec derives additive columns, literal defaults, indexes and composite primary keys', () => {
    const future = sqliteTable(
      'future_audit_shape',
      {
        tenant: text('tenant').notNull(),
        seq: integer('seq').notNull(),
        note: text('note').default('none'),
        count: integer('count').default(0),
      },
      table => [
        primaryKey({ columns: [table.tenant, table.seq] }),
        index('idx_future_note_count').on(table.note, table.count),
      ]
    );
    expect(sqliteTableSpec(future)).toEqual({
      name: 'future_audit_shape',
      columns: [
        ['tenant', 'TEXT NOT NULL'],
        ['seq', 'INTEGER NOT NULL'],
        ['note', "TEXT DEFAULT 'none'"],
        ['count', 'INTEGER DEFAULT 0'],
      ],
      primaryKey: ['tenant', 'seq'],
      indexes: [{ name: 'idx_future_note_count', columns: ['note', 'count'] }],
    });
  });

  it('sqliteTableSpec rejects non-literal defaults and expression indexes', () => {
    const expressionDefault = sqliteTable('expression_default', {
      id: integer('id').primaryKey(),
      created_at: integer('created_at')
        .notNull()
        .default(sql`(unixepoch())`),
    });
    expect(() => sqliteTableSpec(expressionDefault)).toThrow(/non-literal default/);

    const generatedDefault = sqliteTable('generated_default', {
      id: integer('id').$defaultFn(() => 1),
    });
    expect(() => sqliteTableSpec(generatedDefault)).toThrow(/non-literal default/);

    const expressionIndex = sqliteTable(
      'expression_index',
      {
        id: integer('id').primaryKey(),
        name: text('name').notNull(),
      },
      table => [index('idx_lower_name').on(sql`lower(${table.name})`)]
    );
    expect(() => sqliteTableSpec(expressionIndex)).toThrow(/non-column expression/);
  });

  it('cold-start reconciliation preserves existing audit tables and rows without migration', async () => {
    const stub = getSecretCrudStub(env, config);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(`
        DROP TABLE IF EXISTS audit_event;
        DROP TABLE IF EXISTS audit_watermark;
        DROP TABLE IF EXISTS audit_prune;
        CREATE TABLE audit_event (
          seq INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
          event TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE audit_watermark (
          id INTEGER PRIMARY KEY NOT NULL,
          relayed_seq INTEGER NOT NULL
        );
        CREATE TABLE audit_prune (
          id INTEGER PRIMARY KEY NOT NULL,
          pruned_at INTEGER NOT NULL
        );
        INSERT INTO audit_event (event, created_at) VALUES ('{"legacy":true}', 123);
        INSERT INTO audit_watermark (id, relayed_seq) VALUES (1, 7);
        INSERT INTO audit_prune (id, pruned_at) VALUES (1, 99);
      `);
    });
    await runInDurableObject(stub, (_instance, state) => state.abort('test restart')).catch(
      () => undefined
    );

    const fresh = getSecretCrudStub(env, config);
    const stored = await runInDurableObject(fresh, (_instance, state) => ({
      events: [
        ...state.storage.sql.exec<{ seq: number; event: string; created_at: number }>(
          'SELECT seq, event, created_at FROM audit_event ORDER BY seq'
        ),
      ],
      watermark: state.storage.sql
        .exec<{ relayed_seq: number }>('SELECT relayed_seq FROM audit_watermark WHERE id = 1')
        .one(),
      prune: state.storage.sql
        .exec<{ pruned_at: number }>('SELECT pruned_at FROM audit_prune WHERE id = 1')
        .one(),
      eventSql: state.storage.sql
        .exec<{ sql: string }>(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'audit_event'"
        )
        .one().sql,
    }));
    expect(stored.events).toEqual([{ seq: 1, event: '{"legacy":true}', created_at: 123 }]);
    expect(stored.watermark).toEqual({ relayed_seq: 7 });
    expect(stored.prune).toEqual({ pruned_at: 99 });
    expect(stored.eventSql).toMatch(/\bAUTOINCREMENT\b/i);
  });

  it('cold-start migration adds missing columns to legacy ledger tables and preserves upsert semantics', async () => {
    const now = Date.now();
    const writeRequestId = 'legacy-write-request';
    const releaseRequestId = 'legacy-release-request';
    const legacyChallengeRequestId = 'legacy-challenge-request';
    let stub = getSecretCrudStub(env, config);
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(`
        DROP TABLE IF EXISTS secret_change_requests;
        DROP TABLE IF EXISTS approval_challenges;
        CREATE TABLE secret_change_requests (
          id TEXT PRIMARY KEY,
          operation TEXT NOT NULL,
          folder TEXT NOT NULL,
          key TEXT NOT NULL,
          reason_code TEXT NOT NULL,
          ticket_ref TEXT NOT NULL,
          requester_sub TEXT NOT NULL,
          status TEXT NOT NULL,
          approver1_sub TEXT,
          approver1_at INTEGER,
          approver2_sub TEXT,
          approver2_at INTEGER,
          slot_token_hash TEXT,
          slot_open_count INTEGER NOT NULL DEFAULT 0,
          slot_expires_at INTEGER,
          slot_consumed_at INTEGER,
          infisical_version INTEGER,
          failure_code TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE approval_challenges (
          request_id TEXT NOT NULL,
          approver_sub TEXT NOT NULL,
          nonce_hash TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          consumed_at INTEGER,
          PRIMARY KEY (request_id, approver_sub)
        );
      `);
      const insertLegacyRow = (id: string, key: string, slotTokenHash: string) => {
        state.storage.sql.exec(
          `INSERT INTO secret_change_requests (
             id, operation, folder, key, reason_code, ticket_ref, requester_sub, status,
             approver1_sub, approver1_at, slot_token_hash, slot_expires_at, created_at, updated_at
           ) VALUES (?, 'update', '/workloads/fly-app', ?, 'key_rotation', 'PR#1',
             'requester-serve', 'approved_awaiting_write', 'admin-1', ?, ?, ?, ?, ?)`,
          id,
          key,
          now,
          slotTokenHash,
          now + 3_600_000,
          now,
          now
        );
      };
      insertLegacyRow(writeRequestId, 'APP_SECRET', 'legacy-slot-a');
      insertLegacyRow(releaseRequestId, 'SHARED_KEY', 'legacy-slot-b');
      state.storage.sql.exec(
        `INSERT INTO approval_challenges (request_id, approver_sub, nonce_hash, expires_at, consumed_at)
         VALUES (?, 'admin-1', 'legacy-nonce', ?, NULL)`,
        legacyChallengeRequestId,
        now + 60_000
      );
    });
    await runInDurableObject(stub, (_instance, state) => state.abort('test restart')).catch(
      () => undefined
    );
    stub = getSecretCrudStub(env, config);

    // The first RPC re-instantiates the object and runs the cold-start schema reconciliation.
    const submitted = await stub.submit({
      id: 'post-migration-request',
      operation: 'update',
      folder: '/workloads/fly-app',
      key: 'ORPHAN_CANDIDATE',
      reasonCode: 'key_rotation',
      ticketRef: 'PR#2',
      requesterSub: 'requester-serve',
      now,
    });
    expect(submitted).toMatchObject({ ok: true });

    await runInDurableObject(stub, async (_instance, state) => {
      const migrated = state.storage.sql
        .exec<{
          rejected_by_sub: string | null;
          claim_attempt_id: string | null;
          settlement_auth_attempt_id: string | null;
          slot_open_count: number;
        }>(
          `SELECT rejected_by_sub, claim_attempt_id, settlement_auth_attempt_id, slot_open_count
           FROM secret_change_requests WHERE id = ?`,
          writeRequestId
        )
        .one();
      expect(migrated).toEqual({
        rejected_by_sub: null,
        claim_attempt_id: null,
        settlement_auth_attempt_id: null,
        slot_open_count: 0,
      });
      expect(
        state.storage.sql
          .exec<{ decision: string }>(
            'SELECT decision FROM approval_challenges WHERE request_id = ?',
            legacyChallengeRequestId
          )
          .one()
      ).toEqual({ decision: 'approve' });
    });

    const consumed = await stub.consumeSlot({
      requestId: writeRequestId,
      requesterSub: 'requester-serve',
      slotTokenHash: 'legacy-slot-a',
      protocolVersion: 2,
      now,
    });
    expect(consumed).toMatchObject({ ok: true });
    const afterConsume = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ claim_attempt_id: string | null; settlement_auth_attempt_id: string | null }>(
          `SELECT claim_attempt_id, settlement_auth_attempt_id
           FROM secret_change_requests WHERE id = ?`,
          writeRequestId
        )
        .one()
    );
    expect(afterConsume.claim_attempt_id).not.toBeNull();
    expect(afterConsume.settlement_auth_attempt_id).toBe(afterConsume.claim_attempt_id);

    const executed = await stub.markExecuted({
      requestId: writeRequestId,
      requesterSub: 'requester-serve',
      infisicalVersion: 7,
      now: now + 1,
    });
    expect(executed).toMatchObject({ ok: true });
    await expect(
      runInDurableObject(stub, (_instance, state) =>
        state.storage.sql
          .exec<{ settlement_auth_attempt_id: string | null }>(
            'SELECT settlement_auth_attempt_id FROM secret_change_requests WHERE id = ?',
            writeRequestId
          )
          .one()
      )
    ).resolves.toEqual({ settlement_auth_attempt_id: afterConsume.claim_attempt_id });

    const consumedForRelease = await stub.consumeSlot({
      requestId: releaseRequestId,
      requesterSub: 'requester-serve',
      slotTokenHash: 'legacy-slot-b',
      protocolVersion: 2,
      attemptId: 'attempt-release-b',
      now,
    });
    expect(consumedForRelease).toMatchObject({ ok: true });
    const released = await stub.releaseExecution({
      requestId: releaseRequestId,
      requesterSub: 'requester-serve',
      attemptId: 'attempt-release-b',
      now: now + 2,
    });
    expect(released).toMatchObject({ ok: true });
    await expect(
      runInDurableObject(stub, (_instance, state) =>
        state.storage.sql
          .exec<{ settlement_auth_attempt_id: string | null; status: string }>(
            'SELECT settlement_auth_attempt_id, status FROM secret_change_requests WHERE id = ?',
            releaseRequestId
          )
          .one()
      )
    ).resolves.toEqual({ settlement_auth_attempt_id: null, status: 'approved_awaiting_write' });
  });

  it('cold-start DDL creates the history index and history pagination avoids a temp sort', async () => {
    const now = Date.now();
    let stub = getSecretCrudStub(env, config);
    // Simulate a fresh object: its cold-start DDL must create both the table and the new index.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec('DROP TABLE IF EXISTS secret_change_requests');
      state.storage.sql.exec('DROP INDEX IF EXISTS idx_secret_change_created_id');
      state.storage.sql.exec('DROP INDEX IF EXISTS idx_secret_change_folder_key_status');
      state.storage.sql.exec('DROP INDEX IF EXISTS idx_secret_change_requester_status');
    });
    await runInDurableObject(stub, (_instance, state) => state.abort('test fresh restart')).catch(
      () => undefined
    );
    stub = getSecretCrudStub(env, config);
    await expect(stub.list({ staffSub: 'requester-serve', now, limit: 10 })).resolves.toEqual({
      requests: [],
      activeHasMore: false,
      activeCursor: null,
    });

    // Simulate a legacy object that has the table but not the new indexes.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec('DROP INDEX IF EXISTS idx_secret_change_created_id');
      state.storage.sql.exec('DROP INDEX IF EXISTS idx_secret_change_folder_key_status');
      state.storage.sql.exec('DROP INDEX IF EXISTS idx_secret_change_requester_status');
    });
    await runInDurableObject(stub, (_instance, state) => state.abort('test legacy restart')).catch(
      () => undefined
    );
    stub = getSecretCrudStub(env, config);
    await expect(stub.list({ staffSub: 'requester-serve', now, limit: 10 })).resolves.toEqual({
      requests: [],
      activeHasMore: false,
      activeCursor: null,
    });

    const plans = await runInDurableObject(stub, (_instance, state) => {
      const indexes = state.storage.sql
        .exec<{ name: string; sql: string }>(
          `SELECT name, sql FROM sqlite_master
           WHERE type = 'index' AND tbl_name = 'secret_change_requests'
           ORDER BY name`
        )
        .toArray();
      const explain = (query: string, ...args: (string | number)[]) =>
        state.storage.sql
          .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...args)
          .toArray()
          .map(row => row.detail);
      const activeStatuses = `('pending_approvals', 'approved_awaiting_write', 'executing')`;
      const historyPlan = explain(
        `SELECT * FROM secret_change_requests
         WHERE status NOT IN ${activeStatuses}
         ORDER BY created_at DESC, id DESC LIMIT ?`,
        10
      );
      const activePlan = explain(
        `SELECT * FROM secret_change_requests
         WHERE status IN ${activeStatuses}
         ORDER BY created_at DESC, id DESC LIMIT ?`,
        10
      );
      const activeCursorPlan = explain(
        `SELECT * FROM secret_change_requests
         WHERE status IN ${activeStatuses}
           AND (created_at < ? OR (created_at = ? AND id < ?))
         ORDER BY created_at DESC, id DESC LIMIT ?`,
        now,
        now,
        '00000000-0000-0000-0000-000000000000',
        10
      );
      const duplicatePlan = explain(
        `SELECT * FROM secret_change_requests
         WHERE folder = ? AND key = ?
           AND status IN ${activeStatuses}`,
        '/workloads/fly-app',
        'APP_SECRET'
      );
      const requesterPlan = explain(
        `SELECT * FROM secret_change_requests
         WHERE requester_sub = ?
           AND status IN ${activeStatuses}`,
        'requester-serve'
      );
      return {
        indexes,
        historyPlan,
        activePlan,
        activeCursorPlan,
        duplicatePlan,
        requesterPlan,
      };
    });

    expect(plans.indexes).toContainEqual({
      name: 'idx_secret_change_created_id',
      sql: 'CREATE INDEX idx_secret_change_created_id ON secret_change_requests (created_at, id)',
    });
    expect(plans.indexes).toContainEqual(
      expect.objectContaining({ name: 'idx_secret_change_status_created' })
    );
    expect(plans.indexes).toContainEqual({
      name: 'idx_secret_change_folder_key_status',
      sql: 'CREATE INDEX idx_secret_change_folder_key_status ON secret_change_requests (folder, key, status)',
    });
    expect(plans.indexes).toContainEqual({
      name: 'idx_secret_change_requester_status',
      sql: 'CREATE INDEX idx_secret_change_requester_status ON secret_change_requests (requester_sub, status)',
    });
    expect(plans.historyPlan.join('\n')).toContain(
      'SCAN secret_change_requests USING INDEX idx_secret_change_created_id'
    );
    expect(plans.historyPlan.join('\n')).not.toContain('USE TEMP B-TREE FOR ORDER BY');
    expect(plans.activePlan.join('\n')).toContain(
      'SEARCH secret_change_requests USING INDEX idx_secret_change_status_created'
    );
    expect(plans.activePlan.join('\n')).not.toContain(
      'SCAN secret_change_requests USING INDEX idx_secret_change_created_id'
    );
    expect(plans.activeCursorPlan.join('\n')).toContain('idx_secret_change_status_created');
    expect(plans.duplicatePlan.join('\n')).toContain(
      'SEARCH secret_change_requests USING INDEX idx_secret_change_folder_key_status'
    );
    expect(plans.requesterPlan.join('\n')).toContain(
      'SEARCH secret_change_requests USING INDEX idx_secret_change_requester_status'
    );

    // Equal created_at timestamps paginate deterministically by descending id.
    const equalTimestampIds = [
      '00000000-0000-0000-0000-000000000001',
      '00000000-0000-0000-0000-000000000002',
      '00000000-0000-0000-0000-000000000003',
      '00000000-0000-0000-0000-000000000004',
    ];
    await runInDurableObject(stub, (_instance, state) => {
      for (const id of equalTimestampIds) {
        state.storage.sql.exec(
          `INSERT INTO secret_change_requests (
             id, operation, folder, key, reason_code, ticket_ref, requester_sub, status,
             created_at, updated_at
           ) VALUES (?, 'update', '/workloads/fly-app', 'APP_SECRET', 'key_rotation', 'PR#1',
             'requester-serve', 'executed', ?, ?)`,
          id,
          now,
          now
        );
      }
    });
    const listed = await stub.list({ staffSub: 'requester-serve', now, limit: 2 });
    if ('reason' in listed) throw new Error(`list refused: ${listed.reason}`);
    expect(listed.requests.map(request => request.id)).toEqual([
      equalTimestampIds[3],
      equalTimestampIds[2],
    ]);
  });

  it('caps active requests per requester at five', async () => {
    const stub = getSecretCrudStub(env, config);
    let accepted = 0;
    let refusal: CrudDoResult | undefined;
    for (let index = 0; index < 7; index += 1) {
      const result = await stub.submit({
        id: crypto.randomUUID(),
        operation: 'update',
        folder: '/workloads/cap-app',
        key: `CAP_KEY_${index}`,
        reasonCode: 'key_rotation',
        ticketRef: 'PR#1',
        requesterSub: 'requester',
        now: Date.now(),
      });
      if (!result.ok) {
        refusal = result;
        break;
      }
      accepted += 1;
    }
    expect(accepted).toBe(5);
    expect(refusal).toEqual({ ok: false, reason: 'requester_limit_reached' });
  });

  it('the ledger re-checks the write target against its own policies at claim time', async () => {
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
        ticketRef: 'PR#77',
      },
      staff('requester-serve'),
      d
    );
    if (submitted.status !== 'ok' || submitted.request === undefined) {
      throw new Error('gate submit failed');
    }
    const requestId = submitted.request.id;
    await approveVia(d, 'admin-1', requestId);
    const slot = await serveSecretCrud(
      STS_SECRET_CRUD_OPEN_SLOT_PATH,
      { requestId },
      staff('requester-serve'),
      d
    );
    if (slot.status !== 'ok' || slot.slotToken === undefined) throw new Error('gate slot failed');
    // The DO's compiled policies no longer declare the target: the claim itself refuses,
    // whatever policy view the calling isolate holds.
    SecretCrudDO.policyIndexOverride = loadPolicies({});
    const consumed = await getSecretCrudStub(env, config).consumeSlot({
      requestId,
      requesterSub: 'requester-serve',
      slotTokenHash: await sha256Hex(slot.slotToken),
      now: Date.now(),
    });
    expect(consumed).toEqual({ ok: false, reason: 'folder_not_canonical_owner' });
  });

  it('the ledger resolves compiled production policies once for a write claim', async () => {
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
        ticketRef: 'PR#78',
      },
      staff('requester-serve'),
      d
    );
    if (submitted.status !== 'ok' || submitted.request === undefined) {
      throw new Error('gate submit failed');
    }
    const requestId = submitted.request.id;
    await approveVia(d, 'admin-1', requestId);
    const slot = await serveSecretCrud(
      STS_SECRET_CRUD_OPEN_SLOT_PATH,
      { requestId },
      staff('requester-serve'),
      d
    );
    if (slot.status !== 'ok' || slot.slotToken === undefined) throw new Error('gate slot failed');
    const previousOverride = SecretCrudDO.policyIndexOverride;
    SecretCrudDO.policyIndexOverride = policiesIndex;
    const forEnvironment = vi.spyOn(policiesIndex, 'forEnvironment');
    try {
      const consumed = await getSecretCrudStub(env, config).consumeSlot({
        requestId,
        requesterSub: 'requester-serve',
        slotTokenHash: await sha256Hex(slot.slotToken),
        now: Date.now(),
      });
      expect(consumed.ok).toBe(true);
      expect(forEnvironment).toHaveBeenCalledTimes(1);
    } finally {
      forEnvironment.mockRestore();
      SecretCrudDO.policyIndexOverride = previousOverride;
    }
  });

  it('the ledger authorizes dev operations from its own staff list and disable switch', async () => {
    const stub = getSecretCrudStub(env, config);
    await expect(stub.authorizeDev({ staffSub: 'requester-serve' })).resolves.toEqual({
      ok: true,
    });
    await expect(stub.authorizeDev({ staffSub: 'ordinary-customer' })).resolves.toEqual({
      ok: false,
      reason: 'not_staff',
    });
    await expect(
      stub.authorizeDev({ staffSub: 'ordinary-customer', access: 'dev_read' })
    ).resolves.toEqual({ ok: true });
    const disabled = await runInDurableObject(stub, async (_instance, state) =>
      new SecretCrudDO(state, { ...env, CRUD_MANAGER_IDENTITY_ID: '' }).authorizeDev({
        staffSub: 'requester-serve',
      })
    );
    expect(disabled).toEqual({ ok: false, reason: 'not_configured' });
    const disabledDevRead = await runInDurableObject(stub, async (_instance, state) =>
      new SecretCrudDO(state, { ...env, CRUD_MANAGER_IDENTITY_ID: '' }).authorizeDev({
        staffSub: 'ordinary-customer',
        access: 'dev_read',
      })
    );
    expect(disabledDevRead).toEqual({ ok: false, reason: 'not_configured' });
    // A dev write through serve is refused by the ledger for a subject serve admits but
    // the DO's own staff list does not hold.
    const d = deps([entry('/workloads/fly-app', 'APP_SECRET', 'dev-value')]);
    d.staff = ['dev-only-serve-staff'];
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_DEV_WRITE_PATH,
        {
          environment: 'dev',
          folder: '/workloads/fly-app',
          key: 'APP_SECRET',
          value: 'updated',
          operation: 'update',
        },
        staff('dev-only-serve-staff'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'not_staff' });
  });

  it.each([
    {
      path: STS_SECRET_CRUD_LIST_REQUESTS_PATH,
      body: {},
      expected: { status: 'ok', requests: [], activeHasMore: false, activeCursor: null },
    },
    {
      path: STS_SECRET_CRUD_LIST_METADATA_PATH,
      body: { environment: 'production' },
      expected: { status: 'ok', secrets: [] },
    },
    {
      path: STS_SECRET_CRUD_VALIDATE_CREATE_PATH,
      body: {
        environment: 'production',
        folder: '/workloads/fly-app',
        key: 'APP_SECRET',
        operation: 'create',
      },
      expected: { status: 'ok' },
    },
  ] as const)(
    'stale config: $path refuses removed staff but keeps the staff response',
    async ({ path, body, expected }) => {
      const d = deps([]);
      d.staff = [...d.staff, 'removed-staff'];
      if (d.client === null) throw new Error('expected CRUD client');
      const listMetadata = vi.spyOn(d.client, 'listMetadataForCrud');
      await expect(serveSecretCrud(path, body, staff('removed-staff'), d)).resolves.toEqual({
        status: 'refused',
        reason: 'not_staff',
      });
      expect(listMetadata).not.toHaveBeenCalled();
      await expect(serveSecretCrud(path, body, staff('requester-serve'), d)).resolves.toEqual(
        expected
      );
    }
  );

  it('review regression: the ledger gates both eligible and ineligible submissions', async () => {
    const d = deps([]);
    d.staff = [...d.staff, 'removed-staff'];
    const body = {
      environment: 'production',
      operation: 'update',
      key: 'APP_SECRET',
      reasonCode: 'config_fix',
      ticketRef: 'PR#42',
    };
    const eligible = { ...body, folder: '/workloads/fly-app' };
    const ineligible = { ...body, folder: '/workloads/ghost' };
    for (const target of [eligible, ineligible]) {
      await expect(
        serveSecretCrud(STS_SECRET_CRUD_SUBMIT_REQUEST_PATH, target, staff('removed-staff'), d)
      ).resolves.toEqual({ status: 'refused', reason: 'not_staff' });
    }
    await expect(
      serveSecretCrud(STS_SECRET_CRUD_SUBMIT_REQUEST_PATH, ineligible, staff('requester-serve'), d)
    ).resolves.toEqual({ status: 'refused', reason: 'folder_not_canonical_owner' });
    await expect(
      serveSecretCrud(STS_SECRET_CRUD_SUBMIT_REQUEST_PATH, eligible, staff('requester-serve'), d)
    ).resolves.toMatchObject({ status: 'ok', request: { status: 'pending_approvals' } });
  });

  it('review regression: a write settlement refusal hides the duplicate-of-shared result', async () => {
    const d = deps([entry('/shared', 'SHARED_KEY', 'shared-value')]);
    const requester = staff('requester-serve');
    const submitted = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        operation: 'update',
        folder: '/workloads/fly-app',
        key: 'APP_SECRET',
        reasonCode: 'config_fix',
        ticketRef: 'PR#42',
      },
      requester,
      d
    );
    if (submitted.status !== 'ok' || submitted.request === undefined) {
      throw new Error('submit failed');
    }
    const requestId = submitted.request.id;
    await approveVia(d, 'admin-1', requestId);
    await approveVia(d, 'admin-2', requestId);
    const slot = await serveSecretCrud(STS_SECRET_CRUD_OPEN_SLOT_PATH, { requestId }, requester, d);
    if (slot.status !== 'ok' || slot.slotToken === undefined) throw new Error('slot failed');
    const stub = getSecretCrudStub(env, config);
    d.ledger = ledgerWith(stub, {
      markFailed: params =>
        runInDurableObject(stub, (_instance, state) =>
          new SecretCrudDO(state, {
            ...env,
            SECRET_CRUD_STAFF: '',
            SECRET_CRUD_SUPER_ADMINS: '',
          }).markFailed(params)
        ),
    });
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
        {
          requestId,
          slotToken: slot.slotToken,
          value: 'shared-value',
          acknowledgeDuplicateOfShared: false,
        },
        await executeWriteStaff('requester-serve', requestId, 'shared-value'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'not_staff' });
  });

  it('review regression: a delete release surfaces the ledger freeze instead of a gate refusal', async () => {
    const d = deps([], { hidden: 1 });
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'CLAIM_KEY');
    const stub = getSecretCrudStub(env, config);
    d.ledger = ledgerWith(stub, {
      releaseExecution: params =>
        runInDurableObject(stub, (_instance, state) =>
          new SecretCrudDO(state, { ...env, CRUD_MANAGER_IDENTITY_ID: '' }).releaseExecution(params)
        ),
    });
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
        { requestId },
        staff('requester-delete'),
        d
      )
    ).resolves.toEqual({ status: 'not_configured' });
  });

  it('claim protocol: a delete scan failure after freeze returns and audits not_configured', async () => {
    const d = deps([]);
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'CLAIM_KEY');
    const stub = getSecretCrudStub(env, config);
    if (d.client === null) throw new Error('missing CRUD client');
    d.client.scanForDelete = async () => ({ status: 'unreachable', detail: 'scan unavailable' });
    d.ledger = ledgerWith(stub, {
      markFailed: params =>
        runInDurableObject(stub, (_instance, state) =>
          new SecretCrudDO(state, { ...env, CRUD_MANAGER_IDENTITY_ID: '' }).markFailed(params)
        ),
    });
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
        { requestId },
        staff('requester-delete'),
        d
      )
    ).resolves.toEqual({ status: 'not_configured' });
    const last = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq DESC LIMIT 1')
        .one()
    );
    expect(JSON.parse(last.event)).toMatchObject({
      type: 'ai.kilo.sts.secret_crud.denied',
      data: { outcome: 'denied', attributes: { requestId, refusalReason: 'not_configured' } },
    });
  });

  it('settlement review: a poisoned failure RPC recovers on a fresh ledger', async () => {
    const d = deps([]);
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'CLAIM_KEY');
    const stub = d.ledger;
    if (d.client === null) throw new Error('missing CRUD client');
    d.client.scanForDelete = async () => ({ status: 'unreachable', detail: 'scan unavailable' });
    d.ledger = ledgerWith(stub, {
      markFailed: async () => {
        throw new Error('poisoned stub');
      },
    });
    d.freshLedger = () => stub;
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
        { requestId },
        staff('requester-delete'),
        d
      )
    ).resolves.toEqual({ status: 'unavailable', retryAfterSeconds: 30 });
    await expect(
      stub.target({ requestId, staffSub: 'requester-delete', now: Date.now() })
    ).resolves.toMatchObject({ status: 'failed', failureCode: 'execution_error' });
  });

  it.each(['markFailed', 'releaseDeleteClaim'] as const)(
    'settlement finalization: a frozen ledger refusal from %s is audited',
    async method => {
      const d = deps([]);
      const stub = getSecretCrudStub(env, config);
      const requestId = await approvedDelete(d, '/workloads/fly-app', 'CLAIM_KEY');
      if (method === 'markFailed') {
        if (d.client === null) throw new Error('missing CRUD client');
        d.client.scanForDelete = async () => ({
          status: 'unreachable',
          detail: 'scan unavailable',
        });
        const poisoned = async () => {
          throw new Error('poisoned stub');
        };
        d.ledger = ledgerWith(stub, {
          markFailed: poisoned,
          target: poisoned,
          recordAudit: poisoned,
        });
        d.freshLedger = () =>
          ledgerWith(stub, {
            markFailed: params =>
              runInDurableObject(stub, (_instance, state) =>
                new SecretCrudDO(state, { ...env, CRUD_MANAGER_IDENTITY_ID: '' }).markFailed(params)
              ),
          });
      } else {
        let calls = 0;
        const currentNow = Date.now();
        d.now = () => (++calls <= 2 ? currentNow : currentNow + 29_000);
        d.ledger = ledgerWith(stub, {
          releaseDeleteClaim: params =>
            runInDurableObject(stub, (_instance, state) =>
              new SecretCrudDO(state, { ...env, CRUD_MANAGER_IDENTITY_ID: '' }).releaseDeleteClaim(
                params
              )
            ),
        });
      }
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
          { requestId },
          staff('requester-delete'),
          d
        )
      ).resolves.toEqual({ status: 'not_configured' });
      const last = await runInDurableObject(stub, (_instance, state) =>
        state.storage.sql
          .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq DESC LIMIT 1')
          .one()
      );
      expect(JSON.parse(last.event)).toMatchObject({
        type: 'ai.kilo.sts.secret_crud.denied',
        data: { outcome: 'denied', attributes: { requestId, refusalReason: 'not_configured' } },
      });
    }
  );

  it.each([
    { name: 'staff removal', override: { SECRET_CRUD_STAFF: '' } },
    { name: 'CRUD freeze', override: { CRUD_MANAGER_IDENTITY_ID: '' } },
  ])('settlement review: a completed delete is recorded after $name', async ({ override }) => {
    const d = deps([]);
    d.axiomToken = 'fixture';
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'CLAIM_KEY');
    const stub = getSecretCrudStub(env, config);
    if (d.client === null) throw new Error('missing CRUD client');
    const deleted = vi.spyOn(d.client, 'deleteSecretForCrud');
    d.ledger = ledgerWith(stub, {
      markExecuted: params =>
        runInDurableObject(stub, (_instance, state) =>
          new SecretCrudDO(state, { ...env, ...override }).markExecuted(params)
        ),
    });
    stubAxiomOk();
    try {
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
          { requestId },
          staff('requester-delete'),
          d
        )
      ).resolves.toMatchObject({ status: 'ok', request: { status: 'executed' } });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(deleted).toHaveBeenCalledOnce();
    const last = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq DESC LIMIT 1')
        .one()
    );
    expect(JSON.parse(last.event)).toMatchObject({
      type: 'ai.kilo.sts.secret_crud.executed',
      data: { outcome: 'success', attributes: { requestId, status: 'executed' } },
    });
  });

  it.each([
    {
      name: 'the requester leaves staff',
      override: { SECRET_CRUD_STAFF: '', SECRET_CRUD_SUPER_ADMINS: 'admin-1,admin-2' },
      reason: 'not_staff',
    },
    {
      name: 'the approver leaves the super-admins',
      override: { SECRET_CRUD_SUPER_ADMINS: 'admin-2' },
      reason: 'approver_revoked',
    },
    {
      name: 'policy no longer declares the target',
      override: null,
      reason: 'folder_not_canonical_owner',
    },
  ])(
    'entitlement re-check: a claimed write never reaches Infisical once $name, and frees the key',
    async ({ override, reason }) => {
      const entries: CrudEntry[] = [entry('/shared', 'SHARED_KEY', 'shared-value')];
      const d = deps(entries);
      const stub = getSecretCrudStub(env, config);
      const client = d.client;
      if (client === null) throw new Error('missing CRUD client');
      const written = vi.fn(client.writeSecretForCrud);
      d.client = { ...client, writeSecretForCrud: written };
      if (override === null) {
        // The policy changes after the claim and before the write: only the re-check sees it.
        d.client.readFolderForCrud = async (environmentSlug, folder) => {
          SecretCrudDO.policyIndexOverride = loadPolicies({});
          return client.readFolderForCrud(environmentSlug, folder);
        };
      } else {
        d.ledger = ledgerWith(stub, {
          stillEntitled: params =>
            runInDurableObject(stub, (_instance, state) =>
              new SecretCrudDO(state, { ...env, ...override }).stillEntitled(params)
            ),
        });
      }
      const submit = () =>
        serveSecretCrud(
          STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
          {
            environment: 'production',
            operation: 'update',
            folder: '/workloads/fly-app',
            key: 'APP_SECRET',
            reasonCode: 'key_rotation',
            ticketRef: 'PR#200',
          },
          staff('requester-serve'),
          d
        );
      const submitted = await submit();
      if (submitted.status !== 'ok' || submitted.request === undefined) {
        throw new Error('submit failed');
      }
      const requestId = submitted.request.id;
      await approveVia(d, 'admin-1', requestId);
      const slot = await serveSecretCrud(
        STS_SECRET_CRUD_OPEN_SLOT_PATH,
        { requestId },
        staff('requester-serve'),
        d
      );
      if (slot.status !== 'ok' || slot.slotToken === undefined) throw new Error('open failed');
      const result = await serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
        {
          requestId,
          slotToken: slot.slotToken,
          value: 'new-value',
          acknowledgeDuplicateOfShared: false,
        },
        await executeWriteStaff('requester-serve', requestId, 'new-value'),
        d
      );
      SecretCrudDO.policyIndexOverride = policiesIndex;
      expect(result).toMatchObject({ status: 'refused', reason });
      expect(written).not.toHaveBeenCalled();
      // The ledger failed the claim itself: the key is free at once, not after the grace.
      const row = await stub.target({ requestId, staffSub: 'requester-serve', now: Date.now() });
      expect(row).toMatchObject({
        status: 'failed',
        failureCode: reason,
      });
      d.ledger = stub;
      expect((await submit()).status).toBe('ok');
    }
  );

  it('entitlement re-check: a claimed delete never reaches Infisical once the requester leaves staff, and frees the key', async () => {
    const d = deps([]);
    d.axiomToken = 'fixture';
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'CLAIM_KEY');
    const stub = getSecretCrudStub(env, config);
    if (d.client === null) throw new Error('missing CRUD client');
    const deleted = vi.spyOn(d.client, 'deleteSecretForCrud');
    d.ledger = ledgerWith(stub, {
      stillEntitled: params =>
        runInDurableObject(stub, (_instance, state) =>
          new SecretCrudDO(state, { ...env, SECRET_CRUD_STAFF: '' }).stillEntitled(params)
        ),
    });
    stubAxiomOk();
    try {
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
          { requestId },
          staff('requester-delete'),
          d
        )
      ).resolves.toEqual({ status: 'refused', reason: 'not_staff' });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(deleted).not.toHaveBeenCalled();
    await expect(
      stub.target({ requestId, staffSub: 'requester-delete', now: Date.now() })
    ).resolves.toMatchObject({ status: 'failed', failureCode: 'not_staff' });
    d.ledger = stub;
    await expect(approvedDelete(d, '/workloads/fly-app', 'CLAIM_KEY')).resolves.toEqual(
      expect.any(String)
    );
  });

  it('settlement review: another staff member’s denial includes the claimed request metadata', async () => {
    const d = deps([]);
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'CLAIM_KEY');
    const stub = getSecretCrudStub(env, config);
    const now = Date.now();
    await expect(
      stub.claimDelete({
        requestId,
        requesterSub: 'requester-delete',
        attemptId: 'owner-attempt',
        deadlineMs: now + 10_000,
        now,
        protocolVersion: 2,
      })
    ).resolves.toMatchObject({ ok: true, request: { status: 'executing' } });
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
        { requestId },
        staff('requester-serve'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'already_executing' });
    const last = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq DESC LIMIT 1')
        .one()
    );
    expect(JSON.parse(last.event)).toMatchObject({
      type: 'ai.kilo.sts.secret_crud.denied',
      data: {
        outcome: 'denied',
        attributes: {
          folder: '/workloads/fly-app',
          key: 'CLAIM_KEY',
          operation: 'delete',
          reasonCode: 'decommission',
          ticketRef: 'PR#8',
          status: 'executing',
        },
      },
    });
  });

  it('settlement review: an executing claim refuses settlement by a different active staff member', async () => {
    const d = deps([]);
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'CLAIM_KEY');
    const stub = d.ledger;
    const now = Date.now();
    const params = {
      requestId,
      requesterSub: 'requester-delete',
      attemptId: 'owner-attempt',
      now,
    };
    await expect(
      stub.claimDelete({ ...params, deadlineMs: now + 10_000, protocolVersion: 2 })
    ).resolves.toMatchObject({ ok: true, request: { status: 'executing' } });
    const other = { ...params, requesterSub: 'requester-serve' };
    const refused = { ok: false, reason: 'not_requester' };
    await expect(stub.markExecuted({ ...other, infisicalVersion: null })).resolves.toEqual(refused);
    await expect(stub.markFailed({ ...other, failureCode: 'execution_error' })).resolves.toEqual(
      refused
    );
    await expect(stub.releaseExecution(other)).resolves.toEqual(refused);
    await expect(stub.releaseDeleteClaim(other)).resolves.toEqual(refused);
    await expect(
      stub.target({ requestId, now, staffSub: 'requester-delete' })
    ).resolves.toMatchObject({ status: 'executing' });
  });

  it('releaseExecution refuses stale, empty, omitted, and unowned claims without clearing the executing row', async () => {
    const d = deps([]);
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'CLAIM_KEY');
    const stub = getSecretCrudStub(env, config);
    const now = Date.now();
    const params = {
      requestId,
      requesterSub: 'requester-delete',
      attemptId: 'owner-attempt',
      now,
    };
    await expect(
      stub.claimDelete({ ...params, deadlineMs: now + 10_000, protocolVersion: 2 })
    ).resolves.toMatchObject({ ok: true, request: { status: 'executing' } });
    const readState = () =>
      runInDurableObject(stub, (_instance, state) =>
        state.storage.sql
          .exec<{
            status: string;
            claim_attempt_id: string | null;
            settlement_auth_attempt_id: string | null;
          }>(
            `SELECT status, claim_attempt_id, settlement_auth_attempt_id
             FROM secret_change_requests WHERE id = ?`,
            requestId
          )
          .one()
      );
    const owned = {
      status: 'executing',
      claim_attempt_id: 'owner-attempt',
      settlement_auth_attempt_id: 'owner-attempt',
    };
    await expect(readState()).resolves.toEqual(owned);
    for (const attemptId of ['stale-attempt', '', undefined]) {
      const result = await stub.releaseExecution({ ...params, attemptId: attemptId as string });
      expect(result).toEqual({ ok: false, reason: 'request_not_awaiting_write' });
      await expect(readState()).resolves.toEqual(owned);
    }
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        'UPDATE secret_change_requests SET claim_attempt_id = NULL WHERE id = ?',
        requestId
      );
    });
    const unowned = { ...owned, claim_attempt_id: null };
    await expect(readState()).resolves.toEqual(unowned);
    await expect(stub.releaseExecution(params)).resolves.toEqual({
      ok: false,
      reason: 'request_not_awaiting_write',
    });
    await expect(readState()).resolves.toEqual(unowned);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        'UPDATE secret_change_requests SET claim_attempt_id = ? WHERE id = ?',
        'owner-attempt',
        requestId
      );
    });
    await expect(stub.releaseExecution(params)).resolves.toMatchObject({
      ok: true,
      request: { status: 'approved_awaiting_write' },
    });
    await expect(readState()).resolves.toEqual({
      status: 'approved_awaiting_write',
      claim_attempt_id: null,
      settlement_auth_attempt_id: null,
    });
  });

  it('settlement protocol wiring: a delete claimed through serve requires a subject', async () => {
    const d = deps([]);
    const stub = getSecretCrudStub(env, config);
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'CLAIM_KEY');
    if (d.client === null) throw new Error('missing CRUD client');
    d.client.scanForDelete = async () => {
      await runInDurableObject(stub, async instance => {
        const now = Date.now();
        await expect(
          Reflect.apply(instance.target, instance, [{ requestId, now }])
        ).resolves.toEqual({ reason: 'not_staff' });
        await expect(
          Reflect.apply(instance.markExecuted, instance, [
            { requestId, now, infisicalVersion: null },
          ])
        ).resolves.toEqual({ ok: false, reason: 'not_requester' });
      });
      return { status: 'fresh', referenced: false, imported: false, hidden: 1 };
    };
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
        { requestId },
        staff('requester-delete'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'incomplete_visibility' });
  });

  it.each(['unknown', 'not_applied'] as const)(
    'settlement outcome: a real write claim requires a subject and reports %s',
    async mutationOutcome => {
      const d = deps([]);
      const stub = getSecretCrudStub(env, config);
      const requester = staff('requester-serve');
      const requestId = crypto.randomUUID();
      await expect(
        stub.submit({
          id: requestId,
          operation: 'update',
          folder: '/workloads/fly-app',
          key: 'APP_SECRET',
          reasonCode: 'config_fix',
          ticketRef: 'PR#42',
          requesterSub: requester.sub,
          now: Date.now(),
        })
      ).resolves.toMatchObject({ ok: true });
      await approveVia(d, 'admin-1', requestId);
      await approveVia(d, 'admin-2', requestId);
      const slot = await serveSecretCrud(
        STS_SECRET_CRUD_OPEN_SLOT_PATH,
        { requestId },
        requester,
        d
      );
      if (slot.status !== 'ok' || slot.slotToken === undefined) throw new Error('slot failed');
      const markFailed = vi.fn<SecretCrudDO['markFailed']>(params =>
        runInDurableObject(stub, (_instance, state) =>
          new SecretCrudDO(state, { ...env, CRUD_MANAGER_IDENTITY_ID: '' }).markFailed(params)
        )
      );
      d.ledger = ledgerWith(stub, { markFailed });
      if (d.client === null) throw new Error('missing CRUD client');
      let subjectlessTarget: unknown;
      let subjectlessSettlement: unknown;
      d.client.writeSecretForCrud = async () => {
        await runInDurableObject(stub, async instance => {
          const now = Date.now();
          subjectlessTarget = await Reflect.apply(instance.target, instance, [{ requestId, now }]);
          subjectlessSettlement = await Reflect.apply(instance.markExecuted, instance, [
            { requestId, now, infisicalVersion: null },
          ]);
        });
        return { status: 'unreachable', detail: 'write unavailable', mutationOutcome };
      };
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
          {
            requestId,
            slotToken: slot.slotToken,
            value: 'new-value',
            acknowledgeDuplicateOfShared: false,
          },
          await executeWriteStaff('requester-serve', requestId, 'new-value'),
          d
        )
      ).resolves.toEqual(
        mutationOutcome === 'not_applied'
          ? { status: 'not_configured' }
          : { status: 'unavailable', retryAfterSeconds: 30 }
      );
      expect(markFailed).toHaveBeenCalledWith(
        expect.objectContaining({
          failureCode:
            mutationOutcome === 'unknown' ? 'mutation_outcome_unknown' : 'infisical_unavailable',
        })
      );
      expect(subjectlessTarget).toEqual({ reason: 'not_staff' });
      expect(subjectlessSettlement).toEqual({ ok: false, reason: 'not_requester' });
    }
  );

  it.each(['unknown', 'not_applied', 'rejected'] as const)(
    'settlement outcome: delete response preserves the %s outcome after a settlement refusal',
    async outcome => {
      const d = deps([]);
      d.axiomToken = 'fixture';
      const requestId = await approvedDelete(d, '/workloads/fly-app', 'CLAIM_KEY');
      const stub = getSecretCrudStub(env, config);
      d.ledger = ledgerWith(stub, {
        markFailed: params =>
          runInDurableObject(stub, (_instance, state) =>
            new SecretCrudDO(state, { ...env, CRUD_MANAGER_IDENTITY_ID: '' }).markFailed(params)
          ),
      });
      if (d.client === null) throw new Error('missing CRUD client');
      d.client.deleteSecretForCrud = async () => {
        if (outcome === 'rejected') throw new Error('delete reply was lost');
        return { status: 'unreachable', detail: 'delete unavailable', mutationOutcome: outcome };
      };
      const deleted = vi.spyOn(d.client, 'deleteSecretForCrud');
      stubAxiomOk();
      try {
        await expect(
          serveSecretCrud(
            STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
            { requestId },
            staff('requester-delete'),
            d
          )
        ).resolves.toEqual(
          outcome === 'not_applied'
            ? { status: 'not_configured' }
            : { status: 'unavailable', retryAfterSeconds: 30 }
        );
        expect(deleted).toHaveBeenCalledOnce();
      } finally {
        vi.unstubAllGlobals();
      }
    }
  );

  it.each(['releaseDeleteClaim', 'releaseExecution'] as const)(
    'settlement recovery: %s releases the claim, audits it, and rejects omitted-subject settlement',
    async method => {
      const d = deps([]);
      const requestId = await approvedDelete(d, '/workloads/fly-app', 'CLAIM_KEY');
      const stub = getSecretCrudStub(env, config);
      const now = Date.now();
      const params = { requestId, requesterSub: 'requester-delete', attemptId: 'v2', now };
      await expect(
        stub.claimDelete({ ...params, deadlineMs: now + 10_000, protocolVersion: 2 })
      ).resolves.toMatchObject({ ok: true, request: { status: 'executing' } });
      await stub[method](params);
      const released = await runInDurableObject(stub, (_instance, state) =>
        state.storage.sql
          .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
          .toArray()
          .map(row => JSON.parse(row.event))
      );
      expect(released.at(-1)).toMatchObject({
        type: 'ai.kilo.sts.secret_crud.production_delete_claim_released',
        data: { attributes: { requestId } },
      });
      await expect(stub.target({ requestId, staffSub: 'admin-1', now })).resolves.toMatchObject({
        status: 'approved_awaiting_write',
      });
      await runInDurableObject(stub, async (instance, state) => {
        // Even a row without `settlement_auth_attempt_id` rejects omitted-subject settlement.
        state.storage.sql.exec(
          `UPDATE secret_change_requests SET status = 'executing', claim_attempt_id = ?, updated_at = ? WHERE id = ?`,
          'legacy-attempt',
          now,
          requestId
        );
        await expect(
          Reflect.apply(instance.target, instance, [{ requestId, now }])
        ).resolves.toEqual({ reason: 'not_staff' });
        await expect(
          Reflect.apply(instance.markExecuted, instance, [
            { requestId, now, infisicalVersion: null },
          ])
        ).resolves.toEqual({ ok: false, reason: 'not_requester' });
      });
    }
  );

  it.each(['delete', 'update'] as const)(
    'claim protocol: a new Worker %s claim requires its requester on every settlement RPC',
    async operation => {
      const d = deps([]);
      const stub = getSecretCrudStub(env, config);
      const requesterSub = operation === 'delete' ? 'requester-delete' : 'requester-serve';
      const requester = staff(requesterSub);
      const now = Date.now();
      const attemptId = 'new-attempt';
      let requestId: string;
      if (operation === 'delete') {
        requestId = await approvedDelete(d, '/workloads/fly-app', 'CLAIM_KEY');
        const params = {
          requestId,
          requesterSub,
          attemptId,
          deadlineMs: now + 10_000,
          now,
          protocolVersion: 2,
        } as const;
        await expect(stub.claimDelete(params)).resolves.toMatchObject({ ok: true });
      } else {
        const submitted = await serveSecretCrud(
          STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
          {
            environment: 'production',
            operation: 'update',
            folder: '/workloads/fly-app',
            key: 'APP_SECRET',
            reasonCode: 'config_fix',
            ticketRef: 'PR#42',
          },
          requester,
          d
        );
        if (submitted.status !== 'ok' || submitted.request === undefined)
          throw new Error('submit failed');
        requestId = submitted.request.id;
        await approveVia(d, 'admin-1', requestId);
        await approveVia(d, 'admin-2', requestId);
        const slot = await serveSecretCrud(
          STS_SECRET_CRUD_OPEN_SLOT_PATH,
          { requestId },
          requester,
          d
        );
        if (slot.status !== 'ok' || slot.slotToken === undefined) throw new Error('slot failed');
        const params = {
          requestId,
          requesterSub,
          slotTokenHash: await sha256Hex(slot.slotToken),
          now,
          protocolVersion: 2,
        } as const;
        await expect(stub.consumeSlot(params)).resolves.toMatchObject({ ok: true });
      }
      await runInDurableObject(stub, async instance => {
        const params = {
          requestId,
          now,
          attemptId,
          infisicalVersion: null,
          failureCode: 'execution_error',
        };
        await expect(Reflect.apply(instance.target, instance, [params])).resolves.toEqual({
          reason: 'not_staff',
        });
        await expect(
          instance.target({ requestId, now, staffSub: 'admin-1' })
        ).resolves.toMatchObject({
          status: 'executing',
          claimAttemptId: null,
          slotTokenHash: null,
        });
        await expect(Reflect.apply(instance.markExecuted, instance, [params])).resolves.toEqual({
          ok: false,
          reason: 'not_requester',
        });
        for (const method of ['markFailed', 'releaseExecution'] as const) {
          await expect(Reflect.apply(instance[method], instance, [params])).resolves.toEqual({
            ok: false,
            reason: 'not_staff',
          });
        }
        await Reflect.apply(instance.releaseDeleteClaim, instance, [params]);
        await expect(
          instance.target({ requestId, now, staffSub: requesterSub })
        ).resolves.toMatchObject({ status: 'executing' });
        await expect(instance.markExecuted({ ...params, requesterSub })).resolves.toMatchObject({
          ok: true,
          request: { status: 'executed' },
        });
      });
    }
  );

  it('review regression: staff removal between metadata fetch and audit returns an audited denial', async () => {
    const d = deps([entry('/workloads/fly-app', 'APP_SECRET', 'fixture')]);
    const stub = getSecretCrudStub(env, config);
    if (d.client === null) throw new Error('missing metadata client');
    const listMetadata = vi.spyOn(d.client, 'listMetadataForCrud');
    d.ledger = ledgerWith(stub, {
      recordAudit: (record, reportRefusal) =>
        runInDurableObject(stub, (_instance, state) =>
          new SecretCrudDO(state, {
            ...env,
            SECRET_CRUD_STAFF: '',
            SECRET_CRUD_SUPER_ADMINS: '',
          }).recordAudit(record, reportRefusal)
        ),
    });
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_LIST_METADATA_PATH,
        { environment: 'production' },
        staff('requester-serve'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'not_staff' });
    expect(listMetadata).toHaveBeenCalledOnce();
    const events = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
        .toArray()
    );
    expect(events.map(({ event }) => JSON.parse(event))).toEqual([
      expect.objectContaining({
        type: 'ai.kilo.sts.secret_crud.metadata_listed',
        data: expect.objectContaining({
          outcome: 'denied',
          attributes: expect.objectContaining({ refusalReason: 'not_staff' }),
        }),
      }),
    ]);
  });

  it.each([
    { action: 'executed', outcome: 'success' },
    { action: 'denied', outcome: 'denied', actorKind: 'system' },
    { action: 'denied', outcome: 'success' },
    { action: 'toString', outcome: 'denied' },
    { action: '__proto__', outcome: 'denied' },
  ] as const)('review regression: Worker audit rejects $action/$outcome', async record => {
    const stub = getSecretCrudStub(env, config);
    await runInDurableObject(stub, async instance => {
      await expect(
        instance.recordAudit({
          ...record,
          action: record.action as unknown as SecretCrudAuditAction,
          actorSub: 'requester-serve',
          targetEnvironment: 'production',
        })
      ).rejects.toThrow('invalid Worker secret-crud audit record');
    });
  });

  it('classifies secret-CRUD OCSF activity from canonical metadata and operation precedence', () => {
    const activityFor = (action: SecretCrudAuditAction, operation?: string) =>
      secretCrudEvent('production', {
        action,
        actorSub: 'requester-serve',
        outcome: 'success',
        operation,
        targetEnvironment: 'production',
      }).data.activityId;
    expect(activityFor('dev_read', 'delete')).toBe(OCSF_API_ACTIVITY.read);
    expect(activityFor('metadata_listed', 'update')).toBe(OCSF_API_ACTIVITY.read);
    expect(activityFor('dev_delete', 'create')).toBe(OCSF_API_ACTIVITY.delete);
    expect(activityFor('dev_delete_failed', 'update')).toBe(OCSF_API_ACTIVITY.delete);
    expect(activityFor('request_created')).toBe(OCSF_API_ACTIVITY.create);
    expect(activityFor('request_created', 'delete')).toBe(OCSF_API_ACTIVITY.delete);
    expect(activityFor('request_created', 'update')).toBe(OCSF_API_ACTIVITY.create);
    expect(activityFor('dev_write')).toBe(OCSF_API_ACTIVITY.update);
    expect(activityFor('dev_write_attempted', 'delete')).toBe(OCSF_API_ACTIVITY.delete);
    expect(activityFor('dev_write_attempted', 'create')).toBe(OCSF_API_ACTIVITY.create);
    expect(activityFor('approved')).toBe(OCSF_API_ACTIVITY.other);
    expect(activityFor('approved', 'delete')).toBe(OCSF_API_ACTIVITY.delete);
    expect(activityFor('denied', 'create')).toBe(OCSF_API_ACTIVITY.create);
    expect(activityFor('denied', 'update')).toBe(OCSF_API_ACTIVITY.update);
  });

  it('stale config: a request list from a pre-update Worker cannot return success', async () => {
    const stub = getSecretCrudStub(env, config);
    await runInDurableObject(stub, async instance => {
      // Older Workers do not send the subject and treat any fulfilled list RPC as success.
      await expect(
        Reflect.apply(instance.list, instance, [{ now: NOW, limit: 1 }])
      ).rejects.toThrow('requires a staff subject');
    });
  });

  it('stale config: write preview refuses removed staff before reading a request', async () => {
    const d = deps([]);
    d.staff = [...d.staff, 'removed-staff'];
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'PREVIEW_KEY');
    const body = {
      requestId,
      slotToken: 'unused-slot-token-for-preview-test',
      value: 'fixture-value',
      acknowledgeDuplicateOfShared: false,
    };
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
        body,
        await executeWriteStaff('removed-staff', requestId, body.value),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'not_staff' });
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
        body,
        await executeWriteStaff('requester-delete', requestId, body.value),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'operation_mismatch' });
  });

  it.each([
    { method: 'releaseDeleteClaim', status: 'approved_awaiting_write' },
    { method: 'releaseExecution', status: 'approved_awaiting_write' },
    { method: 'markExecuted', status: 'executed' },
    { method: 'markFailed', status: 'failed' },
  ] as const)(
    'stale config: $method applies the correct settlement policy after staff removal',
    async ({ method, status }) => {
      const d = deps([]);
      const requestId = await approvedDelete(d, '/workloads/fly-app', 'CLAIM_KEY');
      const requesterSub = 'requester-delete';
      const attemptId = 'test-attempt';
      const now = Date.now();
      const params = { requestId, requesterSub, now };
      await expect(
        d.ledger.claimDelete({ ...params, attemptId, deadlineMs: now + 10_000, protocolVersion: 2 })
      ).resolves.toMatchObject({ ok: true, request: { status: 'executing' } });
      const settle = async (ledger: SecretCrudDO) => {
        switch (method) {
          case 'releaseDeleteClaim':
            return ledger.releaseDeleteClaim({ ...params, attemptId });
          case 'releaseExecution':
            return ledger.releaseExecution({ ...params, attemptId });
          case 'markExecuted':
            return ledger.markExecuted({ ...params, infisicalVersion: null });
          case 'markFailed':
            return ledger.markFailed({ ...params, failureCode: 'execution_error' });
        }
      };
      const stub = getSecretCrudStub(env, config);
      await runInDurableObject(stub, async (instance, state) => {
        const readStatus = () =>
          state.storage.sql
            .exec<{ status: string }>(
              'SELECT status FROM secret_change_requests WHERE id = ?',
              requestId
            )
            .one().status;
        await settle(new SecretCrudDO(state, { ...env, SECRET_CRUD_STAFF: 'requester-serve' }));
        if (method === 'markExecuted') {
          expect(readStatus()).toBe('executed');
          return;
        }
        expect(readStatus(), `${method} must leave the claim unchanged`).toBe('executing');
        await settle(instance);
        expect(readStatus()).toBe(status);
      });
    }
  );

  it.each(['challengeView', 'approve'] as const)(
    'stale config: %s refuses an outstanding challenge for a removed super-admin',
    async method => {
      const d = deps([]);
      const requesterSub = 'requester-serve';
      const approverSub = 'admin-1';
      const now = Date.now();
      const requestId = crypto.randomUUID();
      const stub = getSecretCrudStub(env, config);
      await expect(
        stub.submit({
          id: requestId,
          operation: 'update',
          folder: '/workloads/fly-app',
          key: 'APP_SECRET',
          requesterSub,
          reasonCode: 'config_fix',
          ticketRef: 'PR#42',
          now,
        })
      ).resolves.toMatchObject({ ok: true });
      const challenge = await serveSecretCrud(
        STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
        { requestId, decision: 'approve' },
        staff(approverSub),
        d
      );
      if (challenge.status !== 'ok' || challenge.approvalNonce === undefined) {
        throw new Error('challenge setup failed');
      }
      const query = { requestId, nonceHash: await sha256Hex(challenge.approvalNonce), now };
      const act = async (ledger: SecretCrudDO) =>
        method === 'challengeView'
          ? ledger.challengeView(query)
          : ledger.approve({ ...query, approverSub, staffJti: 'approval-jti' });
      const result = await runInDurableObject(stub, (_instance, state) =>
        act(new SecretCrudDO(state, { ...env, SECRET_CRUD_SUPER_ADMINS: 'admin-2' }))
      );
      expect(result).toEqual(
        method === 'challengeView' ? null : { ok: false, reason: 'not_super_admin' }
      );
      // A stale denial must not spend the live challenge.
      const allowed = await runInDurableObject(stub, instance => act(instance));
      expect(allowed).toMatchObject(method === 'challengeView' ? { approverSub } : { ok: true });
    }
  );

  it('stale config: the ledger refuses unverified metadata success audit entries', async () => {
    const stub = getSecretCrudStub(env, config);
    await runInDurableObject(stub, async instance => {
      await expect(
        instance.recordAudit({
          action: 'metadata_listed',
          actorSub: 'removed-staff',
          outcome: 'success',
          targetEnvironment: 'production',
        })
      ).rejects.toThrow('not_staff');
    });
  });

  it('the ledger refuses a literal claim over a newly declared local-only alias', async () => {
    const aliasIndex = loadPolicies({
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
    });
    const stub = getSecretCrudStub(env, config);
    const submitted = await stub.submit({
      id: crypto.randomUUID(),
      operation: 'update',
      folder: '/workloads/alias-app',
      key: 'ALIASED_KEY',
      reasonCode: 'key_rotation',
      ticketRef: 'PR#88',
      requesterSub: 'requester-serve',
      now: Date.now(),
    });
    if (!submitted.ok) throw new Error('alias submit failed');
    const requestId = submitted.request.id;
    // Approve and open the slot under the alias policies, as a live deployment would.
    SecretCrudDO.policyIndexOverride = aliasIndex;
    const d = deps([]);
    d.policies = aliasIndex.forEnvironment('production');
    await approveVia(d, 'admin-1', requestId);
    const slot = await serveSecretCrud(
      STS_SECRET_CRUD_OPEN_SLOT_PATH,
      { requestId },
      staff('requester-serve'),
      d
    );
    if (slot.status !== 'ok' || slot.slotToken === undefined) throw new Error('alias slot failed');
    const consumed = await stub.consumeSlot({
      requestId,
      requesterSub: 'requester-serve',
      slotTokenHash: await sha256Hex(slot.slotToken),
      now: Date.now(),
    });
    expect(consumed).toEqual({ ok: false, reason: 'invalid_reference_value' });
  });

  it('the ledger stores no forged dev-write success record, allows dev-read audits, and always records denials', async () => {
    const stub = getSecretCrudStub(env, config);
    const nonStaffForged = await runInDurableObject(stub, async instance =>
      instance
        .recordAudit({
          action: 'dev_write',
          actorSub: 'ordinary-customer',
          outcome: 'success',
          targetEnvironment: 'dev',
          folder: '/workloads/fly-app',
          key: 'APP_SECRET',
        })
        .then(() => 'stored')
        .catch((error: unknown) => String(error))
    );
    expect(nonStaffForged).toMatch(/not_staff/);
    // Any verified Kilo admin may record a dev-read success audit while CRUD is enabled.
    await expect(
      stub.recordAudit({
        action: 'dev_read',
        actorSub: 'ordinary-customer',
        outcome: 'success',
        targetEnvironment: 'dev',
        folder: '/workloads/fly-app',
        key: 'APP_SECRET',
      })
    ).resolves.toBeUndefined();
    // A denial record from the same non-staff actor still lands in the stream.
    await stub.recordAudit({
      action: 'denied',
      actorSub: 'ordinary-customer',
      outcome: 'denied',
      attemptedAction: 'dev_write',
      targetEnvironment: 'dev',
      refusalReason: 'not_staff',
    });
    const disabled = await runInDurableObject(stub, async (_instance, state) => {
      const ledger = new SecretCrudDO(state, { ...env, CRUD_MANAGER_IDENTITY_ID: '' });
      const forged = await ledger
        .recordAudit({
          action: 'dev_export',
          actorSub: 'requester-serve',
          outcome: 'success',
          targetEnvironment: 'dev',
        })
        .then(() => 'stored')
        .catch((error: unknown) => String(error));
      // Denial recording keeps working while disabled.
      await ledger.recordAudit({
        action: 'denied',
        actorSub: 'requester-serve',
        outcome: 'denied',
        attemptedAction: 'dev_export',
        targetEnvironment: 'dev',
        refusalReason: 'not_configured',
      });
      return forged;
    });
    expect(disabled).toMatch(/not_configured/);
  });

  it('caps refusal audit rows per subject per minute without refusing the caller', async () => {
    const stub = getSecretCrudStub(env, config);
    const auditCount = (): Promise<number> =>
      runInDurableObject(
        stub,
        (_instance, state) =>
          state.storage.sql
            .exec<{ count: number }>('SELECT count(*) AS count FROM audit_event')
            .one().count
      );
    const before = await auditCount();
    SecretCrudDO.maxRefusalRowsPerMinute = 2;
    try {
      for (let index = 0; index < 4; index += 1) {
        await stub.recordAudit({
          action: 'denied',
          actorSub: 'ordinary-customer',
          outcome: 'denied',
          attemptedAction: 'dev_write',
          targetEnvironment: 'dev',
          refusalReason: 'not_staff',
        });
      }
    } finally {
      SecretCrudDO.maxRefusalRowsPerMinute = 20;
    }
    expect(await auditCount()).toBe(before + 2);
  });

  it('audits a frozen ledger dev refusal as denied not_configured when a stale isolate calls serve', async () => {
    type AuditRecord = Parameters<SecretCrudDeps['ledger']['recordAudit']>[0];
    const recorded: AuditRecord[] = [];
    const d = deps([entry('/workloads/fly-app', 'APP_SECRET', 'dev-val')]);
    const frozenLedger = {
      ...ledgerWith(d.ledger, {}),
      authorizeDev: async () => ({ ok: false as const, reason: 'not_configured' as const }),
      recordAudit: async (record: AuditRecord) => {
        recorded.push(record);
      },
    } as unknown as SecretCrudDeps['ledger'];
    const res = await serveSecretCrud(
      STS_SECRET_CRUD_DEV_READ_PATH,
      { environment: 'dev', folder: '/workloads/fly-app', key: 'APP_SECRET' },
      staff('requester-serve'),
      { ...d, ledger: frozenLedger }
    );
    expect(res).toEqual({ status: 'not_configured' });
    expect(recorded).toContainEqual(
      expect.objectContaining({
        action: 'dev_read',
        actorSub: 'requester-serve',
        outcome: 'denied',
        attemptedAction: 'dev_read',
        refusalReason: 'not_configured',
        folder: '/workloads/fly-app',
        key: 'APP_SECRET',
      })
    );
  });

  it('routes every declared path type', () => {
    const paths: SecretCrudPath[] = [...SECRET_CRUD_PATHS];
    expect(paths).toContain('/v1/internal/secret-crud/dev-export');
    expect(paths).toContain('/v1/internal/secret-crud/requests/approval-challenge');
  });

  it('emits tamper-evident audit events for transitions, dev ops, and denials, with no secret values', async () => {
    type AuditRow = {
      type: string;
      data: {
        outcome: string;
        actor: { kind: string; id: string };
        attributes: Record<string, unknown>;
      };
    };
    const readAudit = async (): Promise<AuditRow[]> => {
      const stub = getSecretCrudStub(env, config);
      const rows = await runInDurableObject(stub, (_instance, state) =>
        state.storage.sql
          .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
          .toArray()
      );
      return rows.map(row => JSON.parse(row.event) as AuditRow);
    };

    const entries: CrudEntry[] = [entry('/workloads/audit-app', 'AUDIT_MAIN_KEY', 'old-value')];
    const d = deps(entries, {
      production: [
        ...entries,
        entry('/workloads/audit-app', 'DEV_AUDIT_KEY', 'prod-v'),
        entry('/workloads/audit-app', 'DEV_FAIL_KEY', 'prod-v'),
      ],
    });
    // A workload no other test touches, so no earlier pending request can collide.
    const auditIndex = loadPolicies({
      'audit-app.yaml': `
workload: audit-app
environments: [production]
identity:
  kind: fly-oidc
  org: acme
  orgId: '1111'
  app: audit-app
  appId: '4444'
secrets: [AUDIT_MAIN_KEY, AUDIT_REJECT_KEY, AUDIT_SELF_KEY]
`,
    });
    d.policies = auditIndex.forEnvironment('production');
    SecretCrudDO.policyIndexOverride = auditIndex;
    const secretValue = 'audit-must-never-carry-this-value';

    // A full approved blind write: created, approved twice, slot opened, executed.
    const submitted = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        folder: '/workloads/audit-app',
        key: 'AUDIT_MAIN_KEY',
        operation: 'update',
        reasonCode: 'key_rotation',
        ticketRef: 'PR#14259',
      },
      staff('requester-serve'),
      d
    );
    if (submitted.status !== 'ok' || submitted.request === undefined) {
      throw new Error('audit submit failed');
    }
    const requestId = submitted.request.id;
    expect(submitted.request).not.toHaveProperty('rejectedBySub');
    await approveVia(d, 'admin-1', requestId);
    const slot = await serveSecretCrud(
      STS_SECRET_CRUD_OPEN_SLOT_PATH,
      { requestId },
      staff('requester-serve'),
      d
    );
    if (slot.status !== 'ok' || slot.slotToken === undefined) throw new Error('audit slot failed');
    const written = await serveSecretCrud(
      STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
      {
        requestId,
        slotToken: slot.slotToken,
        value: secretValue,
        acknowledgeDuplicateOfShared: false,
      },
      await executeWriteStaff('requester-serve', requestId, secretValue),
      d
    );
    expect(written.status).toBe('ok');

    // A rejection records who rejected, on the row and in the stream.
    const rejectedSubmit = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        folder: '/workloads/audit-app',
        key: 'AUDIT_REJECT_KEY',
        operation: 'update',
        reasonCode: 'config_fix',
        ticketRef: 'PR#14259',
      },
      staff('requester-serve'),
      d
    );
    if (rejectedSubmit.status !== 'ok' || rejectedSubmit.request === undefined) {
      throw new Error('audit reject submit failed');
    }
    const rejectedId = rejectedSubmit.request.id;
    const rejecter = staff('admin-1');
    const challenge = await serveSecretCrud(
      STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
      { requestId: rejectedId, decision: 'reject' },
      rejecter,
      d
    );
    if (challenge.status !== 'ok' || challenge.approvalNonce === undefined) {
      throw new Error('audit reject challenge failed');
    }
    const rejected = await serveSecretCrud(
      STS_SECRET_CRUD_REJECT_PATH,
      { requestId: rejectedId, approvalNonce: challenge.approvalNonce },
      {
        ...rejecter,
        scope: 'sts:secret-crud.approve',
        decisionBinding: {
          action: 'secret_crud_reject',
          request_id: rejectedId,
          nonce: challenge.approvalNonce,
        },
      },
      d
    );
    if (rejected.status !== 'ok' || rejected.request === undefined) {
      throw new Error('audit reject failed');
    }
    // The wire view stays deploy-compatible: the rejector lives in the audit stream only.
    expect(rejected.request).not.toHaveProperty('rejectedBySub');
    expect(rejected.request.status).toBe('rejected');

    // Denials: a non-staff dev write, a minting-folder dev write, and a self-approval.
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_DEV_WRITE_PATH,
        {
          environment: 'dev',
          folder: '/workloads/audit-app',
          key: 'AUDIT_MAIN_KEY',
          value: 'blocked',
          operation: 'update',
        },
        staff('not-staff-actor'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'not_staff' });
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_DEV_WRITE_PATH,
        {
          environment: 'dev',
          folder: '/ci/minting',
          key: 'MINTING_KEY',
          value: 'x',
          operation: 'create',
        },
        staff('requester-serve'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'minting_folder_blocked' });
    const selfSubmit = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        folder: '/workloads/audit-app',
        key: 'AUDIT_SELF_KEY',
        operation: 'update',
        reasonCode: 'config_fix',
        ticketRef: 'PR#14259',
      },
      staff('admin-1'),
      d
    );
    if (selfSubmit.status !== 'ok' || selfSubmit.request === undefined) {
      throw new Error('audit self submit failed');
    }
    const selfId = selfSubmit.request.id;
    await expect(approveVia(d, 'admin-1', selfId)).resolves.toEqual({
      status: 'refused',
      reason: 'self_approval',
    });

    // Every dev operation.
    const devKey = 'DEV_AUDIT_KEY';
    await serveSecretCrud(
      STS_SECRET_CRUD_DEV_WRITE_PATH,
      {
        environment: 'dev',
        folder: '/workloads/audit-app',
        key: devKey,
        value: secretValue,
        operation: 'create',
      },
      staff('requester-serve'),
      d
    );
    entries.push(entry('/workloads/audit-app', devKey, secretValue));
    await serveSecretCrud(
      STS_SECRET_CRUD_DEV_READ_PATH,
      { environment: 'dev', folder: '/workloads/audit-app', key: devKey },
      staff('requester-serve'),
      d
    );
    await serveSecretCrud(
      STS_SECRET_CRUD_DEV_EXPORT_PATH,
      { environment: 'dev', folder: '/workloads/audit-app' },
      staff('requester-serve'),
      d
    );
    await serveSecretCrud(
      STS_SECRET_CRUD_DEV_DELETE_PATH,
      { environment: 'dev', folder: '/workloads/audit-app', key: devKey },
      staff('requester-serve'),
      d
    );

    // A dev write Infisical cannot complete: the attempt is already durable, and the
    // settled record is its failure action.
    if (d.devClient === null) throw new Error('audit test needs a devClient');
    const healthyWrite = d.devClient.writeSecretForCrud;
    d.devClient.writeSecretForCrud = async () => ({
      status: 'unreachable',
      detail: 'manager request timed out',
      mutationOutcome: 'unknown',
    });
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_DEV_WRITE_PATH,
        {
          environment: 'dev',
          folder: '/workloads/audit-app',
          key: 'DEV_FAIL_KEY',
          value: secretValue,
          operation: 'create',
        },
        staff('requester-serve'),
        d
      )
    ).resolves.toMatchObject({ status: 'unavailable' });
    d.devClient.writeSecretForCrud = healthyWrite;

    // A malformed body is refused without echoing any of it into the audit stream.
    const malformedMarker = (await readAudit()).length;
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
        {
          environment: 'production',
          folder: '/workloads/audit-app',
          key: 'AUDIT_MAIN_KEY',
          operation: 'update',
          reasonCode: 'key_rotation',
          ticketRef: 'fake-secret-in-ticket-ref',
          requestId: 'fake-secret-in-request-id',
        },
        staff('requester-serve'),
        d
      )
    ).resolves.toEqual({ status: 'invalid_request' });
    const malformedRows = (await readAudit()).slice(malformedMarker);
    expect(JSON.stringify(malformedRows)).not.toContain('fake-secret-in-ticket-ref');
    expect(JSON.stringify(malformedRows)).not.toContain('fake-secret-in-request-id');
    expect(malformedRows).toHaveLength(1);
    expect(malformedRows[0].data.attributes).toMatchObject({
      actorSub: 'requester-serve',
      refusalReason: 'invalid_request',
    });
    expect(malformedRows[0].data.attributes).not.toHaveProperty('folder');
    expect(malformedRows[0].data.attributes).not.toHaveProperty('ticketRef');
    expect(malformedRows[0].data.attributes).not.toHaveProperty('requestId');

    // Route-derived audit naming (shared with the HTTP boundary): dev routes record
    // the dev environment, never a hardcoded production.
    expect(secretCrudTargetEnvironment(STS_SECRET_CRUD_DEV_READ_PATH)).toBe('dev');
    expect(secretCrudTargetEnvironment(STS_SECRET_CRUD_DEV_WRITE_PATH)).toBe('dev');
    expect(secretCrudTargetEnvironment(STS_SECRET_CRUD_SUBMIT_REQUEST_PATH)).toBe('production');
    expect(secretCrudAttemptedAction(STS_SECRET_CRUD_DEV_WRITE_PATH)).toBe('dev_write');
    const devMarker = (await readAudit()).length;
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_DEV_WRITE_PATH,
        { environment: 'dev', folder: 'not-a-folder', key: 'DEV_FAIL_KEY', value: 1 },
        staff('requester-serve'),
        d
      )
    ).resolves.toEqual({ status: 'invalid_request' });
    const devRows = (await readAudit()).slice(devMarker);
    expect(devRows).toHaveLength(1);
    expect(devRows[0].data.attributes).toMatchObject({
      targetEnvironment: 'dev',
      attemptedAction: 'dev_write',
      refusalReason: 'invalid_request',
    });
    expect(devRows[0].data.attributes).not.toHaveProperty('folder');

    const audit = await readAudit();
    const serialized = JSON.stringify(audit);
    expect(serialized).not.toContain(secretValue);
    expect(serialized).not.toContain(slot.slotToken);
    expect(serialized).not.toContain('slotToken');

    const forRequest = (id: string) =>
      audit.filter(row => row.data.attributes.requestId === id).map(row => row.type);
    expect(forRequest(requestId)).toEqual(
      expect.arrayContaining([
        'ai.kilo.sts.secret_crud.request_created',
        'ai.kilo.sts.secret_crud.approved',
        'ai.kilo.sts.secret_crud.slot_opened',
        'ai.kilo.sts.secret_crud.production_write_claimed',
        'ai.kilo.sts.secret_crud.executed',
      ])
    );
    const created = audit.find(
      row =>
        row.type === 'ai.kilo.sts.secret_crud.request_created' &&
        row.data.attributes.requestId === requestId
    );
    expect(created?.data.actor).toEqual({ kind: 'user', id: 'requester-serve' });
    expect(created?.data.attributes).toMatchObject({
      actorSub: 'requester-serve',
      operation: 'update',
      targetEnvironment: 'production',
      folder: '/workloads/audit-app',
      key: 'AUDIT_MAIN_KEY',
      reasonCode: 'key_rotation',
      ticketRef: 'PR#14259',
    });
    const rejectedEvent = audit.find(
      row =>
        row.type === 'ai.kilo.sts.secret_crud.rejected' &&
        row.data.attributes.requestId === rejectedId
    );
    expect(rejectedEvent?.data.attributes).toMatchObject({
      actorSub: 'admin-1',
      rejectedBySub: 'admin-1',
      status: 'rejected',
    });

    const denied = audit.filter(row => row.type === 'ai.kilo.sts.secret_crud.denied');
    // A non-staff dev write is a denied dev_write; a ledger refusal is a denied record.
    expect(
      audit.some(
        row =>
          row.type === 'ai.kilo.sts.secret_crud.dev_write' &&
          row.data.outcome === 'denied' &&
          row.data.attributes.refusalReason === 'not_staff' &&
          row.data.attributes.actorSub === 'not-staff-actor'
      )
    ).toBe(true);
    expect(
      denied.some(
        row =>
          row.data.attributes.refusalReason === 'self_approval' &&
          row.data.attributes.requestId === selfId
      )
    ).toBe(true);
    const devEvents = audit.filter(row => row.data.attributes.key === devKey).map(row => row.type);
    expect(devEvents).toEqual(
      expect.arrayContaining([
        'ai.kilo.sts.secret_crud.dev_write_attempted',
        'ai.kilo.sts.secret_crud.dev_write',
        'ai.kilo.sts.secret_crud.dev_read',
        'ai.kilo.sts.secret_crud.dev_delete_attempted',
        'ai.kilo.sts.secret_crud.dev_delete',
      ])
    );
    const devFailEvents = audit
      .filter(row => row.data.attributes.key === 'DEV_FAIL_KEY')
      .map(row => row.type);
    expect(devFailEvents).toEqual([
      'ai.kilo.sts.secret_crud.dev_write_attempted',
      'ai.kilo.sts.secret_crud.dev_write_failed',
    ]);
    expect(audit.some(row => row.type === 'ai.kilo.sts.secret_crud.dev_export')).toBe(true);
    expect(
      audit.some(
        row =>
          row.type === 'ai.kilo.sts.secret_crud.dev_write' &&
          row.data.attributes.refusalReason === 'minting_folder_blocked'
      )
    ).toBe(true);
  });

  it('admits any verified non-staff admin on dev list/read/export and refuses all 12 other routes', async () => {
    const d = deps([entry('/workloads/fly-app', 'APP_SECRET', 'dev-val')]);
    if (d.client === null) throw new Error('expected client');
    const nonStaff = staff('kilo-admin-not-in-allowlist');
    await expect(
      serveSecretCrud(STS_SECRET_CRUD_DEV_LIST_PATH, { environment: 'dev' }, nonStaff, d)
    ).resolves.toMatchObject({
      status: 'ok',
      secrets: [{ folder: '/workloads/fly-app', key: 'APP_SECRET' }],
    });
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_DEV_READ_PATH,
        { environment: 'dev', folder: '/workloads/fly-app', key: 'APP_SECRET' },
        nonStaff,
        d
      )
    ).resolves.toMatchObject({ status: 'ok', value: 'dev-val' });
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_DEV_EXPORT_PATH,
        { environment: 'dev', folder: '/workloads/fly-app' },
        nonStaff,
        d
      )
    ).resolves.toEqual({ status: 'ok', entries: [{ key: 'APP_SECRET', value: 'dev-val' }] });

    const auditRows = await runInDurableObject(getSecretCrudStub(env, config), (_i, state) =>
      state.storage.sql
        .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
        .toArray()
        .map(
          row =>
            JSON.parse(row.event) as {
              type: string;
              data: { outcome: string; attributes: { actorSub?: string } };
            }
        )
    );
    expect(
      auditRows.some(
        row =>
          row.type === 'ai.kilo.sts.secret_crud.dev_read' &&
          row.data.outcome === 'success' &&
          row.data.attributes.actorSub === 'kilo-admin-not-in-allowlist'
      )
    ).toBe(true);

    if (d.devClient === null) throw new Error('expected devClient');
    const writeSpy = vi.spyOn(d.client, 'writeSecretForCrud');
    const devWriteSpy = vi.spyOn(d.devClient, 'writeSecretForCrud');
    const deleteSpy = vi.spyOn(d.client, 'deleteSecretForCrud');
    const devDeleteSpy = vi.spyOn(d.devClient, 'deleteSecretForCrud');
    const listSpy = vi.spyOn(d.client, 'listMetadataForCrud');
    const staffOnlyRoutes: ReadonlyArray<[SecretCrudPath, Record<string, unknown>]> = [
      [STS_SECRET_CRUD_LIST_METADATA_PATH, { environment: 'production' }],
      [
        STS_SECRET_CRUD_VALIDATE_CREATE_PATH,
        {
          environment: 'production',
          folder: '/workloads/fly-app',
          key: 'APP_SECRET',
          operation: 'create',
        },
      ],
      [
        STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
        {
          environment: 'production',
          folder: '/workloads/fly-app',
          key: 'APP_SECRET',
          operation: 'update',
          reasonCode: 'config_fix',
          ticketRef: 'PR#1',
        },
      ],
      [STS_SECRET_CRUD_LIST_REQUESTS_PATH, {}],
      [
        STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
        { requestId: '11111111-1111-4111-8111-111111111111', decision: 'approve' },
      ],
      [
        STS_SECRET_CRUD_APPROVE_PATH,
        {
          requestId: '11111111-1111-4111-8111-111111111111',
          approvalNonce: 'n'.repeat(32),
        },
      ],
      [
        STS_SECRET_CRUD_REJECT_PATH,
        {
          requestId: '11111111-1111-4111-8111-111111111111',
          approvalNonce: 'n'.repeat(32),
        },
      ],
      [STS_SECRET_CRUD_OPEN_SLOT_PATH, { requestId: '11111111-1111-4111-8111-111111111111' }],
      [
        STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
        {
          requestId: '11111111-1111-4111-8111-111111111111',
          value: 'v',
          acknowledgeDuplicateOfShared: false,
        },
      ],
      [STS_SECRET_CRUD_EXECUTE_DELETE_PATH, { requestId: '11111111-1111-4111-8111-111111111111' }],
      [
        STS_SECRET_CRUD_DEV_WRITE_PATH,
        {
          environment: 'dev',
          folder: '/workloads/fly-app',
          key: 'APP_SECRET',
          value: 'x',
          operation: 'update',
        },
      ],
      [
        STS_SECRET_CRUD_DEV_DELETE_PATH,
        { environment: 'dev', folder: '/workloads/fly-app', key: 'APP_SECRET' },
      ],
    ];
    for (const [path, body] of staffOnlyRoutes) {
      await expect(serveSecretCrud(path, body, nonStaff, d)).resolves.toEqual({
        status: 'refused',
        reason: 'not_staff',
      });
    }
    expect(writeSpy).not.toHaveBeenCalled();
    expect(devWriteSpy).not.toHaveBeenCalled();
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(devDeleteSpy).not.toHaveBeenCalled();
    expect(listSpy).not.toHaveBeenCalled();

    // Kill switch blocks dev routes when either CRUD_MANAGER_IDENTITY_ID or DEV_CRUD_MANAGER_IDENTITY_ID is disabled.
    const disabled = deps([]);
    disabled.crud = null;
    await expect(
      serveSecretCrud(STS_SECRET_CRUD_DEV_LIST_PATH, { environment: 'dev' }, nonStaff, disabled)
    ).resolves.toEqual({ status: 'not_configured' });

    const devOnlyDisabled = deps([entry('/workloads/fly-app', 'APP_SECRET', 'prod-v')]);
    devOnlyDisabled.devClient = null;
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_DEV_LIST_PATH,
        { environment: 'dev' },
        nonStaff,
        devOnlyDisabled
      )
    ).resolves.toEqual({ status: 'not_configured' });
    // Production routes still work when only DEV_CRUD_MANAGER_IDENTITY_ID is disabled.
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_LIST_METADATA_PATH,
        { environment: 'production' },
        staff('requester-serve'),
        devOnlyDisabled
      )
    ).resolves.toMatchObject({ status: 'ok' });
  });

  it('shared folder: devWrite and devDelete refuse the reserved group folder with zero manager calls', async () => {
    const d = deps([], {
      production: [entry('/workloads/kwf', 'KWF_GITHUB_REPO_TOKEN', 'prod-v')],
    });
    d.policies = [];
    if (d.client === null || d.devClient === null) throw new Error('expected client and devClient');
    const hasSpy = vi.spyOn(d.client, 'hasSecretForCrud');
    const writeSpy = vi.spyOn(d.devClient, 'writeSecretForCrud');
    const ensureSpy = vi.spyOn(d.devClient, 'ensureFolderForCrud');
    const deleteSpy = vi.spyOn(d.devClient, 'deleteSecretForCrud');

    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_DEV_WRITE_PATH,
        {
          environment: 'dev',
          folder: '/workloads/kwf',
          key: 'KWF_GITHUB_REPO_TOKEN',
          value: 'x',
          operation: 'update',
        },
        staff('requester-serve'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'folder_not_canonical_owner' });
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_DEV_DELETE_PATH,
        { environment: 'dev', folder: '/workloads/kwf', key: 'KWF_GITHUB_REPO_TOKEN' },
        staff('requester-serve'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'still_referenced_in_policy' });
    expect(hasSpy).not.toHaveBeenCalled();
    expect(writeSpy).not.toHaveBeenCalled();
    expect(ensureSpy).not.toHaveBeenCalled();
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it('devWrite enforces production parity on create and update, fails closed when unreachable, and lazily creates missing dev folders on create only', async () => {
    const d = deps([], {
      production: [entry('/shared', 'SHARED_ONLY_KEY', 'prod-v')],
    });
    if (d.client === null || d.devClient === null) throw new Error('expected client and devClient');
    const prodWriteSpy = vi.spyOn(d.client, 'writeSecretForCrud');
    const writeSpy = vi.spyOn(d.devClient, 'writeSecretForCrud');
    const hasSpy = vi.spyOn(d.client, 'hasSecretForCrud');

    // Missing in production (both create and update) -> not_in_production, zero writes or attempted audits.
    for (const operation of ['create', 'update'] as const) {
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_DEV_WRITE_PATH,
          {
            environment: 'dev',
            folder: '/workloads/web',
            key: 'DEV_ONLY_KEY',
            value: 'val',
            operation,
          },
          staff('requester-serve'),
          d
        )
      ).resolves.toEqual({ status: 'refused', reason: 'not_in_production' });
    }
    // Existing in production `/shared` does NOT authorize writing to `/workloads/web`.
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_DEV_WRITE_PATH,
        {
          environment: 'dev',
          folder: '/workloads/web',
          key: 'SHARED_ONLY_KEY',
          value: 'val',
          operation: 'create',
        },
        staff('requester-serve'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'not_in_production' });
    expect(hasSpy).toHaveBeenCalledWith('production', '/workloads/web', 'SHARED_ONLY_KEY');
    expect(writeSpy).not.toHaveBeenCalled();
    expect(prodWriteSpy).not.toHaveBeenCalled();

    // Production check unreachable -> unavailable, zero writes.
    d.client.hasSecretForCrud = async () => ({ status: 'unreachable', detail: 'timeout' });
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_DEV_WRITE_PATH,
        {
          environment: 'dev',
          folder: '/shared',
          key: 'SHARED_ONLY_KEY',
          value: 'val',
          operation: 'create',
        },
        staff('requester-serve'),
        d
      )
    ).resolves.toMatchObject({ status: 'unavailable' });
    expect(writeSpy).not.toHaveBeenCalled();

    // Create getting 404 (missing dev folder) -> ensureFolderForCrud('dev', folder) -> retry -> ok.
    const dEnsure = deps([], {
      production: [entry('/workloads/web', 'MIRROR_KEY', 'prod-v')],
    });
    if (dEnsure.client === null || dEnsure.devClient === null) {
      throw new Error('expected client and devClient');
    }
    const prodEnsureWriteSpy = vi.spyOn(dEnsure.client, 'writeSecretForCrud');
    let attempts = 0;
    dEnsure.devClient.writeSecretForCrud = async () => {
      attempts += 1;
      return attempts === 1 ? { status: 'not_found' } : { status: 'ok', version: 1 };
    };
    const ensureSpy = vi.spyOn(dEnsure.devClient, 'ensureFolderForCrud');
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_DEV_WRITE_PATH,
        {
          environment: 'dev',
          folder: '/workloads/web',
          key: 'MIRROR_KEY',
          value: 'dev-v',
          operation: 'create',
        },
        staff('requester-serve'),
        dEnsure
      )
    ).resolves.toEqual({ status: 'ok', version: 1 });
    expect(ensureSpy).toHaveBeenCalledWith('dev', '/workloads/web');
    expect(attempts).toBe(2);
    expect(prodEnsureWriteSpy).not.toHaveBeenCalled();

    // Update getting 404 -> no folder auto-create, returns not_found.
    ensureSpy.mockClear();
    dEnsure.devClient.writeSecretForCrud = async () => ({ status: 'not_found' });
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_DEV_WRITE_PATH,
        {
          environment: 'dev',
          folder: '/workloads/web',
          key: 'MIRROR_KEY',
          value: 'dev-v',
          operation: 'update',
        },
        staff('requester-serve'),
        dEnsure
      )
    ).resolves.toEqual({ status: 'refused', reason: 'not_found' });
    expect(ensureSpy).not.toHaveBeenCalled();

    // Create getting 404 when ensureFolderForCrud fails -> unavailable.
    dEnsure.devClient.ensureFolderForCrud = async () => ({
      status: 'unreachable',
      detail: 'folder create denied',
    });
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_DEV_WRITE_PATH,
        {
          environment: 'dev',
          folder: '/workloads/web',
          key: 'MIRROR_KEY',
          value: 'dev-v',
          operation: 'create',
        },
        staff('requester-serve'),
        dEnsure
      )
    ).resolves.toMatchObject({ status: 'unavailable' });
  });

  it('dev routes use devClient exclusively for dev Infisical calls and never touch the prod client', async () => {
    const d = deps([entry('/workloads/web', 'DEV_KEY', 'dev-secret')], {
      production: [entry('/workloads/web', 'DEV_KEY', 'prod-secret')],
    });
    if (d.client === null || d.devClient === null) throw new Error('expected clients');
    const prodRead = vi.spyOn(d.client, 'readFolderForCrud');
    const prodList = vi.spyOn(d.client, 'listMetadataForCrud');
    const prodWrite = vi.spyOn(d.client, 'writeSecretForCrud');
    const prodDelete = vi.spyOn(d.client, 'deleteSecretForCrud');
    const devRead = vi.spyOn(d.devClient, 'readFolderForCrud');
    const devList = vi.spyOn(d.devClient, 'listMetadataForCrud');
    const devWrite = vi.spyOn(d.devClient, 'writeSecretForCrud');
    const devDelete = vi.spyOn(d.devClient, 'deleteSecretForCrud');

    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_DEV_LIST_PATH,
        { environment: 'dev' },
        staff('requester-serve'),
        d
      )
    ).resolves.toMatchObject({ status: 'ok' });
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_DEV_READ_PATH,
        { environment: 'dev', folder: '/workloads/web', key: 'DEV_KEY' },
        staff('requester-serve'),
        d
      )
    ).resolves.toEqual({ status: 'ok', value: 'dev-secret', version: 3 });
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_DEV_EXPORT_PATH,
        { environment: 'dev', folder: '/workloads/web' },
        staff('requester-serve'),
        d
      )
    ).resolves.toEqual({ status: 'ok', entries: [{ key: 'DEV_KEY', value: 'dev-secret' }] });
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_DEV_WRITE_PATH,
        {
          environment: 'dev',
          folder: '/workloads/web',
          key: 'DEV_KEY',
          value: 'next-dev-secret',
          operation: 'update',
        },
        staff('requester-serve'),
        d
      )
    ).resolves.toEqual({ status: 'ok', version: 9 });
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_DEV_DELETE_PATH,
        { environment: 'dev', folder: '/workloads/web', key: 'DEV_KEY' },
        staff('requester-serve'),
        d
      )
    ).resolves.toEqual({ status: 'ok' });

    expect(prodRead).not.toHaveBeenCalled();
    expect(prodList).not.toHaveBeenCalled();
    expect(prodWrite).not.toHaveBeenCalled();
    expect(prodDelete).not.toHaveBeenCalled();
    expect(devList).toHaveBeenCalledTimes(1);
    expect(devRead).toHaveBeenCalledTimes(2);
    expect(devWrite).toHaveBeenCalledTimes(1);
    expect(devDelete).toHaveBeenCalledTimes(1);
  });

  it('signs dev-crud assertions for DEV_CRUD_MANAGER_IDENTITY_ID and isolates dev freeze from prod in SecretCrudDO', async () => {
    const assertion = await signManagerAssertion(env, config, 'dev-crud');
    const claims = decodeJwt(assertion);
    expect(claims.sub).toBe('sts:development:dev-crud');
    expect(claims.aud).toBe(
      'https://manager.sts-test.invalid/identities/test-dev-crud-identity-id'
    );

    const stub = getSecretCrudStub(env, config);
    const results = await runInDurableObject(stub, async (_instance, state) => {
      const devFrozen = new SecretCrudDO(state, { ...env, DEV_CRUD_MANAGER_IDENTITY_ID: '' });
      return {
        devRead: await devFrozen.authorizeDev({ staffSub: 'any-admin', access: 'dev_read' }),
        devWrite: await devFrozen.authorizeDev({
          staffSub: 'requester-serve',
          access: 'dev_write',
        }),
        prodMeta: await devFrozen.authorizeDev({ staffSub: 'requester-serve' }),
      };
    });
    expect(results.devRead).toEqual({ ok: false, reason: 'not_configured' });
    expect(results.devWrite).toEqual({ ok: false, reason: 'not_configured' });
    expect(results.prodMeta).toEqual({ ok: true });
  });
});
