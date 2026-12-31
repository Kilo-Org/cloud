/**
 * Compatibility re-exports for the mobile MCP JSON helpers. The canonical
 * implementations live in `@kilocode/app-shared/agent-profile` so the web and
 * mobile editors share one parser and formatter.
 */
export {
  MASKED_SECRET_VALUE as MASKED_MCP_VALUE,
  formatRecord,
  parseRecord,
  type ParsedRecord,
} from '@kilocode/app-shared/agent-profile';
