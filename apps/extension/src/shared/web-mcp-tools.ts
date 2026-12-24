import { z } from 'zod';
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

const MAX_WEB_MCP_NAME_LENGTH = 128;
const MAX_WEB_MCP_TITLE_LENGTH = 1000;
const MAX_WEB_MCP_DESCRIPTION_LENGTH = 10_000;
const MAX_WEB_MCP_SCHEMA_LENGTH = 50_000;
const MAX_WEB_MCP_SCHEMA_DEPTH = 32;
const MAX_WEB_MCP_SCHEMA_NODES = 5000;

/** Whether a page's schema is small and shallow enough to walk recursively; the check itself never recurses. */
const isBoundedSchema = (inputSchema: unknown): boolean => {
  const text = z.string().safeParse(inputSchema);

  if (text.success && text.data.length > MAX_WEB_MCP_SCHEMA_LENGTH) {
    return false;
  }

  const stack: { readonly depth: number; readonly value: unknown }[] = [
    { depth: 0, value: normalizeInputSchema(inputSchema) },
  ];
  let nodes = 0;
  let length = 0;

  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    const { depth, value } = entry;

    nodes += 1;

    if (nodes > MAX_WEB_MCP_SCHEMA_NODES || depth > MAX_WEB_MCP_SCHEMA_DEPTH) {
      return false;
    }

    if (value instanceof Object) {
      for (const [key, child] of Object.entries(value)) {
        length += key.length;
        stack.push({ depth: depth + 1, value: child });
      }
    } else {
      length += String(value).length;
    }

    if (length > MAX_WEB_MCP_SCHEMA_LENGTH) {
      return false;
    }
  }

  return true;
};

/**
 * Whether a page's tool definition fits what one turn can carry. An oversized
 * one is left out whole: a shortened definition would no longer match the
 * signature the page's own copy is checked against.
 */
export const isBoundedWebMcpTool = (tool: WebMcpToolDescriptor): boolean =>
  normalizeString(tool.name).length <= MAX_WEB_MCP_NAME_LENGTH &&
  normalizeString(tool.title).length <= MAX_WEB_MCP_TITLE_LENGTH &&
  normalizeString(tool.description).length <= MAX_WEB_MCP_DESCRIPTION_LENGTH &&
  isBoundedSchema(tool.inputSchema);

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

const stringSchema = z.string();
const jsonRecordSchema = z.record(z.string(), z.unknown());

const normalizeString = (value: unknown): string => {
  const result = stringSchema.safeParse(value);
  return result.success ? result.data : '';
};

const normalizeInputSchema = (inputSchema: unknown): Record<string, unknown> | undefined => {
  let schema: unknown = inputSchema;

  const asString = stringSchema.safeParse(schema);
  if (asString.success) {
    try {
      schema = JSON.parse(asString.data) as unknown;
    } catch {
      return undefined;
    }
  }

  const asRecord = jsonRecordSchema.safeParse(schema);
  return asRecord.success ? asRecord.data : undefined;
};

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
