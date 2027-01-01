/* eslint-disable max-lines -- WebMCP tool definitions, route resolution, discovery cache, and dispatch hooks share one bounded descriptor contract */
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
  readonly refresh?: boolean | undefined;
}

export type WebMcpDiscover = (
  tabId: number,
  options?: WebMcpDiscoverOptions
) => Promise<WebMcpDiscoveryResult | undefined>;

export interface WebMcpDispatchHooks {
  readonly webMcpDiscover: WebMcpDiscover | undefined;
  readonly webMcpExecute: ((event: WebMcpToolCallEvent) => Promise<EvalTabResult>) | undefined;
}

export const DEFAULT_WEB_MCP_CACHE_TTL_MS = 5000;
export const DEFAULT_WEB_MCP_CACHE_MAX_ENTRIES = 32;

interface CachedWebMcpDiscovery {
  readonly discovery: WebMcpDiscoveryResult;
  readonly expiresAt: number;
}

interface WebMcpDiscoveryTabState {
  entry?: CachedWebMcpDiscovery | undefined;
  inFlight?: Promise<WebMcpDiscoveryResult | undefined> | undefined;
}

export interface WebMcpDiscoveryCache {
  readonly discover: WebMcpDiscover;
  readonly invalidateTab: (tabId: number) => void;
  readonly invalidateDocument: (tabId: number, documentId: string) => void;
  readonly invalidateOnExecutionFailure: (tabId: number, documentId: string, error: string) => void;
}

const isStaleWebMcpExecutionError = (error: string): boolean =>
  error.includes('changed; refresh the page tools.') ||
  error.includes('WebMCP is not available in this document.') ||
  error.startsWith('WebMCP tool execution failed') ||
  (error.startsWith('WebMCP tool "') && error.endsWith('" is not available.'));

/**
 * Bounded per-tab discovery cache shared by runtime dispatch and agent
 * preflight. Entries are tied to the tab's document, expire after a short TTL,
 * and never store a failed or document-less discovery. Invalidation drops the
 * tab's state so an in-flight discovery that started before it cannot
 * repopulate the cache after it resolves.
 */
export const createWebMcpDiscoveryCache = ({
  scriptingApi,
  now = Date.now,
  maxEntries = DEFAULT_WEB_MCP_CACHE_MAX_ENTRIES,
  ttlMs = DEFAULT_WEB_MCP_CACHE_TTL_MS,
}: {
  readonly scriptingApi: BrowserScriptingApi | undefined;
  readonly now?: () => number;
  readonly maxEntries?: number;
  readonly ttlMs?: number;
}): WebMcpDiscoveryCache => {
  const states = new Map<number, WebMcpDiscoveryTabState>();
  const entryLimit = Math.max(1, maxEntries);

  const entryCount = (): number => {
    let count = 0;

    for (const state of states.values()) {
      if (state.entry !== undefined) {
        count += 1;
      }
    }

    return count;
  };

  const evictForCapacity = (currentTime: number): void => {
    for (const [tabId, state] of states) {
      if (entryCount() < entryLimit) {
        break;
      }

      if (state.entry !== undefined && state.entry.expiresAt <= currentTime) {
        state.entry = undefined;

        if (state.inFlight === undefined) {
          states.delete(tabId);
        }
      }
    }

    while (entryCount() >= entryLimit) {
      let evicted = false;

      for (const [tabId, state] of states) {
        if (state.entry !== undefined) {
          state.entry = undefined;

          if (state.inFlight === undefined) {
            states.delete(tabId);
          }

          evicted = true;
          break;
        }
      }

      if (!evicted) {
        return;
      }
    }
  };

  const discover: WebMcpDiscover = async (tabId, options) => {
    if (scriptingApi === undefined) {
      return;
    }

    if (options?.refresh === true) {
      states.delete(tabId);
    }

    const existingState = states.get(tabId);
    const state: WebMcpDiscoveryTabState = existingState ?? {};

    if (existingState === undefined) {
      states.set(tabId, state);
    }

    const cached = state.entry;

    if (cached !== undefined) {
      if (now() < cached.expiresAt) {
        return cached.discovery;
      }

      state.entry = undefined;
    }

    if (state.inFlight !== undefined) {
      const { inFlight } = state;
      const result = await inFlight;

      return result;
    }

    const promise = (async (): Promise<WebMcpDiscoveryResult | undefined> => {
      try {
        const result = await discoverWebMcpToolsInTab({ scriptingApi, tabId });

        if (!result.ok) {
          return undefined;
        }

        const { value } = result;

        if (value.documentId !== '' && states.get(tabId) === state) {
          evictForCapacity(now());
          state.entry = { discovery: value, expiresAt: now() + ttlMs };
        }

        return value;
      } catch {
        return undefined;
      } finally {
        if (states.get(tabId) === state) {
          state.inFlight = undefined;

          if (state.entry === undefined) {
            states.delete(tabId);
          }
        }
      }
    })();

    state.inFlight = promise;
    return promise;
  };

  const invalidateDocument = (tabId: number, documentId: string): void => {
    const state = states.get(tabId);

    if (state === undefined) {
      return;
    }

    if (state.entry !== undefined && state.entry.discovery.documentId !== documentId) {
      return;
    }

    states.delete(tabId);
  };

  return {
    discover,
    invalidateDocument,
    invalidateOnExecutionFailure: (tabId, documentId, error) => {
      if (isStaleWebMcpExecutionError(error)) {
        invalidateDocument(tabId, documentId);
      }
    },
    invalidateTab: tabId => {
      states.delete(tabId);
    },
  };
};

