import {
  brokerProofFromEnv,
  type BrokerProofEnv,
  type MintBinding,
} from '@kilocode/service-token-client';
import {
  STS_ISSUERS,
  STS_PROTECTED_RESOURCE_METADATA_PATH,
  StsEnvironmentSchema,
  USAGE_INGEST_PRODUCTION_ORIGIN,
  type StsEnvironment,
} from '@kilocode/sts-contracts';

/** STS settings shared by the publish routes, the usage writer and the STS canary. */
export type StsEnv = BrokerProofEnv & {
  STS?: MintBinding;
  /** The STS issuer: the `iss` the publish verifier accepts and the base of its key-set URL. */
  STS_URL?: string;
  /** `production` or `development`: the one `env` claim accepted; must match `STS_URL`. */
  STS_ENVIRONMENT?: string;
};

/**
 * This Worker's own origin per STS environment, named in the publish routes' 401 and 403
 * challenges: production's `workers.dev` address, the one its publishers call (`wrangler.jsonc`
 * also serves `usage-ingest.kiloapps.io`), and the local run's loopback origin. Fixed here, never
 * taken from the request, so a client cannot choose the challenge or a verifier instance.
 */
export const USAGE_INGEST_RESOURCE_ORIGINS: Readonly<Record<StsEnvironment, string>> = {
  production: USAGE_INGEST_PRODUCTION_ORIGIN,
  development: 'http://localhost:8787',
};

export const RESOURCE_METADATA_PATH = STS_PROTECTED_RESOURCE_METADATA_PATH;

export function usageIngestBrokerProof(
  env: Pick<StsEnv, 'STS_BROKER_CALLER_HMAC_KEY' | 'STS_ENVIRONMENT'>
) {
  return brokerProofFromEnv(
    env,
    'usage-ingest',
    env.STS_ENVIRONMENT === 'development' ? 'development' : 'production'
  );
}

export type StsVerifyConfig = {
  stsUrl: string;
  environment: StsEnvironment;
};

/**
 * The issuer and environment this Worker accepts: `STS_ENVIRONMENT` when `STS_ISSUERS` names
 * `STS_URL` under it, or, outside production, `STS_URL` on a loopback host (the local run and the
 * tests' stand-in). Shared by the publish metadata and the STS canary; `null`: not configured.
 */
export function stsVerifyConfig(
  env: Pick<StsEnv, 'STS_URL' | 'STS_ENVIRONMENT'>
): StsVerifyConfig | null {
  const environment = StsEnvironmentSchema.safeParse(env.STS_ENVIRONMENT);
  if (!env.STS_URL || !environment.success) return null;
  const resolved = environment.data;
  const base = { stsUrl: env.STS_URL, environment: resolved };
  if (STS_ISSUERS[resolved] === env.STS_URL) return base;
  // Production names its own issuer: a deployed block never accepts a loopback stand-in.
  if (resolved === 'production') return null;
  let hostname: string;
  try {
    hostname = new URL(env.STS_URL).hostname;
  } catch {
    return null;
  }
  return hostname === '127.0.0.1' || hostname === 'localhost' ? base : null;
}
