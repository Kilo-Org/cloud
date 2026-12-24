import { NextResponse } from 'next/server';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type { ManagedGatewayId } from '@kilocode/web-shared/lib/ai-gateway/providers/organization-gateway-settings';
import type { OrganizationDataRegion } from '@kilocode/db/schema-types';
import { ORGANIZATION_DATA_REGION_NAMES } from '@kilocode/web-shared/lib/ai-gateway/gateway-config';
import type { OpenRouterProviderConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { filterAllowedInferenceProviders } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import {
  KILO_AUTO_BALANCED_MODEL,
  KILO_AUTO_FREE_MODEL,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import type { GatewayChatApiKind } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { ProxyErrorType } from '@kilocode/web-shared/lib/proxy-error-types';
import {
  AUTO_DECISION_HEADER,
  CUSTOM_ROUTER_ERROR_HTTP_STATUS,
  type CustomRouterErrorCode,
} from '@kilocode/auto-routing-contracts';
import type { AutoDecisionRejection } from '@kilocode/web-shared/lib/ai-gateway/auto-model/auto-decision';
import {
  NO_ELIGIBLE_PROVIDER_CAN_SERVE_SELECTED_MODEL_MESSAGE,
  REQUESTED_MODEL_NOT_ALLOWED_FOR_TEAM_MESSAGE,
} from '@kilocode/app-shared/code-review';

export function dataCollectionRequiredResponse() {
  const error =
    'Data collection is required for this model. Please enable data collection to use this model or choose another model.';
  return NextResponse.json(
    {
      error: error, // this field is shown in the extension
      error_type: ProxyErrorType.data_collection_required,
      message: error,
    },
    { status: 400 }
  );
}

export function zeroDataRetentionUnavailableResponse() {
  const error =
    'Zero data retention is not available for this model. Remove the zdr provider preference or choose another model.';
  return NextResponse.json(
    {
      error: error, // this field is shown in the extension
      error_type: ProxyErrorType.data_collection_required,
      message: error,
    },
    { status: 400 }
  );
}

/** The inference providers that every given provider config's only/ignore lists allow. */
export function allowedInferenceProviders(
  inferenceProviders: readonly string[],
  ...providerConfigs: ReadonlyArray<OpenRouterProviderConfig | undefined>
): string[] {
  return filterAllowedInferenceProviders(inferenceProviders, ...providerConfigs);
}

// Policy refusals never answer 401 or 403: Kilo clients read those statuses as a rejected Kilo
// credential and prompt the user to sign in again. 404 matches OpenRouter's answer when no allowed
// provider can serve a model.
export function inferenceProvidersNotAllowedResponse(inferenceProviders: readonly string[]) {
  const error =
    inferenceProviders.length > 0
      ? `${NO_ELIGIBLE_PROVIDER_CAN_SERVE_SELECTED_MODEL_MESSAGE} Select another model, update your provider routing settings, or ask an organization admin to enable provider: ${inferenceProviders.join(', ')}.`
      : `${NO_ELIGIBLE_PROVIDER_CAN_SERVE_SELECTED_MODEL_MESSAGE} Select another model or update your provider routing settings.`;
  return NextResponse.json(
    {
      error: error,
      error_type: ProxyErrorType.provider_not_allowed,
      message: error,
    },
    { status: 404 }
  );
}

const MANAGED_GATEWAY_NAMES = {
  openrouter: 'OpenRouter',
} as const satisfies Record<ManagedGatewayId, string>;

const ADVANCED_POLICIES_HINT =
  'Select a model the Vercel AI Gateway offers, add your own key (BYOK), or ask an organization admin to review the Advanced policies on the Providers & Models page.';

export function managedGatewayDisabledResponse(gateway: ManagedGatewayId) {
  const error = `This request would be routed through ${MANAGED_GATEWAY_NAMES[gateway]}, which your organization has disabled.`;
  return NextResponse.json(
    {
      error,
      error_type: ProxyErrorType.provider_not_allowed,
      message: `${error} ${ADVANCED_POLICIES_HINT}`,
    },
    { status: 404 }
  );
}

export function inferenceRegionRefusedResponse(region: OrganizationDataRegion) {
  const error = `Your organization requires inference in the ${ORGANIZATION_DATA_REGION_NAMES[region]} region, which this request cannot use.`;
  return NextResponse.json(
    {
      error,
      error_type: ProxyErrorType.provider_not_allowed,
      message: `${error} In that region, requests paid with Kilo credits run only through the Vercel AI Gateway. ${ADVANCED_POLICIES_HINT}`,
    },
    { status: 404 }
  );
}

/** `directByokKeyLabel` names the caller's direct BYOK key that serves the model. */
export function apiKindNotSupportedResponse(
  apiKind: GatewayChatApiKind,
  supportedApiKinds: ReadonlyArray<GatewayChatApiKind>,
  directByokKeyLabel?: string
) {
  const through = directByokKeyLabel ? ` through your ${directByokKeyLabel}` : '';
  const error = `This model does not support the ${apiKind} API${through}, please use any of: ${supportedApiKinds.join()}`;
  warnExceptInTest(`[apiKindNotSupportedResponse] ${error}`);
  return NextResponse.json(
    { error, error_type: ProxyErrorType.api_kind_not_supported, message: error },
    { status: 400 }
  );
}

export function modelNotAllowedResponse() {
  return NextResponse.json(
    {
      error: 'Model not allowed for your team.',
      error_type: ProxyErrorType.model_not_allowed,
      message: REQUESTED_MODEL_NOT_ALLOWED_FOR_TEAM_MESSAGE,
    },
    { status: 404 }
  );
}

/** `region` is the organization's inference region, which can also be why nothing classifies. */
export function classifierNotAllowedResponse(region: OrganizationDataRegion | null) {
  const error = region
    ? `No Auto classifier is available in your organization's inference region (${ORGANIZATION_DATA_REGION_NAMES[region]}) under its current settings, so routing cannot be previewed.`
    : "Your organization's model, provider or data collection settings do not allow the Auto classifier, so routing cannot be previewed.";
  return NextResponse.json(
    {
      error,
      error_type: ProxyErrorType.model_not_allowed,
      message: `${error} Auto requests still work and use a fallback model. An organization admin can review these settings on the Providers & Models page.`,
    },
    { status: 404 }
  );
}

export function efficientPoolBlockedResponse() {
  const error = 'Auto-routing could not select an eligible model for this request.';
  const message = `${error} Please try again or contact support if the problem persists.`;
  const logMessage = `[efficientPoolBlockedResponse] ${message}`;
  warnExceptInTest(logMessage);
  return NextResponse.json(
    {
      error,
      error_type: ProxyErrorType.model_not_allowed,
      message,
    },
    { status: 503 }
  );
}

export function freeAliasTargetMismatchResponse() {
  const error =
    'The requested free alias points to a paid model. Please choose another free model.';
  return NextResponse.json(
    { error, error_type: ProxyErrorType.invalid_request, message: error },
    { status: 400 }
  );
}

export function unavailableModelResponse() {
  const error = 'The requested model is currently unavailable. Please choose a different model.';
  return NextResponse.json(
    { error, error_type: ProxyErrorType.unavailable_model, message: error },
    { status: 404 }
  );
}

export function modelDoesNotExistResponse() {
  return NextResponse.json(
    {
      error: 'Model not found',
      error_type: ProxyErrorType.model_not_found,
      message: 'The requested model could not be found.',
    },
    { status: 404 }
  );
}

export function unknownModelResponse(model: string) {
  const error =
    `The requested model '${model}' does not exist. ` +
    `Please use an exact model id as listed on /api/gateway/models. ` +
    `If this is a newly released model, please try again in a few minutes.`;
  warnExceptInTest(`[unknownModelResponse] ${error}`);
  return NextResponse.json(
    {
      error,
      error_type: ProxyErrorType.model_not_found,
      message: error,
    },
    { status: 404 }
  );
}

export function noFreeModelsAvailableResponse() {
  const error = `No free models are currently available for ${KILO_AUTO_FREE_MODEL.id}. Please try again later, or switch to ${KILO_AUTO_BALANCED_MODEL.id} for affordable paid inference.`;
  return NextResponse.json(
    { error, error_type: ProxyErrorType.no_free_models_available, message: error },
    { status: 503 }
  );
}

export function organizationAutoConfigurationResponse(message: string) {
  return NextResponse.json(
    {
      error: 'Organization Auto configuration error',
      error_type: ProxyErrorType.organization_auto_configuration,
      message,
    },
    { status: 400 }
  );
}

export function customRouterErrorResponse(code: CustomRouterErrorCode, message: string) {
  return NextResponse.json(
    { error: { code, message }, error_type: ProxyErrorType.custom_router, message },
    { status: CUSTOM_ROUTER_ERROR_HTTP_STATUS[code] }
  );
}

// A custom router never falls back outside its pool, so a worker that cannot decide fails the
// request with a retryable status instead of serving another model.
export function autoRoutingUnavailableResponse(model: string) {
  const error = `Auto-routing for ${model} is temporarily unavailable. Please retry.`;
  return NextResponse.json(
    { error, error_type: ProxyErrorType.auto_routing_unavailable, message: error },
    { status: 503, headers: { 'Retry-After': '1' } }
  );
}

export function invalidAutoDecisionResponse(reason: AutoDecisionRejection) {
  const message = `The ${AUTO_DECISION_HEADER} header is not valid for this request (${reason}). Request a new routing decision.`;
  return NextResponse.json(
    {
      error: { code: ProxyErrorType.invalid_auto_decision, reason, message },
      error_type: ProxyErrorType.invalid_auto_decision,
      message,
    },
    { status: 400 }
  );
}
