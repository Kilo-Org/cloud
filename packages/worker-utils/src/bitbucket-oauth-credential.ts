/**
 * Single source of truth for the Bitbucket OAuth credential envelope: scheme,
 * version, platform, and AAD layout. Shared by the web writer and the
 * git-token-service reader/refresher so stored credentials stay decryptable.
 *
 * The serialized AAD shape and scheme string are persisted contracts: existing
 * ciphertexts in `platform_oauth_credentials` authenticate against them.
 */

export const BITBUCKET_OAUTH_CREDENTIAL_ENVELOPE_SCHEME =
  'bitbucket-oauth-credential-rsa-aes-256-gcm';
export const BITBUCKET_OAUTH_CREDENTIAL_ENVELOPE_VERSION = 1;
export const BITBUCKET_OAUTH_CREDENTIAL_ENVELOPE_PLATFORM = 'bitbucket';

export type BitbucketOAuthSecretKind = 'access' | 'refresh';

export type BitbucketOAuthCredentialOwner =
  | { type: 'user'; id: string }
  | { type: 'org'; id: string };

export type BitbucketOAuthCredentialAadInput = {
  credentialId: string;
  integrationId: string;
  owner: BitbucketOAuthCredentialOwner;
  authorizedByUserId: string;
  kind: BitbucketOAuthSecretKind;
};

function normalizeBitbucketOAuthCredentialOwner(
  owner: BitbucketOAuthCredentialOwner
): BitbucketOAuthCredentialOwner {
  // Rebuild positionally so callers passing a wider object cannot change the
  // serialized AAD by carrying extra keys.
  return { type: owner.type, id: owner.id };
}

export function buildBitbucketOAuthCredentialAad(input: BitbucketOAuthCredentialAadInput): string {
  return JSON.stringify({
    scheme: BITBUCKET_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
    version: BITBUCKET_OAUTH_CREDENTIAL_ENVELOPE_VERSION,
    platform: BITBUCKET_OAUTH_CREDENTIAL_ENVELOPE_PLATFORM,
    credentialId: input.credentialId,
    integrationId: input.integrationId,
    owner: normalizeBitbucketOAuthCredentialOwner(input.owner),
    authorizedByUserId: input.authorizedByUserId,
    kind: input.kind,
  });
}
