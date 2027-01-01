import {
  authenticatedKFactoryRequest,
  currentApprovalSso,
  currentRepository,
  kfactoryApprovalSetup,
  recoverKFactoryGrant,
  revokeKFactoryGrant,
} from '@/lib/kfactory-workflows/approval-authority';
import {
  approvalKey,
  approvalPath,
  insertApproval,
  pinApprovalRepository,
  readApproval,
  revokeApproval,
  transitionApproval,
  type Approval,
  type ApprovalBinding,
} from '@/lib/kfactory-workflows/approval-state';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { deriveFactoryWorkflowGrantId } from '@kilocode/uts-contracts';
import { isAppOriginRequest } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { POST } from './route';

jest.mock('@/lib/kfactory-workflows/approval-authority', () => ({
  authenticatedKFactoryRequest: jest.fn(),
  currentApprovalSso: jest.fn(),
  currentRepository: jest.fn(),
  kfactoryApprovalSetup: jest.fn(),
  recoverKFactoryGrant: jest.fn(),
  revokeKFactoryGrant: jest.fn(),
}));

jest.mock('@/lib/kfactory-workflows/approval-state', () => ({
  ...jest.requireActual<object>('@/lib/kfactory-workflows/approval-state'),
  approvalKey: jest.fn(),
  approvalPath: jest.fn(),
  insertApproval: jest.fn(),
  pinApprovalRepository: jest.fn(),
  readApproval: jest.fn(),
  revokeApproval: jest.fn(),
  transitionApproval: jest.fn(),
}));

jest.mock('@/lib/auth/bounded-json', () => {
  class BoundedJsonTooLargeError extends Error {
    constructor() {
      super('Request body too large');
      this.name = 'BoundedJsonTooLargeError';
    }
  }
  return { BoundedJsonTooLargeError, readBoundedJson: jest.fn() };
});

jest.mock('@kilocode/uts-contracts', () => ({
  ...jest.requireActual<object>('@kilocode/uts-contracts'),
  deriveFactoryWorkflowGrantId: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  isAppOriginRequest: jest.fn(),
}));

const appOrigin = 'https://example.test';
const deployment = 'kfactory-fixture';
const organizationId = '00000000-0000-4000-8000-000000000002';
const activation = '00000000-0000-4000-8000-000000000001';
const associationId = '00000000-0000-4000-8000-000000000006';
const expectedGrantId = '00000000-0000-4000-8000-000000000010';
const secret = 'sensitive-handoff-secret-value';

const binding: ApprovalBinding = {
  deployment,
  userId: 'synthetic-user-0003',
  organizationId,
  workflowRevision: 3,
  factory: {
    workspaceId: '00000000-0000-4000-8000-000000000004',
    workflowId: '00000000-0000-4000-8000-000000000005',
    activationVersion: activation,
    repository: 'acme/example',
  },
};

const repository = {
  liveInventory: true as const,
  associationId,
  installationId: '00000000-0000-4000-8000-000000000007',
  repositoryId: '123',
};

const setup = {
  browser: { appOrigin },
  deployment,
  organizationId,
  secret,
};

function makeRecord(overrides: Partial<Approval> = {}): Approval {
  return {
    binding,
    repository,
    idempotencyKey: '00000000-0000-4000-8000-000000000009',
    expiresAt: Date.now() + 60_000,
    phase: 'approved',
    revision: '00000000-0000-4000-8000-000000000008',
    ssoPolicyPin: 'not_required',
    ...overrides,
  };
}

function handoff(action: string, override: Record<string, unknown> = {}) {
  return POST(
    new Request(`${appOrigin}/api/internal/kfactory/workflow-approval`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action, ...binding, ...override }),
    })
  );
}

function verify(override: Record<string, unknown> = {}) {
  return handoff('verify', {
    grantId: expectedGrantId,
    integrationId: associationId,
    ...override,
  });
}

