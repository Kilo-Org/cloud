/* eslint-disable max-lines -- Bounded discovery cache and route resolution share the WebMCP descriptor contract. */
import {
  isBuiltinGatewayToolName,
  isKiloBrowserToolCallName,
  isRemoteMcpToolName,
} from './agent-conversation';
import type { WebMcpToolCallEvent } from './agent-conversation';
import { originPatternMatches, toBrowserOrigin } from './browser-agent-checks';
import type { KiloGatewayToolDefinition, WebMcpGatewayToolName } from './kilo-gateway-chat-client';
import { discoverWebMcpToolsInTab, executeWebMcpToolInTab } from './tab-debugger';
import type {
  BrowserScriptingApi,
  BrowserTabsApi,
  EvalTabResult,
  WebMcpDiscoveryResult,
  WebMcpToolDescriptor,
} from './tab-debugger';
import {
  isBoundedWebMcpTool,
  MAX_WEB_MCP_NAME_LENGTH,
  normalizeInputSchema,
  normalizeString,
} from './web-mcp-tool-bounds';

/**
 * The two WebMCP hooks the page-family handlers take for
 * `browser_webmcp_list`/`browser_webmcp_call`, wired to the same injected
 * discovery/execution helpers the standalone WebMCP messages use, so the panel,
 * a workflow and a CLI agent all reach the page the same way. The execution
 * hook is signature-checked inside the page before anything runs there. Both
 * are `undefined` when the tab scripting API is missing.
 */
export interface WebMcpDiscoverOptions {
  readonly refresh?: boolean;
}

export type WebMcpDiscover = (
  tabId: number,
  options?: WebMcpDiscoverOptions
) => Promise<WebMcpDiscoveryResult | undefined>;

export interface WebMcpDispatchHooks {
  readonly webMcpDiscover: WebMcpDiscover | undefined;
  readonly webMcpExecute: ((event: WebMcpToolCallEvent) => Promise<EvalTabResult>) | undefined;
}

export interface WebMcpDiscoveryCache {
  readonly discover: WebMcpDiscover;
  readonly invalidate: (tabId: number) => void;
  readonly dispose: () => void;
}

/** How long a document's discovery may be reused without a navigation. */
export const WEB_MCP_DISCOVERY_CACHE_TTL_MS = 5000;
/** Tabs one cache retains; the least recently used entry is evicted first. */
export const MAX_WEB_MCP_DISCOVERY_CACHE_ENTRIES = 32;
/** Largest serialized discovery one entry may retain. */
export const MAX_WEB_MCP_DISCOVERY_ENTRY_BYTES = 256 * 1024;
/** Largest serialized discovery retained across every entry. */
export const MAX_WEB_MCP_DISCOVERY_CACHE_BYTES = 1024 * 1024;

interface StoredWebMcpDiscovery {
  readonly result: WebMcpDiscoveryResult;
  readonly expiresAt: number;
  readonly bytes: number;
}

const textEncoder = new TextEncoder();

