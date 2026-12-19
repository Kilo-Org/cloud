import { describe, expect, test } from '@jest/globals';
import * as rootRoute from './route';
import * as v1Route from '../v1/openapi.json/route';
import {
  generateGatewayOpenApiDocument,
} from '@kilocode/web-shared/lib/ai-gateway/handlers/openapi';

type JsonObject = Record<string, unknown>;

const HTTP_METHODS = ['get', 'head', 'post', 'put', 'patch', 'delete', 'options', 'trace'] as const;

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

describe('AI Gateway OpenAPI specification routes', () => {
  const routes = [
    ['/api/openapi.json', rootRoute],
    ['/api/v1/openapi.json', v1Route],
  ] as const;

  test.each(routes)('%s GET returns the cached OpenAPI JSON document', async (path, route) => {
    const response = await route.GET(new Request(`https://ai-gateway.kilo.ai${path}`));

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('public, max-age=3600');
    const document = (await response.json()) as JsonObject;
    expect(document.openapi).toBe('3.1.0');
    expect(document.jsonSchemaDialect).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(document).toEqual(generateGatewayOpenApiDocument());
  });

  test.each(routes)('%s HEAD returns headers and an empty body', async (path, route) => {
    const response = await route.HEAD(
      new Request(`https://ai-gateway.kilo.ai${path}`, { method: 'HEAD' })
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('public, max-age=3600');
    expect(await response.text()).toBe('');
  });

  test('publishes the required public endpoints and excludes internal routes', () => {
    const document = generateGatewayOpenApiDocument();
    const paths = Object.keys(document.paths);

    for (const path of [
      '/api/openapi.json',
      '/api/v1/openapi.json',
      '/api/v1/chat/completions',
      '/api/v1/responses',
      '/api/v1/messages',
      '/api/v1/models/{model}:generateContent',
      '/api/v1/models/{model}:streamGenerateContent',
      '/api/v1beta/models/{model}:generateContent',
      '/api/v1beta/models/{model}:streamGenerateContent',
      '/api/v1/embeddings',
      '/api/v1/embedding-models',
      '/api/v1/fim/completions',
      '/api/v1/audio/transcriptions',
      '/api/v1/systemone',
      '/api/v1/models',
      '/api/v1/models/validate',
      '/api/v1/models/{provider}/{model}/endpoints',
      '/api/v1/models-by-provider',
      '/api/v1/providers',
      '/api/v1/organizations/{id}/models',
      '/api/v1/organizations/{id}/models/validate',
      '/api/v1/auto-routing/preview',
      '/api/v1/transcription-models',
      '/api/v1/profile',
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/{resource}',
    ]) {
      expect(paths).toContain(path);
    }

    for (const path of paths) {
      expect(path.startsWith('/api/v1/internal')).toBe(false);
      expect(path).not.toContain('/internal/');
    }
  });

  test('uses OpenAPI 3.1.0 schema semantics and resolvable component references', () => {
    const document = generateGatewayOpenApiDocument();

    walk(document, (value, path) => {
      if (isObject(value) && 'nullable' in value) {
        throw new Error(`OpenAPI 3.0 nullable keyword at ${path.join('.')}`);
      }
      if (isObject(value) && typeof value.$ref === 'string') {
        expect(() =>
          resolveRef(document as unknown as JsonObject, value.$ref as string)
        ).not.toThrow();
      }
    });

    expect(document.components?.securitySchemes?.bearerAuth).toEqual(
      expect.objectContaining({ type: 'http', scheme: 'bearer' })
    );
  });

  test('has unique operationIds and complete path parameter definitions', () => {
    const document = generateGatewayOpenApiDocument();
    const operationIds: string[] = [];

    for (const { path, method, operation } of operationEntries(
      document as unknown as JsonObject
    )) {
      expect(typeof operation.operationId).toBe('string');
      operationIds.push(operation.operationId as string);
      expect(isObject(operation.responses)).toBe(true);
      expect(operation.responses).toHaveProperty('200');

      const templateParameters = Array.from(path.matchAll(/\{([^}]+)\}/g), match => match[1]);
      const declared = Array.isArray(operation.parameters)
        ? operation.parameters.filter(isObject)
        : [];
      for (const name of templateParameters) {
        const parameter = declared.find(
          candidate => candidate.name === name && candidate.in === 'path'
        );
        expect(parameter).toBeDefined();
        expect(parameter?.required).toBe(true);
        expect(parameter?.schema).toBeDefined();
      }
      expect(method).toBeTruthy();
    }

    expect(new Set(operationIds).size).toBe(operationIds.length);
  });

  test('documents accurate request and response media types', () => {
    const document = generateGatewayOpenApiDocument();
    const paths = document.paths as Record<string, Record<string, JsonObject>>;

    const chat = paths['/api/v1/chat/completions'].post;
    expect(Object.keys((chat.responses as JsonObject)['200'])).toContain('content');
    expect(
      ((chat.responses as JsonObject)['200'] as JsonObject).content
    ).toHaveProperty('application/json');
    expect(
      ((chat.responses as JsonObject)['200'] as JsonObject).content
    ).toHaveProperty('text/event-stream');

    const stream = paths['/api/v1beta/models/{model}:streamGenerateContent'].post;
    expect(((stream.responses as JsonObject)['200'] as JsonObject).content).toHaveProperty(
      'text/event-stream'
    );

    const transcription = paths['/api/v1/audio/transcriptions'].post;
    expect(
      ((transcription.requestBody as JsonObject).content as JsonObject)
    ).toHaveProperty('multipart/form-data');
    expect(
      ((transcription.requestBody as JsonObject).content as JsonObject)
    ).toHaveProperty('application/json');

    for (const { operation } of operationEntries(document as unknown as JsonObject)) {
      expect(isObject(operation.responses)).toBe(true);
      const statuses = Object.keys(operation.responses as JsonObject);
      for (const status of statuses) {
        expect(status).toMatch(/^[1-5]\d\d$/);
      }
      expect(statuses.some(status => Number(status) >= 400)).toBe(true);
    }
  });
});
