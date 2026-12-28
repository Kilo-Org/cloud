/**
 * Canonical UTS verification wire constants and parsers shared by `@kilocode/uts-contracts` and
 * `@kilocode/verify`. Both packages depend on `@kilocode/sts-contracts`, so defining these in the
 * `service-names` leaf keeps producer and receiver contracts from drifting apart while
 * `uts-contracts` can consume them without pulling the whole sts-contracts barrel into its program.
 */

export {
  BASE64URL_32_PATTERN,
  BASE64URL_48_PATTERN,
  Base64Url32Schema,
  Base64Url48Schema,
  BotKeyLookupResultSchema,
  FEED_HEAD_TYPE,
  FEED_INLINE_LIST_MAX_BYTES,
  FEED_MAX_FETCHED_HEAD_AGE_MS,
  FEED_MAX_FUTURE_MS,
  FEED_SHARD_COUNT,
  FeedHeadPayloadShape,
  FeedListHashSchema,
  KeySetAgesSchema,
  PatLookupResultSchema,
  PRIVATE_JWK_MEMBERS,
  RevocationListWireShape,
  isPublicJwk,
  orgMembershipRevocationKey,
  parseIncompleteSignersHeader,
  patRecordScopes,
  signerOfTokenKid,
  UTS_FEED_KID_PREFIX,
  UTS_JWKS_INCOMPLETE_SIGNERS_HEADER,
  UTS_JWKS_OLDEST_AGE_HEADER,
  UTS_JWKS_OLDEST_READ_AT_HEADER,
  UTS_SIGNER_COUNT,
  UTS_TOKEN_KID_PATTERN,
  UTS_TOKEN_KID_PREFIX,
  type BotKeyLookupResult,
  type JwksSource,
  type KeySetAges,
  type PatLookupResult,
  type RevocationFeedHeadAnswer,
  type RevocationFeedSource,
  type UtsBootstrapAnswer,
  type UtsBootstrapSource,
} from './service-names';
