/**
 * Canonical UTS verification wire constants and parsers shared by `@kilocode/uts-contracts` and
 * `@kilocode/verify`. Both packages depend on `@kilocode/sts-contracts`, so defining these here
 * keeps producer and receiver contracts from drifting apart.
 */

/** Design 5.7: UTS signs in 16 signer objects, each with its own keys. */
export const UTS_SIGNER_COUNT = 16;

/** The `kid` prefix of every token signing key. */
export const UTS_TOKEN_KID_PREFIX = 'uts-token-';
/** Shape of a UTS token `kid`: `uts-token-<signer, two digits>-<thumbprint>`. */
export const UTS_TOKEN_KID_PATTERN = /^uts-token-(\d{2})-[A-Za-z0-9_-]{43}$/;

/**
 * The signer a token `kid` names (`uts-token-<signer, two digits>-<thumbprint>`), or null when the
 * value is not a UTS token `kid` or names a signer outside the key set.
 */
export function signerOfTokenKid(kid: string): number | null {
  const match = UTS_TOKEN_KID_PATTERN.exec(kid);
  if (match === null) return null;
  const signer = Number(match[1]);
  return signer < UTS_SIGNER_COUNT ? signer : null;
}

/** The `kid` prefix of every revocation-feed key in the UTS key set. */
export const UTS_FEED_KID_PREFIX = 'uts-feed-';

/**
 * Response header with the seconds since the oldest keys in the key set were read from their
 * signer object. `Age` counts from the newest read, which says when the set last got fresh keys,
 * and drives the 5-minute lifetime; this header drives only the verifier's 24-hour last-good limit,
 * so one failing signer neither expires every response nor keeps any key past 24 hours after its
 * last good read (design 5.7, 7, decision Q55).
 */
export const UTS_JWKS_OLDEST_AGE_HEADER = 'Kilo-Key-Set-Oldest-Age';

/**
 * Response header with the absolute time (integer epoch seconds) the oldest keys in the key set
 * were read from their signer object. Unlike the relative oldest age, it does not grow younger
 * while an HTTP cache holds the response, so a verifier can bound a removed key's last-good
 * hold to its true read time plus 24 hours even through a caching proxy.
 */
export const UTS_JWKS_OLDEST_READ_AT_HEADER = 'Kilo-Key-Set-Oldest-Read-At';

/**
 * Response header naming the signer objects whose keys in this key set are not this read's answer:
 * comma-separated signer indices, omitted when every signer answered. A verifier treats a `kid` of
 * one as unavailable (503) rather than unknown (401), so a transient signer failure never retires a
 * grant whose token key simply could not be read (design 5.7).
 */
export const UTS_JWKS_INCOMPLETE_SIGNERS_HEADER = 'Kilo-Key-Set-Incomplete-Signers';

/**
 * Parses the signer indices a `Kilo-Key-Set-Incomplete-Signers` header names: sorted, unique and
 * `null` when the header is absent. A value that is not comma-separated signer indices fails, so a
 * malformed answer never replaces a good held key set.
 */
export function parseIncompleteSignersHeader(headers: Headers): number[] | null {
  const value = headers.get(UTS_JWKS_INCOMPLETE_SIGNERS_HEADER);
  if (value === null) return null;
  const parts = value.split(',').map(part => part.trim());
  if (parts.some(part => !/^[0-9]{1,2}$/.test(part) || Number(part) >= UTS_SIGNER_COUNT)) {
    throw new Error('key set answered a malformed incomplete-signers header');
  }
  return [...new Set(parts.map(Number))].sort((a, b) => a - b);
}

/** JWS `typ` of a signed revocation-feed head. */
export const FEED_HEAD_TYPE = 'kilo-feed-head+jwt';

/**
 * The fixed number of shards the whole revocation list is also served as: each entry belongs to
 * one shard, a signed head names every shard's hash beside the whole list's, and a verifier that
 * understands shards fetches only the shards that changed.
 */
export const FEED_SHARD_COUNT = 16;

/** The most list text one combined `head({ list: true })` answer carries inline. */
export const FEED_INLINE_LIST_MAX_BYTES = 512 * 1024;
