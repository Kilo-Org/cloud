import {
  APPROVER_STEP_UP_MAX_AGE_SECONDS,
  JWKS_PATH,
  STS_OAUTH_TOKEN_HTTP_PATH,
  STS_PROTECTED_RESOURCE_METADATA_PATH,
} from '@kilocode/sts-contracts';
import { UTS_ACR_AAL2, UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import type { StsConfig } from './env';
import { STAFF_SCOPES } from './secret-crud/staff-token';

export const OAUTH_TOKEN_EXCHANGE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:token-exchange';

/**
 * RFC 8414 Authorization Server Metadata for STS. STS serves no authorization endpoint, so
 * `response_types_supported` is omitted per RFC 8414 §3.2 (zero-element arrays MUST be omitted).
 */
export function stsAuthorizationServerMetadata(config: StsConfig) {
  return {
    issuer: config.issuer,
    jwks_uri: `${config.issuer}${JWKS_PATH}`,
    token_endpoint: `${config.issuer}${STS_OAUTH_TOKEN_HTTP_PATH}`,
    grant_types_supported: [OAUTH_TOKEN_EXCHANGE_GRANT_TYPE],
    token_endpoint_auth_methods_supported: ['none'],
  };
}

/** RFC 9728 Protected Resource Metadata URL for STS. */
export function stsResourceMetadataUrl(config: StsConfig): string {
  return `${config.issuer}${STS_PROTECTED_RESOURCE_METADATA_PATH}`;
}

/** RFC 9728 Protected Resource Metadata for STS (including its secret-CRUD surface). */
export function stsProtectedResourceMetadata(config: StsConfig) {
  return {
    resource: config.issuer,
    authorization_servers: [config.issuer, UTS_ENDPOINTS[config.environment].issuer],
    scopes_supported: [...STAFF_SCOPES],
    bearer_methods_supported: ['header'],
    resource_name: 'Kilo STS',
  };
}

/** RFC 6750 §3/§3.1 + RFC 9728 §5.1 Bearer challenge naming STS's protected-resource metadata. */
export function stsBearerChallenge(
  config: StsConfig,
  error?: 'invalid_token' | 'insufficient_scope',
  scope?: string
): string {
  const parts = [`Bearer resource_metadata="${stsResourceMetadataUrl(config)}"`];
  if (error !== undefined) parts.push(`error="${error}"`);
  if (scope !== undefined) parts.push(`scope="${scope}"`);
  return parts.join(', ');
}

/** RFC 9470 §3 step-up authentication challenge for stale secret-CRUD approver passkey proof. */
export function stsStepUpChallenge(config: StsConfig): string {
  return [
    'Bearer error="insufficient_user_authentication"',
    'error_description="approver passkey step-up required"',
    `acr_values="${UTS_ACR_AAL2}"`,
    `max_age="${APPROVER_STEP_UP_MAX_AGE_SECONDS}"`,
    `resource_metadata="${stsResourceMetadataUrl(config)}"`,
  ].join(', ');
}
