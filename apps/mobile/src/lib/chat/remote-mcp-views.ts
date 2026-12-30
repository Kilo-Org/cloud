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

import { utf8ByteLength, utf8ByteLengthWithin } from '@/lib/utf8-utils';

import {
  contentSecurityPolicy,
  MAX_VIEW_BYTES,
  viewDocument,
  viewPolicyMeta,
} from './remote-mcp-app';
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

/** How long a fetched document is reused before the server is asked again. */
export const VIEW_DOCUMENT_TTL_MS = 5 * 60_000;

/** The most documents kept, so the cache stays bounded however many views are seen. */
export const MAX_VIEW_DOCUMENT_ENTRIES = 16;

/** The most UTF-8 bytes of documents kept across the cache. */
export const MAX_VIEW_DOCUMENT_BYTES = 4 * MAX_VIEW_BYTES;

type CachedViewDocument = {
  readonly serverId: string;
  readonly document: RemoteMcpViewDocument;
  readonly bytes: number;
  readonly expiresAt: number;
};

type FetchedViewDocument = {
  readonly document: RemoteMcpViewDocument;
  readonly bytes: number;
};

type ViewDocumentRead = {
  readonly key: string;
  readonly serverId: string;
  readonly controller: AbortController;
  promise: Promise<RemoteMcpViewDocument>;
  activeWaiters: number;
  fenced: boolean;
};

const viewDocuments = new Map<string, CachedViewDocument>();
let viewDocumentBytes = 0;

/** The read already running for one key, so concurrent callers share one request. */
const viewReads = new Map<string, ViewDocumentRead>();

/** Keys name only the server config and the resource, never a credential. */
function viewDocumentKey(server: RemoteMcpServer, resourceUri: string): string {
  return `${server.id}\u001F${server.url}\u001F${server.auth.type}\u001F${resourceUri}`;
}

function dropViewDocument(key: string): void {
  const entry = viewDocuments.get(key);
  if (entry === undefined) {
    return;
  }
  viewDocuments.delete(key);
  viewDocumentBytes -= entry.bytes;
}

function sweepExpiredViewDocuments(now: number): void {
  for (const [key, entry] of viewDocuments) {
    if (entry.expiresAt <= now) {
      dropViewDocument(key);
    }
  }
}

function cachedViewDocument(key: string, now: number): RemoteMcpViewDocument | undefined {
  const entry = viewDocuments.get(key);
  if (entry === undefined) {
    return undefined;
  }
  if (entry.expiresAt <= now) {
    dropViewDocument(key);
    return undefined;
  }
  viewDocuments.delete(key);
  viewDocuments.set(key, entry);
  return entry.document;
}

function cacheViewDocument(
  {
    key,
    serverId,
    document,
    bytes,
  }: Pick<CachedViewDocument, 'serverId' | 'bytes'> & {
    readonly key: string;
    readonly document: RemoteMcpViewDocument;
  },
  now: number
): void {
  if (document.kind === 'unavailable') {
    return;
  }
  if (bytes > MAX_VIEW_DOCUMENT_BYTES) {
    return;
  }
  sweepExpiredViewDocuments(now);
  dropViewDocument(key);
  while (
    viewDocuments.size >= MAX_VIEW_DOCUMENT_ENTRIES ||
    viewDocumentBytes + bytes > MAX_VIEW_DOCUMENT_BYTES
  ) {
    const oldest = viewDocuments.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    dropViewDocument(oldest);
  }
  viewDocuments.set(key, {
    serverId,
    document,
    bytes,
    expiresAt: now + VIEW_DOCUMENT_TTL_MS,
  });
  viewDocumentBytes += bytes;
}

function cancelViewRead(entry: ViewDocumentRead): void {
  entry.fenced = true;
  entry.controller.abort();
  if (viewReads.get(entry.key) === entry) {
    viewReads.delete(entry.key);
  }
}

async function fetchViewDocument(
  source: RemoteMcpViewSource,
  view: RemoteMcpToolView,
  signal: NonNullable<RemoteMcpClientDeps['signal']>
): Promise<FetchedViewDocument> {
  try {
    const read = await Effect.runPromise(
      remoteMcpClient(source.server, { ...source.deps, signal })
        .resource(view.resourceUri)
        .pipe(
          Effect.match({
            onFailure: () => ({ ok: false as const }),
            onSuccess: (resource: RemoteMcpResource) => ({ ok: true as const, resource }),
          })
        )
    );
    if (!read.ok) {
      return { document: { kind: 'unavailable' }, bytes: 0 };
    }
    const html = read.resource.text;
    if (html === undefined || html.trim() === '') {
      return { document: { kind: 'empty' }, bytes: 0 };
    }
    const htmlBytes = utf8ByteLengthWithin(html, MAX_VIEW_BYTES);
    if (htmlBytes === null) {
      return { document: { kind: 'tooLarge' }, bytes: 0 };
    }
    const policy = contentSecurityPolicy(read.resource._meta);
    return {
      document: { kind: 'ready', html: viewDocument(html, policy) },
      bytes: htmlBytes + utf8ByteLength(viewPolicyMeta(policy)),
    };
  } catch {
    // A read that threw rather than failed is still nothing to draw.
    return { document: { kind: 'unavailable' }, bytes: 0 };
  }
}

