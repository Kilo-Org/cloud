import { reportCompatHack } from '@kilocode/web-shared/lib/ai-gateway/compat-hack-log';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

/** The `generateContent` method of a Gemini model: `:streamGenerateContent` when streaming. */
export function generateContentMethod(stream: boolean | undefined) {
  return stream === true ? 'streamGenerateContent' : 'generateContent';
}

/** The path each gateway API with a fixed path appends to a provider's API root. */
export const CHAT_API_PATHS = {
  chat_completions: '/chat/completions',
  responses: '/responses',
  messages: '/messages',
} as const satisfies Record<Exclude<GatewayRequest['kind'], 'generate_content'>, string>;

/**
 * The path of a Gemini model under an API root, like Google's SDKs build it: a bare id names a
 * model under `models/`, and an id with a slash is a resource path, such as
 * `publishers/google/models/<model>` on Vertex AI.
 */
function generateContentModelPath(model: string): string {
  const segments = (model.includes('/') ? model : `models/${model}`).split('/');
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new Error('Invalid generateContent model path');
  }
  return segments.map(encodeURIComponent).join('/');
}

/**
 * The path each gateway API appends to a provider's API root. `generateContent` names the model
 * and the streaming mode in the path.
 */
export function getChatApiPath(request: GatewayRequest): string {
  switch (request.kind) {
    case 'chat_completions':
    case 'responses':
    case 'messages':
      return CHAT_API_PATHS[request.kind];
    case 'generate_content':
      return `/${generateContentModelPath(request.body.model)}:${generateContentMethod(request.body.stream)}`;
  }
}

const SAFE_QUERY_PARAM_NAMES: ReadonlySet<string> = new Set(['alt', 'fields']);

/**
 * The query an upstream request adds to its URL: the client's, except for `generateContent`, which
 * sends none of it. Google's query parameters change the response format (`alt`, `fields`), which the
 * gateway must read, or carry a credential (`key`), which must not leave the gateway. A streamed
 * request asks for server-sent events, the only stream format the gateway reads.
 */
export function getChatApiSearch(request: GatewayRequest, search: string): string {
  if (request.kind !== 'generate_content') return search;
  const streaming = request.body.stream === true;
  const discarded = [...new URLSearchParams(search)]
    .filter(([name, value]) => !(streaming && name === 'alt' && value === 'sse'))
    .map(([name]) => name);
  if (discarded.length > 0) {
    reportCompatHack('generate-content-query-params-discarded', {
      model: request.body.model,
      paramCount: discarded.length,
      knownParams: [...new Set(discarded.filter(name => SAFE_QUERY_PARAM_NAMES.has(name)))],
    });
  }
  return request.body.stream === true ? '?alt=sse' : '';
}

/**
 * The body an upstream request sends. `generateContent` takes the model and the streaming mode
 * from the URL instead.
 */
export function getChatApiBody(request: GatewayRequest): object {
  if (request.kind !== 'generate_content') return request.body;
  const { model: _model, stream: _stream, ...body } = request.body;
  return body;
}
