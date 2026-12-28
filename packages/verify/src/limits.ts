/**
 * The credential-format limits shared by the verifier and by modules that only classify a bearer.
 * This leaf imports nothing, so a caller can read a limit without loading the verifier.
 */

/**
 * The longest `Authorization` value the verifier parses. A longer one is refused before any
 * split, base64 decode or JSON parse. An ML-DSA-87 signature alone takes 6,170 characters.
 */
export const MAX_AUTHORIZATION_LENGTH = 16_384;
