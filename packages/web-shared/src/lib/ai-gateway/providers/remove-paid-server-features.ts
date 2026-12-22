import type {
  GatewayRequest,
  OpenRouterPlugin,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import type { Provider } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';

// Plugins OpenRouter does not bill separately. Every other plugin id, including
// ids added later, is removed.
const FREE_PLUGIN_IDS: ReadonlySet<string> = new Set(['response-healing', 'context-compression']);

// Without a configured engine, OpenRouter parses PDFs with Mistral OCR, billed
// per page, for models that do not accept files natively.
const FREE_PDF_PARSER_PLUGIN = {
  id: 'file-parser',
  pdf: { engine: 'cloudflare-ai' },
} satisfies OpenRouterPlugin;

function isFreePlugin(plugin: unknown): plugin is OpenRouterPlugin {
  return isRecord(plugin) && typeof plugin.id === 'string' && FREE_PLUGIN_IDS.has(plugin.id);
}

function getServerToolType(tool: unknown): string | null {
  if (!isRecord(tool) || typeof tool.type !== 'string') {
    return null;
  }
  return tool.type === 'function' || tool.type === 'custom' ? null : tool.type;
}

const GENERATE_CONTENT_CLIENT_TOOL_KEY = 'functionDeclarations';

/** Gemini `generateContent` server tools are Tool keys other than `functionDeclarations`. */
function getGenerateContentServerToolKeys(tool: unknown): string[] {
  if (!isRecord(tool)) {
    return [];
  }
  return Object.keys(tool).filter(
    key => key !== GENERATE_CONTENT_CLIENT_TOOL_KEY && tool[key] !== undefined
  );
}

// An array is used as is and a single value is wrapped, so the predicate and the mutator always
// inspect the same list.
function toPluginArray(value: unknown): unknown[] {
  return value === undefined || value === null ? [] : Array.isArray(value) ? value : [value];
}

/** Whether the request asks for a plugin or server tool that a gateway bills separately. */
export function requestsPaidServerFeatures(request: GatewayRequest): boolean {
  // The request body is unvalidated client JSON, so its declared types are not trusted here.
  const body: { tools?: unknown; plugins?: unknown; web_search_options?: unknown } = request.body;
  const plugins = toPluginArray(body.plugins);
  const requestsPaidTools =
    Array.isArray(body.tools) &&
    body.tools.some(tool =>
      request.kind === 'generate_content'
        ? getGenerateContentServerToolKeys(tool).length > 0
        : getServerToolType(tool) !== null
    );
  return (
    plugins.some(plugin => !isFreePlugin(plugin)) ||
    requestsPaidTools ||
    (body.web_search_options !== undefined && body.web_search_options !== null)
  );
}

/**
 * Gateways bill plugins (web search, PDF parsing with OCR) and server tools
 * (`openrouter:*`, `vercel:*`, and aliases such as `web_search_20250305`) to
 * Kilo's account, even when the model itself is free or inference is billed to
 * the user's own key. Requests Kilo does not charge for, free-model and
 * user-BYOK requests, keep only free plugins and tools the client executes
 * itself.
 */
export function removePaidServerFeatures(
  provider: Provider,
  requestedModel: string,
  requestToMutate: GatewayRequest,
  userId: string
) {
  // The request body is unvalidated client JSON, so its declared types are not trusted here.
  const body: {
    tools?: unknown;
    tool_choice?: unknown;
    toolConfig?: unknown;
    web_search_options?: unknown;
  } = requestToMutate.body;
  const { tools, tool_choice } = body;
  const requestedPlugins = toPluginArray(requestToMutate.body.plugins);
  const keptPlugins = requestedPlugins.filter(isFreePlugin);
  const removedPluginCount = requestedPlugins.length - keptPlugins.length;
  if (provider.type === 'openrouter') keptPlugins.push(FREE_PDF_PARSER_PLUGIN);
  if (keptPlugins.length > 0) {
    requestToMutate.body.plugins = keptPlugins;
  } else {
    delete requestToMutate.body.plugins;
  }

  let removedToolCount = 0;
  if (requestToMutate.kind === 'generate_content') {
    if (Array.isArray(tools)) {
      const keptTools: unknown[] = [];
      for (const tool of tools) {
        const serverKeys = getGenerateContentServerToolKeys(tool);
        if (serverKeys.length === 0) {
          keptTools.push(tool);
          continue;
        }
        removedToolCount += serverKeys.length;
        const functionDeclarations = (tool as Record<string, unknown>)[
          GENERATE_CONTENT_CLIENT_TOOL_KEY
        ];
        if (functionDeclarations !== undefined) {
          keptTools.push({ [GENERATE_CONTENT_CLIENT_TOOL_KEY]: functionDeclarations });
        }
      }
      if (removedToolCount > 0) {
        if (keptTools.length > 0) {
          body.tools = keptTools;
        } else {
          delete body.tools;
          delete body.toolConfig;
        }
      }
    }
  } else {
    const removedToolTypes = Array.isArray(tools)
      ? tools.map(getServerToolType).filter(type => type !== null)
      : [];
    removedToolCount = removedToolTypes.length;
    if (Array.isArray(tools) && removedToolTypes.length > 0) {
      const keptTools = tools.filter(tool => getServerToolType(tool) === null);
      if (keptTools.length > 0) {
        body.tools = keptTools;
      } else {
        delete body.tools;
      }
      const forcesRemovedTool =
        isRecord(tool_choice) &&
        typeof tool_choice.type === 'string' &&
        removedToolTypes.includes(tool_choice.type);
      if (keptTools.length === 0 || forcesRemovedTool) {
        delete body.tool_choice;
      }
    }
  }

  const removedWebSearchOptions =
    body.web_search_options !== undefined && body.web_search_options !== null;
  if (removedWebSearchOptions) {
    delete body.web_search_options;
  }

  if (removedPluginCount === 0 && removedToolCount === 0 && !removedWebSearchOptions) {
    return;
  }
  console.warn(
    '[applyProviderSpecificLogic] Removed paid server features from free or BYOK request',
    {
      userId,
      model: requestedModel,
      requestKind: requestToMutate.kind,
      removedPluginCount,
      removedToolCount,
      ...(removedWebSearchOptions ? { removedWebSearchOptions: true } : {}),
    }
  );
}
