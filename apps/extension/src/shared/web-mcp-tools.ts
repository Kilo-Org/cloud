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
  normalizeBoundedWebMcpTool,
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
export interface WebMcpDispatchHooks {
  readonly webMcpDiscover:
    | ((tabId: number) => Promise<WebMcpDiscoveryResult | undefined>)
    | undefined;
  readonly webMcpExecute: ((event: WebMcpToolCallEvent) => Promise<EvalTabResult>) | undefined;
}

export const webMcpDispatchHooks = (
  scriptingApi: BrowserScriptingApi | undefined
): WebMcpDispatchHooks => ({
  webMcpDiscover:
    scriptingApi === undefined
      ? undefined
      : async (tabId: number): Promise<WebMcpDiscoveryResult | undefined> => {
          const discovery = await discoverWebMcpToolsInTab({ scriptingApi, tabId });

          return discovery.ok ? discovery.value : undefined;
        },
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
});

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

// JSON.stringify enumerates integer-index keys first in ascending numeric order.
const arrayIndexKey = (key: string): number => {
  const index = Number(key);

  return index >= 0 && index <= 4_294_967_294 && String(index) === key
    ? index
    : Number.MAX_SAFE_INTEGER;
};

const compareCanonicalKeys = (left: string, right: string): number => {
  const leftOrder = arrayIndexKey(left);
  const rightOrder = arrayIndexKey(right);

  return leftOrder - rightOrder || (left < right ? -1 : Number(left > right));
};

/*
 * The signature is compared against one rebuilt inside the page, and extension
 * messaging reorders object keys, so both sides sort keys before comparing.
 * This emits the sorted JSON directly instead of deep-copying the schema graph.
 */
const canonicalizeJson = (value: unknown): string | undefined => {
  if (Array.isArray(value)) {
    const entries: string[] = [];

    for (const entry of value) {
      entries.push(canonicalizeJson(entry) ?? 'null');
    }

    return `[${entries.join(',')}]`;
  }

  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- the descriptor's schema travels as untyped tool data, so this is the boundary that decides whether to canonicalize it.
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }

  const entries: string[] = [];

  for (const [key, entry] of Object.entries(value).toSorted(([left], [right]) =>
    compareCanonicalKeys(left, right)
  )) {
    const serialized = canonicalizeJson(entry);

    if (serialized !== undefined) {
      entries.push(`${JSON.stringify(key)}:${serialized}`);
    }
  }

  return `{${entries.join(',')}}`;
};

const buildNormalizedWebMcpDefinitionSignature = (
  definition: readonly [string, string, string, string, Record<string, unknown> | undefined]
): string => canonicalizeJson(definition) ?? 'null';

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
  buildNormalizedWebMcpDefinitionSignature([
    normalizeString(name),
    normalizeString(title),
    normalizeString(description),
    normalizeString(origin),
    normalizeInputSchema(inputSchema),
  ]);

export const buildWebMcpToolDefinitions = ({
  tabId,
  documentId,
  tabOrigin,
  tools,
  toolName,
}: {
  readonly tabId: number;
  readonly documentId: string;
  readonly tabOrigin: string | undefined;
  readonly tools: readonly WebMcpToolDescriptor[];
  readonly toolName?: string;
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

    if (toolName === undefined || name === toolName) {
      const normalized = normalizeBoundedWebMcpTool(tool, name);
      const hasInvalidName = !isWebMcpGatewayToolName(name) || seenNames.has(name);
      const hasUnverifiedOrigin =
        normalized === undefined ||
        normalized.origin === '' ||
        normalized.origin !== verifiedTabOrigin;

      if (normalized === undefined || hasInvalidName || hasUnverifiedOrigin) {
        omittedNames.push(name);
      } else {
        seenNames.add(name);

        const definitionSignature = buildNormalizedWebMcpDefinitionSignature([
          normalized.name,
          normalized.title,
          normalized.description,
          normalized.origin,
          normalized.inputSchema,
        ]);

        routes.set(name, {
          definitionSignature,
          documentId,
          origin: verifiedTabOrigin,
          tabId,
        });
        gatewayTools.push({
          function: {
            description: buildDescription(normalized.title, normalized.description),
            name,
            parameters: normalized.inputSchema,
          },
          type: 'function',
        });
      }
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
