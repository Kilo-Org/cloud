import { describe, expect, it } from '@jest/globals';
import { TRPCError, initTRPC } from '@trpc/server';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import * as z from 'zod';
import { publicTrpcOpenApiProcedures } from '@/lib/openapi/trpc-registry';
import { generateTrpcOpenApiDocument } from '@/lib/openapi/trpc-openapi';
import {
  AuthContextError,
  TrpcErrorResponseSchema,
  UpstreamApiError,
  trpcErrorFormatter,
  trpcSuccessResponseSchema,
} from '@kilocode/web-shared/lib/trpc/transport';

const t = initTRPC.create({ errorFormatter: trpcErrorFormatter });

const verificationRouter = t.router({
  greeting: t.procedure
    .input(z.object({ name: z.string() }))
    .query(({ input }) => ({ greeting: `Hello, ${input.name}` })),
  upstreamFailure: t.procedure.query(() => {
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'Config was modified',
      cause: new UpstreamApiError('etag_mismatch'),
    });
  }),
  computeBillingFailure: t.procedure
    .input(z.enum(['PAYMENT_REQUIRED', 'CONFLICT', 'SERVICE_UNAVAILABLE']))
    .query(({ input }) => {
      const billingFailureByCode = {
        PAYMENT_REQUIRED: 'INSUFFICIENT_CREDITS',
        CONFLICT: 'COMPUTE_STOPPING',
        SERVICE_UNAVAILABLE: 'BILLING_UNAVAILABLE',
      } as const;
      throw new TRPCError({
        code: input,
        message: 'Compute is stopping',
        cause: {
          billingFailure: {
            code: billingFailureByCode[input],
            payer: { type: 'org', id: 'org-1' },
            retryable: true,
          },
        },
      });
    }),
  authRequired: t.procedure.input(z.boolean()).query(({ input: expired }) => {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'User not authenticated - no user to set on context',
      cause: new AuthContextError(undefined, expired ? 'token_expired' : undefined),
    });
  }),
  legacyPaymentFailure: t.procedure.query(() => {
    throw new TRPCError({ code: 'PAYMENT_REQUIRED', message: 'Insufficient credits' });
  }),
});

async function callVerificationProcedure(path: string, input?: unknown): Promise<unknown> {
  const url = new URL(`http://localhost/api/trpc/${path}`);
  if (input !== undefined) url.searchParams.set('input', JSON.stringify(input));

  const response = await fetchRequestHandler({
    endpoint: '/api/trpc',
    req: new Request(url, { method: 'GET' }),
    router: verificationRouter,
    createContext: async () => ({}),
  });

  return response.json() as Promise<unknown>;
}