const measureDiscoveryBytes = (result: WebMcpDiscoveryResult): number => {
  try {
    const serialized = JSON.stringify(result);

    return serialized === undefined
      ? Number.POSITIVE_INFINITY
      : textEncoder.encode(serialized).length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

/**
 * Bounded per-runtime WebMCP discovery cache. Entries are keyed by tab and
 * hold one document's complete, unfiltered descriptor list; callers filter
 * per request. Navigation, tab removal and execution failures invalidate the
 * tab's entry and retire any discovery already in flight so it cannot restore
 * the old document. Without reliable navigation notifications the cache is
 * bypassed rather than risking a stale document.
 */
export const createWebMcpDiscoveryCache = ({
  scriptingApi,
  tabsApi,
  now = Date.now,
  cacheable = tabsApi?.onUpdated !== undefined,
  listen = true,
  ttlMs = WEB_MCP_DISCOVERY_CACHE_TTL_MS,
  maxEntries = MAX_WEB_MCP_DISCOVERY_CACHE_ENTRIES,
  maxEntryBytes = MAX_WEB_MCP_DISCOVERY_ENTRY_BYTES,
  maxCacheBytes = MAX_WEB_MCP_DISCOVERY_CACHE_BYTES,
}: {
  readonly scriptingApi: BrowserScriptingApi | undefined;
  readonly tabsApi?: BrowserTabsApi | undefined;
  readonly now?: () => number;
  /**
   * Whether the cache subscribes to tab navigation and removal itself. A
   * session that already invalidates on its own document lifecycle can pass
   * false to avoid a duplicate subscription.
   */
  readonly listen?: boolean | undefined;
  readonly cacheable?: boolean | undefined;
  readonly ttlMs?: number | undefined;
  readonly maxEntries?: number | undefined;
  readonly maxEntryBytes?: number | undefined;
  readonly maxCacheBytes?: number | undefined;
}): WebMcpDiscoveryCache => {
  const entries = new Map<number, StoredWebMcpDiscovery>();
  const generations = new Map<number, number>();
  const activeDiscoveries = new Map<number, number>();
  const getTab = tabsApi?.get?.bind(tabsApi);
  let totalBytes = 0;
  let disposed = false;
  const removeEntry = (tabId: number): void => {
    const existing = entries.get(tabId);

    if (existing !== undefined) {
      totalBytes -= existing.bytes;
      entries.delete(tabId);
    }
  };
  const invalidate = (tabId: number): void => {
    if ((activeDiscoveries.get(tabId) ?? 0) > 0) {
      generations.set(tabId, (generations.get(tabId) ?? 0) + 1);
    } else {
      generations.delete(tabId);
    }

    removeEntry(tabId);
  };
  const pruneExpired = (at: number): void => {
    for (const [tabId, entry] of entries) {
      if (entry.expiresAt <= at) {
        removeEntry(tabId);
      }
    }
  };
  const store = (tabId: number, result: WebMcpDiscoveryResult, at: number): void => {
    const bytes = measureDiscoveryBytes(result);

    if (maxEntries <= 0 || bytes > maxEntryBytes || bytes > maxCacheBytes) {
      return;
    }

    removeEntry(tabId);

    let overLimit = entries.size >= maxEntries || totalBytes + bytes > maxCacheBytes;

    while (overLimit) {
      const oldest = entries.entries().next().value;

      if (oldest === undefined) {
        break;
      }

      entries.delete(oldest[0]);
      totalBytes -= oldest[1].bytes;
      overLimit = entries.size >= maxEntries || totalBytes + bytes > maxCacheBytes;
    }

    entries.set(tabId, { bytes, expiresAt: at + ttlMs, result });
    totalBytes += bytes;
  };
  const discover: WebMcpDiscover = async (tabId, options) => {
    if (scriptingApi === undefined || disposed) {
      return;
    }

    if (!cacheable) {
      const discovery = await discoverWebMcpToolsInTab({ scriptingApi, tabId, tabsApi });

      return discovery.ok ? discovery.value : undefined;
    }

    const at = now();
    pruneExpired(at);

    if (options?.refresh !== true) {
      const existing = entries.get(tabId);

      if (existing !== undefined) {
        entries.delete(tabId);
        entries.set(tabId, existing);
        return existing.result;
      }
    }

    const generation = generations.get(tabId) ?? 0;
    activeDiscoveries.set(tabId, (activeDiscoveries.get(tabId) ?? 0) + 1);

    const [settled] = await Promise.allSettled([
      discoverWebMcpToolsInTab({ scriptingApi, tabId, tabsApi }),
    ]);
    // A failed discovery is never cached.
    const result =
      settled.status === 'fulfilled' && settled.value.ok ? settled.value.value : undefined;
    let cacheableResult = result !== undefined && result.documentId !== '' && !disposed;

    // A tab that is still loading may report the outgoing document.
    // Keep the answer for this call but do not reuse it as the new document's tools.
    if (cacheableResult && getTab !== undefined) {
      try {
        const tab = await getTab(tabId);

        cacheableResult = tab?.status !== 'loading';
      } catch {
        // A disappeared tab is invalidated by its removal event.
      }
    }

    const generationStillCurrent = (generations.get(tabId) ?? 0) === generation;
    const active = (activeDiscoveries.get(tabId) ?? 1) - 1;

    if (active <= 0) {
      activeDiscoveries.delete(tabId);

      if (!entries.has(tabId)) {
        generations.delete(tabId);
      }
    } else {
      activeDiscoveries.set(tabId, active);
    }

    if (result !== undefined && cacheableResult && generationStillCurrent && !disposed) {
      store(tabId, result, now());
    }

    return disposed ? undefined : result;
  };
  const updated = tabsApi?.onUpdated;
  const removed = tabsApi?.onRemoved;
  const navigationListener = (
    changedTabId: number,
    changeInfo?: {
      readonly pendingUrl?: string;
      readonly status?: string;
      readonly url?: string;
    }
  ): void => {
    if (
      changeInfo === undefined ||
      changeInfo.status === 'loading' ||
      changeInfo.status === 'complete' ||
      changeInfo.url !== undefined ||
      changeInfo.pendingUrl !== undefined
    ) {
      invalidate(changedTabId);
    }
  };
  const removedListener = (changedTabId: number): void => {
    invalidate(changedTabId);
  };

  if (cacheable && listen) {
    updated?.addListener(navigationListener);
    removed?.addListener(removedListener);
  }

  return {
    discover,
    dispose: () => {
      disposed = true;
      updated?.removeListener(navigationListener);
      removed?.removeListener(removedListener);
      entries.clear();
      generations.clear();
      activeDiscoveries.clear();
      totalBytes = 0;
    },
    invalidate,
  };
};

export const webMcpDispatchHooks = (
  scriptingApi: BrowserScriptingApi | undefined,
  options: {
    readonly cache?: WebMcpDiscoveryCache | undefined;
    readonly tabsApi?: BrowserTabsApi | undefined;
    readonly now?: (() => number) | undefined;
  } = {}
): WebMcpDispatchHooks => {
  const cache =
    scriptingApi === undefined
      ? undefined
      : (options.cache ??
        createWebMcpDiscoveryCache({
          scriptingApi,
          tabsApi: options.tabsApi,
          ...(options.now === undefined ? {} : { now: options.now }),
        }));

  return {
    webMcpDiscover: cache?.discover,
    webMcpExecute:
      scriptingApi === undefined
        ? undefined
        : async (event: WebMcpToolCallEvent): Promise<EvalTabResult> => {
            const result = await executeWebMcpToolInTab({
              arguments: JSON.stringify(event.arguments),
              definitionSignature: event.definitionSignature,
              documentId: event.documentId,
              scriptingApi,
              tabId: event.tabId,
              toolName: event.name,
            });

            if (!result.ok) {
              cache?.invalidate(event.tabId);
            }

            return result;
          },
  };
};

/**
 * The WebMCP tools `browser_webmcp_list` shows. A descriptor that names no
 * origin is withheld from every caller — panel or agent — because
 * `browser_webmcp_call` refuses one, so listing it would offer a tool that call
 * cannot run, and so is one too large to call. An agent caller additionally sees only the descriptors whose
 * origin it holds `read` for: the list is page text, shown under the origin the
 * page claims and withheld when that origin cannot be read. Both browser-tool
 * list paths filter here, so a withheld tool is never reported with its count.
 * The panel's own gateway tools are built by `buildWebMcpToolDefinitions` and
 * keep their own rules.
 */
export const readableWebMcpTools = (
  tools: readonly WebMcpToolDescriptor[],
  readableOrigins: readonly string[] | undefined
): readonly WebMcpToolDescriptor[] =>
  tools.filter(
    tool =>
      tool.origin !== '' &&
      isBoundedWebMcpTool(tool) &&
      (readableOrigins === undefined ||
        readableOrigins.some(pattern => originPatternMatches(pattern, tool.origin)))
  );

export interface WebMcpToolRoute {
  readonly tabId: number;
  readonly documentId: string;
  readonly origin: string;
  readonly definitionSignature: string;
}

export interface WebMcpToolBuildResult {
  readonly routes: ReadonlyMap<string, WebMcpToolRoute>;
  readonly tools: KiloGatewayToolDefinition[];
  readonly warning?: string | undefined;
}

const MAX_WEB_MCP_TOOLS = 128;
const pageNamePattern = /^[A-Za-z0-9_-]+$/;

// A page must never offer a name owned by a built-in, remote MCP, or browser tool: it would collide in the gateway request and shadow the real effect.
const isReservedName = (name: string): boolean =>
  isBuiltinGatewayToolName(name) || isRemoteMcpToolName(name) || isKiloBrowserToolCallName(name);

const buildDescription = (title: string, description: string): string => {
  if (title !== '' && description !== '') {
    return `${title}\n${description}`;
  }

  return title === '' ? description : title;
};

const isWebMcpGatewayToolName = (name: string): name is WebMcpGatewayToolName =>
  pageNamePattern.test(name) && !isReservedName(name);

/*
 * The signature is compared against one rebuilt inside the page, and extension
 * messaging reorders object keys, so both sides sort keys before comparing:
 * JSON key order is not part of a tool definition.
 */
// oxlint-disable-next-line anti-slop/no-unknown-returns -- recursive canonicalizer over arbitrary third-party tool data: it mirrors an unknown input, so no narrower named type can describe the output.
const canonicalize = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(entry => canonicalize(entry));
  }

  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- the descriptor's schema travels as untyped tool data, so this is the boundary that decides whether to canonicalize it.
  if (value === null || typeof value !== 'object') {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value)
      .toSorted(([left], [right]) => (left < right ? -1 : Number(left > right)))
      .map(([key, entry]) => [key, canonicalize(entry)])
  );
};

