import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { shellUser } from '@/tests/helpers/shell-user.helper';

const mockResolveBrowserWorkspace = jest.fn();
jest.mock('@/lib/kfactory/workspace', () => ({
  resolveKFactoryBrowserCredentialWorkspace: mockResolveBrowserWorkspace,
  canonicalKFactoryOrganizationId: (value: unknown) =>
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)
      ? value
      : null,
}));

const user = { ...shellUser('oauth/kfactory-user'), can_access_factory: true };
const organizationId = '11111111-1111-4111-8111-111111111111';

describe('kfactory.uiAccess', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockResolveBrowserWorkspace.mockResolvedValue('allowed');
  });

  it.each(['session', 'uts_session'] as const)(
    'returns only Personal menu visibility and current account match for %s',
    async credential => {
      const { kfactoryRouter } = await import('./kfactory-router');
      const caller = createCallerFactory(kfactoryRouter)({ user, credential });

      await expect(caller.uiAccess()).resolves.toEqual({
        enabled: true,
        email: user.google_user_email,
      });
      expect(mockResolveBrowserWorkspace).toHaveBeenCalledWith(
        user.id,
        credential,
        { kind: 'personal' },
        { browserSso: {} }
      );
    }
  );

  it.each(['human_bearer', 'delegated_workload', 'service_assertion', undefined] as const)(
    'does not consult workspace access for %s',
    async credential => {
      const { kfactoryRouter } = await import('./kfactory-router');
      const caller = createCallerFactory(kfactoryRouter)({ user, credential });

      await expect(caller.uiAccess()).resolves.toEqual({ enabled: false });
      expect(mockResolveBrowserWorkspace).not.toHaveBeenCalled();
    }
  );

  it.each([undefined, organizationId])(
    'does not consult workspace access when can_access_factory is false (%s)',
    async requestedOrganizationId => {
      mockResolveBrowserWorkspace.mockClear();
      const { kfactoryRouter } = await import('./kfactory-router');
      const caller = createCallerFactory(kfactoryRouter)({
        user: { ...user, can_access_factory: false },
        credential: 'session',
      });

      const input =
        requestedOrganizationId === undefined
          ? undefined
          : { organizationId: requestedOrganizationId };
      await expect(caller.uiAccess(input)).resolves.toEqual({ enabled: false });
      expect(mockResolveBrowserWorkspace).not.toHaveBeenCalled();
    }
  );

  it.each(['denied', 'unavailable'])(
    'hides the menu without exposing why access is %s',
    async outcome => {
      mockResolveBrowserWorkspace.mockResolvedValue(outcome);
      const { kfactoryRouter } = await import('./kfactory-router');
      const caller = createCallerFactory(kfactoryRouter)({ user, credential: 'session' });

      await expect(caller.uiAccess()).resolves.toEqual({ enabled: false });
    }
  );

  it('checks the requested organization workspace with the partitioned selection', async () => {
    const { kfactoryRouter } = await import('./kfactory-router');
    const caller = createCallerFactory(kfactoryRouter)({ user, credential: 'session' });

    await expect(caller.uiAccess({ organizationId })).resolves.toEqual({
      enabled: true,
      email: user.google_user_email,
    });
    expect(mockResolveBrowserWorkspace).toHaveBeenCalledWith(
      user.id,
      'session',
      { kind: 'organization', organizationId },
      { browserSso: {} }
    );
  });

  it('passes verified browser SSO provenance for the organization workspace check', async () => {
    const { kfactoryRouter } = await import('./kfactory-router');
    const caller = createCallerFactory(kfactoryRouter)({
      user,
      credential: 'session',
      browserSso: { workosOrganizationId: 'org_workos' },
    });

    await expect(caller.uiAccess({ organizationId })).resolves.toEqual({
      enabled: true,
      email: user.google_user_email,
    });
    expect(mockResolveBrowserWorkspace).toHaveBeenCalledWith(
      user.id,
      'session',
      { kind: 'organization', organizationId },
      { browserSso: { workosOrganizationId: 'org_workos' } }
    );
  });

  it.each(['not-a-uuid', 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE'])(
    'hides the menu for an invalid organization selection %s without consulting access',
    async invalidOrganizationId => {
      const { kfactoryRouter } = await import('./kfactory-router');
      const caller = createCallerFactory(kfactoryRouter)({ user, credential: 'session' });

      await expect(caller.uiAccess({ organizationId: invalidOrganizationId })).resolves.toEqual({
        enabled: false,
      });
      expect(mockResolveBrowserWorkspace).not.toHaveBeenCalled();
    }
  );
});
