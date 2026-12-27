/**
 * STS issuer defaults shared by runtime verification and Node-native release scripts.
 * This module has zero imports and uses only erasable TypeScript syntax so `node` can import it
 * directly without a bundler or the package's extensionless relative imports.
 */

const LOCAL_STS_HOST = 'localhost';
/** Loopback host shared by local service defaults. */
export const LOCAL_SERVICE_HOST = LOCAL_STS_HOST;

/**
 * The issuer `sts-local` serves: the local block of `services/sts/wrangler.jsonc` runs the
 * development environment and signs with its own keys, served at this origin's
 * `/.well-known/jwks.json`. No deployed block names it, so no deployment accepts a loopback issuer.
 */
export const LOCAL_STS_ISSUER = `http://${LOCAL_SERVICE_HOST}:8825`;

/** The `iss` of STS-issued tokens, per environment; equals `STS_ISSUER` in `services/sts/wrangler.jsonc`. */
export const STS_ISSUERS: Readonly<Record<'development' | 'production', string>> = {
  development: LOCAL_STS_ISSUER,
  production: 'https://sts.kilo-sts.dev',
};
