import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import type { User } from '@kilocode/db/schema';
import { appShellRouter } from './app-shell-router';

const createCaller = createCallerFactory(appShellRouter);

const organizationId = '00000000-0000-4000-8000-000000000001';

describe('appShellRouter.mintHandoff', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('refuses a tenant-bound credential even for its own organization', async () => {
    const caller = createCaller({
      user: { id: 'user-1' } as User,
      signedOrganizationId: organizationId,
    });

    // The app-shell cookie cannot carry the tenant binding, so the mint refuses
    // before a hand-off exists rather than opening pages scoped only by user.
    await expect(
      caller.mintHandoff({ page: 'organization-sso', organizationId })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization-scoped credentials cannot start an app-shell session',
    });
  });

  it('routes an unbound credential through the UTS-bound browser start flow', async () => {
    const caller = createCaller({ user: { id: 'user-1' } as User });

    await expect(caller.mintHandoff({ page: 'connected-accounts' })).resolves.toEqual({
      path: '/app-shell/handoff/start?page=connected-accounts',
    });
  });

  it('preserves the validated target fields in the start query', async () => {
    const caller = createCaller({ user: { id: 'user-1' } as User });

    await expect(
      caller.mintHandoff({
        page: 'integration',
        platform: 'github',
      })
    ).resolves.toEqual({
      path: '/app-shell/handoff/start?page=integration&platform=github',
    });
  });
});
