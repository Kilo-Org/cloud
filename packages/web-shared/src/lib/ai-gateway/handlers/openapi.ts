const OPENAPI_VERSION = '3.1.0';
const JSON_SCHEMA_DIALECT = 'https://json-schema.org/draft/2020-12/schema';
const OPENAPI_CACHE_CONTROL = 'public, max-age=3600';

type JsonSchema = Record<string, unknown>;

const schemaRef = (name: string): JsonSchema => ({ $ref: `#/components/schemas/${name}` });

function jsonResponse(description: string, schema: JsonSchema = { type: 'object' }): JsonSchema {
  return {
    description,
    content: {
      'application/json': {
        schema,
      },
    },
  };
}

const ERROR_RESPONSE_STATUS: Record<string, string> = {
  BadRequest: '400',
  Unauthorized: '401',
  Forbidden: '403',
  NotFound: '404',
  Conflict: '409',
  TooManyRequests: '429',
  InternalError: '500',
  ServiceUnavailable: '503',
};

function errorResponseReference(name: string): JsonSchema {
  return { $ref: `#/components/responses/${name}` };
}

function errorResponses(...names: string[]): Record<string, JsonSchema> {
  return Object.fromEntries(
    names.map(name => [ERROR_RESPONSE_STATUS[name], errorResponseReference(name)])
  );
}

function sseResponse(description: string): JsonSchema {
  return {
    description,
    headers: {
      'Cache-Control': {
        description: 'Streaming responses are not buffered or cached.',
        schema: { type: 'string' },
      },
      'x-request-id': {
        description: 'Gateway request identifier for support and tracing.',
        schema: { type: 'string' },
      },
    },
    content: {
      'text/event-stream': {
        schema: {
          type: 'string',
          description: 'Server-sent event stream of JSON payloads.',
        },
      },
    },
  };
}

function headResponse(description: string): JsonSchema {
  return {
    description,
    headers: {
      'Content-Type': {
        description: 'The media type of the corresponding GET representation.',
        schema: { type: 'string' },
      },
      'Cache-Control': {
        description: 'Cache directives of the corresponding GET representation.',
        schema: { type: 'string' },
      },
      ETag: {
        description: 'Validator of the corresponding GET representation, when available.',
        schema: { type: 'string' },
      },
    },
  };
}

function pathParameter(
  name: string,
  description: string,
  example?: string
): Record<string, unknown> {
  return {
    name,
    in: 'path',
    required: true,
    description,
    ...(example !== undefined ? { example } : {}),
    schema: { type: 'string' },
  };
}

const organizationIdParameter = pathParameter(
  'id',
  'Kilo organization identifier.',
  'org_123'
);
const providerParameter = pathParameter('provider', 'Model provider identifier.', 'anthropic');
const modelParameter = pathParameter('model', 'URL-encoded model identifier.', 'claude-sonnet-4');
const geminiModelParameter = pathParameter(
  'model',
  'URL-encoded Gemini model identifier, possibly with a provider prefix.',
  'google/gemini-2.5-pro'
);
const oauthResourceParameter = pathParameter(
  'resource',
  'Gateway endpoint path appended to the RFC 9728 metadata URL.',
  'api/v1/chat/completions'
);

const bearerSecurity = [{ bearerAuth: [] }];
const optionalBearerSecurity = [{}, { bearerAuth: [] }];

const catalogQueryParameters = [
  {
    name: 'organization',
    in: 'query',
    required: false,
    description: 'Organization whose member-effective catalog is requested.',
    schema: { type: 'string' },
  },
];

const catalogSchemas = {
  Model: {
    type: 'object',
    required: ['id'],
    properties: {
      id: { type: 'string' },
      name: { type: 'string' },
      description: { type: 'string' },
      context_length: { type: 'integer' },
      architecture: { type: 'object', additionalProperties: true },
      pricing: { type: 'object', additionalProperties: true },
      top_provider: { type: 'object', additionalProperties: true },
      supported_parameters: { type: 'array', items: { type: 'string' } },
    },
    additionalProperties: true,
  },
};

