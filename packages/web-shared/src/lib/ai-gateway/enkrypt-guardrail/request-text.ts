import type Anthropic from '@anthropic-ai/sdk';
import type OpenAI from 'openai';
import {
  ReasoningDetailType,
  type ReasoningDetailUnion,
} from '@kilocode/web-shared/lib/ai-gateway/custom-llm/reasoning-details';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';
import type {
  GatewayGenerateContentRequest,
  GatewayMessagesRequest,
  GeminiContent,
  GeminiPart,
  GeminiTool,
  GatewayRequest,
  GatewayResponsesRequest,
  MessageWithReasoning,
  OpenRouterChatCompletionRequest,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

type Text = string | null | undefined;

/**
 * Model-visible text with a header naming who wrote it and what it is, such as `user`,
 * `tool result`, or `assistant tool call: read_file`. Null `texts` marks content that is never
 * scanned, such as an image, so the scan still shows that it was there.
 */
type Piece = { header: string; texts: Text[] | null };

/** Takes an array, not rest parameters: a tool result can have more lines than a call takes. */
function piece(header: string, texts: Text[]): Piece {
  return { header, texts };
}

function omitted(header: string): Piece {
  return { header, texts: null };
}

/**
 * One scanned unit of a request. `body` is null for omitted content, such as an attachment, which
 * is represented only by its header.
 */
export type RequestSegment = { header: string; body: string | null };

/**
 * One tool definition, or the request's response or output format, which constrains the model's
 * output like a tool's schema does. Each is scanned and cached on its own.
 */
export type RequestToolDefinition = {
  kind: 'tool' | 'response_format';
  /** The tool's name; null for a response format or a tool without one. */
  name: string | null;
  segments: RequestSegment[];
};

/**
 * A request in three parts, each scanned on its own, with the verdict of every segment cached on
 * its own. `tools` holds tool definitions and response formats, which rarely change within a
 * session; each is scanned by its own calls, so a detection is reported for its tool. `system` is
 * the system prompt. `conversation` is the message history, which grows request by request.
 */
export type RequestScanParts = {
  tools: RequestToolDefinition[];
  system: RequestSegment[];
  conversation: RequestSegment[];
};

/** Tool inputs and schemas are scanned as the JSON the model reads. */
function jsonText(value: unknown): Text {
  if (typeof value === 'string') return value;
  if (value === null || typeof value !== 'object') return undefined;
  return JSON.stringify(value);
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/**
 * Clients can send part, item, and tool types newer than the SDK types. Rather than dropping them,
 * scan the fields that carry model-visible text across the APIs, under a header naming the type.
 */
function unrecognized(role: string | null, value: never): Piece[] {
  const type = jsonType(value);
  return [piece(role ? `${role} ${type}` : type, jsonTexts(value))];
}

function jsonType(value: JsonValue): string {
  return typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof value.type === 'string'
    ? value.type
    : 'content';
}

function unknownList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringList(value: unknown): string[] {
  return unknownList(value).flatMap(each => (typeof each === 'string' ? [each] : []));
}

function jsonTexts(value: JsonValue | undefined): Text[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(jsonTexts);
  if (typeof value !== 'object' || value === null) return [];
  return [
    ...jsonTexts(value.name),
    ...jsonTexts(value.description),
    ...jsonTexts(value.text),
    ...jsonTexts(value.content),
  ];
}

function toolCall(role: string, name: Text, input: Text): Piece {
  return piece(name ? `${role} tool call: ${name}` : `${role} tool call`, [input]);
}

function toolDefinition(name: Text, texts: Text[]): Piece {
  return piece(name ? `tool definition: ${name}` : 'tool definition', texts);
}

/** The pieces of one `RequestToolDefinition`. */
type ToolPieces = { kind: RequestToolDefinition['kind']; name: string | null; pieces: Piece[] };

function toolPieces(name: Text, pieces: Piece[]): ToolPieces {
  return { kind: 'tool', name: name || null, pieces };
}

function responseFormatPieces(texts: Text[]): ToolPieces {
  return { kind: 'response_format', name: null, pieces: [piece('response format', texts)] };
}

function namedFile(header: string, filename: Text): Piece {
  return omitted(filename ? `${header} "${filename}"` : header);
}

type ChatContentPart =
  | OpenAI.Chat.ChatCompletionContentPart
  | OpenAI.Chat.ChatCompletionContentPartRefusal;

function chatPartPieces(role: string, part: ChatContentPart): Piece[] {
  switch (part.type) {
    case 'text':
      return [piece(role, [typeof part.text === 'string' ? part.text : jsonText(part.text)])];
    case 'refusal':
      return [
        piece(`${role} refusal`, [
          typeof part.refusal === 'string' ? part.refusal : jsonText(part.refusal),
        ]),
      ];
    case 'image_url':
      return [omitted(`${role} image`)];
    case 'input_audio':
      return [omitted(`${role} audio`)];
    case 'file': {
      const file: unknown = part.file;
      const filename =
        isRecord(file) && typeof file.filename === 'string' ? file.filename : undefined;
      return [namedFile(`${role} file`, filename)];
    }
    default:
      return unrecognized(role, part);
  }
}

function chatContentPieces(role: string, content: unknown): Piece[] {
  if (typeof content === 'string') return [piece(role, [content])];
  if (content == null) return [];
  if (!Array.isArray(content)) {
    const text = jsonText(content);
    return text === undefined ? [] : [piece(role, [text])];
  }
  return content.flatMap(part => {
    if (typeof part === 'string') return [piece(`${role} content`, [part])];
    if (!isRecord(part)) return [];
    return chatPartPieces(role, part as unknown as ChatContentPart);
  });
}

/** Summaries restate the raw reasoning, and encrypted reasoning cannot be read. */
function reasoningDetailTexts(detail: ReasoningDetailUnion): Text[] {
  switch (detail.type) {
    case ReasoningDetailType.Text:
      return [detail.text];
    case ReasoningDetailType.Summary:
    case ReasoningDetailType.Encrypted:
      return [];
    default:
      return jsonTexts(detail satisfies never);
  }
}

/** Providers often send the same reasoning in several fields, so identical copies are scanned once. */
function chatReasoning(message: MessageWithReasoning): Piece {
  const texts = [
    message.reasoning,
    message.reasoning_content,
    (message.reasoning_details ?? []).flatMap(reasoningDetailTexts).join(''),
  ].map(text => text?.trim());
  return piece('assistant reasoning', [...new Set(texts)]);
}

function chatToolCallPiece(call: OpenAI.Chat.ChatCompletionMessageToolCall): Piece[] {
  switch (call.type) {
    case 'function':
      return [toolCall('assistant', call.function.name, call.function.arguments)];
    case 'custom':
      return [toolCall('assistant', call.custom.name, call.custom.input)];
    default:
      return unrecognized('assistant', call);
  }
}

type ChatMessage = OpenAI.Chat.ChatCompletionMessageParam & MessageWithReasoning;

function chatMessageItems(message: ChatMessage): Item[] {
  switch (message.role) {
    case 'tool':
      return [chatContentPieces('tool result', message.content)];
    case 'function':
      return [[piece(`function result: ${message.name}`, [message.content])]];
    case 'system':
    case 'developer':
    case 'user':
      return [chatContentPieces(message.role, message.content)];
    case 'assistant':
      return [
        [chatReasoning(message)],
        chatContentPieces('assistant', message.content),
        [piece('assistant refusal', [message.refusal])],
        ...(message.function_call
          ? [[toolCall('assistant', message.function_call.name, message.function_call.arguments)]]
          : []),
        ...(message.tool_calls ?? []).map(chatToolCallPiece),
      ];
    default:
      return [unrecognized(null, message)];
  }
}

function chatFunctionDefinitionPieces(fn: OpenAI.FunctionDefinition): ToolPieces {
  return toolPieces(fn.name, [toolDefinition(fn.name, [fn.description, jsonText(fn.parameters)])]);
}

function chatToolDefinitionPieces(tool: OpenAI.Chat.ChatCompletionTool): ToolPieces {
  switch (tool.type) {
    case 'function':
      return chatFunctionDefinitionPieces(tool.function);
    case 'custom': {
      const { format } = tool.custom;
      return toolPieces(tool.custom.name, [
        toolDefinition(tool.custom.name, [
          tool.custom.description,
          format?.type === 'grammar' ? format.grammar.definition : undefined,
        ]),
      ]);
    }
    default:
      return toolPieces(null, unrecognized('tool definition', tool));
  }
}

function chatResponseFormatPieces(
  format: OpenRouterChatCompletionRequest['response_format']
): ToolPieces[] {
  if (format?.type !== 'json_schema') return [];
  const { name, description, schema } = format.json_schema;
  return [responseFormatPieces([name, description, jsonText(schema)])];
}

function isInstructionRole(role: unknown): boolean {
  return role === 'system' || role === 'developer';
}

/** The system prompt is the run of system and developer messages that opens the conversation. */
function leadingInstructionCount<T>(items: readonly T[], isInstruction: (item: T) => boolean) {
  const index = items.findIndex(item => !isInstruction(item));
  return index === -1 ? items.length : index;
}

function chatCompletionsParts(body: OpenRouterChatCompletionRequest): ScanPieces {
  const instructions = leadingInstructionCount(body.messages, message =>
    isInstructionRole(message.role)
  );
  return {
    tools: [
      ...(body.tools ?? []).map(chatToolDefinitionPieces),
      ...(body.functions ?? []).map(chatFunctionDefinitionPieces),
      ...chatResponseFormatPieces(body.response_format),
    ],
    system: body.messages.slice(0, instructions).flatMap(chatMessageItems),
    conversation: [
      ...body.messages.slice(instructions).flatMap(chatMessageItems),
      ...(body.prediction ? [chatContentPieces('prediction', body.prediction.content)] : []),
    ],
  };
}

/** No longer in the SDK types, but clients can still send it. */
type MidConversationSystemBlock = {
  type: 'mid_conv_system';
  content: Anthropic.Beta.BetaTextBlockParam[];
};

type AnthropicBlock = Anthropic.Beta.BetaContentBlockParam | MidConversationSystemBlock;

function anthropicTextBlocksTexts(blocks: Anthropic.Beta.BetaTextBlockParam[]): Text[] {
  return blocks.map(block => block.text);
}

function anthropicDocumentPieces(
  header: string,
  document: Anthropic.Beta.BetaRequestDocumentBlock
): Piece[] {
  const { source } = document;
  const texts: Text[] = [document.title, document.context];
  switch (source.type) {
    case 'text':
      return [piece(header, [...texts, source.data])];
    case 'content':
      return [
        piece(header, [
          ...texts,
          ...(typeof source.content === 'string'
            ? [source.content]
            : source.content.map(part => (part.type === 'text' ? part.text : undefined))),
        ]),
        ...(typeof source.content === 'string'
          ? []
          : source.content.flatMap(part =>
              part.type === 'image' ? [omitted(`${header} image`)] : []
            )),
      ];
    default:
      return [piece(header, texts), omitted(header)];
  }
}

function anthropicSearchResultPiece(
  header: string,
  result: Anthropic.Beta.BetaSearchResultBlockParam
): Piece {
  return piece(header, [result.title, ...anthropicTextBlocksTexts(result.content)]);
}

type AnthropicToolResultContent = NonNullable<Anthropic.Beta.BetaToolResultBlockParam['content']>;

function anthropicToolResultPieces(content: AnthropicToolResultContent | undefined): Piece[] {
  const header = 'tool result';
  if (typeof content === 'string') return [piece(header, [content])];
  return (content ?? []).flatMap(part => {
    switch (part.type) {
      case 'text':
        return [piece(header, [part.text])];
      case 'document':
        return anthropicDocumentPieces(`${header} document`, part);
      case 'search_result':
        return [anthropicSearchResultPiece(`${header} search result`, part)];
      case 'image':
        return [omitted(`${header} image`)];
      case 'tool_reference':
        return [];
      case 'browser_state':
        // Tab titles and URLs come from the pages the model browsed.
        return [
          piece(`${header} browser state`, [
            jsonText({ tabs: part.tabs, state_changes: part.state_changes }),
          ]),
        ];
      default:
        return unrecognized(header, part);
    }
  });
}

function anthropicCodeExecutionPieces(
  result:
    | Anthropic.Beta.BetaCodeExecutionToolResultBlockParam['content']
    | Anthropic.Beta.BetaBashCodeExecutionToolResultBlockParam['content']
): Piece[] {
  const header = 'code execution result';
  switch (result.type) {
    case 'code_execution_result':
    case 'bash_code_execution_result':
      return [piece(header, [result.stdout, result.stderr])];
    case 'encrypted_code_execution_result':
      return [piece(header, [result.stderr])];
    case 'code_execution_tool_result_error':
    case 'bash_code_execution_tool_result_error':
      return [];
    default:
      return unrecognized(header, result);
  }
}

function anthropicTextEditorPieces(
  result: Anthropic.Beta.BetaTextEditorCodeExecutionToolResultBlockParam['content']
): Piece[] {
  const header = 'text editor result';
  switch (result.type) {
    case 'text_editor_code_execution_view_result':
      return [piece(header, [result.content])];
    case 'text_editor_code_execution_str_replace_result':
      return [piece(header, result.lines ?? [])];
    case 'text_editor_code_execution_tool_result_error':
      return [piece(header, [result.error_message])];
    case 'text_editor_code_execution_create_result':
      return [];
    default:
      return unrecognized(header, result);
  }
}

function anthropicBlockPieces(role: string, block: AnthropicBlock): Piece[] {
  switch (block.type) {
    case 'text':
      return [piece(role, [block.text])];
    case 'thinking':
      return [piece(`${role} reasoning`, [block.thinking])];
    case 'tool_use':
    case 'server_tool_use':
    case 'mcp_tool_use':
      return [toolCall(role, block.name, jsonText(block.input))];
    case 'document':
      return anthropicDocumentPieces(`${role} document`, block);
    case 'compaction':
      return [piece('compaction summary', [block.content])];
    case 'mid_conv_system':
      return [piece('system', anthropicTextBlocksTexts(block.content))];
    case 'tool_result':
    case 'mcp_tool_result':
      return anthropicToolResultPieces(block.content);
    case 'search_result':
      return [anthropicSearchResultPiece(`${role} search result`, block)];
    case 'web_search_tool_result':
      return Array.isArray(block.content)
        ? [
            piece(
              'web search result',
              block.content.map(result => result.title)
            ),
          ]
        : [];
    case 'web_fetch_tool_result':
      return block.content.type === 'web_fetch_result'
        ? anthropicDocumentPieces('web fetch result', block.content.content)
        : [];
    case 'code_execution_tool_result':
    case 'bash_code_execution_tool_result':
      return anthropicCodeExecutionPieces(block.content);
    case 'text_editor_code_execution_tool_result':
      return anthropicTextEditorPieces(block.content);
    case 'tool_search_tool_result':
      return block.content.type === 'tool_search_tool_result_error'
        ? [piece('tool search result', [block.content.error_message])]
        : [];
    case 'advisor_tool_result':
      return block.content.type === 'advisor_result'
        ? [piece('advisor result', [block.content.text])]
        : [];
    case 'image':
      return [omitted(`${role} image`)];
    case 'container_upload':
      return [omitted(`${role} file`)];
    case 'redacted_thinking':
    case 'fallback':
      return [];
    case 'mcp_tool_listing':
      return block.tools.map(tool =>
        toolDefinition(tool.name, [tool.description, jsonText(tool.input_schema)])
      );
    case 'tool_addition':
      return block.tool.type === 'tool_definition'
        ? anthropicToolDefinitionPieces(block.tool.definition).pieces
        : [];
    case 'tool_removal':
      return [];
    default:
      return unrecognized(role, block);
  }
}

/** Each block is an item of its own, except that consecutive text blocks are one item. */
function anthropicMessageItems(message: Anthropic.Beta.BetaMessageParam): Item[] {
  if (typeof message.content === 'string') return [[piece(message.role, [message.content])]];
  const items: Item[] = [];
  let previous: AnthropicBlock | undefined;
  for (const block of message.content ?? []) {
    const pieces = anthropicBlockPieces(message.role, block);
    const item = items.at(-1);
    if (item && block.type === 'text' && previous?.type === 'text') item.push(...pieces);
    else items.push(pieces);
    previous = block;
  }
  return items;
}

function anthropicToolDefinitionPieces(tool: Anthropic.Beta.BetaToolUnion): ToolPieces {
  const name = 'name' in tool ? tool.name : undefined;
  return toolPieces(name, [
    toolDefinition(name, [
      'description' in tool ? tool.description : undefined,
      'input_schema' in tool ? jsonText(tool.input_schema) : undefined,
      'input_examples' in tool ? jsonText(tool.input_examples) : undefined,
    ]),
  ]);
}

type AnthropicTextSources = Pick<
  Anthropic.Beta.MessageCreateParams,
  'system' | 'messages' | 'tools' | 'output_config' | 'output_format'
>;

function messagesParts(request: GatewayMessagesRequest): ScanPieces {
  const body: AnthropicTextSources = request;
  const { system } = body;
  return {
    system: [
      [
        piece(
          'system',
          typeof system === 'string' ? [system] : anthropicTextBlocksTexts(system ?? [])
        ),
      ],
    ],
    tools: [
      ...(body.tools ?? []).map(anthropicToolDefinitionPieces),
      responseFormatPieces([
        jsonText(body.output_format?.schema),
        jsonText(body.output_config?.format?.schema),
      ]),
    ],
    conversation: body.messages.flatMap(anthropicMessageItems),
  };
}

type ResponsesTool = OpenAI.Responses.Tool | OpenAI.Responses.NamespaceTool.Function;

function responsesFormatTexts(
  format: OpenAI.Responses.ResponseFormatTextConfig | OpenAI.CustomToolInputFormat | undefined
): Text[] {
  switch (format?.type) {
    case 'json_schema':
      return [format.name, format.description, jsonText(format.schema)];
    case 'grammar':
      return [format.definition];
    default:
      return [];
  }
}

/** The name of a tool, which also heads its definition; null for a tool without one. */
function responsesToolName(tool: ResponsesTool): string | null {
  switch (tool.type) {
    case 'function':
    case 'custom':
    case 'namespace':
      return tool.name;
    case 'tool_search':
      return 'tool_search';
    case 'mcp':
      return `MCP server ${tool.server_label}`;
    default:
      return null;
  }
}

function responsesToolDefinitionPieces(tool: ResponsesTool): Piece[] {
  const name = responsesToolName(tool);
  switch (tool.type) {
    case 'function':
      return [
        toolDefinition(name, [
          tool.description,
          jsonText(tool.parameters),
          jsonText(tool.output_schema),
        ]),
      ];
    case 'custom':
      return [toolDefinition(name, [tool.description, ...responsesFormatTexts(tool.format)])];
    case 'namespace':
      return [
        toolDefinition(name, [tool.description]),
        ...tool.tools.flatMap(responsesToolDefinitionPieces),
      ];
    case 'tool_search':
      return [toolDefinition(name, [tool.description, jsonText(tool.parameters)])];
    case 'mcp':
      return [toolDefinition(name, [tool.server_description])];
    case 'file_search':
    case 'computer':
    case 'computer_use_preview':
    case 'web_search':
    case 'web_search_2025_08_26':
    case 'web_search_preview':
    case 'web_search_preview_2025_03_11':
    case 'code_interpreter':
    case 'programmatic_tool_calling':
    case 'image_generation':
    case 'local_shell':
    case 'shell':
    case 'apply_patch':
      return [];
    default:
      return unrecognized('tool definition', tool);
  }
}

/**
 * Each tool of a namespace is a tool definition of its own, so a namespace holding many tools, such
 * as an MCP server's, is not scanned and cached as one large item.
 */
function responsesToolDefinitionItems(tool: ResponsesTool): ToolPieces[] {
  if (tool.type !== 'namespace') {
    return [toolPieces(responsesToolName(tool), responsesToolDefinitionPieces(tool))];
  }
  return [
    toolPieces(tool.name, [toolDefinition(tool.name, [tool.description])]),
    ...tool.tools.flatMap(responsesToolDefinitionItems),
  ];
}

type ResponsesMessagePart =
  | OpenAI.Responses.ResponseInputContent
  | OpenAI.Responses.ResponseFunctionCallOutputItem
  | OpenAI.Responses.ResponseOutputText
  | OpenAI.Responses.ResponseOutputRefusal;

function responsesPartPieces(header: string, part: ResponsesMessagePart): Piece[] {
  switch (part.type) {
    case 'input_text':
    case 'output_text':
      return [piece(header, [typeof part.text === 'string' ? part.text : jsonText(part.text)])];
    case 'refusal':
      return [
        piece(`${header} refusal`, [
          typeof part.refusal === 'string' ? part.refusal : jsonText(part.refusal),
        ]),
      ];
    case 'input_image':
      return [omitted(`${header} image`)];
    case 'input_file':
      return [
        namedFile(`${header} file`, typeof part.filename === 'string' ? part.filename : undefined),
      ];
    default:
      return unrecognized(header, part);
  }
}

function responsesContentPieces(header: string, content: unknown): Piece[] {
  if (typeof content === 'string') return [piece(header, [content])];
  if (content == null) return [];
  if (!Array.isArray(content)) {
    const text = jsonText(content);
    return text === undefined ? [] : [piece(header, [text])];
  }
  return content.flatMap(part => {
    if (typeof part === 'string') return [piece(`${header} content`, [part])];
    if (!isRecord(part)) return [];
    return responsesPartPieces(header, part as unknown as ResponsesMessagePart);
  });
}

type ComputerAction = NonNullable<OpenAI.Responses.ResponseComputerToolCall['action']>;

function computerActionTexts(action: ComputerAction): Text[] {
  return action.type === 'type' ? [action.text] : [];
}

function responsesItemPieces(item: OpenAI.Responses.ResponseInputItem): Piece[] {
  switch (item.type) {
    case undefined:
    case null:
    case 'message':
      return 'content' in item ? responsesContentPieces(item.role, item.content) : [];
    case 'reasoning':
      return [
        piece(
          'assistant reasoning',
          (item.content ?? []).map(content => content.text)
        ),
      ];
    case 'function_call':
      return [toolCall('assistant', item.name, item.arguments)];
    case 'custom_tool_call':
      return [toolCall('assistant', item.name, item.input)];
    case 'mcp_approval_request':
      return [piece(`assistant MCP approval request: ${item.name}`, [item.arguments])];
    case 'mcp_approval_response':
      return [piece('MCP approval response', [item.reason])];
    case 'mcp_call':
      return [
        toolCall('assistant MCP', item.name, item.arguments),
        piece('MCP tool result', [item.output, item.error]),
      ];
    case 'tool_search_call':
      return [toolCall('assistant', 'tool_search', jsonText(item.arguments))];
    case 'file_search_call':
      return [
        toolCall('assistant', 'file_search', item.queries.join('\n')),
        piece(
          'file search result',
          (item.results ?? []).map(result => result.text)
        ),
      ];
    case 'web_search_call': {
      const action: unknown = item.action;
      if (!isRecord(action)) return [toolCall('assistant', 'web_search', jsonText(action))];
      if (action.type === 'search') {
        const query = typeof action.query === 'string' ? action.query : undefined;
        return [
          toolCall('assistant', 'web_search', [query, ...stringList(action.queries)].join('\n')),
        ];
      }
      if (action.type === 'open_page') {
        return [
          toolCall(
            'assistant',
            'web_search',
            typeof action.url === 'string' ? action.url : jsonText(action)
          ),
        ];
      }
      if (action.type === 'find_in_page') {
        return [
          toolCall(
            'assistant',
            'web_search',
            [
              typeof action.url === 'string' ? action.url : undefined,
              typeof action.pattern === 'string' ? action.pattern : undefined,
            ].join('\n')
          ),
        ];
      }
      return [toolCall('assistant', 'web_search', jsonText(action))];
    }
    case 'computer_call':
      return [
        piece('assistant computer call', [
          ...(item.action ? computerActionTexts(item.action) : []),
          ...(item.actions ?? []).flatMap(computerActionTexts),
        ]),
      ];
    case 'code_interpreter_call':
      return [
        toolCall('assistant', 'code_interpreter', item.code),
        piece(
          'code interpreter result',
          (item.outputs ?? []).map(output => (output.type === 'logs' ? output.logs : undefined))
        ),
        ...(item.outputs ?? []).flatMap(output =>
          output.type === 'image' ? [omitted('code interpreter result image')] : []
        ),
      ];
    case 'local_shell_call': {
      const action: unknown = item.action;
      if (!isRecord(action)) {
        return [piece('assistant tool call: local_shell', [jsonText(action)])];
      }
      const command = Array.isArray(action.command)
        ? stringList(action.command).join(' ')
        : jsonText(action.command);
      return [
        piece('assistant tool call: local_shell', [
          command,
          jsonText(action.env),
          typeof action.working_directory === 'string' ? action.working_directory : undefined,
        ]),
      ];
    }
    case 'shell_call':
      return [toolCall('assistant', 'shell', item.action.commands.join('\n'))];
    case 'apply_patch_call':
      return [
        toolCall(
          'assistant',
          'apply_patch',
          'diff' in item.operation
            ? `${item.operation.path}\n${item.operation.diff}`
            : item.operation.path
        ),
      ];
    case 'program':
      return [piece('assistant program', [item.code])];
    case 'additional_tools':
      return item.tools.flatMap(responsesToolDefinitionPieces);
    case 'function_call_output':
    case 'custom_tool_call_output':
      return responsesContentPieces('tool result', item.output);
    case 'local_shell_call_output':
    case 'apply_patch_call_output':
      return [piece('tool result', [item.output])];
    case 'shell_call_output':
      return [
        piece(
          'tool result',
          item.output.flatMap(output => [output.stdout, output.stderr])
        ),
      ];
    case 'program_output':
      return [piece('program result', [item.result])];
    case 'mcp_list_tools':
      return [
        ...item.tools.map(tool =>
          toolDefinition(tool.name, [tool.description, jsonText(tool.input_schema)])
        ),
        piece('MCP tool list error', [item.error]),
      ];
    case 'tool_search_output':
      return item.tools.flatMap(responsesToolDefinitionPieces);
    case 'computer_call_output':
      return [omitted('computer screenshot')];
    case 'image_generation_call':
      return [omitted('assistant generated image')];
    case 'compaction':
    case 'compaction_trigger':
    case 'item_reference':
      return [];
    default:
      return unrecognized(null, item);
  }
}

function isInstructionItem(item: OpenAI.Responses.ResponseInputItem): boolean {
  return (item.type === undefined || item.type === null || item.type === 'message') &&
    'role' in item
    ? isInstructionRole(item.role)
    : false;
}

function responsesPromptVariableItems(name: string, value: unknown): Item[] {
  const header = `prompt variable: ${name}`;
  const partPieces = (part: unknown): Piece[] => {
    if (typeof part === 'string') return [piece(header, [part])];
    if (part === null || typeof part !== 'object') return [];
    if (!isRecord(part)) return [piece(header, [jsonText(part)])];
    const pieces = responsesPartPieces(header, part as unknown as ResponsesMessagePart);
    const carriesText = pieces.some(
      ({ texts }) => texts === null || texts.some(text => text?.trim())
    );
    return carriesText ? pieces : [piece(header, [jsonText(part)])];
  };
  if (typeof value === 'string') return [[piece(header, [value])]];
  if (Array.isArray(value)) return [unknownList(value).flatMap(partPieces)];
  if (value !== null && typeof value === 'object') return [partPieces(value)];
  return [];
}

function responsesParts(body: GatewayResponsesRequest): ScanPieces {
  const { input } = body;
  const items = typeof input === 'string' ? [] : (input ?? []);
  const instructions = leadingInstructionCount(items, isInstructionItem);
  const prompt: unknown = 'prompt' in body ? body.prompt : undefined;
  const variables: Record<string, unknown> =
    isRecord(prompt) && isRecord(prompt.variables) ? prompt.variables : {};
  return {
    tools: [
      ...(body.tools ?? []).flatMap(responsesToolDefinitionItems),
      responseFormatPieces(responsesFormatTexts(body.text?.format)),
    ],
    system: [
      [piece('instructions', [body.instructions])],
      ...Object.entries(variables).flatMap(([name, value]) =>
        responsesPromptVariableItems(name, value)
      ),
      ...items.slice(0, instructions).map(responsesItemPieces),
    ],
    conversation:
      typeof input === 'string'
        ? [[piece('user', [input])]]
        : items.slice(instructions).map(responsesItemPieces),
  };
}

/** The media kind an inline or referenced Gemini file is, for the header of its omitted piece. */
function geminiFileKind(mimeType: unknown): string {
  return typeof mimeType === 'string' && mimeType.startsWith('image/') ? 'image' : 'file';
}

function geminiPartPieces(role: string, part: GeminiPart): Piece[] {
  if (typeof part.text === 'string') {
    return [piece(part.thought === true ? `${role} reasoning` : role, [part.text])];
  }
  if (part.functionCall) {
    return [toolCall(role, part.functionCall.name, jsonText(part.functionCall.args))];
  }
  if (part.functionResponse) {
    const name = part.functionResponse.name;
    const header = name ? `tool result: ${name}` : 'tool result';
    return [
      piece(header, [jsonText(part.functionResponse.response)]),
      ...(part.functionResponse.parts ?? []).flatMap(resultPart =>
        geminiPartPieces(header, resultPart)
      ),
    ];
  }
  if (part.inlineData) return [omitted(`${role} ${geminiFileKind(part.inlineData.mimeType)}`)];
  if (part.fileData) return [omitted(`${role} ${geminiFileKind(part.fileData.mimeType)}`)];
  const { executableCode, codeExecutionResult } = part;
  if (typeof executableCode === 'object' && executableCode !== null && 'code' in executableCode) {
    return [piece(`${role} code`, [jsonText(executableCode.code)])];
  }
  if (
    typeof codeExecutionResult === 'object' &&
    codeExecutionResult !== null &&
    'output' in codeExecutionResult
  ) {
    return [piece('code execution result', [jsonText(codeExecutionResult.output)])];
  }
  // A part newer than these types is scanned by the text-carrying fields of each of its values.
  return Object.entries(part).flatMap(([key, value]) =>
    key === 'thoughtSignature' ? [] : [piece(`${role} ${key}`, jsonTexts(value as JsonValue))]
  );
}

/** Gemini names the assistant role `model`. */
function geminiRole(content: GeminiContent): string {
  return content.role === 'model' ? 'assistant' : (content.role ?? 'user');
}

/** Each part is an item of its own, except that consecutive text parts are one item. */
function geminiContentItems(content: GeminiContent): Item[] {
  const role = geminiRole(content);
  const items: Item[] = [];
  let previous: GeminiPart | undefined;
  for (const part of content.parts ?? []) {
    const pieces = geminiPartPieces(role, part);
    const item = items.at(-1);
    if (item && typeof part.text === 'string' && typeof previous?.text === 'string') {
      item.push(...pieces);
    } else {
      items.push(pieces);
    }
    previous = part;
  }
  return items;
}

function geminiToolDefinitionItems(tool: GeminiTool): ToolPieces[] {
  if (tool.functionDeclarations) {
    return tool.functionDeclarations.map(declaration =>
      toolPieces(declaration.name, [
        toolDefinition(declaration.name, [
          declaration.description,
          jsonText(declaration.parametersJsonSchema ?? declaration.parameters),
          jsonText(declaration.responseJsonSchema ?? declaration.response),
        ]),
      ])
    );
  }
  // A built-in tool, such as `googleSearch`, is named by its key and carries no model-visible text.
  return Object.keys(tool).map(name => toolPieces(name, [toolDefinition(name, [])]));
}

function generateContentParts(body: GatewayGenerateContentRequest): ScanPieces {
  const config = body.generationConfig;
  return {
    tools: [
      ...(body.tools ?? []).flatMap(geminiToolDefinitionItems),
      responseFormatPieces([
        jsonText(config?.responseJsonSchema),
        jsonText(config?.responseSchema),
      ]),
    ],
    system: [
      [
        piece(
          'system',
          (body.systemInstruction?.parts ?? []).map(part =>
            typeof part.text === 'string' ? part.text : undefined
          )
        ),
      ],
    ],
    conversation: (body.contents ?? []).flatMap(geminiContentItems),
  };
}

/**
 * The pieces of one model-visible item: a message's text, one tool call, one tool result, or one
 * Responses input item. Each item becomes at least one segment of its own.
 */
type Item = Piece[];

/** Pieces grouped by the tool definition or item they came from. */
type ScanPieces = { tools: ToolPieces[]; system: Item[]; conversation: Item[] };

function pluginItems(plugins: unknown): Item[] {
  const list: unknown[] =
    plugins === undefined || plugins === null
      ? []
      : Array.isArray(plugins)
        ? unknownList(plugins)
        : [plugins];
  return list.flatMap(plugin => {
    if (!isRecord(plugin)) return [];
    const id = typeof plugin.id === 'string' ? plugin.id : '';
    return [[piece(id ? `plugin: ${id}` : 'plugin', [jsonText(plugin)])]];
  });
}

function scanPieces(request: GatewayRequest): ScanPieces {
  const parts = (() => {
    switch (request.kind) {
      case 'chat_completions':
        return chatCompletionsParts(request.body);
      case 'messages':
        return messagesParts(request.body);
      case 'responses':
        return responsesParts(request.body);
      case 'generate_content':
        return generateContentParts(request.body);
    }
  })();
  return {
    ...parts,
    conversation: [...parts.conversation, ...pluginItems(request.body.plugins)],
  };
}

export const SEGMENT_SEPARATOR = '\n\n';

export function joinSegments(segments: string[]): string {
  return segments.join(SEGMENT_SEPARATOR);
}

export function segmentHeaderLine(header: string): string {
  return `[${header}]`;
}

export function renderSegment({ header, body }: RequestSegment): string {
  return body === null ? `[${header} omitted]` : `${segmentHeaderLine(header)}\n${body}`;
}

/** The length of `renderSegment(segment)` without allocating its text. */
export function renderedSegmentLength({ header, body }: RequestSegment): number {
  return body === null
    ? header.length + '[ omitted]'.length
    : header.length + '[]\n'.length + body.length;
}

/**
 * Pieces of one item are segments of their own; consecutive pieces with the same header, such as
 * two text parts of one message, are merged. Items are never merged, so each tool call and tool
 * result, including parallel ones, is a segment of its own, with its verdict cached on its own.
 */
function itemSegments(pieces: Item): RequestSegment[] {
  const groups: { header: string; texts: string[] | null }[] = [];
  for (const { header, texts } of pieces) {
    const trimmed =
      texts &&
      texts.flatMap(text => {
        const each = text?.trim();
        return each ? [each] : [];
      });
    if (trimmed?.length === 0) continue;
    const previous = groups.at(-1);
    if (previous?.texts && trimmed && previous.header === header) {
      for (const text of trimmed) previous.texts.push(text);
    } else {
      groups.push({ header, texts: trimmed });
    }
  }
  return groups.map(({ header, texts }) => ({ header, body: texts && joinSegments(texts) }));
}

/**
 * Every request can rewrite history, including assistant and system messages. Scan the full
 * conversation, including all textual tool results, rather than trusting earlier turns.
 * Attachments such as images and files are not scanned but are represented by an omission marker.
 * Encrypted content, reasoning summaries, and transport settings are never scanned.
 */
export function extractRequestParts(request: GatewayRequest): RequestScanParts {
  const { tools, system, conversation } = scanPieces(request);
  return {
    tools: tools.flatMap(({ kind, name, pieces }) => {
      const segments = itemSegments(pieces);
      return segments.length > 0 ? [{ kind, name, segments }] : [];
    }),
    system: system.flatMap(itemSegments),
    conversation: conversation.flatMap(itemSegments),
  };
}
