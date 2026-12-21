import * as z from 'zod';
import {
  ModelValidationRequestSchema,
  ModelValidationResponseSchema,
} from './model-validation-contract';

const OPENAPI_VERSION = '3.1.0';
const JSON_SCHEMA_DIALECT = 'https://json-schema.org/draft/2020-12/schema';
const OPENAPI_CACHE_CONTROL = 'public, max-age=3600';

type JsonSchema = Record<string, unknown>;

const schemaRef = (name: string): JsonSchema => ({ $ref: `#/components/schemas/${name}` });

function componentSchema(schema: z.ZodType, io: 'input' | 'output'): JsonSchema {
  const jsonSchema = {
    ...(z.toJSONSchema(schema, { target: 'draft-2020-12', io }) as JsonSchema),
  };
  delete jsonSchema.$schema;
  return jsonSchema;
}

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
  PaymentRequired: '402',
  Forbidden: '403',
  NotFound: '404',
  Conflict: '409',
  PayloadTooLarge: '413',
  TooManyRequests: '429',
  InternalError: '500',
  BadGateway: '502',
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

function systemOneErrorResponses(...names: string[]): Record<string, JsonSchema> {
  const schema: JsonSchema = {
    anyOf: [schemaRef('ErrorEnvelope'), schemaRef('SystemOneError')],
  };
  return Object.fromEntries(
    names.map(name => [ERROR_RESPONSE_STATUS[name], jsonResponse(`${name} error.`, schema)])
  );
}

