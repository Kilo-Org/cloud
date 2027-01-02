import { ENVIRONMENT_LIMITS } from '@kilocode/cloud-agent-profile';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { z } from 'zod';
import { environmentBuildAcceptedSchema } from '../../../../packages/sandbox-sdk/src/environment-build-status';
import { registerV1Routes } from './routes.js';
import { invalidateV1OpenApiCache, v1OpenApiDocument, v1OpenApiJson } from './openapi.js';
import * as sandboxContracts from '../../../../packages/sandbox-sdk/src/sandbox-v1-contracts';
import {
  SANDBOX_PROCESS_SIGNALS as protocolProcessSignals,
  SANDBOX_WORKSPACE_MODES as protocolWorkspaceModes,
} from '../shared/control-plane-protocol.js';
import {
  SANDBOX_PROCESS_RECORD_STATES as storeProcessStates,
  isLiveSandboxProcess,
} from '../control-plane/sandbox/sandbox-processes.js';
import {
  SANDBOX_DELETION_STATES,
  SANDBOX_LIVE_PROCESS_STATES,
  SANDBOX_PERSISTENCE_MODES,
  SANDBOX_PROCESS_RECORD_STATES,
  SANDBOX_PROCESS_SIGNALS,
  SANDBOX_REPOSITORY_PLATFORMS,
  SANDBOX_SIZES,
  SANDBOX_STATUSES,
  SANDBOX_WORKSPACE_MODES,
  factoryQuestionAcceptedSchema,
  patchSandboxSchema,
  processInfoSchema,
  processStartSchema,
  rejectInteractionResponseSchema,
  replyInteractionResponseSchema,
  repositorySchema,
  sandboxRepositorySchema,
  sandboxSizeSchema,
  sandboxStatusSchema,
  sandboxUpdateSchema,
  sendMessageResponseSchema,
  signalSchema,
  turnSchema,
} from './schemas.js';
import {
  CLOUD_AGENT_MESSAGE_RESULT_STATUSES,
  CloudAgentMessageResultStatusSchema,
  MAX_GIT_BRANCH_LENGTH,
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
  it('shares the canonical Sandbox v1 contracts with the standalone SDK', () => {
    expect(sandboxRepositorySchema).toBe(sandboxContracts.sandboxRepositorySchema);
    expect(sandboxUpdateSchema).toBe(sandboxContracts.sandboxUpdateSchema);
    expect(SANDBOX_SIZES).toBe(sandboxContracts.SANDBOX_SIZES);
    expect(SANDBOX_STATUSES).toBe(sandboxContracts.SANDBOX_STATUSES);
    expect(SANDBOX_PERSISTENCE_MODES).toBe(sandboxContracts.SANDBOX_PERSISTENCE_MODES);
    expect(SANDBOX_DELETION_STATES).toBe(sandboxContracts.SANDBOX_DELETION_STATES);
    expect(SANDBOX_WORKSPACE_MODES).toBe(sandboxContracts.SANDBOX_WORKSPACE_MODES);
    expect(SANDBOX_LIVE_PROCESS_STATES).toBe(sandboxContracts.SANDBOX_LIVE_PROCESS_STATES);
    expect(SANDBOX_PROCESS_RECORD_STATES).toBe(sandboxContracts.SANDBOX_PROCESS_RECORD_STATES);
    expect(SANDBOX_PROCESS_SIGNALS).toBe(sandboxContracts.SANDBOX_PROCESS_SIGNALS);
    expect(SANDBOX_REPOSITORY_PLATFORMS).toBe(sandboxContracts.SANDBOX_REPOSITORY_PLATFORMS);
    expect(protocolWorkspaceModes).toBe(sandboxContracts.SANDBOX_WORKSPACE_MODES);
    expect(protocolProcessSignals).toBe(sandboxContracts.SANDBOX_PROCESS_SIGNALS);
    expect(storeProcessStates).toBe(sandboxContracts.SANDBOX_PROCESS_RECORD_STATES);
    expect(sandboxStatusSchema.options).toEqual([...sandboxContracts.SANDBOX_STATUSES]);
    expect(sandboxSizeSchema.options).toEqual([...sandboxContracts.SANDBOX_SIZES]);
    expect(signalSchema.shape.signal.options).toEqual([
      ...sandboxContracts.SANDBOX_PROCESS_SIGNALS,
    ]);
    expect(processStartSchema.shape.status.options).toEqual([
      ...sandboxContracts.SANDBOX_LIVE_PROCESS_STATES,
    ]);
    expect(processInfoSchema.shape.status.options).toEqual([
      ...sandboxContracts.SANDBOX_PROCESS_RECORD_STATES,
    ]);
    expect(isLiveSandboxProcess({ status: 'starting' })).toBe(true);
    expect(isLiveSandboxProcess({ status: 'running' })).toBe(true);
    expect(isLiveSandboxProcess({ status: 'exited' })).toBe(false);
  });

  it('keeps repository, patch and OpenAPI request schemas on the canonical contracts', () => {
    expect(
      repositorySchema.safeParse({ platform: 'bitbucket', fullName: 'owner/name' }).success
    ).toBe(true);
    expect(
      sandboxRepositorySchema.safeParse({ platform: 'bitbucket', fullName: 'owner/name' }).success
    ).toBe(false);
    expect(
      sandboxRepositorySchema.safeParse({ platform: 'github', fullName: 'owner/a\0b' }).success
    ).toBe(false);
    expect(
      repositorySchema.safeParse({
        platform: 'github',
        fullName: 'owner/name',
        branch: 'a'.repeat(MAX_GIT_BRANCH_LENGTH),
      }).success
    ).toBe(true);
    expect(
      repositorySchema.safeParse({
        platform: 'github',
        fullName: 'owner/name',
        branch: 'a'.repeat(MAX_GIT_BRANCH_LENGTH + 1),
      }).success
    ).toBe(false);

    expect(patchSandboxSchema.safeParse({}).success).toBe(true);
    expect(patchSandboxSchema.safeParse({ egressMode: 'allowlist' }).success).toBe(true);
    expect(patchSandboxSchema.safeParse({ idleTimeoutSeconds: 60 }).success).toBe(false);

    const document = v1OpenApiDocument() as unknown as OpenApiDocument;
    const withoutSchemaUri = (schema: object) => {
      const rest = { ...schema } as unknown as Record<string, unknown>;
      delete rest.$schema;
      return rest;
    };
    const canonical = (schema: z.ZodType) =>
      withoutSchemaUri(z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }));
    const createSchema = document.paths['/v1/sandboxes']?.post?.requestBody?.content?.[
      'application/json'
    ]?.schema as
      | { properties?: { repositories?: { items?: Record<string, unknown> } } }
      | undefined;
    const createItems = createSchema?.properties?.repositories?.items;
    expect(createItems && withoutSchemaUri(createItems)).toEqual(
      canonical(sandboxContracts.sandboxRepositorySchema)
    );
    const patchSchema =
      document.paths['/v1/sandboxes/{id}']?.patch?.requestBody?.content?.['application/json']
        ?.schema;
    expect(patchSchema && withoutSchemaUri(patchSchema)).toEqual(
      canonical(sandboxContracts.sandboxUpdateSchema)
    );
  });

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
