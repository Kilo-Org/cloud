import type * as StsServiceNames from '@kilocode/sts-contracts/service-names';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SecretCrudDeps } from '../../src/secret-crud/serve';
import type { StaffIdentity } from '../../src/secret-crud/staff-token';

const REQUEST_ID = '00000000-0000-4000-8000-000000000001';
const NONCE = 'x'.repeat(43);

type ActionName =
  | 'sentinel_approve'
  | 'sentinel_reject'
  | 'secret_crud_approve'
  | 'secret_crud_reject';

function decisionDeps(): SecretCrudDeps {
  return {
    crud: {},
    client: {},
    devClient: null,
    ledger: {
      recordAudit: async () => {},
      target: async () => null,
    },
    deliveryTail: async () => null,
    knownWorkloads: async () => null,
    policies: [],
    superAdmins: [],
    staff: ['approver'],
    axiomToken: null,
    axiomEdgeUrl: '',
    stsEnvironment: 'local',
  } as unknown as SecretCrudDeps;
}

describe('secret-crud approval action contract', () => {
  afterEach(() => {
    vi.doUnmock('@kilocode/sts-contracts/service-names');
    vi.doUnmock('../../src/broker');
    vi.resetModules();
  });

  it('derives approve and reject decision actions from SECRET_CRUD_APPROVAL_ACTIONS', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/sts-contracts/service-names', async () => {
      const actual = await vi.importActual<typeof StsServiceNames>(
        '@kilocode/sts-contracts/service-names'
      );
      return {
        ...actual,
        SECRET_CRUD_APPROVAL_ACTIONS: ['sentinel_approve', 'sentinel_reject'],
      };
    });

    vi.doMock('../../src/broker', () => ({ serveWorkerMint: vi.fn() }));

    const { STS_SECRET_CRUD_APPROVE, STS_SECRET_CRUD_APPROVE_PATH, STS_SECRET_CRUD_REJECT_PATH } =
      await import('@kilocode/sts-contracts');
    const { serveSecretCrud } = await import('../../src/secret-crud/serve');
    const body = { requestId: REQUEST_ID, approvalNonce: NONCE };
    const staffFor = (action: ActionName): StaffIdentity =>
      ({
        sub: 'approver',
        jti: 'jti',
        sid: 'sid',
        scope: STS_SECRET_CRUD_APPROVE.scope,
        decisionBinding: {
          action,
          request_id: REQUEST_ID,
          nonce: NONCE,
        },
        authTimeSeconds: 0,
        amr: ['hwk'],
      }) as unknown as StaffIdentity;

    for (const [path, sentinel, legacy] of [
      [STS_SECRET_CRUD_APPROVE_PATH, 'sentinel_approve', 'secret_crud_approve'],
      [STS_SECRET_CRUD_REJECT_PATH, 'sentinel_reject', 'secret_crud_reject'],
    ] as const) {
      await expect(
        serveSecretCrud(path, body, staffFor(sentinel), decisionDeps())
      ).resolves.toEqual({ status: 'refused', reason: 'not_super_admin' });
      await expect(serveSecretCrud(path, body, staffFor(legacy), decisionDeps())).resolves.toEqual({
        status: 'refused',
        reason: 'approval_challenge_invalid',
      });
    }
  });
});
