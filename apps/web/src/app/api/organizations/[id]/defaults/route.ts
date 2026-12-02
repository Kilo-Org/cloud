import { NextResponse } from 'next/server';
import { getAuthorizedOrgContextOrSupport } from '@/lib/organizations/organization-auth';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import type { NextRequest } from 'next/server';
import { PRIMARY_DEFAULT_MODEL } from '@kilocode/web-shared/lib/ai-gateway/models';
import { getEnhancedOpenRouterModels } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import { getModelIdToProviderSlugsIndex } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import {
  KILO_AUTO_FREE_MODEL,
  ORG_AUTO_MODEL,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import { isOrganizationAutoConfigured } from '@kilocode/web-shared/lib/organizations/organization-auto-model';
import { getOrganizationGroupPolicyContext } from '@kilocode/web-shared/lib/organizations/organization-group-policy-context.server';
import {
  evaluateEffectiveModelAccessPolicy,
  getEffectiveModelDecision,
} from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';

type DefaultsResponse = {
  defaultModel: string;
  // `null` when the organization's policy blocks the free model. Clients must
  // not fall back to `defaultModel` for free-tier requests, since that may be a
  // paid model; a null value signals no free model is permitted.
  defaultFreeModel: string | null;
};

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse<DefaultsResponse | { error: string }>> {
  const organizationId = (await params).id;
  const { success, data, nextResponse } = await getAuthorizedOrgContextOrSupport(
    organizationId,
    '/api/organizations/[id]/defaults',
    undefined,
    {
      requestMethod: request.method,
      uts: KILO_API_UTS_SCOPES.organizationsRead,
      allowPersonalUtsInOrganization: true,
    }
  );
  if (!success) {
    return nextResponse;
  }

  const { organization, user } = data;
  // A UTS caller's organization is the row the gate authorized; the path may spell the same UUID
  // in another case, and the policy context refuses an organization that disagrees with its id
  // argument. Legacy callers keep the raw path value exactly as before.
  const policyOrganizationId = data.userBearerFamily === 'uts' ? organization.id : organizationId;

  // Get organization's default model setting
  let defaultModel = organization.settings?.default_model;

  const policy = evaluateEffectiveModelAccessPolicy(
    await getOrganizationGroupPolicyContext({
      organizationId: policyOrganizationId,
      // `getAuthorizedOrgContext` also authorizes Kilo admins and parent-organization
      // owners, who hold no membership row here. They belong to no group, so they
      // resolve against organization-level policy rather than being rejected.
      subject: { type: 'member', kiloUserId: user.id, allowNonMember: true },
      // Evaluate against the organization this request already authorized, so the
      // deny list and provider allow-list driving these defaults are the ones the
      // endpoint resolved rather than a second read of the same row.
      organization,
    })
  );
  const isAllowed = async (modelId: string) =>
    (await getEffectiveModelDecision(policy, modelId)).allowed;

  const findFirstAllowedModel = async (modelIds: readonly string[]) => {
    for (const modelId of modelIds) {
      if (await isAllowed(modelId)) {
        return modelId;
      }
    }

    return undefined;
  };

  const findFirstAllowedModelFromOpenRouter = async () => {
    const openRouterModels = await getEnhancedOpenRouterModels({ countryCode: null });
    for (const model of openRouterModels.data ?? []) {
      if (await isAllowed(model.id)) {
        return model.id;
      }
    }

    return undefined;
  };

  const findFirstAllowedModelFromDbSnapshot = async () => {
    const index = await getModelIdToProviderSlugsIndex();
    for (const modelId of index.keys()) {
      if (await isAllowed(modelId)) {
        return modelId;
      }
    }

    return undefined;
  };

  // If organization has a default model set, validate it against allowed models.
  // Organization Auto is a virtual organization-only default, so its eligibility
  // is validated from persisted organization settings rather than provider policy.
  if (defaultModel === ORG_AUTO_MODEL.id) {
    const fallbackModel = organization.settings.org_auto_model?.fallback_model;
    if (
      !isOrganizationAutoConfigured(organization) ||
      !fallbackModel ||
      !(await isAllowed(fallbackModel))
    ) {
      console.warn('organization_auto_invalid_default', { organizationId: organization.id });
      defaultModel = undefined;
    }
  } else if (
    defaultModel &&
    defaultModel !== ORG_AUTO_MODEL.id &&
    (defaultModel.endsWith('/*') || !(await isAllowed(defaultModel)))
  ) {
    // Organization's configured default model is not permitted; fall back to a safe default.
    defaultModel = undefined;
  }

  // Fallback to global default if no organization default is set or it's not allowed
  if (!defaultModel) {
    if (
      policy.memberGrant.mode === 'unrestricted' &&
      policy.organizationModelDenyList.length === 0 &&
      !policy.organizationProviderCeiling &&
      !policy.requireModelInCurrentSnapshot
    ) {
      // No restrictions - use PRIMARY_DEFAULT_MODEL directly
      defaultModel = PRIMARY_DEFAULT_MODEL;
    } else {
      defaultModel = await findFirstAllowedModel([PRIMARY_DEFAULT_MODEL]);

      if (!defaultModel) {
        defaultModel = await findFirstAllowedModelFromDbSnapshot();
      }

      if (!defaultModel) {
        defaultModel = await findFirstAllowedModelFromOpenRouter();
      }

      if (!defaultModel) {
        return NextResponse.json(
          {
            error:
              "No valid models are available — all models are blocked by this organization's policy.",
          },
          { status: 409 }
        );
      }
    }
  }

  // Keep the free-model contract honest: only return the free model when the
  // policy allows it, otherwise null. Never substitute the (possibly paid)
  // `defaultModel`.
  const defaultFreeModel = (await isAllowed(KILO_AUTO_FREE_MODEL.id))
    ? KILO_AUTO_FREE_MODEL.id
    : null;

  return NextResponse.json({
    defaultModel,
    defaultFreeModel,
  });
}
