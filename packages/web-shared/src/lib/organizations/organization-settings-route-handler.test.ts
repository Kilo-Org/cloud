import { expect, jest, test } from '@jest/globals';
import { NextRequest } from 'next/server';
import { OrganizationFeaturesUnavailableError } from '@kilocode/web-shared/lib/ai-gateway/organization-features';
import type * as Init from '@kilocode/web-shared/lib/trpc/init';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';

jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  ...jest.requireActual<typeof Init>('@kilocode/web-shared/lib/trpc/init'),
  createTRPCContext: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-models', () => ({
  getAvailableModelsForOrganization: jest.fn(),
}));

test('a routing policy outage stays retryable across the tRPC catalog, HTTP catalog and validation', async () => {
  const user = await insertTestUser();
  const organization = await createTestOrganization('Catalog policy fixture', user.id, 0);
  const { createTRPCContext, createTRPCRouter } =
    await import('@kilocode/web-shared/lib/trpc/init');
  const { getAvailableModelsForOrganization } = await import('./organization-models');
  const { listAvailableModelsProcedure } =
    await import('@kilocode/web-shared/routers/organizations/organization-available-models-procedure');
  const { handleOrganizationModelsRequest } =
    await import('@kilocode/web-shared/lib/ai-gateway/handlers/organization-models');
  const { handleOrganizationModelValidationRequest } =
    await import('@kilocode/web-shared/lib/ai-gateway/handlers/organization-model-validation');
  jest.mocked(createTRPCContext).mockResolvedValue({ user });
  jest
    .mocked(getAvailableModelsForOrganization)
    .mockRejectedValue(new OrganizationFeaturesUnavailableError());

  const router = createTRPCRouter({ list: listAvailableModelsProcedure });
  await expect(
    router.createCaller({ user }).list({ organizationId: organization.id })
  ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

  const url = `http://localhost/api/organizations/${organization.id}/models`;
  const context = { params: Promise.resolve({ id: organization.id }) };
  const catalog = await handleOrganizationModelsRequest(new NextRequest(url), context);
  const validation = await handleOrganizationModelValidationRequest(
    new NextRequest(`${url}/validate`, {
      method: 'POST',
      body: JSON.stringify({ modelId: 'test/model' }),
    }),
    context
  );
  for (const response of [catalog, validation]) {
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ error_type: 'temporarily_unavailable' });
  }
});
