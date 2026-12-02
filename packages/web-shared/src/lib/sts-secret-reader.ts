import 'server-only';
import {
  installServerSecretRead,
  type ServerSecretRead,
} from '@kilocode/web-shared/lib/server-secret';
import {
  markStsTransportLoadFailure,
  reportStsSecretReadFailure,
  stsSecretReadFailureReason,
} from '@kilocode/web-shared/lib/sts-secret-read-failure';
import type { StsSecretReader } from '@kilocode/web-shared/lib/sts-secret-transport';

/**
 * `SECRETS_SOURCE` selects the source of the app's enrolled Vercel runtime secrets:
 * `env` (the default) keeps the environment value; `sts` reads the workload bundle
 * and never falls back on a bundle error. Other credentials are not enrolled.
 *
 * This module stays light: it imports no STS, OIDC or Runtime Cache code. The transport
 * (`sts-secret-transport.ts`) is loaded on the first read under `sts` only.
 */
export type InternalApiSecretSource = 'env' | 'sts';

export function internalApiSecretSource(value: string | undefined): InternalApiSecretSource {
  const source = value ?? 'env';
  if (source === 'env' || source === 'sts') return source;
  throw new Error('SECRETS_SOURCE must be either "env" or "sts"');
}

/**
 * Whether this process reads the internal API secret from STS: only an app process whose read
 * `instrumentation.ts` installed. A script or test that installed nothing keeps its environment.
 */
export function internalApiSecretFromSts(): boolean {
  return (
    globalThis.__kilocodeServerSecretRead !== undefined &&
    internalApiSecretSource(process.env.SECRETS_SOURCE) === 'sts'
  );
}

/**
 * Longest wait for the transport module to load on the first STS read. This guards the module
 * load only; the secrets client's own first-load wait (design 4.4) applies to the bundle request.
 */
export const STS_TRANSPORT_LOAD_TIMEOUT_MS = 10_000;

/**
 * An STS reader whose transport loads on the first read. Concurrent first reads share one load; a
 * load that fails or takes longer than `timeoutMs` fails those reads and is forgotten, so the next
 * read starts a new one. Nothing falls back to the environment.
 */
export function lazyStsSecretReader(
  load: () => Promise<StsSecretReader>,
  timeoutMs: number
): StsSecretReader {
  let loading: Promise<StsSecretReader> | null = null;
  return async name => {
    loading ??= withinTimeout(load(), timeoutMs).catch((error: unknown) => {
      loading = null;
      markStsTransportLoadFailure(error);
      throw error;
    });
    const read = await loading;
    return read(name);
  };
}

async function withinTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => late.reject(new Error('The STS secret transport did not load in time')),
    timeoutMs
  );
  try {
    return await Promise.race([promise, late.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The complete read: the selected source on every call, failures included. Only a read that is
 * not on `env` can report: a failed selector or STS read emits the bounded failure signal
 * (`sts-secret-read-failure.ts`) and rethrows the same error, so each caller keeps its answer.
 */
export function createSelectedSecretRead(options: {
  source: () => string | undefined;
  names: ReadonlySet<string>;
  readSts: StsSecretReader;
}): ServerSecretRead {
  const read: ServerSecretRead = async (name, envValue) => {
    if (!options.names.has(name)) return envValue;
    let source: InternalApiSecretSource;
    try {
      source = internalApiSecretSource(options.source());
    } catch (error) {
      reportStsSecretReadFailure('config');
      throw error;
    }
    if (source === 'env') return envValue;
    try {
      return await options.readSts(name);
    } catch (error) {
      reportStsSecretReadFailure(stsSecretReadFailureReason(error));
      throw error;
    }
  };
  read.fromSts = name => options.names.has(name) && options.source() === 'sts';
  return read;
}

/**
 * Installs the read for the app's runtime names; called once from the Node instrumentation,
 * which Next.js awaits before route handlers. Installing loads nothing; production names are
 * enrolled on the exact production target only, and custom-staging names on the staging custom
 * environment (`VERCEL_ENV=preview`, `VERCEL_TARGET_ENV=staging`) only.
 */
export function installSelectedSecretRead(
  productionNames: readonly string[] = [],
  {
    requireCompleteBundle = false,
    customStagingNames = [],
  }: { requireCompleteBundle?: boolean; customStagingNames?: readonly string[] } = {}
): void {
  // The build can collect route modules, but it has no function request identity.
  if (process.env.NEXT_PHASE === 'phase-production-build') return;
  const names = new Set(['INTERNAL_API_SECRET']);
  if (process.env.VERCEL_ENV === 'production' && process.env.VERCEL_TARGET_ENV === 'production') {
    for (const name of productionNames) names.add(name);
  } else if (process.env.VERCEL_ENV === 'preview' && process.env.VERCEL_TARGET_ENV === 'staging') {
    // The staging custom environment reads staging STS; no other preview or development target does.
    for (const name of customStagingNames) names.add(name);
  }
  installServerSecretRead(
    createSelectedSecretRead({
      source: () => process.env.SECRETS_SOURCE,
      names,
      readSts: lazyStsSecretReader(async () => {
        // Loaded on the first STS read only, so a deployment on `env` never loads the transport.
        const { createVercelStsSecretReader } =
          await import('@kilocode/web-shared/lib/sts-secret-transport');
        return createVercelStsSecretReader(requireCompleteBundle ? names : undefined);
      }, STS_TRANSPORT_LOAD_TIMEOUT_MS),
    })
  );
}
