import { type RemoteMcpToolView } from './remote-mcp-state';

/**
 * Which discovered tool carries which MCP Apps view, for the transcript.
 *
 * The transcript draws a call by the name the model used, and the view it draws
 * is the one the server attached to that tool — read from the server when the
 * app discovered it. Keeping the lookup here, published by `remote-mcp.ts` and
 * read by the row, keeps the transcript's rendering free of the device stores
 * and credentials the discovery itself needs: a row that draws no view needs
 * neither.
 *
 * A call is matched by more than its tool name: the provenance recorded when
 * the call answered pins the server, the server's own tool name, the resource
 * and the server's config, and the active config is published beside the views.
 * A historical call from another server (or the same server before an edit)
 * therefore draws no view instead of a replacement server's.
 */

type CallViewProvenance = {
  readonly toolName: string;
  readonly serverId: string;
  readonly serverToolName: string;
  readonly resourceUri: string;
  readonly config: string;
};

const MAX_CALL_VIEWS = 200;

let views: ReadonlyMap<string, RemoteMcpToolView> = new Map();
let viewConfigs: ReadonlyMap<string, string> = new Map();
const callViews = new Map<string, CallViewProvenance>();

/** Takes the views of the enabled, discovered servers and their active configs. */
export function publishRemoteMcpViews(
  next: ReadonlyMap<string, RemoteMcpToolView>,
  configs: ReadonlyMap<string, string> = new Map()
): void {
  views = next;
  viewConfigs = configs;
}

/** Records which view a call was made against, bounded to the newest calls. */
export function rememberRemoteMcpCallView(callId: string, provenance: CallViewProvenance): void {
  callViews.delete(callId);
  callViews.set(callId, provenance);
  while (callViews.size > MAX_CALL_VIEWS) {
    const oldest = callViews.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    callViews.delete(oldest);
  }
}

/** The active config of one server, as published beside its views. */
export function remoteServerConfig(serverId: string): string | undefined {
  return viewConfigs.get(serverId);
}

/** Drops one server's recorded call provenance, as a config change or deletion does. */
export function forgetRemoteMcpCallViewsFor(serverId: string): void {
  for (const [callId, provenance] of callViews) {
    if (provenance.serverId === serverId) {
      callViews.delete(callId);
    }
  }
}

/** Drops every recorded call provenance, as a sign-out or scope change does. */
export function forgetRemoteMcpCallViews(): void {
  callViews.clear();
}

/**
 * The view the tool of that name carries, when an enabled server offers one.
 *
 * With a call id the view is returned only when that call was recorded against
 * the very same tool, server, resource and server config; an unrecorded
 * historical call fails closed. Without one the current discovery view is
 * returned for live inspection.
 */
export function remoteServerView(toolName: string, callId?: string): RemoteMcpToolView | undefined {
  const view = views.get(toolName);
  if (view === undefined || callId === undefined) {
    return view;
  }
  const provenance = callViews.get(callId);
  if (provenance === undefined) {
    return undefined;
  }
  if (
    provenance.toolName !== toolName ||
    provenance.serverId !== view.serverId ||
    provenance.serverToolName !== view.serverToolName ||
    provenance.resourceUri !== view.resourceUri
  ) {
    return undefined;
  }
  const config = viewConfigs.get(view.serverId);
  if (config === undefined || config !== provenance.config) {
    return undefined;
  }
  return view;
}
