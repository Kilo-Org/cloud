import 'server-only';

import { encryptKeyedEnvelope } from '@kilocode/encryption';
import { resolveWebKmsEncrypter, type WebKmsEncrypter } from '@/lib/gcp/kms-envelope';
import { requirePlatformCredentialEncryptionKey } from '../credential-encryption-key';
import {
  GITLAB_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
  GITLAB_PERSONAL_ACCESS_TOKEN_ENVELOPE_SCHEME,
  GITLAB_PROJECT_ACCESS_TOKEN_ENVELOPE_SCHEME,
  buildGitLabOAuthCredentialAad,
  buildGitLabPersonalAccessTokenAad,
  buildGitLabProjectAccessTokenAad,
  type GitLabOAuthCredentialAadInput,
  type GitLabPersonalAccessTokenAadInput,
  type GitLabProjectAccessTokenAadInput,
} from '@kilocode/worker-utils/gitlab-credential';

export class GitLabCredentialEncryptionError extends Error {
  constructor() {
    super('GitLab credential encryption is not configured');
    this.name = 'GitLabCredentialEncryptionError';
  }
}

/**
 * One writer per credential write: `scm-oauth` in Vercel production (or with an
 * injected encrypter), never reading the RSA key there; otherwise the legacy RSA
 * active key. A KMS failure rejects and never falls back to RSA.
 */
function gitLabCredentialSealer(
  scheme: string,
  kmsEncrypter: WebKmsEncrypter | undefined
): (value: string, aad: string) => Promise<string> {
  const kms = resolveWebKmsEncrypter('scm-oauth', kmsEncrypter);
  if (kms) return (value, aad) => kms.encrypt(value, aad);
  const encryptionKey = requirePlatformCredentialEncryptionKey(
    () => new GitLabCredentialEncryptionError()
  );
  return async (value, aad) => encryptKeyedEnvelope(value, scheme, encryptionKey, aad);
}

export type EncryptGitLabOAuthCredentialsInput = Omit<GitLabOAuthCredentialAadInput, 'kind'> & {
  accessToken: string;
  refreshToken: string;
  oauthClientSecret: string | null;
};

export type EncryptedGitLabOAuthCredentials = {
  accessTokenEncrypted: string;
  refreshTokenEncrypted: string;
  oauthClientSecretEncrypted: string | null;
};

export async function encryptGitLabOAuthCredentials(
  input: EncryptGitLabOAuthCredentialsInput,
  kmsEncrypter?: WebKmsEncrypter
): Promise<EncryptedGitLabOAuthCredentials> {
  const seal = gitLabCredentialSealer(GITLAB_OAUTH_CREDENTIAL_ENVELOPE_SCHEME, kmsEncrypter);
  const encrypt = (value: string, kind: GitLabOAuthCredentialAadInput['kind']) =>
    seal(value, buildGitLabOAuthCredentialAad({ ...input, kind }));

  const [accessTokenEncrypted, refreshTokenEncrypted, oauthClientSecretEncrypted] =
    await Promise.all([
      encrypt(input.accessToken, 'access'),
      encrypt(input.refreshToken, 'refresh'),
      input.oauthClientSecret === null
        ? null
        : encrypt(input.oauthClientSecret, 'oauth-client-secret'),
    ]);
  return { accessTokenEncrypted, refreshTokenEncrypted, oauthClientSecretEncrypted };
}

export type EncryptGitLabPersonalAccessTokenInput = GitLabPersonalAccessTokenAadInput & {
  token: string;
};

export async function encryptGitLabPersonalAccessToken(
  input: EncryptGitLabPersonalAccessTokenInput,
  kmsEncrypter?: WebKmsEncrypter
): Promise<string> {
  return gitLabCredentialSealer(GITLAB_PERSONAL_ACCESS_TOKEN_ENVELOPE_SCHEME, kmsEncrypter)(
    input.token,
    buildGitLabPersonalAccessTokenAad(input)
  );
}

export type EncryptGitLabProjectAccessTokenInput = GitLabProjectAccessTokenAadInput & {
  token: string;
};

export async function encryptGitLabProjectAccessToken(
  input: EncryptGitLabProjectAccessTokenInput,
  kmsEncrypter?: WebKmsEncrypter
): Promise<string> {
  return gitLabCredentialSealer(GITLAB_PROJECT_ACCESS_TOKEN_ENVELOPE_SCHEME, kmsEncrypter)(
    input.token,
    buildGitLabProjectAccessTokenAad(input)
  );
}