describe('workflow approval internal error telemetry', () => {
  let consoleError: jest.SpiedFunction<typeof console.error>;

  beforeEach(() => {
    jest.resetAllMocks();
    consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.mocked(kfactoryApprovalSetup).mockReturnValue(setup as never);
    jest.mocked(isAppOriginRequest).mockReturnValue(true);
    jest.mocked(authenticatedKFactoryRequest).mockReturnValue(true);
    jest.mocked(readBoundedJson).mockImplementation(async request => request.json());
    jest.mocked(approvalKey).mockReturnValue('synthetic-approval-key');
    jest.mocked(approvalPath).mockReturnValue('/kfactory-workflow-approval');
    jest.mocked(deriveFactoryWorkflowGrantId).mockResolvedValue(expectedGrantId);
    jest.mocked(currentApprovalSso).mockResolvedValue({
      policy: { status: 'not_required' },
      pin: 'not_required',
    } as never);
    jest
      .mocked(currentRepository)
      .mockResolvedValue({ repository, payer: 'Synthetic Payer' } as never);
    jest.mocked(recoverKFactoryGrant).mockResolvedValue(expectedGrantId);
    jest.mocked(revokeKFactoryGrant).mockResolvedValue(true);
    jest.mocked(readApproval).mockResolvedValue(makeRecord());
    jest.mocked(insertApproval).mockImplementation(async (_key, recordBinding, recordRepository) =>
      makeRecord({
        binding: recordBinding,
        repository: recordRepository,
        phase: recordRepository ? 'pending' : 'revoking',
      })
    );
    jest.mocked(pinApprovalRepository).mockImplementation(async (_key, from) => from);
    jest
      .mocked(transitionApproval)
      .mockImplementation(async (_key, from, phase) => ({ ...from, phase }));
    jest
      .mocked(revokeApproval)
      .mockImplementation(async (_key, approval, revokeGrant) =>
        (await revokeGrant(approval)) ? 'revoked' : 'revoking'
      );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function loggedEvents() {
    return consoleError.mock.calls.map(([line]) => {
      expect(typeof line).toBe('string');
      return { raw: line as string, record: JSON.parse(line as string) as Record<string, unknown> };
    });
  }

  function expectNoSensitiveData(raw: string, message: string) {
    for (const value of [
      secret,
      activation,
      binding.userId,
      organizationId,
      binding.factory.repository,
      associationId,
      expectedGrantId,
      message,
    ]) {
      expect(raw).not.toContain(value);
    }
  }

  test('attributes authority recovery exceptions and preserves dispatch_unavailable', async () => {
    const message = `synthetic recovery failure ${secret}`;
    jest
      .mocked(recoverKFactoryGrant)
      .mockRejectedValue(Object.assign(new Error(message), { code: 'E_RECOVER' }));

    const response = await verify();

    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ error: 'dispatch_unavailable' });
    const events = loggedEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.record).toEqual({
      event: 'kfactory.workflow_approval.unavailable',
      stage: 'authority_recovery',
      action: 'verify',
      errorName: 'Error',
      errorCode: 'E_RECOVER',
    });
    expectNoSensitiveData(events[0]?.raw ?? '', message);
  });

  test('attributes repository lookup exceptions and preserves dispatch_unavailable', async () => {
    const message = `synthetic repository failure ${secret}`;
    jest
      .mocked(currentRepository)
      .mockRejectedValue(Object.assign(new Error(message), { code: 'E_REPOSITORY' }));

    const response = await verify();

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'dispatch_unavailable' });
    const events = loggedEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.record).toEqual({
      event: 'kfactory.workflow_approval.unavailable',
      stage: 'repository_lookup',
      action: 'verify',
      errorName: 'Error',
      errorCode: 'E_REPOSITORY',
    });
    expectNoSensitiveData(events[0]?.raw ?? '', message);
  });

  test('records an SSO exception once and keeps dispatch denied for denied authority', async () => {
    jest.mocked(recoverKFactoryGrant).mockResolvedValue(null);
    const message = `synthetic SSO failure ${secret}`;
    jest
      .mocked(currentApprovalSso)
      .mockRejectedValue(Object.assign(new Error(message), { code: 'E_SSO' }));

    const response = await verify();

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'dispatch_denied' });
    const events = loggedEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.record).toEqual({
      event: 'kfactory.workflow_approval.unavailable',
      stage: 'sso_check',
      action: 'verify',
      errorName: 'Error',
      errorCode: 'E_SSO',
    });
    expectNoSensitiveData(events[0]?.raw ?? '', message);
    expect(currentRepository).not.toHaveBeenCalled();
  });

  test('records an SSO exception once without duplicating the outer handler for eligible authority', async () => {
    const message = `synthetic SSO failure ${secret}`;
    jest
      .mocked(currentApprovalSso)
      .mockRejectedValue(Object.assign(new Error(message), { code: 'E_SSO' }));

    const response = await verify();

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'dispatch_unavailable' });
    const events = loggedEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.record).toEqual({
      event: 'kfactory.workflow_approval.unavailable',
      stage: 'sso_check',
      action: 'verify',
      errorName: 'Error',
      errorCode: 'E_SSO',
    });
    expectNoSensitiveData(events[0]?.raw ?? '', message);
  });

  test('attributes SSO drift grant revocation exceptions and preserves dispatch_denied', async () => {
    jest.mocked(currentApprovalSso).mockResolvedValue({
      policy: { status: 'required' },
      pin: 'changed_policy',
    } as never);
    const message = `synthetic drift revocation failure ${secret}`;
    jest
      .mocked(revokeKFactoryGrant)
      .mockRejectedValue(Object.assign(new Error(message), { code: 'E_REVOKE' }));

    const response = await verify();

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'dispatch_denied' });
    const events = loggedEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.record).toEqual({
      event: 'kfactory.workflow_approval.unavailable',
      stage: 'sso_drift_revocation',
      action: 'verify',
      errorName: 'Error',
      errorCode: 'E_REVOKE',
    });
    expectNoSensitiveData(events[0]?.raw ?? '', message);
  });

  test('treats an ordinary false revocation result as a non-exception outcome', async () => {
    jest.mocked(currentApprovalSso).mockResolvedValue({
      policy: { status: 'required' },
      pin: 'changed_policy',
    } as never);
    jest.mocked(revokeKFactoryGrant).mockResolvedValue(false);

    const response = await verify();

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'dispatch_denied' });
    expect(consoleError).not.toHaveBeenCalled();
  });

  test('retains separate events for distinct failures in one request', async () => {
    jest.mocked(recoverKFactoryGrant).mockRejectedValue(new Error('synthetic recovery failure'));
    jest.mocked(currentApprovalSso).mockResolvedValue({
      policy: { status: 'required' },
      pin: 'changed_policy',
    } as never);
    jest
      .mocked(revokeKFactoryGrant)
      .mockRejectedValue(
        Object.assign(new Error('synthetic revocation failure'), { code: 'E_REV' })
      );

    const response = await verify();

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'dispatch_denied' });
    const events = loggedEvents();
    expect(events.map(event => event.record.stage)).toEqual([
      'authority_recovery',
      'sso_drift_revocation',
    ]);
    expect(events.map(event => event.record.action)).toEqual(['verify', 'verify']);
  });

  test('attributes outer status failures with the existing 503 response', async () => {
    const message = `synthetic status failure ${secret}`;
    jest
      .mocked(currentRepository)
      .mockRejectedValue(Object.assign(new Error(message), { code: 'E_STATUS' }));

    const response = await handoff('status');

    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ error: 'approval_unavailable' });
    const events = loggedEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.record).toEqual({
      event: 'kfactory.workflow_approval.unavailable',
      stage: 'repository_lookup',
      action: 'status',
      errorName: 'Error',
      errorCode: 'E_STATUS',
    });
    expectNoSensitiveData(events[0]?.raw ?? '', message);
  });

  test('attributes outer revoke failures with the existing 503 response', async () => {
    const message = `synthetic revoke failure ${secret}`;
    jest
      .mocked(revokeKFactoryGrant)
      .mockRejectedValue(Object.assign(new Error(message), { code: 'E_REVOKE_OUTER' }));

    const response = await handoff('revoke');

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'approval_unavailable' });
    const events = loggedEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.record).toEqual({
      event: 'kfactory.workflow_approval.unavailable',
      stage: 'revoke',
      action: 'revoke',
      errorName: 'Error',
      errorCode: 'E_REVOKE_OUTER',
    });
    expectNoSensitiveData(events[0]?.raw ?? '', message);
  });

  test('attributes approval lookup failures with the existing 503 response', async () => {
    const message = `synthetic lookup failure ${secret}`;
    jest
      .mocked(readApproval)
      .mockRejectedValue(Object.assign(new Error(message), { code: 'E_LOOKUP' }));

    const response = await handoff('status');

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'approval_unavailable' });
    const events = loggedEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.record).toEqual({
      event: 'kfactory.workflow_approval.unavailable',
      stage: 'approval_lookup',
      action: 'status',
      errorName: 'Error',
      errorCode: 'E_LOOKUP',
    });
    expectNoSensitiveData(events[0]?.raw ?? '', message);
  });

  test('keeps expected refusals, validation outcomes, and oversized bodies free of error events', async () => {
    expect((await verify({ grantId: crypto.randomUUID() })).status).toBe(403);
    jest.mocked(recoverKFactoryGrant).mockResolvedValue(null);
    expect((await verify()).status).toBe(403);
    jest.mocked(authenticatedKFactoryRequest).mockReturnValueOnce(false);
    expect((await handoff('begin')).status).toBe(401);
    jest.mocked(readBoundedJson).mockResolvedValueOnce(undefined);
    expect((await handoff('begin')).status).toBe(400);
    jest.mocked(readBoundedJson).mockRejectedValueOnce(new BoundedJsonTooLargeError());
    expect((await handoff('begin')).status).toBe(413);
    expect(consoleError).not.toHaveBeenCalled();
  });

  test('bounds the error field set and normalizes unsafe classification tokens', async () => {
    jest.mocked(recoverKFactoryGrant).mockRejectedValue(
      Object.assign(new Error(`sensitive ${secret}`), {
        name: activation,
        code: 'x'.repeat(40),
        arbitraryProperty: binding.userId,
      })
    );

    const response = await verify();

    expect(response.status).toBe(503);
    const events = loggedEvents();
    expect(events).toHaveLength(1);
    const record = events[0]?.record ?? {};
    expect(Object.keys(record).sort()).toEqual([
      'action',
      'errorCode',
      'errorName',
      'event',
      'stage',
    ]);
    expect(record).toEqual({
      event: 'kfactory.workflow_approval.unavailable',
      stage: 'authority_recovery',
      action: 'verify',
      errorName: 'Error',
      errorCode: null,
    });
    expectNoSensitiveData(events[0]?.raw ?? '', `sensitive ${secret}`);
  });
});