function emptyResponse(description: string): JsonSchema {
  return { description };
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
      'Cache-Control': {
        description: 'Cache directives of the corresponding GET representation.',
        schema: { type: 'string' },
      },
      'Content-Length': {
        description: 'Size in bytes of the corresponding GET representation.',
        schema: { type: 'integer' },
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

const organizationIdParameter = pathParameter('id', 'Kilo organization identifier.', 'org_123');
const providerParameter = pathParameter('provider', 'Model provider identifier.', 'anthropic');
const modelParameter = pathParameter('model', 'URL-encoded model identifier.', 'claude-sonnet-4');
const geminiModelParameter = pathParameter(
  'model',
  'URL-encoded Gemini model identifier, possibly with a provider prefix.',
  'google/gemini-2.5-pro'
);

const bearerSecurity = [{ bearerAuth: [] }];
const optionalBearerSecurity = [{}, { bearerAuth: [] }];

const organizationHeaderParameter = {
  name: 'x-kilocode-organizationid',
  in: 'header',
  required: false,
  description:
    'Kilo organization identifier selecting the organization whose member-effective catalog or payer is requested. The credential must permit the selected organization.',
  schema: { type: 'string' },
};

function oauthEndpointMetadataPath(operationId: string, summary: string) {
  return {
    get: {
      operationId,
      tags: ['OAuth'],
      summary,
      security: [],
      responses: {
        '200': jsonResponse(
          'OAuth protected-resource metadata for the endpoint.',
          schemaRef('ProtectedResourceMetadata')
        ),
        '404': emptyResponse('Protected-resource metadata is not available for this endpoint.'),
      },
    },
  };
}

const audienceQueryParameter = {
  name: 'audience',
  in: 'query',
  required: false,
  description: 'Model catalog audience to return.',
  schema: { type: 'string', enum: ['member', 'shared_services'] },
};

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
        PaymentRequired: jsonResponse(
          'Insufficient credits or balance to cover the request.',
          schemaRef('ErrorEnvelope')
        ),
        Forbidden: jsonResponse('Access denied.', schemaRef('ErrorEnvelope')),
        NotFound: jsonResponse('Resource not found.', schemaRef('ErrorEnvelope')),
        Conflict: jsonResponse('Request conflicts with gateway state.', schemaRef('ErrorEnvelope')),
        PayloadTooLarge: jsonResponse('Request body is too large.', schemaRef('ErrorEnvelope')),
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
        BadGateway: jsonResponse('Upstream provider failed.', schemaRef('ErrorEnvelope')),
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
            code: { type: ['string', 'integer', 'null'] },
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
              description: 'Text, array of texts, array of token IDs, or array of token-ID arrays.',
              oneOf: [
                { type: 'string' },
                { type: 'array', items: { type: 'string' } },
                { type: 'array', items: { type: 'integer' } },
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
                  embedding: {
                    description: 'Embedding vector, or its base64 string when requested.',
                    oneOf: [{ type: 'array', items: { type: 'number' } }, { type: 'string' }],
                  },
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
          required: ['model', 'prompt', 'max_tokens'],
          properties: {
            model: { type: 'string' },
            prompt: { type: 'string' },
            suffix: { type: 'string' },
            max_tokens: {
              type: 'integer',
              minimum: 1,
              maximum: 1000,
              description:
                'Maximum number of tokens to generate. Required, and must be at most 1000; requests missing it or exceeding 1000 return 503.',
            },
            min_tokens: { type: 'integer' },
            stop: { type: 'array', items: { type: 'string' } },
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
            model: { type: 'string', minLength: 1 },
            input_audio: {
              type: 'object',
              required: ['data', 'format'],
              properties: {
                data: { type: 'string', minLength: 1, description: 'Base64-encoded audio bytes.' },
                format: {
                  type: 'string',
                  minLength: 1,
                  description: 'Audio format, for example `wav` or `mp3`.',
                },
              },
              additionalProperties: true,
            },
            language: { type: 'string', minLength: 1 },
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
            file: {
              type: 'string',
              contentMediaType: 'application/octet-stream',
              description: 'Audio file upload.',
            },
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
        SystemOneEntry: {
          description: 'JSON value used as System One state, instruction, or criterion.',
          oneOf: [
            { type: 'string' },
            { type: 'object', additionalProperties: true },
            { type: 'array', items: true },
            { type: 'null' },
          ],
        },
        SystemOneQuestion: {
          description: 'One System One question definition.',
          oneOf: [
            {
              type: 'object',
              required: ['type'],
              properties: {
                type: { const: 'noul' },
                instructions: schemaRef('SystemOneEntry'),
                criteria: {
                  oneOf: [
                    { type: 'null' },
                    {
                      type: 'object',
                      properties: {
                        true: schemaRef('SystemOneEntry'),
                        false: schemaRef('SystemOneEntry'),
                      },
                      additionalProperties: true,
                    },
                  ],
                },
              },
              additionalProperties: true,
            },
            {
              type: 'object',
              required: ['type', 'criteria'],
              properties: {
                type: { const: 'choice' },
                instructions: schemaRef('SystemOneEntry'),
                criteria: {
                  type: 'object',
                  additionalProperties: schemaRef('SystemOneEntry'),
                },
              },
              additionalProperties: true,
            },
            {
              type: 'object',
              required: ['type', 'criteria'],
              properties: {
                type: { const: 'score' },
                instructions: schemaRef('SystemOneEntry'),
                criteria: {
                  type: 'array',
                  minItems: 2,
                  items: schemaRef('SystemOneEntry'),
                },
              },
              additionalProperties: true,
            },
          ],
        },
        SystemOneAnswer: {
          description: 'One answer returned for a System One question.',
          oneOf: [
            {
              type: 'object',
              required: ['type', 'noul'],
              properties: {
                type: { const: 'noul' },
                noul: { type: 'number', minimum: 0, maximum: 1 },
              },
              additionalProperties: true,
            },
            {
              type: 'object',
              required: ['type', 'choice', 'confidence', 'probabilities'],
              properties: {
                type: { const: 'choice' },
                choice: { type: 'string' },
                confidence: { type: 'number', minimum: 0, maximum: 1 },
                probabilities: {
                  type: 'object',
                  additionalProperties: { type: 'number', minimum: 0, maximum: 1 },
                },
              },
              additionalProperties: true,
            },
            {
              type: 'object',
              required: ['type', 'score', 'confidence', 'probabilities', 'legend'],
              properties: {
                type: { const: 'score' },
                score: { type: 'number', minimum: 0 },
                confidence: { type: 'number', minimum: 0, maximum: 1 },
                probabilities: {
                  type: 'object',
                  additionalProperties: { type: 'number', minimum: 0, maximum: 1 },
                },
                legend: {
                  type: 'object',
                  additionalProperties: schemaRef('SystemOneEntry'),
                },
              },
              additionalProperties: true,
            },
          ],
        },
        SystemOneRequest: {
          type: 'object',
          required: ['state', 'questions'],
          properties: {
            model: {
              type: 'string',
              default: 'typesafe/jev-1.13',
              description: 'System One model identifier. Defaults to `typesafe/jev-1.13`.',
            },
            state: {
              ...schemaRef('SystemOneEntry'),
              description:
                'JSON value used as System One state. At most 128 KiB serialized is accepted.',
            },
            provider: {
              type: 'object',
              properties: {
                data_collection: { type: 'string', enum: ['allow', 'deny'] },
                zdr: { type: 'boolean' },
              },
              additionalProperties: true,
            },
            questions: {
              type: 'object',
              minProperties: 1,
              maxProperties: 64,
              description:
                'Map of question identifiers to questions. At least one question is required; at most 64 questions and 128 KiB serialized are accepted.',
              additionalProperties: schemaRef('SystemOneQuestion'),
            },
          },
          additionalProperties: true,
        },
        SystemOneResponse: {
          type: 'object',
          required: ['id', 'model', 'answers', 'usage'],
          properties: {
            id: { type: 'string', minLength: 1 },
            model: { type: 'string', minLength: 1 },
            provider: { type: 'string' },
            answers: {
              type: 'object',
              additionalProperties: schemaRef('SystemOneAnswer'),
            },
            usage: {
              type: 'object',
              required: ['input_tokens', 'output_tokens', 'cost'],
              properties: {
                input_tokens: { type: 'integer', minimum: 0 },
                output_tokens: { type: 'integer', minimum: 0 },
                cost: { type: 'number', minimum: 0 },
              },
              additionalProperties: true,
            },
          },
          additionalProperties: true,
        },
        SystemOneError: {
          type: 'object',
          required: ['message', 'error_type'],
          properties: {
            message: { type: 'string' },
            error_type: { type: 'string' },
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
        EmbeddingModel: {
          type: 'object',
          required: ['id', 'name', 'scoreThreshold'],
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            dimension: { type: 'integer' },
            scoreThreshold: { type: 'number' },
            note: { type: 'string' },
            dimensionMode: { type: 'string', enum: ['fixed'] },
          },
          additionalProperties: false,
        },
        EmbeddingModelsResponse: {
          type: 'object',
          required: ['defaultModel', 'models', 'aliases'],
          properties: {
            defaultModel: { type: 'string' },
            models: { type: 'array', items: schemaRef('EmbeddingModel') },
            aliases: {
              type: 'object',
              additionalProperties: { type: 'string' },
            },
          },
          additionalProperties: false,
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
        ModelValidationRequest: componentSchema(ModelValidationRequestSchema, 'input'),
        ModelValidationResponse: componentSchema(ModelValidationResponseSchema, 'output'),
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
            profile: { type: 'string', enum: ['efficient', 'frontier'] },
            currentModel: {
              type: 'object',
              required: ['model', 'variant'],
              properties: {
                model: { type: 'string', minLength: 1 },
                variant: { type: ['string', 'null'], minLength: 1 },
              },
              additionalProperties: false,
            },
          },
          additionalProperties: false,
        },
        AutoRoutingComparisonCandidate: {
          type: 'object',
          required: [
            'model',
            'variant',
            'avgCostUsdPerBenchmarkCase',
            'taskFit',
            'benchmarkRuns',
            'predicted',
            'current',
          ],
          properties: {
            model: { type: 'string', minLength: 1 },
            variant: { type: ['string', 'null'], minLength: 1 },
            avgCostUsdPerBenchmarkCase: { type: ['number', 'null'], minimum: 0 },
            taskFit: {
              type: ['string', 'null'],
              enum: ['meets_threshold', 'below_threshold', null],
            },
            benchmarkRuns: { type: ['integer', 'null'], minimum: 0 },
            predicted: { type: 'boolean' },
            current: { type: 'boolean' },
          },
          additionalProperties: false,
        },
        AutoRoutingComparisons: {
          description:
            'Benchmark comparison for a draft routing preview. It uses no usage or billing data and has no tier recommendation.',
          oneOf: [
            {
              type: 'object',
              required: ['status', 'tableVersion', 'tableGeneratedAt', 'candidates'],
              properties: {
                status: { const: 'available' },
                tableVersion: { type: 'string', minLength: 1 },
                tableGeneratedAt: { type: ['string', 'null'], minLength: 1 },
                candidates: {
                  type: 'array',
                  items: schemaRef('AutoRoutingComparisonCandidate'),
                },
              },
              additionalProperties: false,
            },
            {
              type: 'object',
              required: ['status', 'reason'],
              properties: {
                status: { const: 'unavailable' },
                reason: {
                  type: 'string',
                  enum: ['no_comparison_context', 'no_benchmark_numbers', 'policy_check_failed'],
                },
              },
              additionalProperties: false,
            },
          ],
        },
        AutoRoutingPreviewResponse: {
          type: 'object',
          required: [
            'model',
            'predictedVariant',
            'taskType',
            'subtaskType',
            'classifierAttributes',
            'comparisons',
          ],
          properties: {
            model: { type: ['string', 'null'], minLength: 1 },
            predictedVariant: { type: ['string', 'null'], minLength: 1 },
            taskType: {
              type: 'string',
              enum: [
                'implementation',
                'debugging',
                'refactoring',
                'planning_design',
                'investigation',
                'agentic_execution',
              ],
            },
            subtaskType: {
              type: 'string',
              enum: [
                'feature_development',
                'code_generation',
                'test_creation',
                'bug_fixing',
                'test_repair',
                'root_cause_analysis',
                'code_cleanup',
                'architecture_improvement',
                'migration',
                'architecture_design',
                'technical_planning',
                'system_design',
                'repo_exploration',
                'codebase_understanding',
                'external_research',
                'tool_usage',
                'terminal_operations',
                'multi_step_execution',
              ],
            },
            classifierAttributes: {
              type: 'object',
              required: [
                'contextComplexity',
                'reasoningComplexity',
                'riskLevel',
                'executionMode',
                'requiresTools',
              ],
              properties: {
                contextComplexity: { type: 'string', enum: ['small', 'medium', 'large'] },
                reasoningComplexity: { type: 'string', enum: ['low', 'medium', 'high'] },
                riskLevel: { type: 'string', enum: ['low', 'medium', 'high'] },
                executionMode: {
                  type: 'string',
                  enum: ['answer_only', 'code_change', 'command_execution', 'multi_step_project'],
                },
                requiresTools: { type: 'boolean' },
              },
              additionalProperties: false,
            },
            comparisons: schemaRef('AutoRoutingComparisons'),
          },
          additionalProperties: false,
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
      '/api/v1/openapi.json': {
        get: {
          operationId: 'getV1OpenApiDocument',
          tags: ['OpenAPI'],
          summary: 'Get the OpenAPI 3.1.0 specification under /api/v1',
          description: 'Returns the public AI Gateway OpenAPI 3.1.0 specification.',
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
              'PaymentRequired',
              'Forbidden',
              'NotFound',
              'Conflict',
              'TooManyRequests',
              'InternalError',
              'BadGateway',
              'ServiceUnavailable'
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
              'PaymentRequired',
              'Forbidden',
              'NotFound',
              'Conflict',
              'TooManyRequests',
              'InternalError',
              'BadGateway',
              'ServiceUnavailable'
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
              'PaymentRequired',
              'Forbidden',
              'NotFound',
              'Conflict',
              'TooManyRequests',
              'InternalError',
              'BadGateway',
              'ServiceUnavailable'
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
              'PaymentRequired',
              'Forbidden',
              'NotFound',
              'TooManyRequests',
              'InternalError',
              'BadGateway',
              'ServiceUnavailable'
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
              'PaymentRequired',
              'Forbidden',
              'NotFound',
              'TooManyRequests',
              'InternalError',
              'BadGateway',
              'ServiceUnavailable'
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
              'PaymentRequired',
              'Forbidden',
              'NotFound',
              'TooManyRequests',
              'InternalError',
              'BadGateway',
              'ServiceUnavailable'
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
              'PaymentRequired',
              'Forbidden',
              'NotFound',
              'TooManyRequests',
              'InternalError',
              'BadGateway',
              'ServiceUnavailable'
            ),
          },
        },
      },
      '/api/v1/{model}:generateContent': {
        post: {
          operationId: 'generateContentBareV1',
          tags: ['Inference'],
          summary: 'Generate Gemini content for a model without the models/ prefix',
          description:
            'Gemini `generateContent` endpoint for a model id sent without the `models/` prefix, used when the id contains a slash.',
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
              'PaymentRequired',
              'Forbidden',
              'NotFound',
              'TooManyRequests',
              'InternalError',
              'BadGateway',
              'ServiceUnavailable'
            ),
          },
        },
      },
      '/api/v1/{model}:streamGenerateContent': {
        post: {
          operationId: 'streamGenerateContentBareV1',
          tags: ['Inference'],
          summary: 'Stream Gemini content for a model without the models/ prefix',
          description:
            'Gemini `streamGenerateContent` endpoint for a model id sent without the `models/` prefix. Requires `?alt=sse`.',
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
              'PaymentRequired',
              'Forbidden',
              'NotFound',
              'TooManyRequests',
              'InternalError',
              'BadGateway',
              'ServiceUnavailable'
            ),
          },
        },
      },
      '/api/v1beta/{model}:generateContent': {
        post: {
          operationId: 'generateContentBareV1Beta',
          tags: ['Inference'],
          summary: 'Generate Gemini content for a model without the models/ prefix',
          description:
            'Gemini `generateContent` endpoint served under `/api/v1beta` for a model id sent without the `models/` prefix.',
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
              'PaymentRequired',
              'Forbidden',
              'NotFound',
              'TooManyRequests',
              'InternalError',
              'BadGateway',
              'ServiceUnavailable'
            ),
          },
        },
      },
      '/api/v1beta/{model}:streamGenerateContent': {
        post: {
          operationId: 'streamGenerateContentBareV1Beta',
          tags: ['Inference'],
          summary: 'Stream Gemini content for a model without the models/ prefix',
          description:
            'Gemini `streamGenerateContent` endpoint served under `/api/v1beta` for a model id sent without the `models/` prefix. Requires `?alt=sse`.',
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
              'PaymentRequired',
              'Forbidden',
              'NotFound',
              'TooManyRequests',
              'InternalError',
              'BadGateway',
              'ServiceUnavailable'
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
              'PaymentRequired',
              'Forbidden',
              'NotFound',
              'TooManyRequests',
              'InternalError',
              'BadGateway',
              'ServiceUnavailable'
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
          parameters: [organizationHeaderParameter],
          responses: {
            '200': jsonResponse(
              'Available embedding models.',
              schemaRef('EmbeddingModelsResponse')
            ),
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'Forbidden',
              'Conflict',
              'InternalError',
              'ServiceUnavailable'
            ),
          },
        },
        head: {
          operationId: 'headEmbeddingModels',
          tags: ['Embeddings'],
          summary: 'List embedding models headers',
          security: optionalBearerSecurity,
          parameters: [organizationHeaderParameter],
          responses: {
            '200': headResponse('Headers for the embedding models catalog.'),
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'Forbidden',
              'Conflict',
              'InternalError',
              'ServiceUnavailable'
            ),
          },
        },
      },
      '/api/v1/fim/completions': {
        post: {
          operationId: 'createFimCompletion',
          tags: ['Completions'],
          summary: 'Create a fill-in-the-middle completion',
          description: 'Fill-in-the-middle completions endpoint.',
          security: bearerSecurity,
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
              'PaymentRequired',
              'Forbidden',
              'NotFound',
              'TooManyRequests',
              'InternalError',
              'BadGateway',
              'ServiceUnavailable'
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
          security: bearerSecurity,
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
              'PaymentRequired',
              'Forbidden',
              'NotFound',
              'TooManyRequests',
              'InternalError',
              'BadGateway',
              'ServiceUnavailable'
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
          parameters: [organizationHeaderParameter],
          responses: {
            '200': jsonResponse(
              'Available transcription models.',
              schemaRef('TranscriptionModelsResponse')
            ),
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'Forbidden',
              'InternalError',
              'ServiceUnavailable'
            ),
          },
        },
        head: {
          operationId: 'headTranscriptionModels',
          tags: ['Audio'],
          summary: 'List transcription models headers',
          security: optionalBearerSecurity,
          parameters: [organizationHeaderParameter],
          responses: {
            '200': headResponse('Headers for the transcription models catalog.'),
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'Forbidden',
              'InternalError',
              'ServiceUnavailable'
            ),
          },
        },
      },
      '/api/v1/systemone': {
        post: {
          operationId: 'createSystemOneCompletion',
          tags: ['SystemOne'],
          summary: 'Run a SystemOne request',
          description: 'Runs a SystemOne classification request and returns the answers as JSON.',
          security: bearerSecurity,
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: schemaRef('SystemOneRequest') },
            },
          },
          responses: {
            '200': jsonResponse('SystemOne result.', schemaRef('SystemOneResponse')),
            ...systemOneErrorResponses(
              'BadRequest',
              'Unauthorized',
              'PaymentRequired',
              'Forbidden',
              'NotFound',
              'TooManyRequests',
              'InternalError',
              'BadGateway',
              'ServiceUnavailable'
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
          parameters: [organizationHeaderParameter],
          responses: {
            '200': jsonResponse('Model catalog.', schemaRef('CatalogResponse')),
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'Forbidden',
              'InternalError',
              'ServiceUnavailable'
            ),
          },
        },
        head: {
          operationId: 'headModels',
          tags: ['Models'],
          summary: 'List the model catalog headers',
          security: optionalBearerSecurity,
          parameters: [organizationHeaderParameter],
          responses: {
            '200': headResponse('Headers for the model catalog.'),
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'Forbidden',
              'InternalError',
              'ServiceUnavailable'
            ),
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
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'Forbidden',
              'InternalError',
              'ServiceUnavailable'
            ),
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
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'NotFound',
              'InternalError',
              'ServiceUnavailable'
            ),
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
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'NotFound',
              'InternalError',
              'ServiceUnavailable'
            ),
          },
        },
      },
      '/api/v1/models-by-provider': {
        get: {
          operationId: 'listModelsByProvider',
          tags: ['Models'],
          summary: 'List models grouped by provider',
          security: optionalBearerSecurity,
          parameters: [organizationHeaderParameter],
          responses: {
            '200': jsonResponse(
              'Models grouped by provider.',
              schemaRef('ModelsByProviderResponse')
            ),
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'Forbidden',
              'InternalError',
              'ServiceUnavailable'
            ),
          },
        },
        head: {
          operationId: 'headModelsByProvider',
          tags: ['Models'],
          summary: 'List models grouped by provider headers',
          security: optionalBearerSecurity,
          parameters: [organizationHeaderParameter],
          responses: {
            '200': headResponse('Headers for the models-by-provider response.'),
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'Forbidden',
              'InternalError',
              'ServiceUnavailable'
            ),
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
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'Forbidden',
              'InternalError',
              'ServiceUnavailable'
            ),
          },
        },
        head: {
          operationId: 'headProviders',
          tags: ['Models'],
          summary: 'List model providers headers',
          security: optionalBearerSecurity,
          responses: {
            '200': headResponse('Headers for the providers list.'),
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'Forbidden',
              'InternalError',
              'ServiceUnavailable'
            ),
          },
        },
      },
      '/api/v1/organizations/{id}/models': {
        get: {
          operationId: 'listOrganizationModels',
          tags: ['Organizations'],
          summary: 'List the member-effective organization model catalog',
          security: bearerSecurity,
          parameters: [organizationIdParameter, audienceQueryParameter],
          responses: {
            '200': jsonResponse(
              'Organization model catalog.',
              schemaRef('OrganizationModelsResponse')
            ),
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'Forbidden',
              'InternalError',
              'ServiceUnavailable'
            ),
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
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'Forbidden',
              'InternalError',
              'ServiceUnavailable'
            ),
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
            '200': jsonResponse('Auto-routing preview.', schemaRef('AutoRoutingPreviewResponse')),
            ...errorResponses(
              'BadRequest',
              'Unauthorized',
              'PaymentRequired',
              'Forbidden',
              'NotFound',
              'PayloadTooLarge',
              'TooManyRequests',
              'InternalError',
              'BadGateway',
              'ServiceUnavailable'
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
            '404': emptyResponse('Protected-resource metadata is not available.'),
          },
        },
      },
      '/.well-known/oauth-protected-resource/api/v1/chat/completions': oauthEndpointMetadataPath(
        'getChatCompletionsOAuthProtectedResourceMetadata',
        'Get RFC 9728 protected-resource metadata for chat completions'
      ),
      '/.well-known/oauth-protected-resource/api/v1/responses': oauthEndpointMetadataPath(
        'getResponsesOAuthProtectedResourceMetadata',
        'Get RFC 9728 protected-resource metadata for responses'
      ),
      '/.well-known/oauth-protected-resource/api/v1/messages': oauthEndpointMetadataPath(
        'getMessagesOAuthProtectedResourceMetadata',
        'Get RFC 9728 protected-resource metadata for messages'
      ),
      '/.well-known/oauth-protected-resource/api/v1/embeddings': oauthEndpointMetadataPath(
        'getEmbeddingsOAuthProtectedResourceMetadata',
        'Get RFC 9728 protected-resource metadata for embeddings'
      ),
      '/.well-known/oauth-protected-resource/api/v1/audio/transcriptions':
        oauthEndpointMetadataPath(
          'getAudioTranscriptionsOAuthProtectedResourceMetadata',
          'Get RFC 9728 protected-resource metadata for audio transcriptions'
        ),
      '/.well-known/oauth-protected-resource/api/v1/fim/completions': oauthEndpointMetadataPath(
        'getFimCompletionsOAuthProtectedResourceMetadata',
        'Get RFC 9728 protected-resource metadata for FIM completions'
      ),
      '/.well-known/oauth-protected-resource/api/v1/systemone': oauthEndpointMetadataPath(
        'getSystemOneOAuthProtectedResourceMetadata',
        'Get RFC 9728 protected-resource metadata for SystemOne'
      ),
      '/.well-known/oauth-protected-resource/api/v1/profile': oauthEndpointMetadataPath(
        'getProfileOAuthProtectedResourceMetadata',
        'Get RFC 9728 protected-resource metadata for the account profile'
      ),
    },
  };
}

let cachedDocument: ReturnType<typeof generateGatewayOpenApiDocument> | undefined;
let cachedSerialized: { body: string; byteLength: number } | undefined;

function gatewayOpenApiDocument() {
  cachedDocument ??= generateGatewayOpenApiDocument();
  return cachedDocument;
}

function gatewayOpenApiSerialized() {
  if (cachedSerialized === undefined) {
    const body = JSON.stringify(gatewayOpenApiDocument());
    cachedSerialized = {
      body,
      byteLength: new TextEncoder().encode(body).byteLength,
    };
  }
  return cachedSerialized;
}

export { generateGatewayOpenApiDocument };

/**
 * Serves the public AI Gateway OpenAPI 3.1.0 document from a deterministic
 * cached representation. HEAD returns the same headers with an empty body.
 */
export function handleGatewayOpenApiRequest(request: Request): Response {
  const { body, byteLength } = gatewayOpenApiSerialized();
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': OPENAPI_CACHE_CONTROL,
    'content-length': String(byteLength),
  };
  if (request.method === 'HEAD') {
    return new Response(null, { status: 200, headers });
  }
  return new Response(body, { status: 200, headers });
}
