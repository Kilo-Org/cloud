import type { NextRequest } from 'next/server';
import type { NextResponse } from 'next/server';
import { parseModelValidationRequest } from './model-validation-request';
import { withAutoRoutingModels } from './organization-catalog';
import { handleOrganizationCatalogRequest } from '@kilocode/web-shared/lib/organizations/organization-settings-route-handler';

type ValidationResult = { valid: true } | { valid: false; reason: 'unavailable' };

export async function handleOrganizationModelValidationRequest(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse<{ error: string; message?: string } | ValidationResult>> {
  const bodyResult = await parseModelValidationRequest(request);
  if (!bodyResult.success) {
    return bodyResult.response;
  }

  const organizationId = (await params).id;
  return handleOrganizationCatalogRequest<ValidationResult>(request, async caller => {
    const result = await caller.organizations.settings.listAvailableModels({ organizationId });
    const catalog = await withAutoRoutingModels(result);
    const available = catalog.data.some(model => model.id === bodyResult.data.modelId);
    return available ? { valid: true } : { valid: false, reason: 'unavailable' };
  });
}
