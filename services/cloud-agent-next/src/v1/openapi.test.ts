import { ENVIRONMENT_LIMITS } from '@kilocode/cloud-agent-profile';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { z } from 'zod';
import { environmentBuildAcceptedSchema } from '../../../../packages/sandbox-sdk/src/environment-build-status';
import { registerV1Routes } from './routes.js';
import { invalidateV1OpenApiCache, v1OpenApiDocument, v1OpenApiJson } from './openapi.js';
import {
  acceptedOperationResponseSchema,
  closeTerminalResponseSchema,
  deleteChatResponseSchema,
  factoryQuestionAcceptedSchema,
  isolatedReadOnlySandboxSchema,
  previewResponseSchema,
  rejectInteractionResponseSchema,
  replyInteractionResponseSchema,
  sendMessageResponseSchema,
  signalProcessResponseSchema,
  stopSandboxResponseSchema,
  turnSchema,
  writeFileResponseSchema,
} from './schemas.js';
import { isolatedReadOnlyRepositorySchema } from '../shared/isolated-repository.js';
import {
  CLOUD_AGENT_MESSAGE_RESULT_STATUSES,
  CloudAgentMessageResultStatusSchema,
} from '@kilocode/session-ingest-contracts';
import type { HonoContext } from '../hono-context.js';
import type { Env } from '../types.js';

const env = (values: Record<string, string | undefined>): Env => values as unknown as Env;

type OperationDocument = {
  parameters?: Array<{ in: string; name: string; description?: string }>;
  security?: Array<Record<string, string[]>>;
  requestBody?: { content?: Record<string, { schema?: Record<string, unknown> }> };
  responses: Record<string, { content?: Record<string, { schema?: Record<string, unknown> }> }>;
};

type OpenApiDocument = {
  components: { schemas: Record<string, Record<string, unknown>> };
  paths: Record<string, Record<string, OperationDocument>>;
};

function responseSchema(
  document: OpenApiDocument,
  path: string,
  method: string,
  status: string
): Record<string, unknown> | undefined {
  return document.paths[path]?.[method]?.responses[status]?.content?.['application/json']?.schema;
}

afterEach(() => {
  invalidateV1OpenApiCache();
  vi.restoreAllMocks();
});

