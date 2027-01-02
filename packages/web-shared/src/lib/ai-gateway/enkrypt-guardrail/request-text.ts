import type Anthropic from '@anthropic-ai/sdk';
import type OpenAI from 'openai';
import {
  ReasoningDetailType,
  type ReasoningDetailUnion,
} from '@kilocode/web-shared/lib/ai-gateway/custom-llm/reasoning-details';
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
 * scanned, such as an image, so the scan still shows that it was there. `clientName` is a tool name
 * the client chose, which the model reads even when the tool has no other text.
 */
type Piece = {
  header: string;
  texts: Text[] | null;
  clientName?: string;
  /** An attachment whose content cannot be inspected, so a blocking guardrail rejects it. */
  unscannable?: true;
};

/** Takes an array, not rest parameters: a tool result can have more lines than a call takes. */
function piece(header: string, texts: Text[]): Piece {
  return { header, texts };
}

function omitted(header: string): Piece {
  return { header, texts: null };
}

function omittedAttachment(header: string): Piece {
  return { header, texts: null, unscannable: true };
}

/**
 * One scanned unit of a request. `body` is null for omitted content, such as an attachment, which
 * is represented only by its header. `unscannable` marks a document or file attachment whose text
 * could not be extracted, so a blocking guardrail rejects the request.
 */
export type RequestSegment = { header: string; body: string | null; unscannable?: true };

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

/** MCP errors carry model-visible messages or content blocks, plus transport metadata. */
function mcpErrorTexts(error: unknown): Text[] {
  if (typeof error === 'string') return [error];
  if (typeof error !== 'object' || error === null) return [];
  return [
    ...('message' in error && typeof error.message === 'string' ? [error.message] : []),
    ...('content' in error ? jsonTexts(error.content as JsonValue) : []),
  ];
}

function toolCall(role: string, name: Text, input: Text): Piece {
  if (!name) return piece(`${role} tool call`, [input]);
  return { ...piece(`${role} tool call: ${name}`, [input]), clientName: name };
}

/** A call of a tool the API defines, so its name alone is not client text. */
function builtInToolCall(name: string, input: Text): Piece {
  return piece(`assistant tool call: ${name}`, [input]);
}

function toolDefinition(name: Text, texts: Text[]): Piece {
  if (!name) return piece('tool definition', texts);
  return { ...piece(`tool definition: ${name}`, texts), clientName: name };
}

/** The pieces of one `RequestToolDefinition`. */
type ToolPieces = { kind: RequestToolDefinition['kind']; name: string | null; pieces: Piece[] };

function toolPieces(name: Text, pieces: Piece[]): ToolPieces {
  return { kind: 'tool', name: name || null, pieces };
}

function responseFormatPieces(texts: Text[]): ToolPieces {
  return { kind: 'response_format', name: null, pieces: [piece('response format', texts)] };
}

function namedHeader(header: string, filename: Text): string {
  return filename ? `${header} "${filename}"` : header;
}

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

const BASE64_ALPHABET_END = 128;
const BASE64_CHARS = (() => {
  const table = new Uint8Array(BASE64_ALPHABET_END);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (let index = 0; index < alphabet.length; index++) {
    table[alphabet.charCodeAt(index)] = 1;
  }
  return table;
})();

const TEXT_EXTENSIONS = new Set([
  'txt',
  'text',
  'md',
  'markdown',
  'csv',
  'tsv',
  'json',
  'jsonl',
  'xml',
  'yaml',
  'yml',
  'toml',
  'ini',
  'cfg',
  'conf',
  'log',
  'html',
  'htm',
  'css',
  'js',
  'jsx',
  'ts',
  'tsx',
  'py',
  'rb',
  'rs',
  'go',
  'java',
  'c',
  'h',
  'cpp',
  'hpp',
  'sql',
  'sh',
  'bash',
  'rst',
  'tex',
]);

const STRUCTURED_TEXT_MEDIA_TYPES = new Set([
  'application/json',
  'application/jsonl',
  'application/x-ndjson',
  'application/xml',
  'application/javascript',
  'application/ecmascript',
  'application/yaml',
  'application/x-yaml',
]);

