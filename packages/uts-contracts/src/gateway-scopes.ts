/**
 * The AI gateway inference scope. Kept in a leaf module with no imports so `token.ts`,
 * `work-grants.ts`, and `scopes.ts` share the one value without an import cycle.
 */
export const KILO_GATEWAY_INFERENCE_SCOPE = 'kilo-gateway:inference';
