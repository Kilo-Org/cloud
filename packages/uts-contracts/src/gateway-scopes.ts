/**
 * The AI gateway inference scope, defined once alongside `KILO_GATEWAY_AUDIENCE` in
 * `@kilocode/sts-contracts/service-names`. Kept in a leaf module so `token.ts`,
 * `work-grants.ts`, and `scopes.ts` share the one value without an import cycle.
 */
export { KILO_GATEWAY_INFERENCE_SCOPE } from '@kilocode/sts-contracts/service-names';