function isStructuredTextMediaType(type: string): boolean {
  return STRUCTURED_TEXT_MEDIA_TYPES.has(type) || type.endsWith('+json') || type.endsWith('+xml');
}

/** Parses a MIME type, accepting text types with no charset or a UTF-8/ASCII charset. */
function isTextMediaType(mimeType: unknown): boolean {
  if (typeof mimeType !== 'string') return false;
  let typeEnd = mimeType.indexOf(';');
  if (typeEnd === -1) typeEnd = mimeType.length;
  const type = mimeType.slice(0, typeEnd).trim().toLowerCase();
  if (!type.startsWith('text/') && !isStructuredTextMediaType(type)) return false;
  if (typeEnd === mimeType.length) return true;
  let start = typeEnd + 1;
  while (start < mimeType.length) {
    let end = mimeType.indexOf(';', start);
    if (end === -1) end = mimeType.length;
    const param = mimeType.slice(start, end);
    const equals = param.indexOf('=');
    if (equals !== -1 && param.slice(0, equals).trim().toLowerCase() === 'charset') {
      let value = param
        .slice(equals + 1)
        .trim()
        .toLowerCase();
      if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
        value = value.slice(1, -1);
      }
      if (value !== 'utf-8' && value !== 'utf8' && value !== 'us-ascii' && value !== 'ascii') {
        return false;
      }
    }
    start = end + 1;
  }
  return true;
}

function decodeBase64Text(data: unknown): string | null {
  if (typeof data !== 'string' || data.length === 0 || data.length % 4 !== 0) return null;
  let padding = 0;
  if (data.endsWith('==')) padding = 2;
  else if (data.endsWith('=')) padding = 1;
  const end = data.length - padding;
  if (end === 0) return null;
  for (let index = 0; index < end; index++) {
    const code = data.charCodeAt(index);
    if (code >= BASE64_ALPHABET_END || !BASE64_CHARS[code]) return null;
  }
  for (let index = end; index < data.length; index++) {
    if (data.charCodeAt(index) !== 61) return null;
  }
  const bytes = Buffer.from(data, 'base64');
  if (bytes.includes(0)) return null;
  try {
    const text = UTF8_DECODER.decode(bytes);
    return text.includes('\0') ? null : text;
  } catch {
    return null;
  }
}

function decodeBase64DocumentText(data: unknown, mimeType: unknown): string | null {
  return isTextMediaType(mimeType) ? decodeBase64Text(data) : null;
}

function hasTextExtension(filename: unknown): boolean {
  if (typeof filename !== 'string') return false;
  const dot = filename.lastIndexOf('.');
  if (dot === -1 || dot === filename.length - 1) return false;
  return TEXT_EXTENSIONS.has(filename.slice(dot + 1).toLowerCase());
}

function decodedTextAttachmentPieces(header: string, decoded: string | null): Piece[] {
  if (decoded === null) return [omittedAttachment(header)];
  return decoded.trim() === '' ? [omitted(header)] : [piece(header, [decoded])];
}

/** Decodes a `data:` URL or raw base64 whose media type or filename says it is text. */
function decodeFileDataText(fileData: unknown, filename: unknown): string | null {
  if (typeof fileData !== 'string' || fileData.length === 0) return null;
  if (fileData.startsWith('data:')) {
    const comma = fileData.indexOf(',');
    if (comma === -1) return null;
    const rawHeader = fileData.slice(5, comma);
    let base64 = false;
    let start = 0;
    while (start <= rawHeader.length) {
      let end = rawHeader.indexOf(';', start);
      if (end === -1) end = rawHeader.length;
      if (rawHeader.slice(start, end).trim().toLowerCase() === 'base64') base64 = true;
      start = end + 1;
    }
    const mediaType =
      rawHeader === ''
        ? 'text/plain'
        : rawHeader.startsWith(';')
          ? `text/plain${rawHeader}`
          : rawHeader;
    if (!isTextMediaType(mediaType)) return null;
    const payload = fileData.slice(comma + 1);
    if (base64) return decodeBase64Text(payload);
    try {
      const decoded = decodeURIComponent(payload);
      return decoded.includes('\0') ? null : decoded;
    } catch {
      return null;
    }
  }
  return hasTextExtension(filename) ? decodeBase64Text(fileData) : null;
}