describe('generateTrpcOpenApiDocument', () => {
  it('documents only the allowlisted API paths', () => {
    const document = generateTrpcOpenApiDocument();

    expect(Object.keys(document.paths).sort()).toEqual(
      publicTrpcOpenApiProcedures.map(procedure => `/api/trpc/${procedure.procedurePath}`).sort()
    );
    expect(document.paths['/api/trpc/usageAnalytics.getTable']?.get).toMatchObject({
      operationId: 'usageAnalytics_getTable',
      summary: 'Return aggregated tabular usage rows',
      tags: ['Usage Analytics'],
    });
    expect(document.paths).not.toHaveProperty('/api/trpc/admin');
  });

  it('documents the partial-history refusal on the usage analytics reads', () => {
    const document = generateTrpcOpenApiDocument();

    for (const procedure of ['getSummary', 'getTimeseries', 'getBreakdown', 'getTable']) {
      const operation = document.paths[`/api/trpc/usageAnalytics.${procedure}`]?.get as {
        responses: Record<string, { description: string }>;
      };
      expect(operation.responses['412']?.description).toContain('allowPartialHistory');
    }
  });

  it('documents the expired-key reason on every usage analytics read only', () => {
    const document = generateTrpcOpenApiDocument();
    type Operation = {
      responses: Record<
        string,
        { description: string; content: Record<string, { schema: Record<string, any> }> }
      >;
    };

    for (const procedure of [
      'getCoverage',
      'getSummary',
      'getTimeseries',
      'getBreakdown',
      'getTable',
    ]) {
      const operation = document.paths[`/api/trpc/usageAnalytics.${procedure}`]?.get as Operation;
      const unauthorized = operation.responses['401'];
      expect(unauthorized?.description).toContain('authRequiredReason is token_expired');
      const data =
        unauthorized?.content['application/json'].schema.properties.error.properties.data;
      expect(data.properties.authRequiredReason).toMatchObject({ enum: ['token_expired'] });
      expect(data.required).not.toContain('authRequiredReason');
    }

    const members = document.paths['/api/trpc/organizations.members.listPublic']?.get as Operation;
    expect(members.responses['401']?.description).toBe('Authentication required');
  });

  it('generates the tRPC organization members endpoint', () => {
    const document = generateTrpcOpenApiDocument();
    const operation = document.paths['/api/trpc/organizations.members.listPublic']?.get as {
      responses: Record<string, { content: Record<string, { schema: Record<string, any> }> }>;
    };
    const responseSchema = operation?.responses['200'].content['application/json'].schema;
    const dataSchema = responseSchema.properties.result.properties.data;

    expect(document.info.title).toBe('Kilo Code API');
    expect(operation).toMatchObject({
      operationId: 'organizations_members_listPublic',
      summary: 'Return organization members',
      tags: ['Organizations'],
      parameters: [
        {
          name: 'input',
          in: 'query',
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['organizationId'],
                properties: {
                  organizationId: { type: 'string', format: 'uuid' },
                },
              },
            },
          },
        },
      ],
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['result'],
              },
            },
          },
        },
      },
    });
    expect(dataSchema.items.oneOf).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          required: expect.arrayContaining(['id', 'name', 'email', 'status']),
          properties: expect.objectContaining({
            status: { type: 'string', const: 'active' },
          }),
        }),
        expect.objectContaining({
          required: expect.arrayContaining(['email', 'status']),
          properties: expect.objectContaining({
            status: { type: 'string', const: 'invited' },
          }),
        }),
      ])
    );
    expect(JSON.stringify(dataSchema)).not.toContain('inviteToken');
    expect(JSON.stringify(dataSchema)).not.toContain('inviteUrl');
    expect(JSON.stringify(dataSchema)).not.toContain('dailyUsageLimitUsd');
    expect(JSON.stringify(dataSchema)).not.toContain('currentDailyUsageUsd');
  });

  it('documents bearer auth metadata for protected procedures', () => {
    const document = generateTrpcOpenApiDocument();

    expect(document.components.securitySchemes.bearerAuth).toEqual({
      type: 'http',
      scheme: 'bearer',
    });

    for (const pathItem of Object.values(document.paths)) {
      for (const operation of Object.values(pathItem)) {
        expect(operation).toHaveProperty('security', [{ bearerAuth: [] }]);
      }
    }
  });

  it('generates request and response schemas for usageAnalytics.getTable', () => {
    const document = generateTrpcOpenApiDocument();
    const operation = document.paths['/api/trpc/usageAnalytics.getTable']?.get;

    expect(operation).toMatchObject({
      parameters: [
        {
          name: 'input',
          in: 'query',
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: expect.arrayContaining([
                  'startDate',
                  'endDate',
                  'granularity',
                  'groupBy',
                ]),
                properties: {
                  groupBy: {
                    type: 'array',
                    items: {
                      enum: [
                        'feature',
                        'model',
                        'mode',
                        'user',
                        'provider',
                        'project',
                        'autoModel',
                        'inferenceProvider',
                      ],
                    },
                  },
                  limit: { default: 1000 },
                },
              },
            },
          },
        },
      ],
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['result'],
                properties: {
                  result: {
                    type: 'object',
                    required: ['data'],
                    properties: {
                      data: {
                        type: 'object',
                        required: ['rows', 'effectiveGranularity'],
                        properties: {
                          rows: { type: 'array' },
                          effectiveGranularity: { enum: ['hour', 'day', 'week', 'month'] },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        '400': {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['error'],
                properties: {
                  error: {
                    type: 'object',
                    required: ['message', 'code', 'data'],
                    properties: {
                      data: {
                        type: 'object',
                        required: expect.arrayContaining(['code', 'httpStatus', 'zodError']),
                        properties: {
                          code: { type: 'string' },
                          httpStatus: { type: 'number' },
                          zodError: {
                            anyOf: expect.arrayContaining([{ type: 'null' }]),
                          },
                          upstreamCode: { type: 'string' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
  });

  it('matches the actual tRPC success and error transport envelopes', async () => {
    const success = trpcSuccessResponseSchema(z.object({ greeting: z.string() })).parse(
      await callVerificationProcedure('greeting', { name: 'Ada' })
    );
    expect(success.result.data).toEqual({ greeting: 'Hello, Ada' });

    const badInput = TrpcErrorResponseSchema.parse(
      await callVerificationProcedure('greeting', { name: 123 })
    );
    expect(badInput.error.data.code).toBe('BAD_REQUEST');
    expect(badInput.error.data.httpStatus).toBe(400);
    expect(badInput.error.data.zodError?.fieldErrors).toHaveProperty('name');

    const upstreamFailure = TrpcErrorResponseSchema.parse(
      await callVerificationProcedure('upstreamFailure')
    );
    expect(upstreamFailure.error.data.code).toBe('CONFLICT');
    expect(upstreamFailure.error.data.httpStatus).toBe(409);
    expect(upstreamFailure.error.data.zodError).toBeNull();
    expect(upstreamFailure.error.data.upstreamCode).toBe('etag_mismatch');

    const expired = TrpcErrorResponseSchema.parse(
      await callVerificationProcedure('authRequired', true)
    );
    expect(expired.error.data).toMatchObject({
      code: 'UNAUTHORIZED',
      httpStatus: 401,
      authRequired: true,
      authRequiredReason: 'token_expired',
    });
    const unauthenticated = await callVerificationProcedure('authRequired', false);
    expect(TrpcErrorResponseSchema.parse(unauthenticated).error.data.authRequired).toBe(true);
    expect(JSON.stringify(unauthenticated)).not.toContain('authRequiredReason');
  });
});

describe('browser tRPC billing error boundary', () => {
  it.each([
    ['PAYMENT_REQUIRED', 'INSUFFICIENT_CREDITS', 402],
    ['CONFLICT', 'COMPUTE_STOPPING', 409],
    ['SERVICE_UNAVAILABLE', 'BILLING_UNAVAILABLE', 503],
  ] as const)('projects explicit %s billing failures', async (code, billingCode, httpStatus) => {
    const response = TrpcErrorResponseSchema.parse(
      await callVerificationProcedure('computeBillingFailure', code)
    );
    expect(response.error.data.httpStatus).toBe(httpStatus);
    expect(response.error.data.billingFailure).toEqual({
      code: billingCode,
      payer: { type: 'org', id: 'org-1' },
      retryable: true,
    });
  });

  it('does not mark a legacy generic 402 as structured billing failure', async () => {
    const response = TrpcErrorResponseSchema.parse(
      await callVerificationProcedure('legacyPaymentFailure')
    );
    expect(response.error.data.httpStatus).toBe(402);
    expect(response.error.data.billingFailure).toBeUndefined();
  });
});
