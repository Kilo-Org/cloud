import { z } from 'zod';
import {
  KILO_BROWSER_TOOL_NAMES,
  KILO_BROWSER_TOOL_PREFIX,
  SAFE_BROWSER_TOOL_NAMES,
} from '../../src/shared/browser-tool-contract';

export const toolMessageSchema = z.object({
  content: z.string(),
  role: z.literal('tool'),
});
export const userMessageSchema = z.object({
  content: z.string(),
  role: z.literal('user'),
});
const toolDefinitionSchema = z.object({
  function: z.object({
    name: z.unknown().optional(),
  }),
});
export const chatRequestSchema = z.object({
  messages: z.array(z.unknown()).optional(),
  model: z.string().min(1),
  tools: z.array(z.unknown()).optional(),
});
const toolResultSchema = z.object({
  value: z.number(),
});

export const getToolResultHtmlLength = (body: unknown): string => {
  const request = chatRequestSchema.safeParse(body);

  if (!request.success || request.data.messages === undefined) {
    return 'unknown';
  }

  const toolMessage = request.data.messages
    .map(message => toolMessageSchema.safeParse(message))
    .find(message => message.success);

  if (toolMessage === undefined || !toolMessage.success) {
    return 'unknown';
  }

  const toolResult = toolResultSchema.safeParse(JSON.parse(toolMessage.data.content));

  return toolResult.success ? String(toolResult.data.value) : 'unknown';
};

export const getRequestToolNames = (body: unknown): unknown[] => {
  const request = chatRequestSchema.safeParse(body);

  return request.success
    ? (request.data.tools ?? []).map(tool => {
        const parsedTool = toolDefinitionSchema.safeParse(tool);

        return parsedTool.success ? parsedTool.data.function.name : undefined;
      })
    : [];
};

// The real gateway always reports a finish_reason; a canned completion without one would look like a truncated stream and trigger the turn runner's transparent retry. Append the terminal chunk unless the fixture pins its own.
const hasFinishReason = (events: unknown[]): boolean =>
  events.some(event => JSON.stringify(event).includes('"finish_reason"'));

export const chatCompletionStreamResponse = (events: unknown[]): string => {
  const terminal = hasFinishReason(events)
    ? []
    : [{ choices: [{ delta: {}, finish_reason: 'stop' }] }];
  return `${[...events, ...terminal].map(event => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`;
};

/** The four workflow tools exposed in both modes (the dangerous-only two are added below). */
export const workflowToolNames = [
  'search_workflows',
  'get_workflow',
  'save_workflow',
  'save_memory',
];

/*
 * The model-facing browser tools are the vendored Playwright MCP contract with
 * the `playwright_` -> `kilo_` prefix rename. Safe mode exposes exactly the
 * upstream read-only entries; danger mode exposes the whole contract, both in
 * upstream order. Derived here so a contract change can never leave the
 * expectation behind the product.
 */
export const safeBrowserToolNames: readonly string[] = SAFE_BROWSER_TOOL_NAMES.map(
  name => `${KILO_BROWSER_TOOL_PREFIX}${name}`
);

export const dangerousBrowserToolNames: readonly string[] = KILO_BROWSER_TOOL_NAMES;

export type ExtensionAgentMode = 'dangerous' | 'safe';

const nonBrowserToolNames = ['web_search', 'search_memories', 'get_memory'] as const;

/**
 * The exact ordered tool list the extension sends to the gateway for a mode:
 * the mode's browser tools, the web/memory tools, then the workflow tools.
 * Shared by `mockKiloApi`'s per-request assertion and by the specs that show
 * each `kilo_` name against its `playwright_` counterpart.
 */
export const expectedToolNamesForMode = (mode: ExtensionAgentMode): string[] =>
  mode === 'dangerous'
    ? [
        ...dangerousBrowserToolNames,
        ...nonBrowserToolNames,
        ...workflowToolNames,
        'run_workflow',
        'delete_workflow',
      ]
    : [...safeBrowserToolNames, ...nonBrowserToolNames, ...workflowToolNames];

export const safeToolNames = expectedToolNamesForMode('safe');
export const dangerousToolNames = expectedToolNamesForMode('dangerous');

export const chatBodySchema = z.object({
  messages: z.array(z.unknown()).optional(),
});

export const storedMemorySchema = z
  .object({
    createdAt: z.number(),
    id: z.string(),
    note: z.string().optional(),
    pageTitle: z.string(),
    pageUrl: z.string(),
    text: z.string(),
    truncated: z.boolean().optional(),
  })
  .strip();

export const lastUserMessageContent = (body: unknown): string => {
  const parsedBody = chatBodySchema.safeParse(body);
  if (!parsedBody.success || parsedBody.data.messages === undefined) {
    return '';
  }

  const { messages } = parsedBody.data;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const parsedMessage = userMessageSchema.safeParse(messages[index]);
    if (parsedMessage.success) {
      return parsedMessage.data.content;
    }
  }

  return '';
};

export const findStoredMemoryByText = (
  value: unknown,
  text: string
): z.infer<typeof storedMemorySchema> | undefined => {
  const memories = z.array(z.unknown()).safeParse(value);
  if (!memories.success) {
    return undefined;
  }

  return memories.data
    .map(entry => storedMemorySchema.safeParse(entry))
    .find(entry => entry.success && entry.data.text === text)?.data;
};

/** List/delete labels use the first 40 chars of note-or-text. */
export const memoryListPreview = (text: string): string =>
  text.trim().replaceAll(/\s+/g, ' ').slice(0, 40);
