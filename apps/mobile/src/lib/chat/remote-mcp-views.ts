import {
  remoteMcpApp,
  type RemoteMcpApp,
  type RemoteMcpAppContext,
  remoteMcpClient,
  type RemoteMcpClientDeps,
  type RemoteMcpResource,
  type RemoteMcpServer,
} from '@kilocode/harness-sdk/plugins/remote-mcp';
import { Effect } from 'effect';

import { contentSecurityPolicy, MAX_VIEW_BYTES, viewDocument } from './remote-mcp-app';
import { type RemoteMcpToolView } from './remote-mcp-state';

/**
 * Drawing one MCP Apps view: the document it runs and the bridge it calls back
 * through, from the server, its deps and its tools.
 *
 * The transcript knows a call by the name the model used; the view knows it by
 * the server's own name, and reaches the server with the same credential and
 * failure surface a model's call does. `remote-mcp.ts` resolves those three
 * from what was discovered and hands them here, so this module never reads the
 * stored list and never mints a credential.
 */

/**
 * A view's document is read while the row that draws it is on screen, so it is
 * bounded like a discovery rather than like a tool call: a server that does not
 * answer leaves the row with its Retry, not a minute of waiting.
 */
const VIEW_READ_TIMEOUT_MS = 15_000;

/** The bridges a screen has opened, keyed by the server they call back to. */
const openApps = new Map<string, Set<RemoteMcpApp>>();

export type RemoteMcpViewSource = {
  readonly server: RemoteMcpServer;
  readonly deps: RemoteMcpClientDeps;
  readonly tools: readonly string[];
};

/**
 * What a view's document is, once read: it, or why there is none. A document
 * over the cap is its own state rather than a failure, because its size is a
 * fixed property of the resource — asking again reads the same document.
 */
export type RemoteMcpViewDocument =
  | { readonly kind: 'ready'; readonly html: string }
  | { readonly kind: 'empty' }
  | { readonly kind: 'tooLarge' }
  | { readonly kind: 'unavailable' };

/**
 * The document the view is drawn from, held to the policy the resource
 * declared. It is read off the same server the tool came from, on the view-read
 * deadline rather than one call's, and a read that fails is not reported the
 * way a refused call is: the row's own Retry is where a failed read surfaces.
 *
 * A document over the cap is terminal: its size is a fixed property of the
 * resource, so reading it again cannot change the answer, and the row says so
 * instead of offering a Retry.
 */
export async function readViewDocument(
  source: RemoteMcpViewSource,
  view: RemoteMcpToolView,
  signal?: AbortSignal
): Promise<RemoteMcpViewDocument> {
  const deps: RemoteMcpClientDeps = {
    ...source.deps,
    timeoutMs: VIEW_READ_TIMEOUT_MS,
    signal,
  };
  delete deps.onCallFailure;
  try {
    const read = await Effect.runPromise(
      remoteMcpClient(source.server, deps)
        .resource(view.resourceUri)
        .pipe(
          Effect.match({
            onFailure: () => ({ ok: false as const }),
            onSuccess: (resource: RemoteMcpResource) => ({ ok: true as const, resource }),
          })
        )
    );
    if (!read.ok) {
      return { kind: 'unavailable' };
    }
    const html = read.resource.text;
    if (html === undefined || html.trim() === '') {
      return { kind: 'empty' };
    }
    if (html.length > MAX_VIEW_BYTES) {
      return { kind: 'tooLarge' };
    }
    return {
      kind: 'ready',
      html: viewDocument(html, contentSecurityPolicy(read.resource._meta)),
    };
  } catch {
    // A read that threw rather than failed is still nothing to draw.
    return { kind: 'unavailable' };
  }
}

async function closeQuietly(app: RemoteMcpApp): Promise<void> {
  try {
    await app.close();
  } catch {
    // The bridge is already untracked; a close failure must not block the rest.
  }
}

/** Closes every bridge a server still has open, once it may no longer call back. */
export function closeViewBridges(id: string): void {
  const apps = openApps.get(id);
  if (apps === undefined) {
    return;
  }
  openApps.delete(id);
  for (const app of apps) {
    void closeQuietly(app);
  }
}

/** Closes every open bridge, as a sign-out or a changed account does. */
export function closeAllViewBridges(): void {
  for (const id of openApps.keys()) {
    closeViewBridges(id);
  }
}

/** The bridge for one view, over the client a model's calls use. */
export function openViewBridge(
  source: RemoteMcpViewSource,
  options: { readonly context?: RemoteMcpAppContext; readonly openLink?: (uri: string) => void }
): RemoteMcpApp {
  const opened = remoteMcpApp(source.server, source.deps, { tools: source.tools, ...options });
  const close = opened.close.bind(opened);
  let tracked = true;
  const app: RemoteMcpApp = {
    ...opened,
    close: async () => {
      if (tracked) {
        tracked = false;
        const apps = openApps.get(source.server.id);
        apps?.delete(app);
        if (apps?.size === 0) {
          openApps.delete(source.server.id);
        }
      }
      await close();
    },
  };
  let apps = openApps.get(source.server.id);
  if (apps === undefined) {
    apps = new Set();
    openApps.set(source.server.id, apps);
  }
  apps.add(app);
  return app;
}
