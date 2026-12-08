import 'server-only';
import {
  createHttpSecrets,
  SecretUnavailableError,
  type Secrets,
  type SecretsValues,
} from '@kilocode/secrets-client';
import { LOCAL_STS_ISSUER, STS_ISSUERS, type StsEnvironment } from '@kilocode/sts-contracts';
import { STS_URL } from '@kilocode/web-shared/lib/config.server';
import { StsSecretReadConfigError } from '@kilocode/web-shared/lib/sts-secret-read-failure';
import type { VercelRuntime } from '@kilocode/web-shared/lib/service-sender-auth';
import { waitUntil } from '@vercel/functions';
import { deploymentStsIdentity } from './sts-deployment-identity';

/**
 * The STS transport of the internal API secret read of `apps/web` and `apps/ai-gateway`.
 * `sts-secret-reader.ts` imports this module only on the first read, so a server that never
 * reads an enrolled name never loads the secrets client, the Vercel OIDC exchange or the
 * Runtime Cache.
 */

/**
 * One bundle version's answer for several names: the values it holds and the requested names it
 * marks `missing` (granted, with no value yet). A requested name in neither is not granted, which
 * a caller must refuse: only an explicitly missing optional name may fall back.
 */
export type StsSecretSnapshot = {
  values: Readonly<Partial<Record<string, string>>>;
  missing: ReadonlySet<string>;
};

/** Reads one secret from the deployment's STS bundle and returns it as stored. */
export type StsSecretReader = {
  (name: string): Promise<string>;
  /**
   * Reads several names from one bundle snapshot and returns the values the bundle holds plus the
   * names it marks missing, so a caller can tell an unpublished value from an ungranted name. A
   * bundle failure still rejects.
   */
  readMany?: (names: readonly string[]) => Promise<StsSecretSnapshot>;
};

/**
 * One bundle client per process and issuer, so every reader shares one bundle, one revalidation
 * and one Runtime Cache namespace. `requiredNames` is checked by each reader over that bundle,
 * never by the shared client: two readers of one issuer need different names in full.
 */
const bundleClients = new Map<string, Secrets>();

function bundleClientFor(issuer: string): Secrets {
  const held = bundleClients.get(issuer);
  if (held !== undefined) return held;
  const client = createHttpSecrets({
    stsUrl: issuer,
    getIdentityToken: deploymentStsIdentity(issuer),
  });
  bundleClients.set(issuer, client);
  return client;
}

/** Test-only: forget the memoized clients so a test starts from an empty bundle cache. */
export function resetStsSecretClientsForTest(): void {
  bundleClients.clear();
}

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
 * Rethrows a bundle failure without its `cause`: a malformed STS response can attach the response
 * text there, and callers log the error (`cloud-agent-pending-uploads.ts`). The reason keeps the
 * retryability a caller decides on, the code and retry delay keep the producer's classification,
 * and `secretName` only names the failing read in the message.
 */
function rethrowWithoutCause(error: unknown, secretName?: string): never {
  if (error instanceof SecretUnavailableError && error.cause !== undefined) {
    throw new SecretUnavailableError(error.reason, {
      ...(secretName === undefined ? {} : { secretName }),
      code: error.code,
      retryAfterSeconds: error.retryAfterSeconds,
    });
  }
  throw error;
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
  requiredNames?: ReadonlySet<string>;
}): StsSecretReader {
  let secrets: Secrets | null = null;
  /** The bundle etag whose required names this reader already verified. */
  let checkedEtag: string | null = null;
  const client = (): Secrets => {
    if (secrets === null) {
      const issuer = stsIssuerOfDeployment(options.runtime, options.stsUrl);
      if (issuer === null) {
        throw new StsSecretReadConfigError(
          'STS_URL is not the STS issuer of this deployment environment'
        );
      }
      secrets = options.createSecrets(issuer);
    }
    return secrets;
  };
  const ctx = { waitUntil: options.waitUntil };
  /**
   * Verifies the required names of one bundle version, then records that version as checked. A
   * read that delivers another version checks again.
   */
  const verifyRequired = async (read: SecretsValues): Promise<void> => {
    const { requiredNames } = options;
    if (requiredNames === undefined || read.etag === checkedEtag) return;
    for (const requiredName of requiredNames) {
      if (Object.hasOwn(read.values, requiredName)) {
        // A whitespace-only value is as unusable as an empty one: every enrolled name is an
        // opaque key, so the delivered bytes are never trimmed, only checked.
        if ((read.values[requiredName] ?? '').trim().length === 0) {
          throw new SecretUnavailableError('missing', { secretName: requiredName });
        }
      } else {
        // This bundle version names the reason: `missing` is a granted name the manager holds no
        // value for, and an unlisted absent name is not granted to this workload.
        throw new SecretUnavailableError(
          read.missing.has(requiredName) ? 'missing' : 'not_granted',
          { secretName: requiredName }
        );
      }
    }
    checkedEtag = read.etag;
  };

  const read: StsSecretReader = async name => {
    const secrets = client();
    try {
      const { requiredNames } = options;
      if (requiredNames === undefined) return await secrets.get(name, ctx);
      // One `getMany` names the required names and the requested one, so every value this read
      // validates and returns comes from the same bundle version. A separate snapshot could name
      // one bundle and a later call serve another, unchecked one.
      const read = await secrets.getMany(
        requiredNames.has(name) ? requiredNames : [...requiredNames, name],
        ctx
      );
      await verifyRequired(read);
      const value = read.values[name];
      if (Object.hasOwn(read.values, name) && value !== undefined) return value;
      // The checked bundle omits this name. Only the bundle's own `missing` mark lets the caller
      // fall back, and a rotation that completes it would serve another bundle version.
      throw new SecretUnavailableError(read.missing.has(name) ? 'missing' : 'not_granted', {
        secretName: name,
      });
    } catch (error) {
      rethrowWithoutCause(error, name);
    }
  };

  read.readMany = async names => {
    try {
      const secrets = client();
      // One `getMany` serves the snapshot read and the required-name check, so every returned
      // value and every `missing` mark comes from the bundle version whose completeness was
      // verified.
      const read = await secrets.getMany(
        [...new Set([...(options.requiredNames ?? []), ...names])],
        ctx
      );
      await verifyRequired(read);
      const values: Record<string, string> = {};
      const missing = new Set<string>();
      for (const name of names) {
        const value = read.values[name];
        if (Object.hasOwn(read.values, name) && value !== undefined) values[name] = value;
        else if (read.missing.has(name)) missing.add(name);
      }
      return { values, missing };
    } catch (error) {
      rethrowWithoutCause(error);
    }
  };

  return read;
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
    createSecrets: bundleClientFor,
    requiredNames,
    waitUntil,
  });
}
