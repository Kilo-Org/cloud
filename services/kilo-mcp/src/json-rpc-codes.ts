/** JSON-RPC 2.0 error codes (https://www.jsonrpc.org/specification) and MCP protocol extensions. */
export const JSON_RPC_ERROR_CODES = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  /** A local or upstream failure that is not the caller's fault (retryable when marked so). */
  INTERNAL_ERROR: -32000,
  /** The library already authenticated the request; this is the post-auth "no Kilo token bound" case. */
  UNAUTHORIZED: -32001,
  /** MCP 2026-07-28 SEP-2243 header/body mismatch. */
  HEADER_MISMATCH: -32020,
  /** MCP 2026-07-28 SEP-2575 unsupported protocol version. */
  UNSUPPORTED_PROTOCOL_VERSION: -32022,
} as const);
