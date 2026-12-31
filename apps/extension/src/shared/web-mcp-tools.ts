/* eslint-disable max-lines -- Route resolution and the bounded discovery cache share the WebMCP tool contract with the gateway definition builder. */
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
 * A discovery result as a runtime cache returns it. `cached` is true only when
 * the value came from a cache entry, so a caller can refresh a stale lookup
 * before refusing a call on it.
 */
export interface WebMcpDiscoveryLookup extends WebMcpDiscoveryResult {
  readonly cached?: boolean | undefined;
}

export interface WebMcpDiscoveryLookupOptions {
  readonly refresh?: boolean | undefined;
}

export interface WebMcpDiscoveryCache {
  readonly discover: (
    tabId: number,
    options?: WebMcpDiscoveryLookupOptions
  ) => Promise<WebMcpDiscoveryLookup | undefined>;
  readonly invalidate: (tabId: number) => void;
  readonly clear: () => void;
}

/** Tabs one runtime keeps discovered page tools for. */
export const MAX_WEB_MCP_DISCOVERY_TABS = 32;
/** How long a cached discovery may stand in for a fresh page read. */
export const WEB_MCP_DISCOVERY_TTL_MS = 1000;
/** Most tools a page may advertise, and the most descriptors one cache entry keeps. */
export const MAX_WEB_MCP_TOOLS = 128;
/** Most descriptor UTF-16 bytes one cache entry may retain. */
export const MAX_WEB_MCP_CACHED_BYTES = 512 * 1024;

interface WebMcpDiscoveryCacheEntry {
  readonly storedAt: number;
  readonly value: WebMcpDiscoveryResult;
}

interface WebMcpInFlightDiscovery {
  cancelled: boolean;
  promise: Promise<WebMcpDiscoveryLookup | undefined>;
}

interface SelectedCachedWebMcpTools {
  readonly cacheable: boolean;
  readonly tools: WebMcpToolDescriptor[];
}

const selectCachedWebMcpTools = (
  tools: readonly WebMcpToolDescriptor[]
): SelectedCachedWebMcpTools => {
  const cached: WebMcpToolDescriptor[] = [];
  let bytes = 0;

  for (const tool of tools) {
    if (!isBoundedWebMcpTool(tool)) {
      continue;
    }

    const schema = normalizeInputSchema(tool.inputSchema);
    if (schema === undefined) {
      continue;
    }

    // Cache a normalized descriptor instead of the page's raw object so a
    // whitespace-padded JSON-string schema is not retained at its original
    // size, and charge two bytes per UTF-16 code unit.
    const normalized: WebMcpToolDescriptor = {
      description: normalizeString(tool.description),
      inputSchema: schema,
      name: normalizeString(tool.name),
      origin: normalizeString(tool.origin),
      title: normalizeString(tool.title),
    };
    const schemaText = JSON.stringify(schema) ?? '';
    const toolBytes =
      2 *
      (normalized.name.length +
        normalized.title.length +
        normalized.description.length +
        normalized.origin.length +
        schemaText.length);

    if (bytes + toolBytes > MAX_WEB_MCP_CACHED_BYTES) {
      return { cacheable: false, tools: [] };
    }

    bytes += toolBytes;
    cached.push(normalized);
  }

  return { cacheable: true, tools: cached };
};

/**
 * One bounded, short-lived discovery cache for a runtime. Entries hold no
 * caller grants: every list applies its own read scope. A navigation, tab
 * disposal or stale definition invalidates the tab's entry, and an in-flight
 * read that outlives the invalidation is returned to its caller without
 * repopulating the cache.
 */
