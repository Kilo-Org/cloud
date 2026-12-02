import { sandboxIdFromInstanceId } from '@kilocode/worker-utils/sandbox-id';
import { TRPCError } from '@trpc/server';
import { POST } from './route';

const mockIssue = jest.fn();
const mockAuth = jest.fn();
const mockRead = jest.fn();
const mockPersonal = jest.fn();
const mockOrganization = jest.fn();
const mockMembership = jest.fn();
const mockStatus = jest.fn();

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  KILOCLAW_INSTANCE_URL_TEMPLATE: 'https://{label}.gateway.example.test',
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: (...args: unknown[]) => mockAuth(...args),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  browserSessionSetup: () => ({
    environment: 'development',
    client: { issueKiloClawAccessTicket: mockIssue },
  }),
  isAppOriginSubmission: (_: unknown, request: Request) =>
    request.headers.get('origin') === 'http://localhost:3000',
  browserSessionHandle: (...args: unknown[]) => mockRead(...args),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ensureMemberOrganizationAccess: (...args: unknown[]) => mockMembership(...args),
}));
jest.mock('@/lib/kiloclaw/instance-registry', () => ({
  getActiveInstance: (...args: unknown[]) => mockPersonal(...args),
  getActiveOrgInstance: (...args: unknown[]) => mockOrganization(...args),
  workerInstanceId: () => undefined,
}));
jest.mock('@/lib/kiloclaw/kiloclaw-internal-client', () => ({
  KiloClawInternalClient: class {
    getStatus = mockStatus;
  },
}));

const app = 'http://localhost:3000';
const org = '11111111-1111-4111-8111-111111111111';
const instance = { id: '22222222-2222-4222-8222-222222222222' };
const host = 'i-22222222222242228222222222222222.gateway.example.test';
const ticket = 'a'.repeat(43);
const user = { id: 'fixture-user' };

function submit(body = new URLSearchParams(), origin = app) {
  return POST(
    new Request(`${app}/api/kiloclaw/access-ticket`, {
      method: 'POST',
      headers: { origin },
      body,
    })
  );
}

beforeEach(() => {
  jest.resetAllMocks();
  mockAuth.mockResolvedValue({ user, authFailedResponse: null, browserSessionFamily: 'uts' });
  mockRead.mockReturnValue('fixture-handle');
  mockPersonal.mockResolvedValue(instance);
  mockOrganization.mockResolvedValue(instance);
  mockStatus.mockResolvedValue({
    status: 'running',
    sandboxId: sandboxIdFromInstanceId(instance.id),
    controllerCapabilitiesVersion: 2,
  });
  mockIssue.mockResolvedValue({ kind: 'ok', value: { ticket } });
});

it('POSTs an organization ticket only to the server-resolved gateway', async () => {
  const response = await submit(new URLSearchParams({ organizationId: org }));
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('content-security-policy')).toContain(`form-action https://${host};`);
  expect(mockMembership).toHaveBeenCalledWith(user, org);
  expect(mockOrganization).toHaveBeenCalledWith(user.id, org);
  expect(mockPersonal).not.toHaveBeenCalled();
  expect(mockIssue).toHaveBeenCalledWith('fixture-handle', {
    instanceId: instance.id,
    host,
    organizationId: org,
  });
  const html = await response.text();
  expect(html).toContain(`method="post" action="https://${host}/kilo-access-gateway"`);
  expect(html).toContain(`name="instanceId" value="${instance.id}"`);
  expect(html).toContain(`name="ticket" value="${ticket}"`);
});

it('refuses a forbidden organization without minting a personal ticket', async () => {
  mockMembership.mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' }));
  const response = await submit(new URLSearchParams({ organizationId: org }));
  expect(response.status).toBe(403);
  expect(mockPersonal).not.toHaveBeenCalled();
  expect(mockIssue).not.toHaveBeenCalled();
});

it('does not mint from another origin, a legacy session, or caller-supplied destinations', async () => {
  expect((await submit(undefined, 'https://different.example.test')).status).toBe(403);
  expect((await submit(new URLSearchParams({ host: 'different.example.test' }))).status).toBe(400);
  mockAuth.mockResolvedValue({ user, authFailedResponse: null });
  expect((await submit()).status).toBe(401);
  expect(mockIssue).not.toHaveBeenCalled();
});

it('does not fall back when the issuer is unavailable', async () => {
  mockIssue.mockResolvedValue({ kind: 'retryable', retryAfterSeconds: 3 });
  const response = await submit();
  expect(response.status).toBe(503);
  expect(response.headers.get('location')).toBeNull();
  expect(mockIssue).toHaveBeenCalledWith('fixture-handle', {
    instanceId: instance.id,
    host,
    organizationId: undefined,
  });
});

it('requires a restart for a running instance without per-instance gateway support', async () => {
  mockStatus.mockResolvedValue({
    status: 'running',
    sandboxId: sandboxIdFromInstanceId(instance.id),
    controllerCapabilitiesVersion: 1,
  });
  const response = await submit();
  expect(response.status).toBe(409);
  expect(mockIssue).not.toHaveBeenCalled();
});
