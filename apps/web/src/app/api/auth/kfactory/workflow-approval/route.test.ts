import type { Approval } from '@/lib/kfactory-workflows/approval-state';
import {
  approvalBrowserAuth,
  approvalCsrf,
  approvalEligibility,
  browserGrantHandle,
  kfactoryApprovalSetup,
  isApprovalBrowser,
  revokeKFactoryGrant,
} from '@/lib/kfactory-workflows/approval-authority';
import { readApproval, startApprovalIssuance } from '@/lib/kfactory-workflows/approval-state';
import { isAppOriginSubmission } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { readBoundedBody } from '@kilocode/worker-utils/bounded-stream-reader';
import { POST } from './route';

let mockBody = '';

jest.mock('@/lib/kfactory-workflows/approval-authority', () => ({
  approvalBrowserAuth: jest.fn(),
  approvalCsrf: jest.fn(),
  approvalEligibility: jest.fn(),
  browserGrantHandle: jest.fn(),
  kfactoryApprovalSetup: jest.fn(),
  isApprovalBrowser: jest.fn(),
  revokeKFactoryGrant: jest.fn(),
}));

jest.mock('@/lib/kfactory-workflows/approval-state', () => ({
  ...jest.requireActual<object>('@/lib/kfactory-workflows/approval-state'),
  readApproval: jest.fn(),
  revokeApproval: jest.fn(),
  startApprovalIssuance: jest.fn(),
  transitionApproval: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  isAppOriginSubmission: jest.fn(() => true),
}));

jest.mock('@kilocode/worker-utils/bounded-stream-reader', () => ({
  readBoundedBody: jest.fn(async () => ({
    ok: true,
    bytes: new TextEncoder().encode(mockBody),
  })),
}));

const appOrigin = 'https://example.test';
const csrf = 'a'.repeat(43);
const activation = '11111111-1111-4111-8111-111111111111';
const organizationId = '22222222-2222-4222-8222-222222222222';
const secret = 'sensitive-activation-secret-11111111-1111-4111-8111-111111111111';

function makeRecord(overrides: Partial<Approval> = {}): Approval {
  return {
    binding: {
      deployment: 'factory-fixture',
      userId: 'user-1',
      organizationId,
      workflowRevision: 1,
      factory: {
        workspaceId: '33333333-3333-4333-8333-333333333333',
        workflowId: '44444444-4444-4444-8444-444444444444',
        activationVersion: activation,
        repository: 'acme/example',
      },
    },
    repository: null,
    idempotencyKey: '55555555-5555-4555-8555-555555555555',
    expiresAt: Date.now() + 60_000,
    phase: 'pending',
    ...overrides,
  };
}

function makeSetup() {
  return {
    browser: {
      appOrigin,
      client: { createWorkflowGrant: jest.fn() },
    },
    deployment: 'factory-fixture',
    organizationId,
    secret,
  };
}

