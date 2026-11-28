import 'server-only';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import {
  installServerSecretRead,
  serverSecretReadInstalled,
  type ServerSecretRead,
} from '@kilocode/web-shared/lib/server-secret';
import {
  projectReadsSecret,
  type ServerSecretName,
  type ServerSecretProject,
} from '@kilocode/web-shared/lib/server-secret-names';
import {
  markStsTransportLoadFailure,
  reportStsSecretReadFailure,
  StsSecretReadConfigError,
  StsSecretReadError,
  stsSecretReadFailureReason,
  type StsSecretReadFailureReason,
} from '@kilocode/web-shared/lib/sts-secret-read-failure';
import type { StsSecretReader } from '@kilocode/web-shared/lib/sts-secret-transport';

/**
 * `SECRETS_SOURCE` selects where a Vercel deployment of the web app or the AI gateway reads every
 * secret of `server-secret-names.ts` (design 4.4): `env`, the default, reads its environment
 * value; `sts` reads the STS bundle of the workload its Vercel identity maps to (`web` or
 * `ai-gateway`) and never falls back to the environment. Any other value refuses every read.
 * D67: the four Vercel database URLs (`POSTGRES_URL`, `POSTGRES_REPLICA_US_URL`,
 * `POSTGRES_REPLICA_EU_URL`, `POSTGRES_REPLICA_EU_URL_2`) are runtime names like any other and are
 * read from that same bundle on first pool use. E7 pooler logins stay outside STS: Workers and
 * Hyperdrive keep their separate `/db-switch/<workload>` path (M8, unchanged).
 *
 * This module stays light: it imports no STS, OIDC or Runtime Cache code. The transport
 * (`sts-secret-transport.ts`) is loaded on the first read under `sts` only.
 */
export type SecretsSource = 'env' | 'sts';

const INVALID_SECRETS_SOURCE = 'SECRETS_SOURCE must be either "env" or "sts"';

function parseSecretsSource(value: string | undefined): SecretsSource | undefined {
  const source = value ?? 'env';
  return source === 'env' || source === 'sts' ? source : undefined;
}

export function secretsSource(value: string | undefined): SecretsSource {
  const source = parseSecretsSource(value);
  if (source === undefined) throw new StsSecretReadConfigError(INVALID_SECRETS_SOURCE);
  return source;
}

/**
 * Whether this process reads its secrets from STS: only an app process whose read
 * `instrumentation.ts` installed. A script or test that installed nothing keeps its environment.
 * A module that builds a client at load (the database pools) asks this to choose between its
 * environment value and a client that reads STS on first use.
 */
export function serverSecretsFromSts(): boolean {
  return serverSecretReadInstalled() && secretsSource(process.env.SECRETS_SOURCE) === 'sts';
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

function failSelectedStsRead(reason: StsSecretReadFailureReason): never {
  reportStsSecretReadFailure(reason);
  throw new StsSecretReadError(reason);
}

/**
 * The complete read: the selected source on every call, failures included. On `sts` a name outside
 * the project's own list is refused before any STS request, and an STS `missing` answers `''` only
 * to an optional read. Only a read that is not on `env` can report: a failed selector or STS read
 * emits the bounded failure signal and rejects without carrying transport diagnostics to callers.
 */
export function createSelectedSecretRead(options: {
  project: ServerSecretProject;
  source: () => string | undefined;
  env: (name: ServerSecretName) => string;
  readSts: StsSecretReader;
}): ServerSecretRead {
  return async (name, optional) => {
    let source: SecretsSource | undefined;
    try {
      source = parseSecretsSource(options.source());
    } catch {
      failSelectedStsRead('config');
    }
    if (source === undefined) {
      reportStsSecretReadFailure('config');
      throw new StsSecretReadConfigError(INVALID_SECRETS_SOURCE);
    }
    if (source === 'env') return options.env(name);
    if (!projectReadsSecret(options.project, name)) failSelectedStsRead('config');
    try {
      const value = await options.readSts(name);
      // Required webhook verifiers must not construct an HMAC with a blank bundle value.
      if (
        optional ||
        (name !== 'SLACK_SIGNING_SECRET' && name !== 'LINEAR_WEBHOOK_SECRET') ||
        value.trim() !== ''
      ) {
        return value;
      }
    } catch (error) {
      const reason = stsSecretReadFailureReason(error);
      if (optional && reason === 'missing') return '';
      failSelectedStsRead(reason);
    }
    failSelectedStsRead('config');
  };
}

/**
 * Installs the selected read for `readServerSecret`; called once from the `instrumentation.ts` of
 * `apps/web` (`web`) and `apps/ai-gateway` (`ai-gateway`), which Next.js awaits before any route
 * handler. Installing builds and loads nothing; every name shares one lazily loaded transport and
 * its bundle cache, so a warm read is one in-memory lookup.
 */
export function installSelectedSecretRead(project: ServerSecretProject): void {
  installServerSecretRead(
    createSelectedSecretRead({
      project,
      source: () => process.env.SECRETS_SOURCE,
      env: getEnvVariable,
      readSts: lazyStsSecretReader(async () => {
        // Loaded on the first STS read only, so a deployment on `env` never loads the transport.
        const { createVercelStsSecretReader } =
          await import('@kilocode/web-shared/lib/sts-secret-transport');
        return createVercelStsSecretReader();
      }, STS_TRANSPORT_LOAD_TIMEOUT_MS),
    })
  );
}
