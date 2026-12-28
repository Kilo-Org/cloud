/**
 * The one maximum for a gateway request header value that the gateway keeps.
 *
 * Client metadata headers, routing contract fields, and usage session truncation
 * all derive from this value so the bounds cannot drift.
 */
export const GATEWAY_HEADER_VALUE_MAX_LENGTH = 500;
