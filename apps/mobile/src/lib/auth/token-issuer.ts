/**
 * The app issues its own sessions through the unified token service.
 *
 * The widened `boolean` type is deliberate: consumers keep both arms of their
 * branches because a session signed in before the move still restores its
 * legacy credential as the dual-accept fallback until the user reconnects.
 * There is no build-time issuer opt-in.
 */
// eslint-disable-next-line typescript-eslint/no-inferrable-types -- the widened type is the contract, see above
export const MOBILE_USES_UTS: boolean = true;