function submit(action: 'approve' | 'deny' | 'revoke' = 'approve') {
  mockBody = new URLSearchParams({ request: activation, csrf, action }).toString();
  return POST(
    new Request(`${appOrigin}/api/auth/kfactory/workflow-approval`, {
      method: 'POST',
      headers: { Origin: appOrigin, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: mockBody,
    })
  );
}

function loggedRecord(consoleError: jest.SpiedFunction<typeof console.error>) {
  expect(consoleError).toHaveBeenCalledTimes(1);
  const raw = consoleError.mock.calls[0]?.[0];
  expect(typeof raw).toBe('string');
  return { raw: raw as string, record: JSON.parse(raw as string) as Record<string, unknown> };
}

describe('POST /api/auth/kfactory/workflow-approval error telemetry', () => {
  let consoleError: jest.SpiedFunction<typeof console.error>;

  beforeEach(() => {
    jest.resetAllMocks();
    jest.mocked(isAppOriginSubmission).mockReturnValue(true);
    jest.mocked(readBoundedBody).mockImplementation(
      async () =>
        ({
          ok: true,
          bytes: new TextEncoder().encode(mockBody),
        }) as never
    );
    consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.mocked(kfactoryApprovalSetup).mockReturnValue(makeSetup() as never);
    jest.mocked(approvalBrowserAuth).mockResolvedValue({
      user: { id: 'user-1' },
      browserSessionFamily: 'uts',
      webSessionId: 'session-1',
    } as never);
    jest.mocked(isApprovalBrowser).mockReturnValue(true);
    jest.mocked(approvalCsrf).mockReturnValue(csrf);
    jest.mocked(browserGrantHandle).mockResolvedValue('sensitive-browser-handle');
    jest.mocked(revokeKFactoryGrant).mockResolvedValue(true);
  });

  afterEach(() => {
    consoleError.mockRestore();
  });

  test('emits structured attribution and 503 when approval lookup throws', async () => {
    const error = Object.assign(new Error(`boom ${secret}`), { code: 'E_REDIS_DOWN' });
    jest.mocked(readApproval).mockRejectedValue(error);

    const response = await submit();

    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ error: 'approval_unavailable' });

    const { raw, record } = loggedRecord(consoleError);
    expect(record).toEqual({
      event: 'kfactory.workflow_approval.unavailable',
      stage: 'approval_lookup',
      action: 'approve',
      errorName: 'Error',
      errorCode: 'E_REDIS_DOWN',
    });
    expect(raw).not.toContain(secret);
    expect(raw).not.toContain(activation);
  });

  test('emits grant-stage attribution without leaking handles or identifiers', async () => {
    const record = makeRecord();
    jest.mocked(readApproval).mockResolvedValue(record);
    jest.mocked(approvalEligibility).mockResolvedValue({
      status: 'eligible',
      approval: record,
      ssoPolicyPin: 'pin',
    } as never);
    const issuing = makeRecord({ phase: 'issuing', ssoPolicyPin: 'pin' });
    jest.mocked(startApprovalIssuance).mockResolvedValue(issuing);
    const setup = makeSetup();
    jest.mocked(kfactoryApprovalSetup).mockReturnValue(setup as never);
    setup.browser.client.createWorkflowGrant.mockRejectedValue(
      Object.assign(new Error(`grant failed ${secret}`), { code: 'E_GRANT' })
    );

    const response = await submit();

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'approval_unavailable' });

    const { raw, record: logged } = loggedRecord(consoleError);
    expect(logged).toEqual({
      event: 'kfactory.workflow_approval.unavailable',
      stage: 'grant',
      action: 'approve',
      errorName: 'Error',
      errorCode: 'E_GRANT',
    });
    expect(raw).not.toContain('sensitive-browser-handle');
    expect(raw).not.toContain(csrf);
    expect(raw).not.toContain(secret);
    expect(raw).not.toContain(activation);
    expect(raw).not.toContain(record.idempotencyKey);
  });

  test('normalizes non-Error throws without throwing from the error handler', async () => {
    jest.mocked(readApproval).mockRejectedValue(`raw value ${secret}`);

    const response = await submit('deny');

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'approval_unavailable' });

    const { raw, record } = loggedRecord(consoleError);
    expect(record).toEqual({
      event: 'kfactory.workflow_approval.unavailable',
      stage: 'approval_lookup',
      action: 'deny',
      errorName: 'UnknownError',
      errorCode: null,
    });
    expect(raw).not.toContain(secret);
  });

  test('keeps attribute cardinality and field set bounded', async () => {
    jest.mocked(readApproval).mockRejectedValue(
      Object.assign(new Error(secret), {
        name: activation,
        code: csrf,
      })
    );

    const response = await submit();

    expect(response.status).toBe(503);
    const { record } = loggedRecord(consoleError);
    expect(Object.keys(record).sort()).toEqual([
      'action',
      'errorCode',
      'errorName',
      'event',
      'stage',
    ]);
    expect(record).toEqual({
      event: 'kfactory.workflow_approval.unavailable',
      stage: 'approval_lookup',
      action: 'approve',
      errorName: 'Error',
      errorCode: null,
    });
  });
});
