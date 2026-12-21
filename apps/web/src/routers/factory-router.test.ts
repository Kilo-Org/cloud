import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { shellUser } from '@/tests/helpers/shell-user.helper';

const mockGetFactoryAccess = jest.fn();
jest.mock('@/lib/factory/runtime', () => ({ getFactoryAccess: mockGetFactoryAccess }));

const user = shellUser('oauth/factory-user');

describe('factory.uiAccess', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockGetFactoryAccess.mockResolvedValue('allowed');
  });

  it.each(['session', 'uts_session'] as const)(
    'returns only menu visibility and current account match for %s',
    async credential => {
      const { factoryRouter } = await import('./factory-router');
      const caller = createCallerFactory(factoryRouter)({ user, credential });

      await expect(caller.uiAccess()).resolves.toEqual({
        enabled: true,
        email: user.google_user_email,
      });
      expect(mockGetFactoryAccess).toHaveBeenCalledWith(user.id);
    }
  );

  it.each(['human_bearer', 'delegated_workload', 'service_assertion', undefined] as const)(
    'does not consult the permission for %s',
    async credential => {
      const { factoryRouter } = await import('./factory-router');
      const caller = createCallerFactory(factoryRouter)({ user, credential });

      await expect(caller.uiAccess()).resolves.toEqual({ enabled: false });
      expect(mockGetFactoryAccess).not.toHaveBeenCalled();
    }
  );

  it.each(['denied', 'unavailable'])(
    'hides the menu without exposing why access is %s',
    async outcome => {
      mockGetFactoryAccess.mockResolvedValue(outcome);
      const { factoryRouter } = await import('./factory-router');
      const caller = createCallerFactory(factoryRouter)({ user, credential: 'session' });

      await expect(caller.uiAccess()).resolves.toEqual({ enabled: false });
    }
  );
});