function generateGatewayOpenApiDocument() {
  return {
    openapi: OPENAPI_VERSION,
    jsonSchemaDialect: JSON_SCHEMA_DIALECT,
    info: {
      title: 'Kilo AI Gateway API',
      version: '1.0.0',
      description:
        'Public REST and server-sent event endpoints for Kilo AI Gateway inference, catalogs, validation, organization models, auto-routing previews, account profile, and OAuth protected-resource discovery. Internal routes under /api/v1/internal are not part of this API.',
    },
    servers: [{ url: 'https://ai-gateway.kilo.ai', description: 'Production AI Gateway' }],
    tags: [
      { name: 'Inference', description: 'Chat, responses, messages, and Gemini inference.' },
      { name: 'Embeddings', description: 'Embedding inference and models.' },
      { name: 'Completions', description: 'Fill-in-the-middle completions.' },
      { name: 'Audio', description: 'Audio transcription and transcription models.' },
      { name: 'SystemOne', description: 'SystemOne prompt classification endpoint.' },
      { name: 'Models', description: 'Model catalog, providers, endpoints, and validation.' },
      { name: 'Organizations', description: 'Organization-scoped model catalog and validation.' },
      { name: 'Auto-routing', description: 'Auto-routing preview.' },
      { name: 'Profile', description: 'Account and credit profile.' },
      { name: 'OAuth', description: 'OAuth 2.1 protected-resource discovery.' },
      { name: 'OpenAPI', description: 'This OpenAPI specification.' },
    ],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'API key or OAuth 2.1 access token',
          description:
            'Gateway credentials are sent as `Authorization: Bearer <token>`. Anonymous access is available only for explicitly free models and public catalog reads.',
        },
      },
      responses: {
        BadRequest: jsonResponse('Invalid request.', schemaRef('ErrorEnvelope')),
        Unauthorized: jsonResponse(
          'Authentication required or invalid.',
          schemaRef('ErrorEnvelope')
        ),
        Forbidden: jsonResponse('Access denied.', schemaRef('ErrorEnvelope')),
        NotFound: jsonResponse('Resource not found.', schemaRef('ErrorEnvelope')),
        Conflict: jsonResponse(
          'Request conflicts with gateway state.',
          schemaRef('ErrorEnvelope')
        ),
        TooManyRequests: {
          ...jsonResponse('Rate limit exceeded.', schemaRef('ErrorEnvelope')),
          headers: {
            'Retry-After': {
              description: 'Seconds to wait before retrying.',
              schema: { type: 'integer' },
            },
          },
        },
        InternalError: jsonResponse('Unexpected gateway error.', schemaRef('ErrorEnvelope')),
        ServiceUnavailable: {
          ...jsonResponse('Gateway temporarily unavailable.', schemaRef('ErrorEnvelope')),
          headers: {
            'Retry-After': {
              description: 'Seconds to wait before retrying.',
              schema: { type: 'integer' },
            },
          },
        },
      },
      schemas: {
        ErrorDetail: {
          type: 'object',
          properties: {
            message: { type: 'string' },
            type: { type: 'string' },
            param: { type: ['string', 'null'] },
            code: { type: ['string', 'null'] },
          },
          required: ['message'],
          additionalProperties: true,
        },
        ErrorEnvelope: {
          type: 'object',
          required: ['error'],
          properties: {
            error: {
              oneOf: [{ type: 'string' }, schemaRef('ErrorDetail')],
            },
            details: {
              type: 'object',
              additionalProperties: true,
            },
          },
          additionalProperties: true,
        },
        ChatCompletionRequest: {
          type: 'object',
          required: ['model', 'messages'],
          properties: {
            model: { type: 'string', description: 'Gateway model identifier.' },
            messages: {
              type: 'array',
              items: { type: 'object', additionalProperties: true },
            },
            stream: {
              type: 'boolean',
              description: 'Request a `text/event-stream` response.',
            },
            stream_options: { type: 'object', additionalProperties: true },
            max_tokens: { type: 'integer' },
            temperature: { type: 'number' },
            tools: { type: 'array', items: { type: 'object', additionalProperties: true } },
            provider: { type: 'object', additionalProperties: true },
          },
          additionalProperties: true,
        },
        ChatCompletionResponse: {
          type: 'object',
          required: ['id', 'object', 'choices'],
          properties: {
            id: { type: 'string' },
            object: { type: 'string' },
            created: { type: 'integer' },
            model: { type: 'string' },
            choices: { type: 'array', items: { type: 'object', additionalProperties: true } },
            usage: { type: 'object', additionalProperties: true },
          },
          additionalProperties: true,
        },
        ResponsesRequest: {
          type: 'object',
          required: ['model', 'input'],
          properties: {
            model: { type: 'string' },
            input: {
              oneOf: [
                { type: 'string' },
                { type: 'array', items: { type: 'object', additionalProperties: true } },
              ],
            },
            stream: { type: 'boolean' },
            instructions: { type: 'string' },
            max_output_tokens: { type: 'integer' },
            tools: { type: 'array', items: { type: 'object', additionalProperties: true } },
          },
          additionalProperties: true,
        },
        ResponsesResponse: {
          type: 'object',
          required: ['id', 'object'],
          properties: {
            id: { type: 'string' },
            object: { type: 'string' },
            model: { type: 'string' },
            status: { type: 'string' },
            output: { type: 'array', items: { type: 'object', additionalProperties: true } },
            usage: { type: 'object', additionalProperties: true },
          },
          additionalProperties: true,
        },
        MessagesRequest: {
          type: 'object',
          required: ['model', 'messages'],
          properties: {
            model: { type: 'string' },
            messages: { type: 'array', items: { type: 'object', additionalProperties: true } },
            max_tokens: { type: 'integer' },
            stream: { type: 'boolean' },
            system: {
              oneOf: [
                { type: 'string' },
                { type: 'array', items: { type: 'object', additionalProperties: true } },
              ],
            },
            tools: { type: 'array', items: { type: 'object', additionalProperties: true } },
          },
          additionalProperties: true,
        },
        MessagesResponse: {
          type: 'object',
          required: ['id', 'type', 'role', 'content'],
          properties: {
            id: { type: 'string' },
            type: { type: 'string' },
            role: { type: 'string' },
            model: { type: 'string' },
            content: { type: 'array', items: { type: 'object', additionalProperties: true } },
            stop_reason: { type: ['string', 'null'] },
            usage: { type: 'object', additionalProperties: true },
          },
          additionalProperties: true,
        },
        GenerateContentRequest: {
          type: 'object',
          required: ['contents'],
          properties: {
            contents: { type: 'array', items: { type: 'object', additionalProperties: true } },
            tools: { type: 'array', items: { type: 'object', additionalProperties: true } },
            generationConfig: { type: 'object', additionalProperties: true },
            systemInstruction: { type: 'object', additionalProperties: true },
          },
          additionalProperties: true,
        },
        GenerateContentResponse: {
          type: 'object',
          properties: {
            candidates: { type: 'array', items: { type: 'object', additionalProperties: true } },
            usageMetadata: { type: 'object', additionalProperties: true },
            modelVersion: { type: 'string' },
          },
          additionalProperties: true,
        },
        EmbeddingsRequest: {
          type: 'object',
          required: ['model', 'input'],
          properties: {
            model: { type: 'string' },
            input: {
              oneOf: [
                { type: 'string' },
                { type: 'array', items: { type: 'string' } },
                { type: 'array', items: { type: 'array', items: { type: 'integer' } } },
              ],
            },
            encoding_format: { type: 'string' },
            dimensions: { type: 'integer' },
            input_type: { type: 'string' },
            safety_identifier: { type: 'string' },
            provider: { type: 'object', additionalProperties: true },
          },
          additionalProperties: true,
        },
        EmbeddingsResponse: {
          type: 'object',
          required: ['data'],
          properties: {
            object: { type: 'string' },
            model: { type: 'string' },
            data: {
              type: 'array',
              items: {
                type: 'object',
                required: ['embedding', 'index'],
                properties: {
                  object: { type: 'string' },
                  embedding: { type: 'array', items: { type: 'number' } },
                  index: { type: 'integer' },
                },
                additionalProperties: true,
              },
            },
            usage: { type: 'object', additionalProperties: true },
          },
          additionalProperties: true,
        },
        FimCompletionRequest: {
          type: 'object',
          required: ['model'],
          properties: {
            model: { type: 'string' },
            prompt: { type: 'string' },
            suffix: { type: 'string' },
            max_tokens: { type: 'integer' },
            temperature: { type: 'number' },
            stream: { type: 'boolean' },
          },
          additionalProperties: true,
        },
        FimCompletionResponse: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            object: { type: 'string' },
            choices: { type: 'array', items: { type: 'object', additionalProperties: true } },
            usage: { type: 'object', additionalProperties: true },
          },
          additionalProperties: true,
        },
        TranscriptionRequest: {
          type: 'object',
          required: ['model', 'input_audio'],
          properties: {
            model: { type: 'string' },
            input_audio: {
              type: 'object',
              required: ['data', 'format'],
              properties: {
                data: { type: 'string', description: 'Base64-encoded audio bytes.' },
                format: {
                  type: 'string',
                  description: 'Audio format, for example `wav` or `mp3`.',
                },
              },
              additionalProperties: true,
            },
            language: { type: 'string' },
            temperature: { type: 'number' },
            provider: { type: 'object', additionalProperties: true },
            safety_identifier: { type: 'string' },
            user: { type: 'string' },
          },
          additionalProperties: true,
        },
        TranscriptionMultipartRequest: {
          type: 'object',
          required: ['model', 'file'],
          properties: {
            model: { type: 'string' },
            file: { type: 'string', format: 'binary' },
            language: { type: 'string' },
          },
          additionalProperties: true,
        },
        TranscriptionResponse: {
          type: 'object',
          required: ['text'],
          properties: {
            text: { type: 'string' },
            usage: { type: 'object', additionalProperties: true },
          },
          additionalProperties: true,
        },
        SystemOneRequest: {
          type: 'object',
          required: ['model', 'messages'],
          properties: {
            model: { type: 'string' },
            messages: { type: 'array', items: { type: 'object', additionalProperties: true } },
            stream: { type: 'boolean' },
          },
          additionalProperties: true,
        },
        SystemOneResponse: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            choices: { type: 'array', items: { type: 'object', additionalProperties: true } },
            usage: { type: 'object', additionalProperties: true },
          },
          additionalProperties: true,
        },
        CatalogResponse: {
          type: 'object',
          required: ['data'],
          properties: {
            data: { type: 'array', items: schemaRef('Model') },
          },
          additionalProperties: true,
        },
        EmbeddingModelsResponse: {
          type: 'object',
          required: ['data'],
          properties: {
            data: { type: 'array', items: schemaRef('Model') },
          },
          additionalProperties: true,
        },
        TranscriptionModelsResponse: {
          type: 'object',
          required: ['data'],
          properties: {
            data: { type: 'array', items: schemaRef('Model') },
          },
          additionalProperties: true,
        },
        ProvidersResponse: {
          type: 'object',
          required: ['data'],
          properties: {
            data: { type: 'array', items: { type: 'object', additionalProperties: true } },
          },
          additionalProperties: true,
        },
        ModelsByProviderResponse: {
          type: 'object',
          required: ['providers'],
          properties: {
            providers: { type: 'array', items: { type: 'object', additionalProperties: true } },
            total_providers: { type: 'integer' },
            total_models: { type: 'integer' },
          },
          additionalProperties: true,
        },
        ModelEndpointsResponse: {
          type: 'object',
          required: ['data'],
          properties: {
            data: {
              type: 'object',
              required: ['id', 'endpoints'],
              properties: {
                id: { type: 'string' },
                endpoints: { type: 'array', items: { type: 'object', additionalProperties: true } },
              },
              additionalProperties: true,
            },
          },
          additionalProperties: true,
        },
        ModelValidationRequest: {
          type: 'object',
          required: ['modelId'],
          properties: {
            modelId: { type: 'string', minLength: 1 },
          },
          additionalProperties: false,
        },
        ModelValidationResponse: {
          type: 'object',
          required: ['valid'],
          properties: {
            valid: { type: 'boolean' },
            reason: { type: 'string', enum: ['unavailable'] },
          },
          additionalProperties: false,
        },
        OrganizationModelsResponse: {
          type: 'object',
          required: ['data'],
          properties: {
            data: { type: 'array', items: schemaRef('Model') },
          },
          additionalProperties: true,
        },
        AutoRoutingPreviewRequest: {
          type: 'object',
          required: ['prompt', 'profile'],
          properties: {
            prompt: { type: 'string', minLength: 1, maxLength: 8000 },
            profile: { type: 'object', additionalProperties: true },
            currentModel: { type: 'object', additionalProperties: true },
          },
          additionalProperties: false,
        },
        AutoRoutingPreviewResponse: {
          type: 'object',
          properties: {
            selection: { type: 'object', additionalProperties: true },
            benchmark: { type: 'object', additionalProperties: true },
            comparisons: { type: 'array', items: { type: 'object', additionalProperties: true } },
          },
          additionalProperties: true,
        },
        ProfileResponse: {
          type: 'object',
          required: ['account', 'organization', 'balance'],
          properties: {
            account: {
              type: 'object',
              required: ['id', 'name', 'email'],
              properties: {
                id: { type: 'string' },
                name: { type: ['string', 'null'] },
                email: { type: ['string', 'null'] },
              },
              additionalProperties: false,
            },
            organization: {
              oneOf: [
                { type: 'null' },
                {
                  type: 'object',
                  required: ['id', 'name'],
                  properties: {
                    id: { type: 'string' },
                    name: { type: 'string' },
                  },
                  additionalProperties: false,
                },
              ],
            },
            balance: {
              type: 'object',
              required: ['credits', 'isDepleted'],
              properties: {
                credits: { type: 'number' },
                isDepleted: { type: 'boolean' },
              },
              additionalProperties: false,
            },
          },
          additionalProperties: false,
        },
        ProtectedResourceMetadata: {
          type: 'object',
          required: [
            'resource',
            'authorization_servers',
            'scopes_supported',
            'bearer_methods_supported',
          ],
          properties: {
            resource: { type: 'string', format: 'uri' },
            authorization_servers: { type: 'array', items: { type: 'string', format: 'uri' } },
            scopes_supported: { type: 'array', items: { type: 'string' } },
            bearer_methods_supported: { type: 'array', items: { type: 'string' } },
            resource_documentation: { type: 'string', format: 'uri' },
          },
          additionalProperties: true,
        },
        OpenApiDocument: {
          type: 'object',
          required: ['openapi', 'info', 'paths'],
          properties: {
            openapi: { type: 'string' },
            info: { type: 'object', additionalProperties: true },
            paths: { type: 'object', additionalProperties: true },
          },
          additionalProperties: true,
        },
        ...catalogSchemas,
      },
    },
    paths: {
      '/api/openapi.json': {
        get: {
          operationId: 'getOpenApiDocument',
          tags: ['OpenAPI'],
          summary: 'Get the OpenAPI 3.1.0 specification',
          description: 'Returns the public AI Gateway OpenAPI specification at the app root.',
          security: [],
          responses: {
            '200': jsonResponse('OpenAPI 3.1.0 specification.', schemaRef('OpenApiDocument')),
            ...errorResponses('InternalError'),
          },
        },
        head: {
          operationId: 'headOpenApiDocument',
          tags: ['OpenAPI'],
          summary: 'Get OpenAPI specification headers',
          security: [],
          responses: {
            '200': headResponse('Headers for the OpenAPI 3.1.0 specification.'),
            ...errorResponses('InternalError'),
          },
        },
      },
      '/api/v1/openapi.json': {
        get: {
          operationId: 'getV1OpenApiDocument',
          tags: ['OpenAPI'],
          summary: 'Get the OpenAPI 3.1.0 specification under /api/v1',
          description:
            'Returns the same public AI Gateway OpenAPI specification as /api/openapi.json.',
          security: [],
          responses: {
            '200': jsonResponse('OpenAPI 3.1.0 specification.', schemaRef('OpenApiDocument')),
            ...errorResponses('InternalError'),
          },
        },
        head: {
          operationId: 'headV1OpenApiDocument',
          tags: ['OpenAPI'],
          summary: 'Get OpenAPI specification headers under /api/v1',
          security: [],
          responses: {
            '200': headResponse('Headers for the OpenAPI 3.1.0 specification.'),
            ...errorResponses('InternalError'),
          },
        },
      },
      '/api/v1/chat/completions': {
        post: {
          operationId: 'createChatCompletion',
          tags: ['Inference'],
          summary: 'Create a chat completion',
          description:
            'OpenAI-compatible chat completions. Returns JSON by default or a server-sent event stream when `stream` is true.',
          security: optionalBearerSecurity,
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: schemaRef('ChatCompletionRequest') },
            },
          },
          responses: {
            '200': {
              description: 'Chat completion JSON or server-sent event stream.',
              headers: {
                'x-request-id': {
                  description: 'Gateway request identifier.',
                  schema: { type: 'string' },
                },
                'x-kilo-resolved-model': {
                  description: 'Resolved gateway model identifier.',
                  schema: { type: 'string' },
                },
              },
              content: {
                'application/json': { schema: schemaRef('ChatCompletionResponse') },
                'text/event-stream': {
                  schema: { type: 'string', description: 'Server-sent event stream.' },
                },
              },
            },
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'Forbidden',
              'NotFound',
              'Conflict',
              'TooManyRequests',
              'InternalError'
            ),
          },
        },
      },
      '/api/v1/responses': {
        post: {
          operationId: 'createResponse',
          tags: ['Inference'],
          summary: 'Create a response',
          description:
            'OpenAI-compatible Responses API endpoint. Returns JSON or a server-sent event stream when `stream` is true. Stateful `store` and `previous_response_id` are not supported.',
          security: optionalBearerSecurity,
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: schemaRef('ResponsesRequest') },
            },
          },
          responses: {
            '200': {
              description: 'Response JSON or server-sent event stream.',
              content: {
                'application/json': { schema: schemaRef('ResponsesResponse') },
                'text/event-stream': {
                  schema: { type: 'string', description: 'Server-sent event stream.' },
                },
              },
            },
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'Forbidden',
              'NotFound',
              'Conflict',
              'TooManyRequests',
              'InternalError'
            ),
          },
        },
      },
      '/api/v1/messages': {
        post: {
          operationId: 'createMessage',
          tags: ['Inference'],
          summary: 'Create an Anthropic-style message',
          description:
            'Anthropic Messages API endpoint. Returns JSON or a server-sent event stream when `stream` is true.',
          security: optionalBearerSecurity,
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: schemaRef('MessagesRequest') },
            },
          },
          responses: {
            '200': {
              description: 'Message JSON or server-sent event stream.',
              content: {
                'application/json': { schema: schemaRef('MessagesResponse') },
                'text/event-stream': {
                  schema: { type: 'string', description: 'Server-sent event stream.' },
                },
              },
            },
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'Forbidden',
              'NotFound',
              'Conflict',
              'TooManyRequests',
              'InternalError'
            ),
          },
        },
      },
      '/api/v1/models/{model}:generateContent': {
        post: {
          operationId: 'generateContentV1',
          tags: ['Inference'],
          summary: 'Generate Gemini content under /api/v1',
          description: 'Gemini `generateContent` endpoint served under the v1 API prefix.',
          security: optionalBearerSecurity,
          parameters: [geminiModelParameter],
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: schemaRef('GenerateContentRequest') },
            },
          },
          responses: {
            '200': jsonResponse('Generated content.', schemaRef('GenerateContentResponse')),
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'Forbidden',
              'NotFound',
              'TooManyRequests',
              'InternalError'
            ),
          },
        },
      },
      '/api/v1/models/{model}:streamGenerateContent': {
        post: {
          operationId: 'streamGenerateContentV1',
          tags: ['Inference'],
          summary: 'Stream Gemini content under /api/v1',
          description:
            'Gemini `streamGenerateContent` endpoint served under the v1 API prefix. Requires `?alt=sse`.',
          security: optionalBearerSecurity,
          parameters: [
            geminiModelParameter,
            {
              name: 'alt',
              in: 'query',
              required: true,
              description: 'Must be `sse` for streamed requests.',
              schema: { type: 'string', enum: ['sse'] },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: schemaRef('GenerateContentRequest') },
            },
          },
          responses: {
            '200': sseResponse('Generated content stream.'),
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'Forbidden',
              'NotFound',
              'TooManyRequests',
              'InternalError'
            ),
          },
        },
      },
      '/api/v1beta/models/{model}:generateContent': {
        post: {
          operationId: 'generateContentV1Beta',
          tags: ['Inference'],
          summary: 'Generate Gemini content',
          description:
            'Gemini `generateContent` endpoint served under the v1beta API prefix used by Google SDKs.',
          security: optionalBearerSecurity,
          parameters: [geminiModelParameter],
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: schemaRef('GenerateContentRequest') },
            },
          },
          responses: {
            '200': jsonResponse('Generated content.', schemaRef('GenerateContentResponse')),
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'Forbidden',
              'NotFound',
              'TooManyRequests',
              'InternalError'
            ),
          },
        },
      },
      '/api/v1beta/models/{model}:streamGenerateContent': {
        post: {
          operationId: 'streamGenerateContentV1Beta',
          tags: ['Inference'],
          summary: 'Stream Gemini content',
          description:
            'Gemini `streamGenerateContent` endpoint served under the v1beta API prefix. Requires `?alt=sse`.',
          security: optionalBearerSecurity,
          parameters: [
            geminiModelParameter,
            {
              name: 'alt',
              in: 'query',
              required: true,
              description: 'Must be `sse` for streamed requests.',
              schema: { type: 'string', enum: ['sse'] },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: schemaRef('GenerateContentRequest') },
            },
          },
          responses: {
            '200': sseResponse('Generated content stream.'),
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'Forbidden',
              'NotFound',
              'TooManyRequests',
              'InternalError'
            ),
          },
        },
      },
      '/api/v1/embeddings': {
        post: {
          operationId: 'createEmbedding',
          tags: ['Embeddings'],
          summary: 'Create embeddings',
          description: 'OpenAI-compatible embeddings endpoint.',
          security: optionalBearerSecurity,
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: schemaRef('EmbeddingsRequest') },
            },
          },
          responses: {
            '200': jsonResponse('Embedding vectors.', schemaRef('EmbeddingsResponse')),
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'Forbidden',
              'NotFound',
              'TooManyRequests',
              'InternalError'
            ),
          },
        },
      },
      '/api/v1/embedding-models': {
        get: {
          operationId: 'listEmbeddingModels',
          tags: ['Embeddings'],
          summary: 'List embedding models',
          security: optionalBearerSecurity,
          responses: {
            '200': jsonResponse(
              'Available embedding models.',
              schemaRef('EmbeddingModelsResponse')
            ),
            ...errorResponses('BadRequest', 'Unauthorized', 'InternalError'),
          },
        },
        head: {
          operationId: 'headEmbeddingModels',
          tags: ['Embeddings'],
          summary: 'List embedding models headers',
          security: optionalBearerSecurity,
          responses: {
            '200': headResponse('Headers for the embedding models catalog.'),
            ...errorResponses('BadRequest', 'Unauthorized', 'InternalError'),
          },
        },
      },
      '/api/v1/fim/completions': {
        post: {
          operationId: 'createFimCompletion',
          tags: ['Completions'],
          summary: 'Create a fill-in-the-middle completion',
          description: 'Fill-in-the-middle completions endpoint.',
          security: optionalBearerSecurity,
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: schemaRef('FimCompletionRequest') },
            },
          },
          responses: {
            '200': {
              description: 'FIM completion JSON or server-sent event stream.',
              content: {
                'application/json': { schema: schemaRef('FimCompletionResponse') },
                'text/event-stream': {
                  schema: { type: 'string', description: 'Server-sent event stream.' },
                },
              },
            },
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'Forbidden',
              'NotFound',
              'TooManyRequests',
              'InternalError'
            ),
          },
        },
      },
      '/api/v1/audio/transcriptions': {
        post: {
          operationId: 'createAudioTranscription',
          tags: ['Audio'],
          summary: 'Transcribe audio',
          description:
            'Accepts a JSON input_audio payload or a multipart audio upload and returns a transcription.',
          security: optionalBearerSecurity,
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: schemaRef('TranscriptionRequest') },
              'multipart/form-data': { schema: schemaRef('TranscriptionMultipartRequest') },
            },
          },
          responses: {
            '200': jsonResponse('Transcription result.', schemaRef('TranscriptionResponse')),
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'Forbidden',
              'NotFound',
              'TooManyRequests',
              'InternalError'
            ),
          },
        },
      },
      '/api/v1/transcription-models': {
        get: {
          operationId: 'listTranscriptionModels',
          tags: ['Audio'],
          summary: 'List transcription models',
          security: optionalBearerSecurity,
          responses: {
            '200': jsonResponse(
              'Available transcription models.',
              schemaRef('TranscriptionModelsResponse')
            ),
            ...errorResponses('BadRequest', 'Unauthorized', 'InternalError'),
          },
        },
        head: {
          operationId: 'headTranscriptionModels',
          tags: ['Audio'],
          summary: 'List transcription models headers',
          security: optionalBearerSecurity,
          responses: {
            '200': headResponse('Headers for the transcription models catalog.'),
            ...errorResponses('BadRequest', 'Unauthorized', 'InternalError'),
          },
        },
      },
      '/api/v1/systemone': {
        post: {
          operationId: 'createSystemOneCompletion',
          tags: ['SystemOne'],
          summary: 'Run a SystemOne request',
          description: 'SystemOne classifier/prompt endpoint for the typesafe gateway route.',
          security: optionalBearerSecurity,
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: schemaRef('SystemOneRequest') },
            },
          },
          responses: {
            '200': {
              description: 'SystemOne JSON or server-sent event stream.',
              content: {
                'application/json': { schema: schemaRef('SystemOneResponse') },
                'text/event-stream': {
                  schema: { type: 'string', description: 'Server-sent event stream.' },
                },
              },
            },
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'Forbidden',
              'NotFound',
              'TooManyRequests',
              'InternalError'
            ),
          },
        },
      },
      '/api/v1/models': {
        get: {
          operationId: 'listModels',
          tags: ['Models'],
          summary: 'List the model catalog',
          security: optionalBearerSecurity,
          parameters: catalogQueryParameters,
          responses: {
            '200': jsonResponse('Model catalog.', schemaRef('CatalogResponse')),
            ...errorResponses('BadRequest', 'Unauthorized', 'InternalError'),
          },
        },
        head: {
          operationId: 'headModels',
          tags: ['Models'],
          summary: 'List the model catalog headers',
          security: optionalBearerSecurity,
          parameters: catalogQueryParameters,
          responses: {
            '200': headResponse('Headers for the model catalog.'),
            ...errorResponses('BadRequest', 'Unauthorized', 'InternalError'),
          },
        },
      },
      '/api/v1/models/validate': {
        post: {
          operationId: 'validateModel',
          tags: ['Models'],
          summary: 'Validate model availability',
          security: optionalBearerSecurity,
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: schemaRef('ModelValidationRequest') },
            },
          },
          responses: {
            '200': jsonResponse('Validation result.', schemaRef('ModelValidationResponse')),
            ...errorResponses('BadRequest', 'Unauthorized', 'InternalError'),
          },
        },
      },
      '/api/v1/models/{provider}/{model}/endpoints': {
        get: {
          operationId: 'getModelEndpoints',
          tags: ['Models'],
          summary: 'List endpoints for a model',
          security: optionalBearerSecurity,
          parameters: [providerParameter, modelParameter],
          responses: {
            '200': jsonResponse('Model endpoints.', schemaRef('ModelEndpointsResponse')),
            ...errorResponses('BadRequest', 'Unauthorized', 'NotFound', 'InternalError'),
          },
        },
        head: {
          operationId: 'headModelEndpoints',
          tags: ['Models'],
          summary: 'List endpoints for a model headers',
          security: optionalBearerSecurity,
          parameters: [providerParameter, modelParameter],
          responses: {
            '200': headResponse('Headers for the model endpoints response.'),
            ...errorResponses('BadRequest', 'Unauthorized', 'NotFound', 'InternalError'),
          },
        },
      },
      '/api/v1/models-by-provider': {
        get: {
          operationId: 'listModelsByProvider',
          tags: ['Models'],
          summary: 'List models grouped by provider',
          security: optionalBearerSecurity,
          responses: {
            '200': jsonResponse(
              'Models grouped by provider.',
              schemaRef('ModelsByProviderResponse')
            ),
            ...errorResponses('BadRequest', 'Unauthorized', 'InternalError'),
          },
        },
        head: {
          operationId: 'headModelsByProvider',
          tags: ['Models'],
          summary: 'List models grouped by provider headers',
          security: optionalBearerSecurity,
          responses: {
            '200': headResponse('Headers for the models-by-provider response.'),
            ...errorResponses('BadRequest', 'Unauthorized', 'InternalError'),
          },
        },
      },
      '/api/v1/providers': {
        get: {
          operationId: 'listProviders',
          tags: ['Models'],
          summary: 'List model providers',
          security: optionalBearerSecurity,
          responses: {
            '200': jsonResponse('Model providers.', schemaRef('ProvidersResponse')),
            ...errorResponses('BadRequest', 'Unauthorized', 'InternalError'),
          },
        },
        head: {
          operationId: 'headProviders',
          tags: ['Models'],
          summary: 'List model providers headers',
          security: optionalBearerSecurity,
          responses: {
            '200': headResponse('Headers for the providers list.'),
            ...errorResponses('BadRequest', 'Unauthorized', 'InternalError'),
          },
        },
      },
      '/api/v1/organizations/{id}/models': {
        get: {
          operationId: 'listOrganizationModels',
          tags: ['Organizations'],
          summary: 'List the member-effective organization model catalog',
          security: bearerSecurity,
          parameters: [organizationIdParameter],
          responses: {
            '200': jsonResponse(
              'Organization model catalog.',
              schemaRef('OrganizationModelsResponse')
            ),
            ...errorResponses('BadRequest', 'Unauthorized', 'Forbidden', 'InternalError'),
          },
        },
      },
      '/api/v1/organizations/{id}/models/validate': {
        post: {
          operationId: 'validateOrganizationModel',
          tags: ['Organizations'],
          summary: 'Validate model availability for an organization member',
          security: bearerSecurity,
          parameters: [organizationIdParameter],
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: schemaRef('ModelValidationRequest') },
            },
          },
          responses: {
            '200': jsonResponse('Validation result.', schemaRef('ModelValidationResponse')),
            ...errorResponses('BadRequest', 'Unauthorized', 'Forbidden', 'InternalError'),
          },
        },
      },
      '/api/v1/auto-routing/preview': {
        post: {
          operationId: 'createAutoRoutingPreview',
          tags: ['Auto-routing'],
          summary: 'Preview auto-routing for a prompt',
          security: bearerSecurity,
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: schemaRef('AutoRoutingPreviewRequest') },
            },
          },
          responses: {
            '200': jsonResponse(
              'Auto-routing preview.',
              schemaRef('AutoRoutingPreviewResponse')
            ),
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'Forbidden',
              'TooManyRequests',
              'InternalError'
            ),
          },
        },
      },
      '/api/v1/profile': {
        get: {
          operationId: 'getGatewayProfile',
          tags: ['Profile'],
          summary: 'Get the caller account profile and credit balance',
          description:
            'Requires a UTS token with the `kilo-gateway:profile.read` scope. Returns only the active bound organization.',
          security: bearerSecurity,
          responses: {
            '200': jsonResponse('Account profile.', schemaRef('ProfileResponse')),
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'Forbidden',
              'ServiceUnavailable',
              'InternalError'
            ),
          },
        },
      },
      '/.well-known/oauth-protected-resource': {
        get: {
          operationId: 'getOAuthProtectedResourceMetadata',
          tags: ['OAuth'],
          summary: 'Get RFC 9728 protected-resource metadata',
          security: [],
          responses: {
            '200': jsonResponse(
              'OAuth protected-resource metadata.',
              schemaRef('ProtectedResourceMetadata')
            ),
            ...errorResponses('NotFound', 'InternalError'),
          },
        },
      },
      '/.well-known/oauth-protected-resource/{resource}': {
        get: {
          operationId: 'getEndpointOAuthProtectedResourceMetadata',
          tags: ['OAuth'],
          summary: 'Get RFC 9728 protected-resource metadata for an endpoint',
          security: [],
          parameters: [oauthResourceParameter],
          responses: {
            '200': jsonResponse(
              'OAuth protected-resource metadata for the endpoint.',
              schemaRef('ProtectedResourceMetadata')
            ),
            ...errorResponses('NotFound', 'InternalError'),
          },
        },
      },
    },
  };
}

let cachedDocument: ReturnType<typeof generateGatewayOpenApiDocument> | undefined;

function gatewayOpenApiDocument() {
  cachedDocument ??= generateGatewayOpenApiDocument();
  return cachedDocument;
}

export { generateGatewayOpenApiDocument };

/**
 * Serves the public AI Gateway OpenAPI 3.1.0 document from a deterministic
 * cached representation. HEAD returns the same headers with an empty body.
 */
export function handleGatewayOpenApiRequest(request: Request): Response {
  const body = JSON.stringify(gatewayOpenApiDocument());
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': OPENAPI_CACHE_CONTROL,
    'content-length': String(new TextEncoder().encode(body).byteLength),
  };
  if (request.method === 'HEAD') {
    return new Response(null, { status: 200, headers });
  }
  return new Response(body, { status: 200, headers });
}
