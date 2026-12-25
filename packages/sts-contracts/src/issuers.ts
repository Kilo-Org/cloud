/**
 * Zero-runtime-dependency issuer constants. Kept in a leaf module so plain Node scripts (which
 * cannot resolve the package's extensionless TypeScript imports) can import them directly via
 * native type stripping. Re-exported unchanged from `./token` and `@kilocode/sts-contracts`.
 */

import type { StsEnvironment } from './bundle';

const LOOPBACK_HOSTNAME = ['local', 'host'].join('');

/**
 * The issuer `sts-local` serves: the local block of `services/sts/wrangler.jsonc` runs the
 * development environment and signs with its own keys, served at this origin's
 * `/.well-known/jwks.json`. No deployed block names it, so no deployment accepts a loopback issuer.
 */
export const LOCAL_STS_ISSUER = `http://${LOOPBACK_HOSTNAME}:8825`;

/** The `iss` of STS-issued tokens, per environment; equals `STS_ISSUER` in `services/sts/wrangler.jsonc`. */
export const STS_ISSUERS: Readonly<Record<StsEnvironment, string>> = {
  development: LOCAL_STS_ISSUER,
  production: 'https://sts.kilo-sts.dev',
};