function startViewRead(
  key: string,
  source: RemoteMcpViewSource,
  view: RemoteMcpToolView
): ViewDocumentRead {
  const controller = new AbortController();
  const entry: ViewDocumentRead = {
    key,
    serverId: source.server.id,
    controller,
    promise: Promise.resolve({ kind: 'unavailable' }),
    activeWaiters: 0,
    fenced: false,
  };
  viewReads.set(key, entry);
  entry.promise = (async (): Promise<RemoteMcpViewDocument> => {
    try {
      const { document, bytes } = await fetchViewDocument(
        { ...source, deps: { ...source.deps, signal: controller.signal } },
        view,
        controller.signal
      );
      if (entry.fenced) {
        return { kind: 'unavailable' };
      }
      cacheViewDocument({ key, serverId: entry.serverId, document, bytes }, performance.now());
      return document;
    } catch {
      return { kind: 'unavailable' };
    } finally {
      if (viewReads.get(key) === entry) {
        viewReads.delete(key);
      }
    }
  })();
  return entry;
}

async function joinViewRead(
  entry: ViewDocumentRead,
  signal: RemoteMcpClientDeps['signal']
): Promise<RemoteMcpViewDocument> {
  if (signal === undefined) {
    entry.activeWaiters += 1;
    try {
      return await entry.promise;
    } catch {
      return { kind: 'unavailable' };
    } finally {
      entry.activeWaiters -= 1;
    }
  }
  const abortSignal = signal;
  return new Promise(resolve => {
    let settled = false;
    function finish(document: RemoteMcpViewDocument): void {
      if (settled) {
        return;
      }
      settled = true;
      abortSignal.removeEventListener?.('abort', onAbort);
      entry.activeWaiters -= 1;
      resolve(document);
    }
    function onAbort(): void {
      if (settled) {
        return;
      }
      finish({ kind: 'unavailable' });
      if (entry.activeWaiters <= 0) {
        cancelViewRead(entry);
      }
    }
    entry.activeWaiters += 1;
    abortSignal.addEventListener?.('abort', onAbort);
    if (abortSignal.aborted) {
      onAbort();
      return;
    }
    void (async () => {
      try {
        finish(await entry.promise);
      } catch {
        finish({ kind: 'unavailable' });
      }
    })();
  });
}

/**
 * The document the view is drawn from, held to the policy the resource
 * declared. It is read off the same server the tool came from, on the view-read
 * deadline rather than one call's, and a read that fails is not reported the
 * way a refused call is: the row's own Retry is where a failed read surfaces.
 *
 * A document over the cap is terminal: its size is a fixed property of the
 * resource, so reading it again cannot change the answer, and the row says so
 * instead of offering a Retry.
 *
 * The document is cached per server config and resource for a bounded time,
 * and concurrent reads of the same document share one remote request. Aborting
 * one caller ends only that caller's read; aborting the last cancels the
 * request. Failures are never cached, so a Retry always reads again.
 */
export async function readViewDocument(
  source: RemoteMcpViewSource,
  view: RemoteMcpToolView
): Promise<RemoteMcpViewDocument> {
  const signal = source.deps.signal;
  if (signal?.aborted === true) {
    return { kind: 'unavailable' };
  }
  const key = viewDocumentKey(source.server, view.resourceUri);
  const cached = cachedViewDocument(key, performance.now());
  if (cached !== undefined) {
    return cached;
  }
  const entry = viewReads.get(key) ?? startViewRead(key, source, view);
  const document = await joinViewRead(entry, signal);
  return document;
}

/** Drops one server's cached and in-flight documents, as a config change does. */
export function forgetViewDocumentsFor(serverId: string): void {
  for (const [key, entry] of viewDocuments) {
    if (entry.serverId === serverId) {
      dropViewDocument(key);
    }
  }
  for (const entry of viewReads.values()) {
    if (entry.serverId === serverId) {
      cancelViewRead(entry);
    }
  }
}

/** Drops every cached and in-flight document, as a sign-out or account change does. */
export function forgetViewDocuments(): void {
  viewDocuments.clear();
  viewDocumentBytes = 0;
  for (const entry of viewReads.values()) {
    cancelViewRead(entry);
  }
}

/** The bridge for one view, over the client a model's calls use. */
export function openViewBridge(
  source: RemoteMcpViewSource,
  options: { readonly context?: RemoteMcpAppContext; readonly openLink?: (uri: string) => void }
): RemoteMcpApp {
  return remoteMcpApp(source.server, source.deps, { tools: source.tools, ...options });
}