export const buildWebMcpDefinitionSignature = ({
  description,
  inputSchema,
  name,
  origin,
  title,
}: {
  readonly description: string;
  readonly inputSchema: unknown;
  readonly name: string;
  readonly origin: string;
  readonly title: string;
}): string =>
  JSON.stringify(
    canonicalize([
      normalizeString(name),
      normalizeString(title),
      normalizeString(description),
      normalizeString(origin),
      normalizeInputSchema(inputSchema),
    ])
  );

/**
 * Resolves only the route for one requested tool. The list-size limit is
 * checked against the complete descriptor list before filtering, and matching
 * descriptors keep their original order so an invalid earlier duplicate does
 * not hide a valid later one.
 */
export const buildWebMcpToolRoute = ({
  documentId,
  tabId,
  tabOrigin,
  tools,
  name,
}: {
  readonly documentId: string;
  readonly tabId: number;
  readonly tabOrigin: string | undefined;
  readonly tools: readonly WebMcpToolDescriptor[];
  readonly name: string;
}): WebMcpToolRoute | undefined => {
  const verifiedTabOrigin = toBrowserOrigin(tabOrigin);

  if (verifiedTabOrigin === undefined || tools.length > MAX_WEB_MCP_TOOLS) {
    return undefined;
  }

  const matching = tools.filter(tool => normalizeString(tool.name) === name);

  for (const tool of matching) {
    const normalizedSchema = isBoundedWebMcpTool(tool)
      ? normalizeInputSchema(tool.inputSchema)
      : undefined;
    const origin = normalizeString(tool.origin);

    if (
      isWebMcpGatewayToolName(name) &&
      normalizedSchema !== undefined &&
      origin !== '' &&
      origin === verifiedTabOrigin
    ) {
      return {
        definitionSignature: buildWebMcpDefinitionSignature(tool),
        documentId,
        origin: verifiedTabOrigin,
        tabId,
      };
    }
  }

  return undefined;
};

