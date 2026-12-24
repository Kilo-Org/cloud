import type { NextRequest } from 'next/server';
import type { NextResponse } from 'next/server';
import { parseModelValidationRequest } from './model-validation-request';
import { modelValidationResponse, type ModelValidationResponse } from './model-validation-contract';
import { handleOrganizationCatalogRequest } from '@kilocode/web-shared/lib/organizations/organization-settings-route-handler';
import { loadOrganizationModelCatalog } from './organization-model-catalog';

export async function handleOrganizationModelValidationRequest(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse<{ error: string; message?: string } | ModelValidationResponse>> {
  const bodyResult = await parseModelValidationRequest(request);
  if (!bodyResult.success) {
    return bodyResult.response;
  }

  const organizationId = (await params).id;
  return handleOrganizationCatalogRequest<ModelValidationResponse>(request, async (caller, ctx) => {
    const catalog = await loadOrganizationModelCatalog(
      () => caller.organizations.settings.listAvailableModels({ organizationId }),
      { userId: ctx.user.id, organizationId }
    );
    const available = catalog.data.some(model => model.id === bodyResult.data.modelId);
    return modelValidationResponse(available);
  });
}
