/**
 * STS issuer defaults shared by runtime verification and Node-native release scripts.
 * This module has zero imports and uses only erasable TypeScript syntax so `node` can import it
 * directly without a bundler or the package's extensionless relative imports.
 */

const LOCAL_STS_HOST = 'localhost';
/** Loopback host shared by local service defaults. */
export const LOCAL_SERVICE_HOST = LOCAL_STS_HOST;

function readLocalPortOffset(): number {
  const runtimeProcess = (globalThis as { process?: { env?: Record<string, string | undefined> } })
    .process;
  const raw = runtimeProcess?.env?.['KILO_PORT_OFFSET'];
  if (raw === undefined || raw === '') return 0;
  if (!/^\d+$/.test(raw)) {
    throw new Error('KILO_PORT_OFFSET must be an integer between 0 and 5000');
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 5000) {
    throw new Error('KILO_PORT_OFFSET must be an integer between 0 and 5000');
  }
  return value;
}

/**
 * The local development stack's port offset. Every local service default port is shifted by this
 * value so isolated local stacks in one worktree never collide. Unset (or empty) means 0.
 */
export const LOCAL_PORT_OFFSET = readLocalPortOffset();

/** A local development service origin, shifted by the stack's port offset. */
export function localServiceOrigin(port: number, offset: number = LOCAL_PORT_OFFSET): string {
  return `http://${LOCAL_SERVICE_HOST}:${port + offset}`;
}

export const LOCAL_STS_PORT = 8825 + LOCAL_PORT_OFFSET;

/**
 * The issuer `sts-local` serves: the local block of `services/sts/wrangler.jsonc` runs the
 * development environment and signs with its own keys, served at this origin's
 * `/.well-known/jwks.json`. No deployed block names it, so no deployment accepts a loopback issuer.
 */
export const LOCAL_STS_ISSUER = localServiceOrigin(LOCAL_STS_PORT, 0);

/** The `iss` of STS-issued tokens, per environment; equals `STS_ISSUER` in `services/sts/wrangler.jsonc`. */
export const STS_ISSUERS: Readonly<Record<'development' | 'production', string>> = {
  development: LOCAL_STS_ISSUER,
  production: 'https://sts.kilo-sts.dev',
};