describe('the cached /v1 OpenAPI document', () => {
  it('builds and serializes lazily once for warm reads', () => {
    const stringify = vi.spyOn(JSON, 'stringify');
    const first = v1OpenApiDocument();
    const firstJson = v1OpenApiJson();
    const callsAfterFirst = stringify.mock.calls.length;
    const second = v1OpenApiDocument();
    const secondJson = v1OpenApiJson();
    expect(second).toBe(first);
    expect(secondJson).toBe(firstJson);
    expect(stringify.mock.calls.length).toBe(callsAfterFirst);
  });

  it('converts duplicate schemas once per build and shares the referenced error schema', () => {
    const document = v1OpenApiDocument() as unknown as OpenApiDocument;
    expect(document.components.schemas.Error).toBeDefined();
    const operations = Object.values(document.paths).flatMap(path => Object.values(path));
    expect(operations.length).toBeGreaterThan(0);
    for (const operation of operations) {
      expect(operation.responses.default?.content?.['application/json']?.schema).toEqual({
        $ref: '#/components/schemas/Error',
      });
    }
    expect(responseSchema(document, '/v1/sandboxes/{id}', 'get', '200')).toBe(
      document.components.schemas.Sandbox
    );
    const accepted = responseSchema(document, '/v1/sandboxes/{id}', 'delete', '202');
    expect(accepted).toBeDefined();
    expect(responseSchema(document, '/v1/sandboxes/{id}/start', 'post', '202')).toBe(accepted);
  });

  it('publishes the canonical strict accepted schema in the /v1 OpenAPI document', () => {
    const document = v1OpenApiDocument() as unknown as OpenApiDocument;
    const schema = responseSchema(document, '/v1/environments/{id}/builds', 'post', '202');
    expect(schema).toEqual(
      z.toJSONSchema(environmentBuildAcceptedSchema, {
        io: 'input',
        unrepresentable: 'any',
      })
    );
    expect(schema).toMatchObject({ additionalProperties: false });
  });

  it('derives chat response schemas from their canonical contracts', () => {
    const document = v1OpenApiDocument() as unknown as OpenApiDocument;
    const canonical = (schema: z.ZodType) =>
      z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });

    expect(responseSchema(document, '/v1/chats/{id}/messages', 'post', '200')).toEqual(
      canonical(sendMessageResponseSchema)
    );
    expect(
      responseSchema(document, '/v1/chats/{id}/interactions/{iid}/reply', 'post', '200')
    ).toEqual(canonical(replyInteractionResponseSchema));
    expect(
      responseSchema(document, '/v1/chats/{id}/interactions/{iid}/reject', 'post', '200')
    ).toEqual(canonical(rejectInteractionResponseSchema));
    for (const action of ['reply', 'reject']) {
      expect(
        responseSchema(document, `/v1/chats/{id}/interactions/{iid}/${action}`, 'post', '202')
      ).toEqual(canonical(factoryQuestionAcceptedSchema));
    }
  });

  it('derives the isolated read-only preflight request schema from its canonical contract', () => {
    const document = v1OpenApiDocument() as unknown as OpenApiDocument;
    const canonical = (schema: z.ZodType) =>
      z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });

    const schema =
      document.paths['/v1/sandboxes/preflight']?.post?.requestBody?.content?.['application/json']
        ?.schema;
    expect(schema).toEqual(canonical(isolatedReadOnlySandboxSchema));

    const repositoryPattern = (canonical(isolatedReadOnlyRepositorySchema) as { pattern?: string })
      .pattern;
    expect(repositoryPattern).toBeDefined();
    const fullNameSchemas: Array<Record<string, unknown>> = [];
    const collectFullNameSchemas = (node: unknown): void => {
      if (Array.isArray(node)) {
        node.forEach(collectFullNameSchemas);
        return;
      }
      if (node === null || typeof node !== 'object') return;
      const record = node as Record<string, unknown>;
      const properties = record.properties;
      if (properties !== null && typeof properties === 'object' && !Array.isArray(properties)) {
        const fullName = (properties as Record<string, unknown>).fullName;
        if (fullName !== null && typeof fullName === 'object') {
          fullNameSchemas.push(fullName as Record<string, unknown>);
        }
      }
      Object.values(record).forEach(collectFullNameSchemas);
    };
    collectFullNameSchemas(schema);
    expect(fullNameSchemas.some(fullName => fullName.pattern === repositoryPattern)).toBe(true);

    const publishedPattern = new RegExp(repositoryPattern!);
    for (const mixedCase of ['O/R', 'Kilo-Org/Repo.Name', 'acme/repo_1']) {
      expect(isolatedReadOnlyRepositorySchema.safeParse(mixedCase).success).toBe(true);
      expect(publishedPattern.test(mixedCase)).toBe(true);
    }
    expect(publishedPattern.test('-owner/repo')).toBe(false);
  });

  it('derives the shared operation and sandbox response schemas from canonical contracts', () => {
    const document = v1OpenApiDocument() as unknown as OpenApiDocument;
    const canonical = (schema: z.ZodType) =>
      z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });

    expect(responseSchema(document, '/v1/sandboxes/{id}', 'delete', '202')).toEqual(
      canonical(acceptedOperationResponseSchema)
    );
    expect(responseSchema(document, '/v1/sandboxes/{id}/start', 'post', '202')).toBe(
      responseSchema(document, '/v1/sandboxes/{id}', 'delete', '202')
    );
    expect(responseSchema(document, '/v1/sandboxes/{id}/stop', 'post', '200')).toEqual(
      canonical(stopSandboxResponseSchema)
    );
    expect(responseSchema(document, '/v1/sandboxes/{id}/previews', 'post', '201')).toEqual(
      canonical(previewResponseSchema)
    );
    expect(
      responseSchema(document, '/v1/sandboxes/{id}/processes/{pid}/signal', 'post', '200')
    ).toEqual(canonical(signalProcessResponseSchema));
    expect(responseSchema(document, '/v1/sandboxes/{id}/terminals/{tid}', 'delete', '200')).toEqual(
      canonical(closeTerminalResponseSchema)
    );
    expect(responseSchema(document, '/v1/sandboxes/{id}/files', 'put', '200')).toEqual(
      canonical(writeFileResponseSchema)
    );
    expect(responseSchema(document, '/v1/chats/{id}', 'delete', '200')).toEqual(
      canonical(deleteChatResponseSchema)
    );
  });

  it('reuses the canonical message result status schema for turns', () => {
    expect(turnSchema.shape.status).toBe(CloudAgentMessageResultStatusSchema);
  });

  it('validates turn statuses against the canonical message result contract', () => {
    for (const status of CLOUD_AGENT_MESSAGE_RESULT_STATUSES) {
      expect(
        turnSchema.safeParse({
          messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
          status,
          createdAt: 1,
          terminalAt: null,
          failure: null,
          assistant: null,
          chatTotalCostMicrodollars: null,
          pendingInteractionsCount: 0,
        }).success
      ).toBe(true);
    }
    expect(
      turnSchema.safeParse({
        messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
        status: 'canceled',
        createdAt: 1,
        terminalAt: null,
        failure: null,
        assistant: null,
        chatTotalCostMicrodollars: null,
        pendingInteractionsCount: 0,
      }).success
    ).toBe(false);
  });

  it('documents Factory preflight authentication without a mutation idempotency key', () => {
    const document = v1OpenApiDocument() as unknown as OpenApiDocument;
    const preflight = document.paths['/v1/sandboxes/preflight']?.post;
    expect(preflight?.security).toContainEqual({ utsFactoryWorkflowToken: [] });
    expect(preflight?.parameters).toContainEqual(
      expect.objectContaining({ in: 'header', name: 'X-Kilocode-OrganizationId' })
    );
    expect(preflight?.parameters).not.toContainEqual(
      expect.objectContaining({ in: 'header', name: 'Idempotency-Key' })
    );
    expect(document.paths['/v1/sandboxes']?.post?.parameters).toContainEqual(
      expect.objectContaining({
        in: 'header',
        name: 'Idempotency-Key',
        description: expect.stringContaining('Required for Factory workflow tokens'),
      })
    );
  });

  it('publishes the environment repository limit on the sandbox create request', () => {
    const document = v1OpenApiDocument() as unknown as OpenApiDocument;
    const schema = document.paths['/v1/sandboxes']?.post?.requestBody?.content?.['application/json']
      ?.schema as { properties?: { repositories?: { maxItems?: number } } } | undefined;
    expect(schema?.properties?.repositories?.maxItems).toBe(ENVIRONMENT_LIMITS.MAX_REPOSITORIES);
  });

  it('freezes the cached document so callers cannot mutate shared state', () => {
    const document = v1OpenApiDocument() as unknown as OpenApiDocument;
    expect(Object.isFrozen(document)).toBe(true);
    expect(Object.isFrozen(document.paths)).toBe(true);
  });

  it('expires the cache after the five-minute TTL and on explicit invalidation', () => {
    const now = 1_000_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const first = v1OpenApiDocument();
    clock.mockReturnValue(now + 299_999);
    expect(v1OpenApiDocument()).toBe(first);
    clock.mockReturnValue(now + 300_000);
    const expired = v1OpenApiDocument();
    expect(expired).not.toBe(first);
    invalidateV1OpenApiCache();
    expect(v1OpenApiDocument()).not.toBe(expired);
  });

  it('serves the pre-serialized OpenAPI document over HTTP', async () => {
    invalidateV1OpenApiCache();
    const app = new Hono<HonoContext>();
    registerV1Routes(app);
    const response = await app.request('https://example.test/v1/openapi.json', {}, env({}));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('cache-control')).toBe('public, max-age=300');
    expect(await response.text()).toBe(v1OpenApiJson());
  });
});
