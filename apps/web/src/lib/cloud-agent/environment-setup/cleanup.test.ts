import type * as CloudAgentProfile from '@kilocode/cloud-agent-profile';
import { cleanupEnvironmentSetupRuns } from './cleanup';

const mockCleanupSetupRuns = jest.fn();
const mockAwsNetworkSecretStore = jest.fn();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
jest.mock('@/lib/byoc/aws-connection', () => ({
  awsNetworkSecretStore: (...args: unknown[]) => mockAwsNetworkSecretStore(...args),
}));
jest.mock('@kilocode/cloud-agent-profile', () => {
  const actual = jest.requireActual<typeof CloudAgentProfile>('@kilocode/cloud-agent-profile');
  return {
    ...actual,
    cleanupSetupRuns: (...args: unknown[]) => mockCleanupSetupRuns(...args),
  };
});

type CleanupOptions = {
  networkSecretWritesFor: (
    owner: CloudAgentProfile.EnvironmentOwner
  ) => CloudAgentProfile.NetworkSecretWrites;
};

const installation = '00000000-0000-4000-8000-000000000001';
const ref = {
  installation,
  parameter: `/kilo/${installation}/secrets/00000000-0000-4000-8000-000000000002`,
  version: 1,
};

function unreferencedDb() {
  return {
    select: () => {
      const builder = {
        from: () => builder,
        innerJoin: () => builder,
        where: async () => [],
      };
      return builder;
    },
  } as never;
}

beforeEach(() => {
  jest.resetAllMocks();
  mockCleanupSetupRuns.mockResolvedValue({
    abandoned: 0,
    draftsDeleted: 0,
    previousConfigurationsCleared: 0,
  });
});

it.each([
  [{ type: 'organization', id: 'org-1' }, { organizationId: 'org-1' }],
  [{ type: 'user', id: 'user-1' }, { userId: 'user-1' }],
] as const)(
  'keeps retired draft parameters for %o when live-workspace pin verification is unavailable',
  async (owner, expectedScope) => {
    const store: CloudAgentProfile.AwsNetworkSecretStore = {
      put: jest.fn(),
      remove: jest.fn().mockResolvedValue(undefined),
    };
    mockAwsNetworkSecretStore.mockReturnValue(store);

    await cleanupEnvironmentSetupRuns();

    const options = mockCleanupSetupRuns.mock.calls[0]?.[2] as CleanupOptions;
    const writes = options.networkSecretWritesFor(owner);
    expect(mockAwsNetworkSecretStore).toHaveBeenCalledWith(expectedScope);

    writes.retire(ref);
    await writes.settle(unreferencedDb(), async () => undefined);

    expect(store.remove).not.toHaveBeenCalled();
  }
);