export const createWebMcpDiscoveryCache = ({
  now = () => Date.now(),
  scriptingApi,
  tabsApi,
}: {
  readonly now?: (() => number) | undefined;
  readonly scriptingApi: BrowserScriptingApi | undefined;
  readonly tabsApi?: BrowserTabsApi | undefined;
}): WebMcpDiscoveryCache => {
  const entries = new Map<number, WebMcpDiscoveryCacheEntry>();
  const inFlight = new Map<number, WebMcpInFlightDiscovery>();

  const touch = (tabId: number, entry: WebMcpDiscoveryCacheEntry): void => {
    entries.delete(tabId);
    entries.set(tabId, entry);
  };

  const cancel = (tabId: number): void => {
    entries.delete(tabId);
    const pending = inFlight.get(tabId);

    if (pending !== undefined) {
      pending.cancelled = true;
      inFlight.delete(tabId);
    }
  };

  const pruneExpired = (currentTime: number): void => {
    for (const [tabId, entry] of entries) {
      if (currentTime - entry.storedAt >= WEB_MCP_DISCOVERY_TTL_MS) {
        entries.delete(tabId);
      }
    }
  };

  const discover = (
    tabId: number,
    options?: WebMcpDiscoveryLookupOptions
  ): Promise<WebMcpDiscoveryLookup | undefined> => {
    if (scriptingApi === undefined) {
      // eslint-disable-next-line unicorn/no-useless-undefined -- no scripting API is the absent discovery answer
      return Promise.resolve(undefined);
    }

    const currentTime = now();
    pruneExpired(currentTime);

    if (options?.refresh === true) {
      cancel(tabId);
    } else {
      const entry = entries.get(tabId);

      if (entry !== undefined) {
        if (currentTime - entry.storedAt < WEB_MCP_DISCOVERY_TTL_MS) {
          touch(tabId, entry);
          return Promise.resolve({ ...entry.value, cached: true });
        }

        entries.delete(tabId);
      }

      const pending = inFlight.get(tabId);

      if (pending !== undefined && !pending.cancelled) {
        return pending.promise;
      }
    }

    const record: WebMcpInFlightDiscovery = {
      cancelled: false,
      // eslint-disable-next-line unicorn/no-useless-undefined -- placeholder replaced before the entry enters the in-flight slot
      promise: Promise.resolve(undefined),
    };

    const promise = (async (): Promise<WebMcpDiscoveryLookup | undefined> => {
      try {
        const discovery = await discoverWebMcpToolsInTab({
          scriptingApi,
          tabId,
          ...(tabsApi === undefined ? {} : { tabsApi }),
        });

        if (!discovery.ok) {
          return undefined;
        }

        const base = {
          documentId: discovery.value.documentId,
          ...(discovery.value.tabOrigin === undefined
            ? {}
            : { tabOrigin: discovery.value.tabOrigin }),
        };
        const rawTools = discovery.value.tools;

        if (base.documentId === '' || record.cancelled) {
          return { ...base, tools: rawTools };
        }

        // The 128-tool limit applies to the page's advertised list, not to a bounded subset; an over-limit or oversized list is returned uncached so callers still enforce the raw count.
        if (rawTools.length > MAX_WEB_MCP_TOOLS) {
          return { ...base, tools: rawTools };
        }

        const selected = selectCachedWebMcpTools(rawTools);

        if (!selected.cacheable) {
          return { ...base, tools: rawTools };
        }

        const value: WebMcpDiscoveryResult = { ...base, tools: selected.tools };
        entries.delete(tabId);
        entries.set(tabId, { storedAt: now(), value });

        while (entries.size > MAX_WEB_MCP_DISCOVERY_TABS) {
          const oldest = entries.keys().next().value;

          if (oldest === undefined) {
            break;
          }

          entries.delete(oldest);
        }

        return value;
      } catch {
        return undefined;
      }
    })();

    record.promise = promise;
    inFlight.set(tabId, record);

    while (inFlight.size > MAX_WEB_MCP_DISCOVERY_TABS) {
      const oldest = inFlight.keys().next().value;

      if (oldest === undefined || oldest === tabId) {
        break;
      }

      const stale = inFlight.get(oldest);
      inFlight.delete(oldest);

      if (stale !== undefined) {
        stale.cancelled = true;
      }
    }

    return promise.finally(() => {
      if (inFlight.get(tabId) === record) {
        inFlight.delete(tabId);
      }
    });
  };

  return {
    clear: () => {
      for (const tabId of new Set([...entries.keys(), ...inFlight.keys()])) {
        cancel(tabId);
      }
    },
    discover,
    invalidate: cancel,
  };
};

/**
 * The two WebMCP hooks the page-family handlers take for
 * `browser_webmcp_list`/`browser_webmcp_call`, wired to the same injected
 * discovery/execution helpers the standalone WebMCP messages use, so the panel,
 * a workflow and a CLI agent all reach the page the same way. The execution
 * hook is signature-checked inside the page before anything runs there. Both
 * are `undefined` when the tab scripting API is missing.
 */
export interface WebMcpDispatchHooks {
  readonly webMcpDiscover:
    | ((
        tabId: number,
        options?: WebMcpDiscoveryLookupOptions
      ) => Promise<WebMcpDiscoveryLookup | undefined>)
    | undefined;
  readonly webMcpExecute: ((event: WebMcpToolCallEvent) => Promise<EvalTabResult>) | undefined;
}

