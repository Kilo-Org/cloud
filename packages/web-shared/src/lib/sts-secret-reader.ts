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
 * The app's enrolled Vercel runtime secrets are read from the workload bundle on every read and
 * never fall back to the environment on a bundle error. Other credentials are not enrolled.
 *
 * This module stays light: it imports no STS, OIDC or Runtime Cache code. The transport
 * (`sts-secret-transport.ts`) is loaded on the first read.
 */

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
 * The complete read for this deployment's enrolled names: every read of an enrolled name comes
 * from the STS bundle, failures included, and emits the bounded failure signal
 * (`sts-secret-read-failure.ts`) before rethrowing the same error, so each caller keeps its
 * answer. A name the deployment does not enroll keeps its environment value.
 */
export function createStsSecretRead(options: {
  names: ReadonlySet<string>;
  readSts: StsSecretReader;
}): ServerSecretRead {
  const read: ServerSecretRead = async (name, envValue) => {
    if (!options.names.has(name)) return envValue;
    try {
      return await options.readSts(name);
    } catch (error) {
      reportStsSecretReadFailure(stsSecretReadFailureReason(error));
      throw error;
    }
  };
  read.fromSts = name => options.names.has(name);
  return read;
}

/**
 * Installs the read for the app's runtime names; called once from the Node instrumentation,
 * which Next.js awaits before route handlers. Installing loads nothing. Only the exact production
 * target enrolls names, and only the names the app passes: each app lists every secret it reads
 * from its bundle, so an app that does not list `INTERNAL_API_SECRET` keeps its environment
 * value. The custom staging environment and every other preview or development target keep their
 * environment values; no staging STS reader has been proven.
 */
export function installStsSecretRead(
  productionNames: readonly string[] = [],
  { requireCompleteBundle = false }: { requireCompleteBundle?: boolean } = {}
): void {
  // The build can collect route modules, but it has no function request identity.
  if (process.env.NEXT_PHASE === 'phase-production-build') return;
  const names = new Set<string>();
  if (process.env.VERCEL_ENV === 'production' && process.env.VERCEL_TARGET_ENV === 'production') {
    for (const name of productionNames) names.add(name);
  }
  installServerSecretRead(
    createStsSecretRead({
      names,
      readSts: lazyStsSecretReader(async () => {
        // Loaded on the first STS read only: a deployment that enrolls no name in this server
        // never loads the transport.
        const { createVercelStsSecretReader } =
          await import('@kilocode/web-shared/lib/sts-secret-transport');
        return createVercelStsSecretReader(requireCompleteBundle ? names : undefined);
      }, STS_TRANSPORT_LOAD_TIMEOUT_MS),
    })
  );
}