export const webMcpDispatchHooks = (
  scriptingApi: BrowserScriptingApi | undefined,
  options?: { readonly cache?: WebMcpDiscoveryCache | undefined }
): WebMcpDispatchHooks => {
  if (scriptingApi === undefined) {
    return { webMcpDiscover: undefined, webMcpExecute: undefined };
  }

  const cache = options?.cache ?? createWebMcpDiscoveryCache({ scriptingApi });

  return {
    webMcpDiscover: (tabId, discoverOptions) => cache.discover(tabId, discoverOptions),
    webMcpExecute: async (event: WebMcpToolCallEvent): Promise<EvalTabResult> => {
      const result = await executeWebMcpToolInTab({
        arguments: JSON.stringify(event.arguments),
        definitionSignature: event.definitionSignature,
        documentId: event.documentId,
        scriptingApi,
        tabId: event.tabId,
        toolName: event.name,
      });

      if (!result.ok) {
        cache.invalidateOnExecutionFailure(event.tabId, event.documentId, result.error);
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
 * Resolves only the requested tool's route, validating and signing its own
 * descriptor. Descriptors with another name are skipped without reading their
 * schema, while the tool-count limit and every route rule match
 * `buildWebMcpToolDefinitions`.
 */
export const resolveWebMcpToolRoute = ({
  documentId,
  name,
  tabId,
  tabOrigin,
  tools,
}: {
  readonly documentId: string;
  readonly name: string;
  readonly tabId: number;
  readonly tabOrigin: string | undefined;
  readonly tools: readonly WebMcpToolDescriptor[];
}): WebMcpToolRoute | undefined => {
  const verifiedTabOrigin = toBrowserOrigin(tabOrigin);

  if (verifiedTabOrigin === undefined || tools.length > MAX_WEB_MCP_TOOLS) {
    return undefined;
  }

  const requestedName = normalizeString(name);

  if (requestedName.length > MAX_WEB_MCP_NAME_LENGTH || !isWebMcpGatewayToolName(requestedName)) {
    return undefined;
  }

  for (const tool of tools) {
    if (normalizeString(tool.name) === requestedName) {
      const normalizedSchema = isBoundedWebMcpTool(tool)
        ? normalizeInputSchema(tool.inputSchema)
        : undefined;
      const origin = normalizeString(tool.origin);

      if (normalizedSchema !== undefined && origin !== '' && origin === verifiedTabOrigin) {
        return {
          definitionSignature: buildWebMcpDefinitionSignature(tool),
          documentId,
          origin: verifiedTabOrigin,
          tabId,
        };
      }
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