export const webMcpDispatchHooks = (
  scriptingApi: BrowserScriptingApi | undefined,
  options?: {
    readonly discoveryCache?: WebMcpDiscoveryCache | undefined;
    readonly now?: (() => number) | undefined;
    readonly tabsApi?: BrowserTabsApi | undefined;
  }
): WebMcpDispatchHooks => {
  const discoveryCache =
    options?.discoveryCache ??
    createWebMcpDiscoveryCache({
      ...(options?.now === undefined ? {} : { now: options.now }),
      scriptingApi,
      ...(options?.tabsApi === undefined ? {} : { tabsApi: options.tabsApi }),
    });

  return {
    webMcpDiscover:
      scriptingApi === undefined
        ? undefined
        : (tabId: number, lookupOptions?: WebMcpDiscoveryLookupOptions) =>
            discoveryCache.discover(tabId, lookupOptions),
    webMcpExecute:
      scriptingApi === undefined
        ? undefined
        : (event: WebMcpToolCallEvent): Promise<EvalTabResult> =>
            executeWebMcpToolInTab({
              arguments: JSON.stringify(event.arguments),
              definitionSignature: event.definitionSignature,
              documentId: event.documentId,
              scriptingApi,
              tabId: event.tabId,
              toolName: event.name,
            }),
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

export type WebMcpToolResolution =
  | { readonly kind: 'route'; readonly route: WebMcpToolRoute }
  | { readonly kind: 'missing'; readonly name: string }
  | { readonly kind: 'originless'; readonly name: string }
  | {
      readonly kind: 'unreadable-origin';
      readonly claimedOrigin: string;
      readonly name: string;
    }
  | {
      readonly claimedOrigin: string;
      readonly kind: 'origin-mismatch';
      readonly name: string;
      readonly tabOrigin: string;
    };

/**
 * Resolve one requested WebMCP tool name with the same rules as
 * `buildWebMcpToolDefinitions`: the 128-tool limit, reserved and invalid names,
 * schema bounds, tab-origin matching, and duplicate-name ordering. Unrelated
 * descriptors are left untouched (their schema and metadata are never read or
 * signed), so a call costs one route rather than a full turn definition.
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
}): WebMcpToolResolution => {
  const verifiedTabOrigin = toBrowserOrigin(tabOrigin);
  let route: WebMcpToolRoute | undefined = undefined;

  if (
    verifiedTabOrigin !== undefined &&
    tools.length <= MAX_WEB_MCP_TOOLS &&
    isWebMcpGatewayToolName(name)
  ) {
    for (const tool of tools) {
      if (normalizeString(tool.name) === name) {
        const normalizedSchema = isBoundedWebMcpTool(tool)
          ? normalizeInputSchema(tool.inputSchema)
          : undefined;
        const origin = normalizeString(tool.origin);

        if (normalizedSchema !== undefined && origin !== '' && origin === verifiedTabOrigin) {
          route = {
            definitionSignature: buildWebMcpDefinitionSignature(tool),
            documentId,
            origin: verifiedTabOrigin,
            tabId,
          };
          break;
        }
      }
    }
  }

  if (route !== undefined) {
    return { kind: 'route', route };
  }

  const claimedTool = tools.find(tool => normalizeString(tool.name) === name);

  if (claimedTool === undefined) {
    return { kind: 'missing', name };
  }

  const claimedOrigin = normalizeString(claimedTool.origin);

  if (claimedOrigin.trim() === '') {
    return { kind: 'originless', name };
  }

  if (verifiedTabOrigin === undefined) {
    return { claimedOrigin, kind: 'unreadable-origin', name };
  }

  if (verifiedTabOrigin !== claimedOrigin) {
    return {
      claimedOrigin,
      kind: 'origin-mismatch',
      name,
      tabOrigin: verifiedTabOrigin,
    };
  }

  return { kind: 'missing', name };
};

export const webMcpToolResolutionError = (resolution: WebMcpToolResolution): string | undefined => {
  switch (resolution.kind) {
    case 'route': {
      return undefined;
    }
    case 'missing': {
      return `WebMCP tool "${resolution.name}" is not available. List the page's WebMCP tools first.`;
    }
    case 'originless': {
      return `WebMCP tool "${resolution.name}" does not name the origin it belongs to, so the call was refused.`;
    }
    case 'unreadable-origin': {
      return `WebMCP tool "${resolution.name}" reports origin ${resolution.claimedOrigin}, but the tab's own origin cannot be read, so the call was refused.`;
    }
    case 'origin-mismatch': {
      return `WebMCP tool "${resolution.name}" reports origin ${resolution.claimedOrigin} but runs in the tab's own document (${resolution.tabOrigin}), so the call was refused.`;
    }
  }
};

export const webMcpToolGrantRefusalError = (name: string, origin: string): string =>
  `WebMCP tool "${name}" reports origin ${origin}, but this caller has no act grant for that origin, so the call was refused.`;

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
