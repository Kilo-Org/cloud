import { createHash, randomBytes } from 'node:crypto';
import { SERVICE_ACCOUNT_EMAIL_DOMAIN } from '../../uts-contracts/src/bot-identities';

const PROVIDER_HASH_SALT = 'd20250815';

export const OPENROUTER_PROVIDER_HASH_PEPPER = 'henk is a boss';
export const VERCEL_PROVIDER_HASH_PEPPER = 'vercel';

/** Canonical advisory lock key serializing service-account writes for an organization. */
export function organizationServiceAccountsLockKey(organizationId: string): string {
  return `org_service_accounts:${organizationId.toLowerCase()}`;
}

export function computeProviderSpecificHash(payload: string, pepper: string): string {
  return createHash('sha256')
    .update(PROVIDER_HASH_SALT + pepper + payload)
    .digest('base64');
}

export function computeOpenRouterDownstreamSafetyIdentifier(userId: string): string {
  return computeProviderSpecificHash(userId, OPENROUTER_PROVIDER_HASH_PEPPER);
}

export function computeVercelDownstreamSafetyIdentifier(userId: string): string {
  return computeProviderSpecificHash(userId, VERCEL_PROVIDER_HASH_PEPPER);
}

export function computeOpenRouterUpstreamSafetyIdentifier(
  userId: string,
  organizationId: string = process.env.OPENROUTER_ORG_ID || ''
): string | null {
  if (!organizationId) {
    return null;
  }
  const userHash = computeOpenRouterDownstreamSafetyIdentifier(userId);
  // OpenRouter combines organization, user, and safety_identifier with hyphens for its identifier.
  // applyTrackingIds sends the same downstream hash for both request fields, requiring both copies.
  return createHash('sha256')
    .update(organizationId + '-' + userHash + '-' + userHash)
    .digest('hex');
}

export interface OrganizationServiceAccountUserValues {
  id: string;
  google_user_email: string;
  normalized_email: string;
  email_domain: string;
  google_user_name: string;
  google_user_image_url: string;
  is_bot: boolean;
  api_token_pepper: string;
  stripe_customer_id: string;
  openrouter_upstream_safety_identifier: string | null;
  openrouter_downstream_safety_identifier: string;
  vercel_downstream_safety_identifier: string;
}

export function buildOrganizationServiceAccountUserValues(input: {
  kiloUserId: string;
  email: string;
  googleUserName: string;
  apiTokenPepper?: string;
}): OrganizationServiceAccountUserValues {
  const apiTokenPepper = input.apiTokenPepper ?? randomBytes(32).toString('hex');
  return {
    id: input.kiloUserId,
    google_user_email: input.email,
    normalized_email: input.email,
    email_domain: SERVICE_ACCOUNT_EMAIL_DOMAIN,
    google_user_name: input.googleUserName,
    google_user_image_url: '',
    is_bot: true,
    api_token_pepper: apiTokenPepper,
    stripe_customer_id: `bot_stripe_${input.kiloUserId}`,
    openrouter_upstream_safety_identifier: computeOpenRouterUpstreamSafetyIdentifier(
      input.kiloUserId
    ),
    openrouter_downstream_safety_identifier: computeOpenRouterDownstreamSafetyIdentifier(
      input.kiloUserId
    ),
    vercel_downstream_safety_identifier: computeVercelDownstreamSafetyIdentifier(input.kiloUserId),
  };
}
