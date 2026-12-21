import {
  SecretUnavailableError,
  type BundleBinding,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';
import { brokerProofFromEnv, type BrokerProofEnv } from '@kilocode/sts-contracts';
import type { UtsConfig } from '../env';
import { localSecretBundle, stsSecrets } from '../secrets';
import type { LoginName } from './config';

const SWITCH_TOKEN = 'UTS_HYPERDRIVE_SWITCH_TOKEN';

export const LOGIN_SEED_NAMES = {
  uts_app_a: 'UTS_DB_LOGIN_SEED_APP_A',
  uts_app_b: 'UTS_DB_LOGIN_SEED_APP_B',
  uts_pat_a: 'UTS_DB_LOGIN_SEED_PAT_A',
  uts_pat_b: 'UTS_DB_LOGIN_SEED_PAT_B',
  uts_reader_a: 'UTS_DB_LOGIN_SEED_READER_A',
  uts_reader_b: 'UTS_DB_LOGIN_SEED_READER_B',
} satisfies Record<LoginName, string>;

type RotationSecretsEnv = { STS_ROTATION?: BundleBinding; UTS_LOCAL_ROTATION_SECRETS?: string };

const localBinding = localSecretBundle('UTS_LOCAL_ROTATION_SECRETS', 'uts-login-rotation', [
  SWITCH_TOKEN,
  ...Object.values(LOGIN_SEED_NAMES),
]);

export function rotationSecretBinding(
  env: RotationSecretsEnv,
  environment: UtsConfig['environment']
): BundleBinding | undefined {
  if (env.STS_ROTATION !== undefined || environment !== 'development') return env.STS_ROTATION;
  return env.UTS_LOCAL_ROTATION_SECRETS === undefined
    ? undefined
    : localBinding(env.UTS_LOCAL_ROTATION_SECRETS);
}

export type SeedRead =
  | { status: 'present'; value: string }
  | { status: 'missing' }
  | { status: 'unreachable' | 'refused'; detail: string };

export function rotationCredentials(
  binding: BundleBinding,
  ctx: SecretsExecutionContext,
  env: BrokerProofEnv,
  environment: UtsConfig['environment']
) {
  const secrets = stsSecrets(binding, {
    brokerProof: brokerProofFromEnv(env, 'uts-login-rotation', environment),
  });
  return {
    switchToken: () => secrets.get(SWITCH_TOKEN, ctx),
    readLoginSeed: async (login: LoginName): Promise<SeedRead> => {
      try {
        const value = await secrets.get(LOGIN_SEED_NAMES[login], ctx);
        return value === '' ? { status: 'missing' } : { status: 'present', value };
      } catch (error) {
        if (!(error instanceof SecretUnavailableError)) throw error;
        if (error.reason === 'missing') return { status: 'missing' };
        return { status: error.retryable ? 'unreachable' : 'refused', detail: error.message };
      }
    },
  };
}