export const buildWebMcpToolDefinitions = ({
  tabId,
  documentId,
  tabOrigin,
  tools,
}: {
  readonly tabId: number;
  readonly documentId: string;
  readonly tabOrigin: string | undefined;
  readonly tools: readonly WebMcpToolDescriptor[];
}): WebMcpToolBuildResult => {
  const verifiedTabOrigin = toBrowserOrigin(tabOrigin);

  if (verifiedTabOrigin === undefined) {
    return {
      routes: new Map(),
      tools: [],
    };
  }

  if (tools.length > MAX_WEB_MCP_TOOLS) {
    return {
      routes: new Map(),
      tools: [],
      warning: `WebMCP exposes ${tools.length} tools; the limit is ${MAX_WEB_MCP_TOOLS}. No WebMCP tools were enabled for this turn.`,
    };
  }

  const routes = new Map<string, WebMcpToolRoute>();
  const gatewayTools: KiloGatewayToolDefinition[] = [];
  const omittedNames: string[] = [];
  const seenNames = new Set<string>();

  for (const tool of tools) {
    const name = normalizeString(tool.name);
    const normalizedSchema = isBoundedWebMcpTool(tool)
      ? normalizeInputSchema(tool.inputSchema)
      : undefined;
    const origin = normalizeString(tool.origin);

    const hasInvalidName = !isWebMcpGatewayToolName(name) || seenNames.has(name);
    const hasUnverifiedOrigin = origin === '' || origin !== verifiedTabOrigin;

    if (hasInvalidName || normalizedSchema === undefined || hasUnverifiedOrigin) {
      omittedNames.push(name);
    } else {
      seenNames.add(name);

      const title = normalizeString(tool.title);
      const description = normalizeString(tool.description);
      const definitionSignature = buildWebMcpDefinitionSignature(tool);

      routes.set(name, {
        definitionSignature,
        documentId,
        origin: verifiedTabOrigin,
        tabId,
      });
      gatewayTools.push({
        function: {
          description: buildDescription(title, description),
          name,
          parameters: normalizedSchema,
        },
        type: 'function',
      });
    }
  }

  return {
    routes,
    tools: gatewayTools,
    ...(omittedNames.length > 0
      ? {
          warning: `Omitted ${omittedNames.length} WebMCP tool(s): ${omittedNames
            .map(name =>
              name.length > MAX_WEB_MCP_NAME_LENGTH
                ? `${name.slice(0, MAX_WEB_MCP_NAME_LENGTH)}…`
                : name
            )
            .join(', ')}.`,
        }
      : {}),
  };
};
