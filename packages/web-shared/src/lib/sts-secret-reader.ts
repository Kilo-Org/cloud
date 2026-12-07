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
import type {
  StsSecretReader,
  StsSecretSnapshot,
} from '@kilocode/web-shared/lib/sts-secret-transport';

const EMPTY_NAMES: ReadonlySet<string> = new Set();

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
  const reader = async (): Promise<StsSecretReader> => {
    loading ??= withinTimeout(load(), timeoutMs).catch((error: unknown) => {
      loading = null;
      markStsTransportLoadFailure(error);
      throw error;
    });
    return await loading;
  };
  const read: StsSecretReader = async name => (await reader())(name);
  read.readMany = async names => {
    const loaded = await reader();
    const readMany = loaded.readMany;
    if (readMany !== undefined) return await readMany(names);
    // A transport without a snapshot read (a test stub) keeps serving single reads; a name the
    // reader reports missing stays marked, so an optional caller can still fall back.
    return await readSelected(loaded, names);
  };
  return read;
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
 *
 * An optional name is enrolled and read like the others, but a bundle that reports it `missing`
 * answers with the caller's environment value instead of failing: a policy grants such a name
 * before the manager publishes it, and the caller switches to the STS value on the first bundle
 * that holds it. Every other failure of an optional read stays fatal.
 */
export function createStsSecretRead(options: {
  names: ReadonlySet<string>;
  optionalNames?: ReadonlySet<string>;
  readSts: StsSecretReader;
}): ServerSecretRead {
  const optional = options.optionalNames ?? EMPTY_NAMES;
  const read: ServerSecretRead = async (name, envValue) => {
    if (!options.names.has(name)) return envValue;
    try {
      return await options.readSts(name);
    } catch (error) {
      const reason = stsSecretReadFailureReason(error);
      if (optional.has(name) && reason === 'missing') return envValue;
      reportStsSecretReadFailure(reason);
      throw error;
    }
  };
  read.fromSts = name => options.names.has(name);
  read.optional = name => optional.has(name);
  read.many = async (names, envValues) => {
    const selected = names.filter(name => options.names.has(name));
    if (selected.length === 0) return [...envValues];
    let snapshot: StsSecretSnapshot;
    try {
      snapshot = await readSelected(options.readSts, selected);
    } catch (error) {
      reportStsSecretReadFailure(stsSecretReadFailureReason(error));
      throw error;
    }
    const values: string[] = [];
    for (const [index, name] of names.entries()) {
      if (!options.names.has(name)) {
        values.push(envValues[index]);
        continue;
      }
      const value = snapshot.values[name];
      if (value !== undefined) {
        values.push(value);
        continue;
      }
      // Absent from this snapshot. Only a name the bundle marks `missing` may keep the caller's
      // environment value, and only when it is optional: a name STS did not grant is a
      // configuration failure, never a fallback.
      if (snapshot.missing.has(name)) {
        values.push(optional.has(name) ? envValues[index] : '');
        continue;
      }
      reportStsSecretReadFailure('not_granted');
      // Static import cannot work here: the light reader must not load the STS client into the
      // instrumentation graph, so the error class loads only on this failure.
      const { SecretUnavailableError } = await import('@kilocode/secrets-client');
      throw new SecretUnavailableError('not_granted', { secretName: name });
    }
    return values;
  };
  return read;
}

/** One bundle snapshot for `names`; a name the reader reports missing stays marked, not dropped. */
async function readSelected(
  readSts: StsSecretReader,
  names: readonly string[]
): Promise<StsSecretSnapshot> {
  const readMany = readSts.readMany;
  if (readMany !== undefined) return await readMany(names);
  // A reader without a snapshot read (a test stub) keeps the single reads and their reasons.
  const values: Record<string, string> = {};
  const missing = new Set<string>();
  await Promise.all(
    names.map(async name => {
      try {
        values[name] = await readSts(name);
      } catch (error) {
        const reason = stsSecretReadFailureReason(error);
        if (reason === 'missing') missing.add(name);
        else if (reason !== 'not_granted') throw error;
      }
    })
  );
  return { values, missing };
}

/**
 * Installs the read for the app's runtime names; called once from the Node instrumentation,
 * which Next.js awaits before route handlers. Installing loads nothing. Only the exact production
 * target enrolls names, and only the names the app passes: each app lists every secret it reads
 * from its bundle, so an app that does not list `INTERNAL_API_SECRET` keeps its environment
 * value. The custom staging environment and every other preview or development target keep their
 * environment values; no staging STS reader has been proven.
 *
 * `optionalNames` are enrolled too, but never required for the complete-bundle check: the manager
 * publishes them after their policy grant, and until then each read answers the environment value.
 */
export function installStsSecretRead(
  productionNames: readonly string[] = [],
  {
    requireCompleteBundle = false,
    optionalNames = [],
  }: { requireCompleteBundle?: boolean; optionalNames?: readonly string[] } = {}
): void {
  // The build can collect route modules, but it has no function request identity.
  if (process.env.NEXT_PHASE === 'phase-production-build') return;
  const names = new Set<string>();
  const optional = new Set<string>();
  if (process.env.VERCEL_ENV === 'production' && process.env.VERCEL_TARGET_ENV === 'production') {
    for (const name of productionNames) names.add(name);
    for (const name of optionalNames) {
      names.add(name);
      optional.add(name);
    }
  }
  installServerSecretRead(
    createStsSecretRead({
      names,
      optionalNames: optional,
      readSts: lazyStsSecretReader(async () => {
        // Loaded on the first STS read only: a deployment that enrolls no name in this server
        // never loads the transport.
        const { createVercelStsSecretReader } =
          await import('@kilocode/web-shared/lib/sts-secret-transport');
        return createVercelStsSecretReader(
          requireCompleteBundle
            ? new Set(productionNames.filter(name => !optional.has(name)))
            : undefined
        );
      }, STS_TRANSPORT_LOAD_TIMEOUT_MS),
    })
  );
}
