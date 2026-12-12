/**
 * The credential-format limits shared by the verifier and by modules that only classify a bearer.
 * This leaf imports nothing, so a caller can read a limit without loading the verifier.
 */

/**
 * The longest `Authorization` value the verifier parses. A longer one is refused before any
 * split, base64 decode or JSON parse; every Kilo credential is far shorter.
 */
export const MAX_AUTHORIZATION_LENGTH = 8_192;