type ChatContentPart =
  | OpenAI.Chat.ChatCompletionContentPart
  | OpenAI.Chat.ChatCompletionContentPartRefusal;

function chatPartPieces(role: string, part: ChatContentPart): Piece[] {
  switch (part.type) {
    case 'text':
      return [piece(role, [part.text])];
    case 'refusal':
      return [piece(`${role} refusal`, [part.refusal])];
    case 'image_url':
      return [omitted(`${role} image`)];
    case 'input_audio':
      return [omitted(`${role} audio`)];
    case 'file': {
      const header = namedHeader(`${role} file`, part.file.filename);
      const decoded = decodeFileDataText(part.file.file_data, part.file.filename);
      return decodedTextAttachmentPieces(header, decoded);
    }
    default:
      return unrecognized(role, part);
  }
}

function chatContentPieces(
  role: string,
  content: string | ChatContentPart[] | null | undefined
): Piece[] {
  if (typeof content === 'string') return [piece(role, [content])];
  return content ? content.flatMap(part => chatPartPieces(role, part)) : [];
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

function chatMessageName(role: string, message: ChatMessage): Item[] {
  const name = 'name' in message ? message.name : undefined;
  if (typeof name !== 'string' || name.trim() === '') return [];
  return [[piece(`${role} name`, [name])]];
}

function chatMessageItems(message: ChatMessage): Item[] {
  switch (message.role) {
    case 'tool':
      return [
        ...chatMessageName('tool result', message),
        chatContentPieces('tool result', message.content),
      ];
    case 'function':
      return [
        [
          {
            ...piece(`function result: ${message.name}`, [message.content]),
            clientName: message.name,
          },
        ],
      ];
    case 'system':
    case 'developer':
    case 'user':
      return [
        ...chatMessageName(message.role, message),
        chatContentPieces(message.role, message.content),
      ];
    case 'assistant':
      return [
        ...chatMessageName('assistant', message),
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
    conversation: body.messages.slice(instructions).flatMap(chatMessageItems),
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
    case 'base64': {
      const decoded = decodeBase64DocumentText(source.data, source.media_type);
      if (decoded === null) return [piece(header, texts), omittedAttachment(header)];
      if (decoded.trim() === '') {
        return texts.some(text => text?.trim()) ? [piece(header, texts)] : [omitted(header)];
      }
      return [piece(header, [...texts, decoded])];
    }
    default:
      return [piece(header, texts), omittedAttachment(header)];
  }
}

function anthropicSearchResultPiece(
  header: string,
  result: Anthropic.Beta.BetaSearchResultBlockParam
): Piece {
  return piece(header, [result.title, result.source, ...anthropicTextBlocksTexts(result.content)]);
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
      return [omittedAttachment(`${role} file`)];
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
  const texts = [
    'description' in tool ? tool.description : undefined,
    'input_schema' in tool ? jsonText(tool.input_schema) : undefined,
    'input_examples' in tool ? jsonText(tool.input_examples) : undefined,
  ];
  // Every type but `custom` is a tool Anthropic defines under a fixed name.
  const isBuiltIn = 'type' in tool && tool.type != null && tool.type !== 'custom';
  return toolPieces(name, [
    isBuiltIn ? piece(`tool definition: ${name}`, texts) : toolDefinition(name, texts),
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
      return [piece(`tool definition: ${name}`, [tool.description, jsonText(tool.parameters)])];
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
    case 'clock':
    case 'video_read':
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
  | OpenAI.Responses.ResponseUserInputContent
  | OpenAI.Responses.ResponseFunctionCallOutputItem
  | OpenAI.Responses.ResponseOutputText
  | OpenAI.Responses.ResponseOutputRefusal;

function responsesPartPieces(header: string, part: ResponsesMessagePart): Piece[] {
  switch (part.type) {
    case 'input_text':
    case 'output_text':
      return [piece(header, [part.text])];
    case 'refusal':
      return [piece(`${header} refusal`, [part.refusal])];
    case 'input_image':
      return [omitted(`${header} image`)];
    case 'input_audio':
      return [omitted(`${header} audio`)];
    case 'input_video_reference':
      return [omitted(`${header} video`)];
    case 'input_file': {
      const fileHeader = namedHeader(`${header} file`, part.filename);
      const decoded = decodeFileDataText(part.file_data ?? part.file_url, part.filename);
      return decodedTextAttachmentPieces(fileHeader, decoded);
    }
    default:
      return unrecognized(header, part);
  }
}

function responsesContentPieces(header: string, content: string | ResponsesMessagePart[]): Piece[] {
  return typeof content === 'string'
    ? [piece(header, [content])]
    : content.flatMap(part => responsesPartPieces(header, part));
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
        piece('MCP tool result', [item.output, ...mcpErrorTexts(item.error)]),
      ];
    case 'tool_search_call':
      return [builtInToolCall('tool_search', jsonText(item.arguments))];
    case 'file_search_call':
      return [
        builtInToolCall('file_search', item.queries.join('\n')),
        piece(
          'file search result',
          (item.results ?? []).map(result => result.text)
        ),
      ];
    case 'web_search_call':
      return item.action.type === 'search'
        ? [
            builtInToolCall(
              'web_search',
              [item.action.query, ...(item.action.queries ?? [])].join('\n')
            ),
          ]
        : [];
    case 'computer_call':
      return [
        piece('assistant computer call', [
          ...(item.action ? computerActionTexts(item.action) : []),
          ...(item.actions ?? []).flatMap(computerActionTexts),
        ]),
      ];
    case 'code_interpreter_call':
      return [
        builtInToolCall('code_interpreter', item.code),
        piece(
          'code interpreter result',
          (item.outputs ?? []).map(output => (output.type === 'logs' ? output.logs : undefined))
        ),
        ...(item.outputs ?? []).flatMap(output =>
          output.type === 'image' ? [omitted('code interpreter result image')] : []
        ),
      ];
    case 'local_shell_call':
      return [builtInToolCall('local_shell', item.action.command.join(' '))];
    case 'shell_call':
      return [builtInToolCall('shell', item.action.commands.join('\n'))];
    case 'apply_patch_call':
      return [
        builtInToolCall(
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
    case 'clock_call':
      return [];
    case 'clock_call_output':
      return [piece('tool result', [item.output])];
    case 'current_time_reminder':
      return [piece('current time reminder', [item.current_time])];
    case 'reasoning_deadline':
      return [piece('assistant reasoning deadline', [item.deadline])];
    case 'configuration_update':
      return [piece('configuration update', responsesFormatTexts(item.text?.format))];
    case 'video_metadata_call':
    case 'video_read_call':
      return [];
    case 'video_metadata_call_output':
      return typeof item.output === 'string' ? [piece('tool result', [item.output])] : [];
    case 'video_read_call_output':
      if (typeof item.output === 'string') return [piece('tool result', [item.output])];
      return item.output == null ? [] : [omitted('tool result video')];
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

function responsesParts(body: GatewayResponsesRequest): ScanPieces {
  const { input } = body;
  const items = typeof input === 'string' ? [] : (input ?? []);
  const instructions = leadingInstructionCount(items, isInstructionItem);
  return {
    tools: [
      ...(body.tools ?? []).flatMap(responsesToolDefinitionItems),
      responseFormatPieces(responsesFormatTexts(body.text?.format)),
    ],
    system: [
      [piece('instructions', [body.instructions])],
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
  if (part.inlineData) {
    const header = `${role} ${geminiFileKind(part.inlineData.mimeType)}`;
    if (isTextMediaType(part.inlineData.mimeType)) {
      const decoded = decodeBase64Text(part.inlineData.data);
      return decodedTextAttachmentPieces(header, decoded);
    }
    return [
      geminiFileKind(part.inlineData.mimeType) === 'image'
        ? omitted(header)
        : omittedAttachment(header),
    ];
  }
  if (part.fileData) {
    const header = `${role} ${geminiFileKind(part.fileData.mimeType)}`;
    return [
      geminiFileKind(part.fileData.mimeType) === 'image'
        ? omitted(header)
        : omittedAttachment(header),
    ];
  }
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
function geminiPartItems(role: string, parts: GeminiPart[] | undefined): Item[] {
  const items: Item[] = [];
  let previous: GeminiPart | undefined;
  for (const part of parts ?? []) {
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

function geminiContentItems(content: GeminiContent): Item[] {
  return geminiPartItems(geminiRole(content), content.parts);
}

function geminiToolDefinitionItems(tool: GeminiTool): ToolPieces[] {
  if (tool.functionDeclarations) {
    return tool.functionDeclarations.map(declaration =>
      toolPieces(declaration.name, [
        toolDefinition(declaration.name, [
          declaration.description,
          jsonText(declaration.parametersJsonSchema),
          jsonText(declaration.parameters),
          jsonText(declaration.responseJsonSchema),
          jsonText(declaration.response),
        ]),
      ])
    );
  }
  // A built-in tool, such as `googleSearch`, carries no model-visible text.
  return [];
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
    system: geminiPartItems('system', body.systemInstruction?.parts),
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

function scanPieces(request: GatewayRequest): ScanPieces {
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
}

export const SEGMENT_SEPARATOR = '\n\n';

export function joinSegments(segments: string[]): string {
  return segments.join(SEGMENT_SEPARATOR);
}

const OMITTED_SEGMENT_SUFFIX = ' omitted';
const SEGMENT_HEADER_FRAME = '[]';
const SEGMENT_BODY_SEPARATOR = '\n';

export function segmentHeaderLine(header: string, suffix = ''): string {
  return `[${header}${suffix}]`;
}

/** The length of a segment header line without allocating its text. */
export function segmentHeaderLength(header: string, suffix = ''): number {
  return header.length + suffix.length + SEGMENT_HEADER_FRAME.length;
}

/** The length of a segment header line and the newline before its body. */
export function renderedSegmentHeaderLength(header: string, suffix = ''): number {
  return segmentHeaderLength(header, suffix) + SEGMENT_BODY_SEPARATOR.length;
}

export function renderSegmentBody(headerLine: string, body: string): string {
  return `${headerLine}${SEGMENT_BODY_SEPARATOR}${body}`;
}

export function renderSegment({ header, body }: RequestSegment): string {
  return body === null
    ? segmentHeaderLine(header, OMITTED_SEGMENT_SUFFIX)
    : renderSegmentBody(segmentHeaderLine(header), body);
}

/** The length of `renderSegment(segment)` without allocating its text. */
export function renderedSegmentLength({ header, body }: RequestSegment): number {
  return body === null
    ? segmentHeaderLength(header, OMITTED_SEGMENT_SUFFIX)
    : renderedSegmentHeaderLength(header) + body.length;
}

/**
 * Pieces of one item are segments of their own; consecutive pieces with the same header, such as
 * two text parts of one message, are merged. Items are never merged, so each tool call and tool
 * result, including parallel ones, is a segment of its own, with its verdict cached on its own.
 */
function itemSegments(pieces: Item): RequestSegment[] {
  const groups: { header: string; texts: string[] | null; unscannable?: true }[] = [];
  for (const { header, texts, clientName, unscannable } of pieces) {
    const trimmed =
      texts &&
      texts.flatMap(text => {
        const each = text?.trim();
        return each ? [each] : [];
      });
    if (trimmed?.length === 0) {
      // The request is unchecked client JSON, so a name can be any type; no provider accepts a
      // tool whose name is not a string.
      const name = typeof clientName === 'string' ? clientName.trim() : '';
      if (name === '') continue;
      trimmed.push(name);
    }
    const previous = groups.at(-1);
    if (!unscannable && previous?.texts && trimmed && previous.header === header) {
      for (const text of trimmed) previous.texts.push(text);
    } else {
      groups.push({
        header,
        texts: trimmed,
        ...(unscannable ? { unscannable: true as const } : {}),
      });
    }
  }
  return groups.map(({ header, texts, unscannable }) => ({
    header,
    body: texts && joinSegments(texts),
    ...(unscannable ? { unscannable: true as const } : {}),
  }));
}

/**
 * Every request can rewrite history, including assistant and system messages. Scan the full
 * conversation, including all textual tool results, rather than trusting earlier turns.
 * Text document and file attachments are scanned; other attachments are represented by omission
 * markers, and documents and files whose content cannot be extracted are marked unscannable.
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
