import 'server-only';

import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { reportStsSecretReadFailure } from '@kilocode/web-shared/lib/sts-secret-read-failure';

export type ServerSecretRead = {
  (name: string, envValue: string): Promise<string>;
  fromSts?(name: string): boolean;
};

declare global {
  // Instrumentation and route modules can live in different Next.js bundle layers.
  var __kilocodeServerSecretRead: ServerSecretRead | undefined;
}

export function installServerSecretRead(read: ServerSecretRead): void {
  globalThis.__kilocodeServerSecretRead = read;
}

export function serverSecretReadInstalled(): boolean {
  return globalThis.__kilocodeServerSecretRead !== undefined;
}

/** Checks selection without attempting a read or testing STS availability. */
export function serverSecretFromSts(name: string): boolean {
  return globalThis.__kilocodeServerSecretRead?.fromSts?.(name) === true;
}

/** Read in the request, not at module load: STS uses the function's request identity. */
export async function readServerSecret(
  name: string,
  envValue?: string | (() => string)
): Promise<string> {
  const read = globalThis.__kilocodeServerSecretRead;
  const selected = read?.fromSts?.(name) === true;
  const fallback = selected
    ? ''
    : typeof envValue === 'function'
      ? envValue()
      : (envValue ?? getEnvVariable(name));
  if (read === undefined) return fallback;
  const pending = read(name, fallback);
  if (!selected) return pending;
  const value = await pending;
  if (!/\S/.test(value)) {
    reportStsSecretReadFailure('missing');
    // Leave the STS client out of the environment-only import graph.
    const { SecretUnavailableError } = await import('@kilocode/secrets-client');
    throw new SecretUnavailableError('missing', { secretName: name });
  }
  return value;
}
