import { NextResponse } from 'next/server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import type { ByokUnservableReason } from '@kilocode/web-shared/lib/ai-gateway/providers/routing-decision';
import { ProxyErrorType } from '@kilocode/web-shared/lib/proxy-error-types';

/** The BYOK settings page of the request's owner, where the Kilo-credits fallback setting lives. */
export function byokSettingsUrl(organizationId: string | undefined): string {
  return organizationId ? `${APP_URL}/organizations/${organizationId}/byok` : `${APP_URL}/byok`;
}

/** Names the setting that would have let the request continue on Kilo credits. */
export function kiloCreditsFallbackHint(organizationId: string | undefined): string {
  return organizationId
    ? `Falling back to Kilo credits is off for this organization; an owner or admin can turn it on at ${byokSettingsUrl(organizationId)}.`
    : `Falling back to Kilo credits is off; you can turn it on at ${byokSettingsUrl(undefined)}.`;
}

function describeByokUnservableReason(reason: ByokUnservableReason): {
  problem: string;
  /** What the owner can do about the route itself, besides allowing Kilo credits. */
  fix: string;
  retryable: boolean;
} {
  switch (reason.route) {
    case 'byok-key': {
      const key = `The BYOK key for ${reason.provider_id}`;
      switch (reason.reason) {
        case 'metadata-unavailable':
          return {
            problem: `Kilo could not check whether the BYOK key for ${reason.provider_id} supports this model.`,
            fix: 'Try again in a moment.',
            retryable: true,
          };
        case 'provider-settings':
          return {
            problem: `${key} cannot serve this model under the request's provider settings.`,
            fix: 'Change the provider settings.',
            retryable: false,
          };
        case 'unsupported-api-kind':
          return {
            problem: `${key} does not serve this model over this API.`,
            fix: 'Use an API the key supports.',
            retryable: false,
          };
        case 'unreadable-credential':
          return {
            problem: `${key} could not be decrypted.`,
            fix: 'Try again in a few minutes.',
            retryable: true,
          };
        case 'unusable-credential':
          return {
            problem: `${key} could not authenticate with its provider.`,
            fix: 'Check the key.',
            retryable: false,
          };
      }
      break;
    }
    case 'chatgpt': {
      switch (reason.reason) {
        case 'unsupported-api-kind':
          return {
            problem: 'ChatGPT is enabled but does not support this API.',
            fix: 'Check the connection and use the Responses API (/v1/responses).',
            retryable: false,
          };
        case 'model-list-unavailable':
          return {
            problem: 'Kilo could not check whether ChatGPT supports this model.',
            fix: 'Try again in a moment.',
            retryable: true,
          };
        case 'not-connected':
          return {
            problem: 'The ChatGPT connection is not connected.',
            fix: 'Reconnect it.',
            retryable: false,
          };
        case 'reconnect':
          return {
            problem: 'The ChatGPT connection must be reconnected.',
            fix: 'Reconnect it.',
            retryable: false,
          };
        case 'unreadable-credential':
          return {
            problem: 'The ChatGPT connection could not be decrypted.',
            fix: 'Try again in a few minutes.',
            retryable: true,
          };
        case 'refresh-failed':
          return {
            problem: 'The ChatGPT connection could not be refreshed.',
            fix: 'Try again in a moment.',
            retryable: true,
          };
        case 'connector-gone':
          return {
            problem:
              "The account that connected the organization's shared ChatGPT connection is no longer available.",
            fix: 'An owner or admin can reconnect it.',
            retryable: false,
          };
      }
      break;
    }
    case 'claude-billing':
      return {
        problem:
          reason.reason === 'reconnect'
            ? 'The Claude organization link must be linked again.'
            : 'The Claude organization link cannot bill.',
        fix: 'Check the link.',
        retryable: false,
      };
  }
}

/**
 * Returned when a BYOK route the owner configured could not serve the request and the owner's
 * setting does not allow falling back to Kilo credits. Names a route and why, preferring a
 * transient cause, and both ways out. Nothing was sent upstream.
 */
