/**
 * Canonical JSON-RPC 2.0 and MCP protocol error codes shared by every producer
 * and the analytics classifier. Frozen so no runtime path can mutate a code
 * and drift from telemetry classification.
 */
export const JSON_RPC_ERROR_CODES = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  /**
   * Local or upstream failure that is not the caller's fault (retryable when
   * marked so). Uses the JSON-RPC 2.0 server-error range (`-32000`) rather
   * than `-32603` to preserve kilo-mcp's wire contract with MCP clients.
   */
  INTERNAL_ERROR: -32000,
  /** Post-auth failure when no Kilo token or scope authority is bound. */
  UNAUTHORIZED: -32001,
  /** Legacy (2025-11-25 and earlier) resource-not-found code; 2026-07-28 uses INVALID_PARAMS (-32602). */
  LEGACY_RESOURCE_NOT_FOUND: -32002,
  HEADER_MISMATCH_ERROR_CODE: -32020,
  UNSUPPORTED_PROTOCOL_VERSION_ERROR_CODE: -32022,
} as const);
