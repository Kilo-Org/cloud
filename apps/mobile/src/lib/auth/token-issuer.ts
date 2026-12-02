/**
 * The app issues its own sessions through the unified token service.
 *
 * Typed `boolean` rather than the literal `true` so consumers keep both arms
 * of their branches: a session signed in before the move still restores its
 * legacy credential as the dual-accept fallback until the user reconnects.
 * There is no build-time issuer opt-in.
 */
export const MOBILE_USES_UTS: boolean = true;
