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

/** Gemini `generateContent` server tools are Tool keys other than `functionDeclarations`. */
function getGenerateContentServerToolKeys(tool: unknown): string[] {
  if (!isRecord(tool)) {
    return [];
  }
  return Object.keys(tool).filter(key => key !== 'functionDeclarations' && tool[key] !== undefined);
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

function stripGatewayFeatures(provider: Provider, requestToMutate: GatewayRequest) {
  // The request body is unvalidated client JSON, so its declared types are not trusted here.
  const body: { tools?: unknown; tool_choice?: unknown } = requestToMutate.body;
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

  if (requestToMutate.kind === 'generate_content' || !Array.isArray(tools)) {
    return { removedPluginCount, removedToolCount: 0 };
  }
  const removedToolTypes = tools.map(getServerToolType).filter(type => type !== null);
  if (removedToolTypes.length > 0) {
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
  return { removedPluginCount, removedToolCount: removedToolTypes.length };
}

function stripGeminiBuiltIns(body: { tools?: unknown; toolConfig?: unknown }): number {
  if (!Array.isArray(body.tools)) return 0;
  let removedToolCount = 0;
  const keptTools: unknown[] = [];
  for (const tool of body.tools) {
    const serverKeys = getGenerateContentServerToolKeys(tool);
    if (serverKeys.length === 0) {
      keptTools.push(tool);
      continue;
    }
    removedToolCount += serverKeys.length;
    if (isRecord(tool) && tool.functionDeclarations !== undefined) {
      keptTools.push({ functionDeclarations: tool.functionDeclarations });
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
  return removedToolCount;
}

function logRemoval(
  model: string,
  requestKind: GatewayRequest['kind'],
  userId: string,
  removed: {
    removedPluginCount: number;
    removedToolCount: number;
    removedWebSearchOptions?: boolean;
  }
) {
  if (!removed.removedPluginCount && !removed.removedToolCount && !removed.removedWebSearchOptions)
    return;
  console.warn('[applyProviderSpecificLogic] Removed paid server features', {
    userId,
    model,
    requestKind,
    ...removed,
  });
}

export function removePaidPluginsAndTypedTools(
  provider: Provider,
  requestedModel: string,
  requestToMutate: GatewayRequest,
  userId: string
) {
  const removed = stripGatewayFeatures(provider, requestToMutate);
  logRemoval(requestedModel, requestToMutate.kind, userId, removed);
}

/** Free models also restrict native Gemini tools and web search options. */
export function removePaidServerFeatures(
  provider: Provider,
  requestedModel: string,
  requestToMutate: GatewayRequest,
  userId: string
) {
  const removed = stripGatewayFeatures(provider, requestToMutate);
  if (requestToMutate.kind === 'generate_content') {
    removed.removedToolCount = stripGeminiBuiltIns(requestToMutate.body);
  }
  const { body } = requestToMutate;
  const removedWebSearchOptions = 'web_search_options' in body && body.web_search_options != null;
  if (removedWebSearchOptions) delete body.web_search_options;
  logRemoval(requestedModel, requestToMutate.kind, userId, {
    ...removed,
    ...(removedWebSearchOptions ? { removedWebSearchOptions: true } : {}),
  });
}
