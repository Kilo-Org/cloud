import 'server-only';

import { encryptKeyedEnvelope } from '@kilocode/web-shared/lib/encryption';
import { buildGitHubUserTokenAad, GITHUB_USER_TOKEN_ENVELOPE_SCHEME } from '@kilocode/encryption';
import { resolveWebKmsEncrypter, type WebKmsEncrypter } from '@/lib/gcp/kms-envelope';
import {
  USER_GITHUB_APP_TOKEN_ACTIVE_KEY_ID,
  USER_GITHUB_APP_TOKEN_ACTIVE_PUBLIC_KEY,
} from '@kilocode/web-shared/lib/config.server';

// Single source of truth for the `standard` GitHub user-token envelope: scheme,
// active public key, and AAD. Every caller that stores a `user_github_app_tokens`
// credential (the production OAuth callback and the dev-only E2E seed) MUST use
// this helper so the envelope stays decryptable by git-token-service and the two
// paths cannot drift. Kept in a small dependency-light module so unit tests can
// import it without pulling the full authorization stack.

export function requireTokenEnvelopePublicKey(): { keyId: string; publicKeyPem: Buffer } {
  if (!USER_GITHUB_APP_TOKEN_ACTIVE_KEY_ID || !USER_GITHUB_APP_TOKEN_ACTIVE_PUBLIC_KEY) {
    throw new Error('GitHub user token envelope encryption is not configured');
  }
  return {
    keyId: USER_GITHUB_APP_TOKEN_ACTIVE_KEY_ID,
    publicKeyPem: Buffer.from(USER_GITHUB_APP_TOKEN_ACTIVE_PUBLIC_KEY, 'base64'),
  };
}

export function tokenEnvelopeAad(
  kiloUserId: string,
  githubUserId: string,
  tokenType: 'access' | 'refresh' | 'signing_key'
): string {
  return buildGitHubUserTokenAad(kiloUserId, 'standard', githubUserId, tokenType);
}

/**
 * Seals under `scm-oauth` in Vercel production (or with an injected encrypter) and
 * never loads the RSA public key there; a KMS failure rejects with no RSA fallback.
 */
export async function encryptUserGithubTokenEnvelope(
  token: string,
  args: {
    kiloUserId: string;
    githubUserId: string;
    tokenType: 'access' | 'refresh' | 'signing_key';
  },
  kmsEncrypter?: WebKmsEncrypter
): Promise<string> {
  const aad = tokenEnvelopeAad(args.kiloUserId, args.githubUserId, args.tokenType);
  const kms = resolveWebKmsEncrypter('scm-oauth', kmsEncrypter);
  if (kms) return kms.encrypt(token, aad);
  return encryptKeyedEnvelope(
    token,
    GITHUB_USER_TOKEN_ENVELOPE_SCHEME,
    requireTokenEnvelopePublicKey(),
    aad
  );
}
