import { beforeEach, describe, expect, test } from '@jest/globals';
import { listUsableCustomRouters } from '@kilocode/web-shared/lib/ai-gateway/custom-routers';
import { getAutoSmallModelOverrideForCatalog } from '@kilocode/web-shared/lib/ai-gateway/auto-small-model-override';
import { getAvailableModelsForOrganization } from '@kilocode/web-shared/lib/organizations/organization-models';
import {
  addAutoRoutingModels,
  addCustomRouterModels,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-models';
import { organizationMemberCatalog, usableCustomRouters } from './organization-catalog';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-routers', () => ({
  listUsableCustomRouters: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-small-model-override', () => ({
  getAutoSmallModelOverrideForCatalog: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-models', () => ({
  getAvailableModelsForOrganization: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-models', () => ({
  addAutoRoutingModels: jest.fn(),
  addCustomRouterModels: jest.fn(),
}));

const lookup = { userId: 'user-1', organizationId: 'org-1', endpoint: 'test' };
const catalogParams = {
  organizationId: 'org-1',
  kiloUserId: 'user-1',
  countryCode: null,
  endpoint: 'test',
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('usableCustomRouters', () => {
  beforeEach(() => {
    jest.mocked(listUsableCustomRouters).mockReset();
  });

  test('answers no routers on lookup failure so catalog listing still serves', async () => {
    jest.mocked(listUsableCustomRouters).mockRejectedValue(new Error('lookup unavailable'));
    await expect(usableCustomRouters(lookup)).resolves.toEqual([]);
  });

  test('rethrows a lookup failure when the caller requires the lookup', async () => {
    jest.mocked(listUsableCustomRouters).mockRejectedValue(new Error('lookup unavailable'));
    await expect(usableCustomRouters({ ...lookup, requireLookup: true })).rejects.toThrow(
      'lookup unavailable'
    );
  });
});

describe('organizationMemberCatalog', () => {
  beforeEach(() => {
    jest.mocked(listUsableCustomRouters).mockReset();
    jest.mocked(getAvailableModelsForOrganization).mockReset();
    jest.mocked(addAutoRoutingModels).mockReset();
    jest.mocked(addCustomRouterModels).mockReset();
    jest
      .mocked(getAutoSmallModelOverrideForCatalog)
      .mockReset()
      .mockResolvedValue({ override: null, lookupSucceeded: true });
  });

  test.each([
    { organizationBot: false, userId: 'user-1' },
    // A bot key acts for the organization, so no person's override applies.
    { organizationBot: true, userId: null },
  ])('advertises the small override of user $userId', async ({ organizationBot, userId }) => {
    const catalogResult = { data: [{ id: 'model-1' }] };
    jest.mocked(getAvailableModelsForOrganization).mockResolvedValue(catalogResult as never);
    jest.mocked(listUsableCustomRouters).mockResolvedValue([]);
    jest
      .mocked(getAutoSmallModelOverrideForCatalog)
      .mockResolvedValue({ override: 'vendor/chosen', lookupSucceeded: true });

    await organizationMemberCatalog({ ...catalogParams, organizationBot });

    expect(getAutoSmallModelOverrideForCatalog).toHaveBeenCalledWith({
      userId,
      organizationId: 'org-1',
    });
    expect(addAutoRoutingModels).toHaveBeenCalledWith(
      catalogResult.data as never,
      undefined,
      'vendor/chosen'
    );
  });

  test('starts the custom-router lookup before the organization catalog resolves', async () => {
    const catalogDeferred = deferred<{ data: unknown[] }>();
    const catalogResult = { data: [{ id: 'model-1' }] };
    const customRouters = [{ id: 'router-1' }];
    jest
      .mocked(getAvailableModelsForOrganization)
      .mockReturnValue(catalogDeferred.promise as never);
    jest.mocked(listUsableCustomRouters).mockResolvedValue(customRouters as never);
    jest
      .mocked(addAutoRoutingModels)
      .mockResolvedValue([{ id: 'model-1' }, { id: 'auto-1' }] as never);
    jest.mocked(addCustomRouterModels).mockReturnValue([{ id: 'composed' }] as never);

    const pending = organizationMemberCatalog(catalogParams);

    expect(listUsableCustomRouters).toHaveBeenCalledTimes(1);

    catalogDeferred.resolve(catalogResult);
    await expect(pending).resolves.toEqual({ ...catalogResult, data: [{ id: 'composed' }] });
    expect(getAvailableModelsForOrganization).toHaveBeenCalledWith(
      'org-1',
      { type: 'member', kiloUserId: 'user-1' },
      'member',
      expect.objectContaining({ includeEnkrypt: false })
    );
    expect(addCustomRouterModels).toHaveBeenCalledWith(
      [{ id: 'model-1' }, { id: 'auto-1' }] as never,
      customRouters as never
    );
  });

  test('adds auto-routing models while the custom-router lookup is still pending', async () => {
    const routersDeferred = deferred<unknown[]>();
    const catalogResult = { data: [{ id: 'model-1' }] };
    jest.mocked(getAvailableModelsForOrganization).mockResolvedValue(catalogResult as never);
    jest.mocked(listUsableCustomRouters).mockReturnValue(routersDeferred.promise as never);
    jest.mocked(addAutoRoutingModels).mockResolvedValue([{ id: 'model-1' }] as never);
    jest.mocked(addCustomRouterModels).mockReturnValue([{ id: 'composed' }] as never);

    const pending = organizationMemberCatalog(catalogParams);

    await new Promise(resolve => setImmediate(resolve));
    expect(addAutoRoutingModels).toHaveBeenCalledWith(catalogResult.data as never, undefined, null);

    routersDeferred.resolve([]);
    await expect(pending).resolves.toEqual({ ...catalogResult, data: [{ id: 'composed' }] });
  });
});
