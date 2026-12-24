import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { shellUser } from '@/tests/helpers/shell-user.helper';

const mockGetKFactoryAccess = jest.fn();
jest.mock('@/lib/kfactory/runtime', () => ({ getKFactoryAccess: mockGetKFactoryAccess }));

const user = shellUser('oauth/kfactory-user');

describe('kfactory.uiAccess', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockGetKFactoryAccess.mockResolvedValue('allowed');
  });

  it.each(['session', 'uts_session'] as const)(
    'returns only menu visibility and current account match for %s',
    async credential => {
      const { kfactoryRouter } = await import('./kfactory-router');
      const caller = createCallerFactory(kfactoryRouter)({ user, credential });

      await expect(caller.uiAccess()).resolves.toEqual({
        enabled: true,
        email: user.google_user_email,
      });
      expect(mockGetKFactoryAccess).toHaveBeenCalledWith(user.id);
    }
  );

  it.each(['human_bearer', 'delegated_workload', 'service_assertion', undefined] as const)(
    'does not consult the permission for %s',
    async credential => {
      const { kfactoryRouter } = await import('./kfactory-router');
      const caller = createCallerFactory(kfactoryRouter)({ user, credential });

      await expect(caller.uiAccess()).resolves.toEqual({ enabled: false });
      expect(mockGetKFactoryAccess).not.toHaveBeenCalled();
    }
  );

  it.each(['denied', 'unavailable'])(
    'hides the menu without exposing why access is %s',
    async outcome => {
      mockGetKFactoryAccess.mockResolvedValue(outcome);
      const { kfactoryRouter } = await import('./kfactory-router');
      const caller = createCallerFactory(kfactoryRouter)({ user, credential: 'session' });

      await expect(caller.uiAccess()).resolves.toEqual({ enabled: false });
    }
  );
});
