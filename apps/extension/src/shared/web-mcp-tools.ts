/* eslint-disable max-lines -- canonical JSON signing and gateway tool definitions share this WebMCP contract. */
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

/*
 * The signature is compared against one rebuilt inside the page, and extension
 * messaging reorders object keys, so both sides sort keys before comparing:
 * JSON key order is not part of a tool definition. Writing the canonical JSON
 * directly avoids materializing a sorted copy of the schema tree.
 */
const asArrayIndex = (key: string): number | undefined => {
  const index = Number(key);
  return Number.isInteger(index) && index >= 0 && index < 4_294_967_295 && String(index) === key
    ? index
    : undefined;
};

// Match JSON.stringify's own-property ordering over the page's sorted object: integer-index keys ascending numerically, then the rest lexicographically.
const compareCanonicalKeys = (left: string, right: string): number => {
  const leftIndex = asArrayIndex(left);
  const rightIndex = asArrayIndex(right);
  if (leftIndex !== undefined && rightIndex !== undefined) {
    return leftIndex - rightIndex;
  }
  if (leftIndex !== undefined) {
    return -1;
  }
  if (rightIndex !== undefined) {
    return 1;
  }
  return left < right ? -1 : Number(left > right);
};

const canonicalJson = (value: unknown): string | undefined => {
  if (Array.isArray(value)) {
    const entries: string[] = [];
    for (const entry of value) {
      entries.push(canonicalJson(entry) ?? 'null');
    }
    return `[${entries.join(',')}]`;
  }

  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- the descriptor's schema travels as untyped tool data, so this is the boundary that decides whether to serialize it as JSON.
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }

  const entries: string[] = [];
  const sortedEntries = Object.entries(value).toSorted(([left], [right]) =>
    compareCanonicalKeys(left, right)
  );
  for (const [key, entry] of sortedEntries) {
    const serialized = canonicalJson(entry);
    if (serialized !== undefined) {
      entries.push(`${JSON.stringify(key)}:${serialized}`);
    }
  }
  return `{${entries.join(',')}}`;
};

const serializeDefinitionSignature = ({
  description,
  inputSchema,
  name,
  origin,
  title,
}: {
  readonly description: string;
  readonly inputSchema: Record<string, unknown> | undefined;
  readonly name: string;
  readonly origin: string;
  readonly title: string;
}): string => {
  const schema = canonicalJson(inputSchema) ?? 'null';

  return `[${JSON.stringify(name)},${JSON.stringify(title)},${JSON.stringify(description)},${JSON.stringify(origin)},${schema}]`;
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
  serializeDefinitionSignature({
    description: normalizeString(description),
    inputSchema: normalizeInputSchema(inputSchema),
    name: normalizeString(name),
    origin: normalizeString(origin),
    title: normalizeString(title),
  });

export const buildWebMcpToolDefinitions = ({
  tabId,
  documentId,
  tabOrigin,
  tools,
  onlyToolName,
}: {
  readonly tabId: number;
  readonly documentId: string;
  readonly tabOrigin: string | undefined;
  readonly tools: readonly WebMcpToolDescriptor[];
  /** When set, only descriptors with this name are read and built; the page gates still run first. */
  readonly onlyToolName?: string | undefined;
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
  const selectedTools =
    onlyToolName === undefined ? tools : tools.filter(tool => tool.name === onlyToolName);

  for (const tool of selectedTools) {
    const name = normalizeString(tool.name);
    const normalized = normalizeBoundedWebMcpTool(tool, name);
    const origin = normalizeString(tool.origin);

    const hasInvalidName = !isWebMcpGatewayToolName(name) || seenNames.has(name);
    const hasUnverifiedOrigin = origin === '' || origin !== verifiedTabOrigin;

    if (!normalized.bounded || hasInvalidName || hasUnverifiedOrigin) {
      omittedNames.push(name);
    } else {
      seenNames.add(name);

      const { description, schema, title } = normalized;
      const definitionSignature = serializeDefinitionSignature({
        description,
        inputSchema: schema,
        name,
        origin,
        title,
      });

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
          parameters: schema,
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
