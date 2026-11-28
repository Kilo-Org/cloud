import 'server-only';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import type { ServerSecretName } from '@kilocode/web-shared/lib/server-secret-names';

/**
 * Reads one secret for one request. `optional` marks a caller that already treats an unset value
 * as "not configured": under `sts` such a read returns `''` when STS reports the name `missing`.
 * A required read rejects instead. Every other failure rejects either way.
 */
export type ServerSecretRead = (name: ServerSecretName, optional: boolean) => Promise<string>;

declare global {
  // Next.js evaluates a module once per bundle layer, so a read an app installs from
  // `instrumentation.ts` reaches its route handlers only through a process-wide slot.
  var __kilocodeServerSecretRead: ServerSecretRead | undefined;
}

/**
 * Called only by `sts-secret-reader.ts`, which owns the source selection, from the
 * `instrumentation.ts` of `apps/web` and `apps/ai-gateway`. Scripts and tests install nothing.
 */
export function installServerSecretRead(read: ServerSecretRead): void {
  globalThis.__kilocodeServerSecretRead = read;
}

/** Whether this process installed the selected read (`apps/web` or `apps/ai-gateway`). */
export function serverSecretReadInstalled(): boolean {
  return globalThis.__kilocodeServerSecretRead !== undefined;
}

/**
 * A secret the caller needs: the installed read when the app installed one (its failures reject,
 * an STS `missing` included), otherwise this process's environment value. An unset environment
 * value is `''`, as before, so each caller keeps its own empty-value handling on `env`.
 *
 * A Vercel function presents its identity to STS only from inside a request, so call this per
 * request, never at module load.
 */
export function readServerSecret(name: ServerSecretName): Promise<string> {
  return read(name, false);
}

/**
 * A secret whose caller already treats an unset value as "not configured" and carries on without
 * it. Same as `readServerSecret`, except that an STS `missing` returns `''`.
 */
export function readOptionalServerSecret(name: ServerSecretName): Promise<string> {
  return read(name, true);
}

async function read(name: ServerSecretName, optional: boolean): Promise<string> {
  const installed = globalThis.__kilocodeServerSecretRead;
  return installed === undefined ? getEnvVariable(name) : installed(name, optional);
}

/**
 * Builds a value from secrets once and reuses it while every argument stays the same; a changed
 * argument (a rotated secret) builds a new one. For SDK clients that used to be built at module load
 * from environment values: call the returned function per request with the secrets just read.
 */
export function memoizeLatest<Args extends readonly string[], T>(
  build: (...args: Args) => T
): (...args: Args) => T {
  let last: { args: Args; value: T } | null = null;
  return (...args) => {
    if (last !== null && last.args.every((arg, index) => arg === args[index])) return last.value;
    const value = build(...args);
    last = { args, value };
    return value;
  };
}
