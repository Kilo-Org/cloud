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
  INTERNAL_ERROR: -32000,
  UNAUTHORIZED: -32001,
  LEGACY_RESOURCE_NOT_FOUND: -32002,
  HEADER_MISMATCH_ERROR_CODE: -32020,
  UNSUPPORTED_PROTOCOL_VERSION_ERROR_CODE: -32022,
} as const);
