import {
  MANAGER_AUTH_PATH,
  MANAGER_JWKS_PATH,
  MANAGER_PRODUCTION_BASE_URL,
  MANAGER_PRODUCTION_PROJECT_ID,
  buildManagerLoginClaims,
  type ManagerConfig,
  type ManagerLoginClaims,
} from '@kilocode/sts-contracts';
import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { z } from 'zod';
import type { UtsConfig } from '../env';

/** Path under the issuer origin that publishes the manager login key set (design 4.2, 5.2). */
export { MANAGER_AUTH_PATH, MANAGER_JWKS_PATH, type ManagerConfig, type ManagerLoginClaims };

/**
 * An identity-store login and the UTC time the rotation asked for the secret name it:
 * `uts_app_a_20261126_030512`. A new request of the same cycle gets a new name.
 */
export const RotationSecretNameSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,62}_[0-9]{8}_[0-9]{6}$/);

/** The only folder UTS writes to in the secrets manager (design 5.2). */
export const IDENTITY_STORE_FOLDER = '/admin/identity-store';

type ManagerIdentity = {
  /** The machine identity `uts-rotation-<environment>`, which logs in with Infisical JWT Auth. */
  identityId: string;
  /** The manager environment slug the identity's role is scoped to. */
  environmentSlug: string;
};

/**
 * One identity per environment (design 4.2). Development names a synthetic identity that exists
 * only in the stand-in manager of the local end-to-end run.
 */
export const MANAGER_IDENTITIES: Readonly<Record<UtsEnvironment, ManagerIdentity>> = {
  production: {
    identityId: '35559137-4dbb-466e-9673-1d9ecd3d3ec5',
    environmentSlug: 'production',
  },
  development: {
    identityId: '00000000-0000-4000-8000-000000000000',
    environmentSlug: 'development',
  },
};

/** The login claims of this environment's identity, derived from the issuer origin. */
export function managerLoginClaims(
  config: Pick<UtsConfig, 'environment'> & {
    endpoints: Pick<UtsConfig['endpoints'], 'issuer'>;
  }
): ManagerLoginClaims {
  const { identityId } = MANAGER_IDENTITIES[config.environment];
  return buildManagerLoginClaims({
    issuerOrigin: config.endpoints.issuer,
    subject: `uts:${config.environment}:rotation`,
    managerBaseUrl: MANAGER_PRODUCTION_BASE_URL,
    identityId,
  });
}

/**
 * The manager this environment logs in to. Production always uses Infisical Cloud;
 * development uses `MANAGER_BASE_URL`, a local stand-in, and has no manager without it.
 */
export function managerConfig(config: UtsConfig): ManagerConfig | null {
  const baseUrl =
    config.environment === 'development' ? config.managerBaseUrl : MANAGER_PRODUCTION_BASE_URL;
  if (baseUrl === null) return null;
  const identity = MANAGER_IDENTITIES[config.environment];
  return {
    baseUrl,
    projectId: MANAGER_PRODUCTION_PROJECT_ID,
    environmentSlug: identity.environmentSlug,
    identityId: identity.identityId,
    login: managerLoginClaims(config),
  };
}
