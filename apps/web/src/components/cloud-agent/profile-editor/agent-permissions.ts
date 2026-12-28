/**
 * Tool permission helpers for the Agents tab.
 *
 * Cloud sessions run in a sandbox where every tool is allowed by default; the
 * only customization this UI surfaces is "turn this tool off for this agent",
 * which emits `deny` for the tool. The CLI's richer permission shapes
 * (per-tool `ask`/`allow`, per-pattern maps, the `null` delete sentinel) are
 * stored verbatim but not editable here, so saving keeps them exactly as
 * loaded. A whole-agent permission (one action for every tool at once) is not
 * representable by per-tool toggles and is also kept as loaded.
 *
 * The canonical implementation lives in `@kilocode/app-shared/agent-profile`
 * so the web and mobile editors cannot drift apart.
 */
export {
  PERMISSION_TOOLS,
  mergePermissions,
  readDisabledTools,
  readWholeToolAction,
  type PermissionTool,
} from '@kilocode/app-shared/agent-profile';
