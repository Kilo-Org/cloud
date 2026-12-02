import 'server-only';
import { createHttpSecrets, SecretUnavailableError, type Secrets } from '@kilocode/secrets-client';
import { vercelIdentity } from '@kilocode/service-token-client/vercel';
import { LOCAL_STS_ISSUER, STS_ISSUERS, type StsEnvironment } from '@kilocode/sts-contracts';
import { STS_URL } from '@kilocode/web-shared/lib/config.server';
import { StsSecretReadConfigError } from '@kilocode/web-shared/lib/sts-secret-read-failure';
import { getCache, waitUntil } from '@vercel/functions';
import { localStsIdentity } from './sts-local-identity';

/**
 * The STS transport of the internal API secret read of `apps/web` and `apps/ai-gateway`.
 * `sts-secret-reader.ts` imports this module only on the first read under `SECRETS_SOURCE=sts`, so
 * a deployment on `env` never loads the secrets client, the Vercel OIDC exchange or the Runtime
 * Cache.
 */

/** Reads one secret from the deployment's STS bundle and returns it as stored. */
export type StsSecretReader = (name: string) => Promise<string>;

/** The deployment's runtime variables; `process.env` itself, read live on the first STS read. */
type VercelRuntime = Readonly<Record<string, string | undefined>> & {
  VERCEL_ENV?: string;
  VERCEL_TARGET_ENV?: string;
};

/**
 * The STS environment whose bundle this deployment may read, from the deployment's own runtime
 * variables (design 6.2, `services/sts/policy/web.yaml` and `ai-gateway.yaml`): Vercel production
 * reads production, and the `staging` custom environment, a preview and a process outside Vercel
 * all read staging. Any other pair has no STS environment.
 */
export function stsEnvironmentOfDeployment(runtime: VercelRuntime): StsEnvironment {
  const { VERCEL_ENV: environment, VERCEL_TARGET_ENV: target } = runtime;
  if (environment === 'production' && target === 'production') return 'production';
  if (environment === 'preview' && (target === 'staging' || target === 'preview')) return 'staging';
  if (environment === undefined && target === undefined) return 'staging';
  throw new StsSecretReadConfigError(
    'This deployment environment has no STS environment to read secrets from'
  );
}

/**
 * The STS issuer this deployment presents its identity to, named by its own `STS_URL`: `STS_ISSUERS`
 * of the deployment's environment, or, outside Vercel, the loopback issuer `sts-local` serves
 * (`LOCAL_STS_ISSUER`, which no deployed environment names). `null`: `STS_URL` is empty or names an
 * issuer this deployment may not use, so its reads and token checks refuse instead of reaching the
 * wrong STS.
 */
export function stsIssuerOfDeployment(runtime: VercelRuntime, stsUrl: string): string | null {
  const environment = stsEnvironmentOfDeployment(runtime);
  if (stsUrl === STS_ISSUERS[environment]) return stsUrl;
  const { VERCEL_ENV: vercel, VERCEL_TARGET_ENV: target } = runtime;
  const local = vercel === undefined && target === undefined;
  return local && stsUrl === LOCAL_STS_ISSUER ? LOCAL_STS_ISSUER : null;
}

/**
 * One bundle client per process, built on the first read. Before building it, the read checks that
 * `STS_URL` names an issuer this deployment may present its identity to (its environment's, or the
 * loopback one a local run serves), so a staging deployment configured with production STS (or the
 * reverse) refuses every read instead of presenting its identity there.
 */
export function createStsSecretReader(options: {
  runtime: VercelRuntime;
  stsUrl: string;
  createSecrets: (stsIssuer: string) => Secrets;
  waitUntil: (promise: Promise<unknown>) => void;
}): StsSecretReader {
  let secrets: Secrets | null = null;
  return async name => {
    if (secrets === null) {
      const issuer = stsIssuerOfDeployment(options.runtime, options.stsUrl);
      if (issuer === null) {
        throw new StsSecretReadConfigError(
          'STS_URL is not the STS issuer of this deployment environment'
        );
      }
      secrets = options.createSecrets(issuer);
    }
    try {
      return await secrets.get(name, { waitUntil: options.waitUntil });
    } catch (error) {
      if (error instanceof SecretUnavailableError && error.cause !== undefined) {
        throw new SecretUnavailableError(error.reason, { secretName: name });
      }
      throw error;
    }
  };
}

/**
 * The shipped reader: the bundle request presents the function's Vercel identity exchanged for the
 * STS audience, so STS selects the workload of the calling project (`web` or `ai-gateway`), and
 * shares the exchanged token through the project's Runtime Cache, as the STS canary route does.
 * `waitUntil` keeps a background revalidation alive past the response, and is a no-op outside a
 * Vercel request.
 */
export function createVercelStsSecretReader(requiredNames?: ReadonlySet<string>): StsSecretReader {
  return createStsSecretReader({
    runtime: process.env,
    stsUrl: STS_URL,
    createSecrets: stsIssuer =>
      createHttpSecrets({
        stsUrl: stsIssuer,
        requiredNames,
        getIdentityToken:
          localStsIdentity(stsIssuer) ??
          vercelIdentity({
            stsAudience: stsIssuer,
            // The keys are SHA-256 already; the default 32-bit key hash could let two share an entry.
            cache: getCache({ namespace: 'sts-exchange', keyHashFunction: key => key }),
          }),
      }),
    waitUntil,
  });
}
