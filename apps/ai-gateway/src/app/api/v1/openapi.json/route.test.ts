import {
  AutoRoutingPreviewComparisonCandidateSchema,
  AutoRoutingPreviewPublicRequestSchema,
  AutoRoutingPreviewPublicResponseSchema,
  CLASSIFIER_SUBTASK_TYPES,
  CLASSIFIER_TASK_TYPES,
  CONTEXT_COMPLEXITY_VALUES,
  EXECUTION_MODE_VALUES,
  REASONING_COMPLEXITY_VALUES,
  RISK_LEVEL_VALUES,
} from '@kilocode/auto-routing-contracts';
import { DEFAULT_CLASSIFIER_MODEL } from '@kilocode/auto-routing-contracts/classifier';
import { describe, expect, test } from '@jest/globals';
import { readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import * as openApiRoute from './route';
import { generateGatewayOpenApiDocument } from '@kilocode/web-shared/lib/ai-gateway/handlers/openapi';
import {
  SYSTEM_ONE_MAX_QUESTIONS,
  SYSTEM_ONE_MAX_QUESTIONS_BYTES,
  SYSTEM_ONE_MAX_STATE_BYTES,
  systemOneRequestSchema,
} from '@kilocode/web-shared/lib/ai-gateway/typesafe/schemas';

type JsonObject = Record<string, unknown>;

const HTTP_METHODS = ['get', 'head', 'post', 'put', 'patch', 'delete', 'options', 'trace'] as const;
const AI_GATEWAY_APP_DIR = join(__dirname, '..', '..', '..');
const GEMINI_PATH =
  /^\/api\/v1(?:beta)?\/(?:models\/)?[^/]+:(?:generateContent|streamGenerateContent)$/;

function isInternalRoute(dir: string): boolean {
  return (
    dir.split('/').includes('internal') ||
    dir === 'api/v1/isolated/ready' ||
    dir === 'api/v1/isolated/[...path]'
  );
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function walk(
  value: unknown,
  visit: (value: unknown, path: string[]) => void,
  path: string[] = []
) {
  visit(value, path);
  if (Array.isArray(value)) {
    value.forEach((item, index) => walk(item, visit, [...path, String(index)]));
  } else if (isObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      walk(child, visit, [...path, key]);
    }
  }
}

function resolveRef(document: JsonObject, ref: string): unknown {
  expect(ref.startsWith('#/')).toBe(true);
  let current: unknown = document;
  for (const rawSegment of ref.slice(2).split('/')) {
    const segment = rawSegment.replaceAll('~1', '/').replaceAll('~0', '~');
    expect(isObject(current) && segment in current).toBe(true);
    current = (current as JsonObject)[segment];
  }
  return current;
}

function operationEntries(document: JsonObject) {
  const paths = document.paths as Record<string, Record<string, unknown>>;
  return Object.entries(paths).flatMap(([path, pathItem]) =>
    HTTP_METHODS.filter(method => method in pathItem).map(method => ({
      path,
      method,
      operation: pathItem[method] as JsonObject,
    }))
  );
}

function listRouteDirs(appDir: string): string[] {
  return readdirSync(appDir, { recursive: true, encoding: 'utf8' })
    .filter(entry => entry.endsWith(`${sep}route.ts`))
    .map(entry =>
      relative(appDir, join(appDir, entry, '..'))
        .split(sep)
        .join('/')
    );
}

function routeDirToOpenApiPath(routeDir: string): string {
  return `/${routeDir
    .split('/')
    .map(segment => (/^\[[^\]]+\]$/.test(segment) ? `{${segment.slice(1, -1)}}` : segment))
    .join('/')}`;
}

describe('AI Gateway OpenAPI specification routes', () => {
  const document = generateGatewayOpenApiDocument() as unknown as JsonObject;
  const paths = () => document.paths as Record<string, Record<string, JsonObject>>;
  const schemas = () => (document.components as JsonObject).schemas as Record<string, JsonObject>;
  const operation = (path: string, method = 'get') => paths()[path][method];
  const responsesOf = (path: string, method = 'get') =>
    operation(path, method).responses as JsonObject;

  test('/api/v1/openapi.json GET returns the cached OpenAPI JSON document', async () => {
    const response = await openApiRoute.GET(
      new Request('https://ai-gateway.kilo.ai/api/v1/openapi.json')
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('public, max-age=3600');
    const body = await response.text();
    expect(response.headers.get('content-length')).toBe(
      String(new TextEncoder().encode(body).byteLength)
    );
    const parsed = JSON.parse(body) as JsonObject;
    expect(parsed.openapi).toBe('3.1.0');
    expect(parsed.jsonSchemaDialect).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(parsed).toEqual(generateGatewayOpenApiDocument());
  });

  test('/api/v1/openapi.json HEAD returns headers and an empty body', async () => {
    const getResponse = await openApiRoute.GET(
      new Request('https://ai-gateway.kilo.ai/api/v1/openapi.json')
    );
    const response = await openApiRoute.HEAD(
      new Request('https://ai-gateway.kilo.ai/api/v1/openapi.json', { method: 'HEAD' })
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('public, max-age=3600');
    expect(response.headers.get('content-length')).toBe(getResponse.headers.get('content-length'));
    expect(await response.text()).toBe('');
  });

  test('documents every public gateway route and excludes internal routes', () => {
    const documentPaths = Object.keys(paths());
    const routeDirs = listRouteDirs(AI_GATEWAY_APP_DIR);

    expect(routeDirs).not.toContain('api/openapi.json');
    for (const routeDir of routeDirs) {
      expect(
        routeDir.startsWith('api/v1/') ||
          routeDir.startsWith('api/v1beta/') ||
          routeDir.startsWith('.well-known/')
      ).toBe(true);
    }

    const publicRouteDirs = routeDirs.filter(dir => !isInternalRoute(dir));
    expect(publicRouteDirs.length).toBeGreaterThan(0);

    for (const routeDir of publicRouteDirs) {
      if (routeDir.includes('[...')) continue;
      expect(documentPaths).toContain(routeDirToOpenApiPath(routeDir));
    }

    for (const routeDir of routeDirs) {
      if (!isInternalRoute(routeDir)) continue;
      expect(documentPaths).not.toContain(routeDirToOpenApiPath(routeDir));
    }
    for (const path of documentPaths) {
      expect(path).not.toContain('/internal/');
      expect(path).not.toMatch(/^\/api\/v1\/isolated(?:\/|$)/);
    }

    const routeSupportsPath = (path: string) => {
      const dynamicRouteDir = path.slice(1).replaceAll(/\{([^}]+)\}/g, '[$1]');
      if (routeDirs.includes(dynamicRouteDir)) return true;
      if (['/api/v1/chat/completions', '/api/v1/responses', '/api/v1/messages'].includes(path)) {
        return routeDirs.includes('api/v1/[...path]');
      }
      if (GEMINI_PATH.test(path)) {
        return path.startsWith('/api/v1beta/')
          ? routeDirs.includes('api/v1beta/[...path]')
          : routeDirs.includes('api/v1/[...path]');
      }
      if (path.startsWith('/.well-known/oauth-protected-resource/')) {
        return routeDirs.includes('.well-known/oauth-protected-resource/[...resource]');
      }
      return false;
    };

    expect(documentPaths).toContain('/api/v1/openapi.json');
    for (const path of [
      '/api/v1/chat/completions',
      '/api/v1/responses',
      '/api/v1/messages',
      '/api/v1/models/{model}:generateContent',
      '/api/v1/models/{model}:streamGenerateContent',
      '/api/v1beta/models/{model}:generateContent',
      '/api/v1beta/models/{model}:streamGenerateContent',
      '/api/v1/{model}:generateContent',
      '/api/v1/{model}:streamGenerateContent',
      '/api/v1beta/{model}:generateContent',
      '/api/v1beta/{model}:streamGenerateContent',
    ]) {
      expect(documentPaths).toContain(path);
      expect(routeSupportsPath(path)).toBe(true);
    }

    for (const path of documentPaths) {
      expect(routeSupportsPath(path)).toBe(true);
    }
  });

  test('uses OpenAPI 3.1.0 schema semantics and resolvable component references', () => {
    walk(document, (value, path) => {
      if (isObject(value) && 'nullable' in value) {
        throw new Error(`OpenAPI 3.0 nullable keyword at ${path.join('.')}`);
      }
      if (isObject(value) && value.format === 'binary') {
        throw new Error(`OpenAPI 3.0 binary format at ${path.join('.')}`);
      }
      if (isObject(value) && typeof value.$ref === 'string') {
        expect(() => resolveRef(document, value.$ref as string)).not.toThrow();
      }
    });

    expect((document.components as JsonObject).securitySchemes).toEqual(
      expect.objectContaining({
        bearerAuth: expect.objectContaining({ type: 'http', scheme: 'bearer' }),
      })
    );
  });

  test('has unique operationIds and complete path parameter definitions', () => {
    const operationIds: string[] = [];

    for (const { path, operation: current } of operationEntries(document)) {
      expect(typeof current.operationId).toBe('string');
      operationIds.push(current.operationId as string);
      expect(isObject(current.responses)).toBe(true);
      expect(current.responses).toHaveProperty('200');

      const templateParameters = Array.from(path.matchAll(/\{([^}]+)\}/g), match => match[1]);
      const declared = Array.isArray(current.parameters) ? current.parameters.filter(isObject) : [];
      for (const name of templateParameters) {
        const parameter = declared.find(
          candidate => candidate.name === name && candidate.in === 'path'
        );
        expect(parameter).toBeDefined();
        expect(parameter?.required).toBe(true);
        expect(parameter?.schema).toBeDefined();
      }
    }

    expect(new Set(operationIds).size).toBe(operationIds.length);
  });

  test('documents request, response, and error contracts accurately', () => {
    const chat = operation('/api/v1/chat/completions', 'post');
    expect(chat.responses).toHaveProperty('200');
    expect((chat.responses as JsonObject)['200']).toHaveProperty('content');
    expect(((chat.responses as JsonObject)['200'] as JsonObject).content).toHaveProperty(
      'application/json'
    );
    expect(((chat.responses as JsonObject)['200'] as JsonObject).content).toHaveProperty(
      'text/event-stream'
    );

    const transcription = operation('/api/v1/audio/transcriptions', 'post');
    expect(transcription.requestBody).toHaveProperty('content');
    expect((transcription.requestBody as JsonObject).content).toHaveProperty('multipart/form-data');
    expect((transcription.requestBody as JsonObject).content).toHaveProperty('application/json');

    for (const { operation: current } of operationEntries(document)) {
      expect(isObject(current.responses)).toBe(true);
      const statuses = Object.keys(current.responses as JsonObject);
      for (const status of statuses) {
        expect(status).toMatch(/^[1-5]\d\d$/);
      }
      expect(statuses.some(status => Number(status) >= 400)).toBe(true);
    }

    const headOperations = operationEntries(document).filter(({ method }) => method === 'head');
    expect(headOperations.length).toBeGreaterThan(0);
    for (const { operation: current } of headOperations) {
      const ok = (current.responses as JsonObject)['200'] as JsonObject;
      const headers = ok.headers as JsonObject;
      expect(headers).toHaveProperty('Content-Length');
      expect(headers).not.toHaveProperty('Content-Type');
      expect(headers).not.toHaveProperty('ETag');
    }

    expect(responsesOf('/api/v1/embedding-models')).toHaveProperty('409');
    expect(responsesOf('/api/v1/embedding-models')).toHaveProperty('503');
    expect(responsesOf('/api/v1/providers')).toHaveProperty('503');
    expect(responsesOf('/api/v1/auto-routing/preview', 'post')).toHaveProperty('402');
    expect(responsesOf('/api/v1/auto-routing/preview', 'post')).toHaveProperty('404');
    expect(responsesOf('/api/v1/auto-routing/preview', 'post')).toHaveProperty('413');
    expect(responsesOf('/api/v1/auto-routing/preview', 'post')).toHaveProperty('503');
    expect(responsesOf('/api/v1/chat/completions', 'post')).toHaveProperty('402');
    expect(responsesOf('/api/v1/chat/completions', 'post')).toHaveProperty('503');

    const errorDetail = schemas().ErrorDetail.properties as JsonObject;
    expect((errorDetail.code as JsonObject).type).toEqual(
      expect.arrayContaining(['string', 'integer', 'null'])
    );
  });

  test('documents the Kilo credits fallback header on every inference response', () => {
    for (const path of [
      '/api/v1/chat/completions',
      '/api/v1/responses',
      '/api/v1/messages',
      '/api/v1/models/{model}:generateContent',
      '/api/v1/models/{model}:streamGenerateContent',
      '/api/v1beta/models/{model}:generateContent',
      '/api/v1beta/models/{model}:streamGenerateContent',
      '/api/v1/{model}:generateContent',
      '/api/v1/{model}:streamGenerateContent',
      '/api/v1beta/{model}:generateContent',
      '/api/v1beta/{model}:streamGenerateContent',
    ]) {
      const ok = responsesOf(path, 'post')['200'] as JsonObject;
      const headers = ok.headers as JsonObject;
      expect(headers).toHaveProperty('x-kilo-credits-fallback');
      expect(headers['x-kilo-credits-fallback']).toMatchObject({
        schema: { type: 'string' },
      });
    }
  });

  test('matches auth, schema, and parameter contracts of the handlers', () => {
    for (const path of ['/api/v1/audio/transcriptions', '/api/v1/systemone']) {
      expect(operation(path, 'post').security).toEqual([{ bearerAuth: [] }]);
    }

    const systemOneRequest = schemas().SystemOneRequest;
    expect(systemOneRequest.required).toEqual(['state', 'questions']);
    expect(systemOneRequest.additionalProperties).toBe(true);
    const systemOneRequestProperties = systemOneRequest.properties as JsonObject;
    expect(systemOneRequestProperties).toHaveProperty('model');
    expect(systemOneRequestProperties).toHaveProperty('state');
    expect(systemOneRequestProperties).toHaveProperty('provider');
    expect(systemOneRequestProperties).toHaveProperty('questions');
    expect(systemOneRequestProperties).not.toHaveProperty('messages');
    expect(systemOneRequestProperties).not.toHaveProperty('stream');

    const systemOneModel = systemOneRequestProperties.model as JsonObject;
    expect(systemOneModel.default).toBe(DEFAULT_CLASSIFIER_MODEL);
    expect(systemOneModel.default).toBe(
      systemOneRequestSchema.parse({ state: null, questions: { q: { type: 'noul' } } }).model
    );
    expect(systemOneModel.description).toContain(DEFAULT_CLASSIFIER_MODEL);
    const systemOneState = systemOneRequestProperties.state as JsonObject;
    expect(systemOneState.$ref).toBe('#/components/schemas/SystemOneEntry');
    expect(systemOneState.description).toContain(`${SYSTEM_ONE_MAX_STATE_BYTES / 1024} KiB`);
    const systemOneQuestions = systemOneRequestProperties.questions as JsonObject;
    expect(systemOneQuestions.minProperties).toBe(1);
    expect(systemOneQuestions.maxProperties).toBe(SYSTEM_ONE_MAX_QUESTIONS);
    expect(systemOneQuestions.additionalProperties).toEqual({
      $ref: '#/components/schemas/SystemOneQuestion',
    });
    expect(systemOneQuestions.description).toContain(`${SYSTEM_ONE_MAX_QUESTIONS} questions`);
    expect(systemOneQuestions.description).toContain(
      `${SYSTEM_ONE_MAX_QUESTIONS_BYTES / 1024} KiB`
    );
    const systemOneProvider = systemOneRequestProperties.provider as JsonObject;
    expect(systemOneProvider.additionalProperties).toBe(true);

    const systemOneResponse = schemas().SystemOneResponse;
    expect(systemOneResponse.required).toEqual(['id', 'model', 'answers', 'usage']);
    expect(systemOneResponse.additionalProperties).toBe(true);
    expect(systemOneResponse.properties).not.toHaveProperty('choices');
    const systemOneOk = (operation('/api/v1/systemone', 'post').responses as JsonObject)[
      '200'
    ] as JsonObject;
    expect(Object.keys(systemOneOk.content as JsonObject)).toEqual(['application/json']);
    expect(JSON.stringify(responsesOf('/api/v1/systemone', 'post')['400'])).toContain(
      'SystemOneError'
    );
    const systemOneError = schemas().SystemOneError;
    expect(systemOneError.required).toEqual(['message', 'error_type']);

    const modelValidationRequest = schemas().ModelValidationRequest;
    const modelValidationRequestProperties = modelValidationRequest.properties as JsonObject;
    const modelIdSchema = modelValidationRequestProperties.modelId as JsonObject;
    expect(modelValidationRequest.required).toEqual(['modelId']);
    expect(typeof modelIdSchema.pattern).toBe('string');
    const modelIdPattern = new RegExp(modelIdSchema.pattern as string);
    expect(modelIdPattern.test('   ')).toBe(false);
    expect(modelIdPattern.test('')).toBe(false);
    expect(modelIdPattern.test('vendor/model')).toBe(true);
    expect(modelValidationRequest.additionalProperties).not.toBe(false);
    const modelValidationResponse = JSON.stringify(schemas().ModelValidationResponse);
    expect(modelValidationResponse).toContain('"const":true');
    expect(modelValidationResponse).toContain('"const":"unavailable"');

    const autoRoutingRequestSchema = schemas().AutoRoutingPreviewRequest;
    const autoRoutingRequest = autoRoutingRequestSchema.properties as JsonObject;
    expect(autoRoutingRequestSchema.required).toEqual(
      Object.keys(AutoRoutingPreviewPublicRequestSchema.shape).filter(key => key !== 'currentModel')
    );
    expect(Object.keys(autoRoutingRequest)).toEqual(
      expect.arrayContaining(Object.keys(AutoRoutingPreviewPublicRequestSchema.shape))
    );
    expect(autoRoutingRequestSchema.additionalProperties).toBe(false);
    expect((autoRoutingRequest.profile as JsonObject).enum).toEqual(['efficient', 'frontier']);
    expect((autoRoutingRequest.currentModel as JsonObject).required).toEqual(
      expect.arrayContaining(['model', 'variant'])
    );
    expect((autoRoutingRequest.currentModel as JsonObject).additionalProperties).toBe(false);

    const autoRoutingCandidate = schemas().AutoRoutingComparisonCandidate;
    expect(autoRoutingCandidate.required).toEqual(
      Object.keys(AutoRoutingPreviewComparisonCandidateSchema.shape)
    );
    expect(Object.keys(autoRoutingCandidate.properties as JsonObject)).toEqual(
      Object.keys(AutoRoutingPreviewComparisonCandidateSchema.shape)
    );
    expect(autoRoutingCandidate.additionalProperties).toBe(false);
    expect(Array.isArray(schemas().AutoRoutingComparisons.oneOf)).toBe(true);
    const autoRoutingResponse = schemas().AutoRoutingPreviewResponse;
    const autoRoutingProperties = autoRoutingResponse.properties as JsonObject;
    expect(autoRoutingResponse.required).toEqual(
      Object.keys(AutoRoutingPreviewPublicResponseSchema.shape)
    );
    expect(Object.keys(autoRoutingProperties)).toEqual(
      Object.keys(AutoRoutingPreviewPublicResponseSchema.shape)
    );
    expect(autoRoutingResponse.additionalProperties).toBe(false);
    expect(autoRoutingProperties).toHaveProperty('model');
    expect(autoRoutingProperties).toHaveProperty('predictedVariant');
    expect(autoRoutingProperties).toHaveProperty('taskType');
    expect(autoRoutingProperties).toHaveProperty('subtaskType');
    expect(autoRoutingProperties).toHaveProperty('classifierAttributes');
    expect(autoRoutingProperties).toHaveProperty('comparisons');
    expect(autoRoutingProperties).not.toHaveProperty('selection');
    expect(autoRoutingProperties).not.toHaveProperty('benchmark');
    expect((autoRoutingProperties.taskType as JsonObject).enum).toEqual(CLASSIFIER_TASK_TYPES);
    expect((autoRoutingProperties.subtaskType as JsonObject).enum).toEqual(
      CLASSIFIER_SUBTASK_TYPES
    );
    const classifierAttributesSchema = autoRoutingProperties.classifierAttributes as JsonObject;
    expect(classifierAttributesSchema.required).toEqual(
      Object.keys(AutoRoutingPreviewPublicResponseSchema.shape.classifierAttributes.shape)
    );
    expect(classifierAttributesSchema.additionalProperties).toBe(false);
    const classifierAttributes = classifierAttributesSchema.properties as JsonObject;
    expect(Object.keys(classifierAttributes)).toEqual(
      Object.keys(AutoRoutingPreviewPublicResponseSchema.shape.classifierAttributes.shape)
    );
    expect((classifierAttributes.contextComplexity as JsonObject).enum).toEqual(
      CONTEXT_COMPLEXITY_VALUES
    );
    expect((classifierAttributes.reasoningComplexity as JsonObject).enum).toEqual(
      REASONING_COMPLEXITY_VALUES
    );
    expect((classifierAttributes.riskLevel as JsonObject).enum).toEqual(RISK_LEVEL_VALUES);
    expect((classifierAttributes.executionMode as JsonObject).enum).toEqual(EXECUTION_MODE_VALUES);

    const embeddingModels = schemas().EmbeddingModelsResponse;
    expect(embeddingModels.required).toEqual(
      expect.arrayContaining(['defaultModel', 'models', 'aliases'])
    );
    expect(embeddingModels.properties).not.toHaveProperty('data');
    const embeddingModel = schemas().EmbeddingModel;
    expect(embeddingModel.required).toEqual(['id', 'name', 'scoreThreshold']);
    expect(embeddingModel.properties).toHaveProperty('dimension');
    expect(embeddingModel.properties).toHaveProperty('note');
    expect(embeddingModel.properties).toHaveProperty('dimensionMode');

    for (const method of ['get', 'head']) {
      const parameters = operation('/api/v1/models', method).parameters as JsonObject[];
      expect(
        parameters.some(parameter => parameter.name === 'organization' && parameter.in === 'query')
      ).toBe(false);
      expect(
        parameters.some(
          parameter => parameter.name === 'x-kilocode-organizationid' && parameter.in === 'header'
        )
      ).toBe(true);
    }

    const organizationParameters = operation('/api/v1/organizations/{id}/models')
      .parameters as JsonObject[];
    const audience = organizationParameters.find(parameter => parameter.name === 'audience');
    expect(audience).toEqual(
      expect.objectContaining({
        in: 'query',
        schema: expect.objectContaining({ enum: ['member', 'shared_services'] }),
      })
    );

    const multipartFile = (schemas().TranscriptionMultipartRequest.properties as JsonObject)
      .file as JsonObject;
    expect(multipartFile.contentMediaType).toBe('application/octet-stream');

    const embeddingsInput = schemas().EmbeddingsRequest.properties as JsonObject;
    expect((embeddingsInput.input as JsonObject).oneOf).toEqual(
      expect.arrayContaining([{ type: 'array', items: { type: 'integer' } }])
    );
    const embeddingData = schemas().EmbeddingsResponse.properties as JsonObject;
    const embeddingItem = (embeddingData.data as JsonObject).items as JsonObject;
    expect(((embeddingItem.properties as JsonObject).embedding as JsonObject).oneOf).toEqual(
      expect.arrayContaining([{ type: 'string' }])
    );

    const oauthPaths = Object.keys(paths()).filter(path =>
      path.startsWith('/.well-known/oauth-protected-resource')
    );
    expect(oauthPaths).not.toContain('/.well-known/oauth-protected-resource/{resource}');
    for (const resource of [
      'api/v1/chat/completions',
      'api/v1/responses',
      'api/v1/messages',
      'api/v1/embeddings',
      'api/v1/audio/transcriptions',
      'api/v1/systemone',
      'api/v1/profile',
    ]) {
      expect(oauthPaths).toContain(`/.well-known/oauth-protected-resource/${resource}`);
    }
    const oauthNotFound = responsesOf('/.well-known/oauth-protected-resource')['404'] as JsonObject;
    expect(oauthNotFound).not.toHaveProperty('content');
    expect(JSON.stringify(oauthNotFound)).not.toContain('ErrorEnvelope');
  });
});
