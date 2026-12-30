// @jest-needs-db
import { beforeEach, describe, expect, it } from '@jest/globals';
import { resolveOpenRouterModelAlias } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { resolveAdmissionModel } from './model-admission';

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache'
  ),
  resolveOpenRouterModelAlias: jest.fn(),
}));

const mockedResolveAlias = jest.mocked(resolveOpenRouterModelAlias);

describe('resolveAdmissionModel', () => {
  beforeEach(() => {
    mockedResolveAlias.mockReset().mockImplementation(async model => model);
  });

  it('refuses a free alias whose target the catalog does not name', async () => {
    const { isFree, rejection } = await resolveAdmissionModel('~vendor/model-latest:free');

    expect(isFree).toBe(true);
    expect(rejection?.status).toBe(404);
    expect(await rejection?.json()).toMatchObject({ error_type: 'unavailable_model' });
  });

  it('refuses a free alias with a paid target', async () => {
    mockedResolveAlias.mockResolvedValue('vendor/model-2');

    const { rejection } = await resolveAdmissionModel('~vendor/model-latest:free');

    expect(rejection?.status).toBe(400);
  });

  it.each([
    ['a free alias with a free target', '~vendor/model-latest:free', 'vendor/model-2:free'],
    ['a free model', 'vendor/model-2:free', 'vendor/model-2:free'],
    ['an unresolved paid alias', '~vendor/model-latest', '~vendor/model-latest'],
    ['a paid model', 'vendor/model-2', 'vendor/model-2'],
  ])('admits %s', async (_name, requestedModel, resolvedModel) => {
    mockedResolveAlias.mockResolvedValue(resolvedModel);

    await expect(resolveAdmissionModel(requestedModel)).resolves.toMatchObject({
      resolvedModel,
      rejection: null,
    });
  });
});