export function byokKiloCreditsFallbackRefusedResponse(
  reasons: readonly ByokUnservableReason[],
  organizationId: string | undefined
) {
  // A transient cause is named first: retrying may then succeed without any change.
  const described = reasons.map(describeByokUnservableReason);
  const { problem, fix, retryable } = described.find(reason => reason.retryable) ??
    described[0] ?? {
      problem: 'Your BYOK configuration cannot serve this request.',
      fix: '',
      retryable: false,
    };
  const error = [
    problem,
    fix,
    'The request was not sent to a model provider.',
    kiloCreditsFallbackHint(organizationId),
  ]
    .filter(Boolean)
    .join(' ');
  return NextResponse.json(
    {
      error,
      error_type: retryable ? ProxyErrorType.temporarily_unavailable : ProxyErrorType.byok_error,
      message: error,
    },
    retryable ? { status: 503, headers: { 'Retry-After': '30' } } : { status: 400 }
  );
}

/**
 * Returned when the caller's BYOK key or ChatGPT connection, or the custom LLM's stored credentials,
 * exist but the KMS service could not decrypt them, or could not seal a refreshed ChatGPT token,
 * such as during an outage. The request was refused before any upstream call. A BYOK or ChatGPT
 * request must not be served on Kilo credits instead, and a custom LLM owns its id.
 */
export function credentialUnreadableResponse(
  credential: 'byok' | 'chatgpt' | 'custom-llm',
  /**
   * `kiloCreditsFallbackHint` of the request's owner, or null when no setting lets another route
   * serve the request: a custom LLM or a provider's own model id owns its id.
   */
  fallbackHint: string | null
) {
  const subject = {
    byok: 'Your BYOK API key',
    chatgpt: 'Your ChatGPT connection',
    'custom-llm': "This model's credentials",
  }[credential];
  const error = `${subject} could not be accessed because Kilo's credential encryption service is unavailable. Please try again in a few minutes, and contact support if this persists.${fallbackHint ? ` ${fallbackHint}` : ''}`;
  return NextResponse.json(
    { error, error_type: ProxyErrorType.temporarily_unavailable, message: error },
    { status: 503, headers: { 'Retry-After': '30' } }
  );
}

/**
 * Returned when the owner's Claude billing connection cannot bill. The request
 * was refused before any upstream call, and it must not be served on another
 * payer's allowance. Each caller-supplied message owns its complete text,
 * including any manage-connection pointer.
 */
export function claudeBillingUnavailableResponse(
  message: string,
  retryable: boolean,
  organizationId: string | undefined
) {
  const error = `${message} ${kiloCreditsFallbackHint(organizationId)}`;
  return NextResponse.json(
    { error, error_type: ProxyErrorType.byok_error, message: error },
    { status: retryable ? 503 : 400, headers: retryable ? { 'Retry-After': '1' } : undefined }
  );
}

/**
 * Returned when the organization's Claude connection was linked by a person who
 * is gone. The reconnect action lives on the organization's billing page, so an
 * owner following the message can perform it there. Only an organization owner
 * can reconnect it, so the request fails instead of moving to another billing
 * path, and no retry helps.
 */
export function claudeBillingReconnectResponse(
  message: string,
  organizationId: string | undefined
) {
  const error = `${message} An organization owner must link Claude billing again at ${byokSettingsUrl(organizationId)}. ${kiloCreditsFallbackHint(organizationId)}`;
  return NextResponse.json(
    { error, error_type: ProxyErrorType.byok_error, message: error },
    { status: 400 }
  );
}

export function directByokCatalogOnlyMessage(params: {
  model: string;
  keyLabel: string;
  catalogModelId: string | null;
}) {
  const reason = `'${params.model}' is disabled because the ${params.keyLabel} uses Kilo catalog model IDs.`;
  return params.catalogModelId
    ? `${reason} Use '${params.catalogModelId}' instead.`
    : `${reason} This model has no catalog ID; turn off catalog mode for the ${params.keyLabel} to use it.`;
}

export function directByokCatalogOnlyResponse(message: string) {
  return NextResponse.json(
    {
      error: message,
      error_type: ProxyErrorType.direct_byok_catalog_only,
      message,
    },
    { status: 400 }
  );
}
