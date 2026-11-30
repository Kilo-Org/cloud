import 'server-only';

export type ServerSecretRead = (name: string, envValue: string) => Promise<string>;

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

/** Read in the request, not at module load: STS uses the function's request identity. */
export async function readServerSecret(name: string, envValue: string): Promise<string> {
  const read = globalThis.__kilocodeServerSecretRead;
  return read === undefined ? envValue : read(name, envValue);
}
