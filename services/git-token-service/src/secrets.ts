import { createPrivateKey, createPublicKey } from 'node:crypto';
import type { GcpFederatedBinding } from '@kilocode/encryption';
import {
  createWorkerBrokerProof,
  createWorkerSecretReader,
  readLegacyBinding,
  type BundleBinding,
  type LegacySecretValue,
} from '@kilocode/secrets-client';
import { WORKER_SECRET_CONTRACTS } from '@kilocode/sts-contracts';

export type StsBrokerEnv = { STS_BROKER_CALLER_HMAC_KEY?: string; WORKER_ENV?: string };

export const stsBrokerProof = createWorkerBrokerProof<StsBrokerEnv>(
  env => (env.WORKER_ENV === 'development' ? 'git-token-service-dev' : 'git-token-service'),
  env => env.WORKER_ENV
);

/**
 * Every secret this Worker can read from STS, by its bundle name (canonical names, no
 * environment suffix). `NEXTAUTH_SECRET`, `GITHUB_APP_CLIENT_SECRET`, and `GITLAB_CLIENT_SECRET`
 * resolve from `/shared`; every other name resolves from `/workloads/git-token-service`.
 * services/sts/policy/git-token-service.yaml grants the production reads. `NEXTAUTH_SECRET` serves
 * the legacy shared-key arm only, and production pins admission to STS, so no production path
 * reads it; a rollback that re-admits the shared key must restore that grant first, because every
 * read goes over STS.
 *
 * Config-like identifiers stay on `env`: the GitHub client and app ids, `GITLAB_CLIENT_ID`, the
 * public `BITBUCKET_CLIENT_ID` and the active key ids and public keys name no credential.
 */
export const BINDINGS = WORKER_SECRET_CONTRACTS['git-token-service'].bindings;

export type GitTokenServiceSecretName = keyof typeof BINDINGS;

type DevRsaPrivateKeyName =
  | 'BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY'
  | 'USER_GITHUB_APP_TOKEN_ACTIVE_PRIVATE_KEY'
  | 'USER_GITHUB_APP_TOKEN_DECRYPT_PRIVATE_KEYS';

export type DevRsaPrivateKeyEnv = { KMS_GCP?: GcpFederatedBinding } & Partial<
  Record<DevRsaPrivateKeyName, LegacySecretValue>
>;

export function readDevRsaPrivateKey(
  env: DevRsaPrivateKeyEnv,
  name: DevRsaPrivateKeyName
): string | Promise<string> {
  if (env.KMS_GCP) throw new Error('Legacy RSA keys are not supported with Cloud KMS');
  return readLegacyBinding(env, name);
}

export type BitbucketRsaCredentialKeyPairEnv = DevRsaPrivateKeyEnv & {
  BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID?: string;
  BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY?: string;
};

export async function loadActiveBitbucketRsaCredentialKeyPair(
  env: BitbucketRsaCredentialKeyPairEnv
) {
  const keyId = env.BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID;
  const encodedPublicKey = env.BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY;
  let encodedPrivateKey: string;
  try {
    encodedPrivateKey = await readDevRsaPrivateKey(
      env,
      'BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY'
    );
  } catch {
    return { status: 'unavailable', reason: 'secret_resolution_failed' } as const;
  }
  if (!keyId || !encodedPublicKey || !encodedPrivateKey) {
    return { status: 'unavailable', reason: 'secret_missing' } as const;
  }

  try {
    const publicKeyPem = Buffer.from(encodedPublicKey, 'base64').toString('utf8');
    const privateKeyPem = Buffer.from(encodedPrivateKey, 'base64').toString('utf8');
    if (publicKeyPem.includes('PRIVATE KEY')) {
      return { status: 'unavailable', reason: 'public_key_contains_private_key' } as const;
    }
    const publicKey = createPublicKey(publicKeyPem);
    const privateKey = createPrivateKey(privateKeyPem);
    if (publicKey.asymmetricKeyType !== 'rsa' || privateKey.asymmetricKeyType !== 'rsa') {
      return { status: 'unavailable', reason: 'non_rsa_key_material' } as const;
    }
    const publicKeyDer = publicKey.export({ type: 'spki', format: 'der' });
    const derivedPublicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
    if (!publicKeyDer.equals(derivedPublicKey)) {
      return { status: 'unavailable', reason: 'key_pair_mismatch' } as const;
    }
    return { status: 'available', keyId, publicKeyPem, privateKeyPem, publicKeyDer } as const;
  } catch {
    return { status: 'unavailable', reason: 'key_material_invalid' } as const;
  }
}

export type GitTokenServiceSecretsEnv = StsBrokerEnv &
  Partial<Record<GitTokenServiceSecretName, LegacySecretValue>> & {
    GIT_TOKEN_DEV_SECRET_BINDINGS?: string;
    WORKER_ENV?: string;
    STS?: BundleBinding;
  };

/**
 * The raw dev profile reads its existing bindings. Production and the isolated dev renderer
 * read only STS. The request's `ctx` keeps bundle revalidation alive.
 */
export const readGitTokenServiceSecret = createWorkerSecretReader<
  GitTokenServiceSecretsEnv,
  GitTokenServiceSecretName
>({
  source: env =>
    env.WORKER_ENV === 'development' && env.GIT_TOKEN_DEV_SECRET_BINDINGS === 'true'
      ? 'secrets-store'
      : 'sts',
  unsupportedSourceMessage: 'Unsupported secret source',
  bindingName: name => BINDINGS[name],
  brokerProof: stsBrokerProof,
});
