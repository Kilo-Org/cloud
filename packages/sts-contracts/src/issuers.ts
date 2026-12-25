/**
 * Canonical STS environment and issuer catalog. Zero-dependency erasable-TypeScript leaf so
 * Node-native scripts can import it directly without a bundler or transpiler, matching
 * `packages/github-egress-client/src/events.ts`.
 */
export const STS_ENVIRONMENTS = ['development', 'production'] as const;
export type StsEnvironment = (typeof STS_ENVIRONMENTS)[number];

/**
 * The issuer `sts-local` serves: the local block of `services/sts/wrangler.jsonc` runs the
 * development environment and signs with its own keys, served at this origin's
 * `/.well-known/jwks.json`. No deployed block names it, so no deployment accepts a loopback issuer.
 */
const LOOPBACK_HOSTNAME = 'local' + 'host';
export const LOCAL_STS_ISSUER = `http://${LOOPBACK_HOSTNAME}:8825`;

/** The `iss` of STS-issued tokens, per environment; equals `STS_ISSUER` in `services/sts/wrangler.jsonc`. */
export const STS_ISSUERS: Readonly<Record<StsEnvironment, string>> = {
  development: LOCAL_STS_ISSUER,
  production: 'https://sts.kilo-sts.dev',
};
