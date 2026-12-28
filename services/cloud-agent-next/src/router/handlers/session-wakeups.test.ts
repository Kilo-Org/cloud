import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env, TRPCContext } from '../../types.js';
import { router } from '../auth.js';
import { getWakeup } from './session-wakeups.js';

const mocks = vi.hoisted(() => ({
  requireCurrentSessionAccess: vi.fn(),
  getSandboxSessionStub: vi.fn(),
}));

vi.mock('../../session-access.js', () => ({
  requireCurrentSessionAccess: mocks.requireCurrentSessionAccess,
}));
vi.mock('../../sandbox-session/session-stub.js', () => ({
  getSandboxSessionStub: mocks.getSandboxSessionStub,
}));

const userId = 'oauth/google:wakeup-owner';
const organizationId = '11111111-1111-4111-8111-111111111111';
const sessionId = 'workspace_11111111-1111-4111-8111-111111111111';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireCurrentSessionAccess.mockResolvedValue(undefined);
  mocks.getSandboxSessionStub.mockReturnValue({ getWakeup: async () => null });
});

describe('session wakeups', () => {
  it('passes the legacy token organization as the expected tenant', async () => {
    const ctx = {
      env: {} as Env,
      userId,
      authToken: 'authenticated-user-token',
      request: new Request('https://worker.test/trpc/getWakeup'),
      legacyTokenOrganizationId: organizationId,
    } satisfies TRPCContext;
    const caller = router({ getWakeup }).createCaller(ctx);

    await expect(caller.getWakeup({ sessionId })).resolves.toBeNull();
    expect(mocks.requireCurrentSessionAccess).toHaveBeenCalledWith(
      expect.objectContaining({ expectedOrganizationId: organizationId })
    );
  });
});
