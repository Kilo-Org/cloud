import type { TRPCDefaultErrorShape, TRPCErrorFormatter } from '@trpc/server';
import type { NextResponse } from 'next/server';
import {
  ACCOUNT_BLOCKED_REFUSAL_REASONS,
  type AccountBlockedRefusalReason,
} from '@kilocode/app-shared/auth';
import {
  customerBillingFailureSchema,
  parseCustomerBillingFailure,
} from '@kilocode/cloud-agent-sdk';
import { StepUpRequiredError } from '@kilocode/web-shared/lib/admin/privileged-access';
import {
  isUnconfirmedInitialAdmission,
  isUnconfirmedMessageSend,
} from '@kilocode/app-shared/cloud-agent-error';
import { PublicErrorCodeSchema } from '@kilocode/worker-utils/client-error';
import * as z from 'zod';

type JsonSchema = Record<string, unknown>;

/**
 * Marker class used to attach an upstream API error code to a TRPCError so the
 * error-formatter can surface it to the client in `err.data.upstreamCode`.
 *
 * Usage:
 *   throw new TRPCError({
 *     code: 'CONFLICT',
 *     message: 'Config was modified',
 *     cause: new UpstreamApiError('etag_mismatch'),
 *   });
 *
 * The client then sees `err.data.upstreamCode === 'etag_mismatch'`.
 */
export class UpstreamApiError extends Error {
  constructor(public readonly upstreamCode: string) {
    super(upstreamCode);
    this.name = 'UpstreamApiError';
  }
}

/**
 * Marker class used to attach a worker `Retry-After` (whole seconds) to a TRPCError so the
 * error-formatter surfaces it to the client in `err.data.retryAfterSeconds`.
 *
 * Usage:
 *   throw new TRPCError({
 *     code: 'SERVICE_UNAVAILABLE',
 *     message: 'Benchmark service is temporarily overloaded.',
 *     cause: new RetryAfterError(5),
 *   });
 */
export class RetryAfterError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super('retry_after');
    this.name = 'RetryAfterError';
  }
}

/**
 * Marker for the context-level UNAUTHORIZED (no authenticated user / invalid
 * token). The error-formatter surfaces it as `data.authRequired`, letting the
 * mobile client sign the user out ONLY on a genuine session failure — and not
 * on a procedure-level UNAUTHORIZED (e.g. org-access denial via
 * ensureOrganizationAccess), which must be handled in-screen as a permission
 * error rather than logging the whole app out. `challenge` is the Bearer
 * challenge of a request that carried no credential to a UTS-enabled route
 * that opted in, which the route adapters send as `WWW-Authenticate`.
 */
export class AuthContextError extends Error {
  constructor(readonly challenge?: string) {
    super('auth_context');
    this.name = 'AuthContextError';
  }
}

/**
 * What a client may learn from a refusal of the `kilo-api` bearer gate: an RFC 6750 or verifier
 * error code and, for `insufficient_scope`, the scope the route requires. Never a message.
 */
export type KiloApiUtsRefusalCode = { error: string; scope?: string };

/**
 * The UTS bearer gate's own answer for a request that reached tRPC: its status, its
 * `WWW-Authenticate` challenge, `Retry-After` and `Cache-Control: no-store`, and the sanitized code
 * the error data carries as `bearerRefusal`. The tRPC adapters send that answer unchanged
 * (`responseMeta` on `/api/trpc`, `handleTRPCRequest` for REST wrappers). It is never an
 * `AuthContextError`, so no client signs out on it: a 503 asks for a retry, and a 401 asks a UTS
 * client to renew its token.
 */
export class KiloApiUtsRefusal extends Error {
  constructor(
    readonly response: NextResponse<{ error: string }>,
    readonly code: KiloApiUtsRefusalCode
  ) {
    super('kilo_api_uts_refusal');
    this.name = 'KiloApiUtsRefusal';
  }
}

/** The headers of a UTS refusal that the client must receive. */
export const KILO_API_UTS_REFUSAL_HEADERS = ['cache-control', 'retry-after', 'www-authenticate'];

/**
 * Marker for the context-level FORBIDDEN raised when authorization refused a
 * blocked account or an account whose domain is blacklisted (the R0/R1
 * branches of `validateUserAuthorization`). The error-formatter surfaces it as
 * `data.accountBlocked` (that the account is refused) and
 * `data.accountBlockedReason` (which refusal), letting the mobile client
 * explain *why* it cannot use the account instead of signing the user out.
 *
 * The two reasons are not interchangeable: a blocked account can be unblocked
 * by support, so a retry may succeed, while a blacklisted email domain cannot
 * change through anything the client does, so the app must not offer a retry
 * there. `data.authRequired` (a genuine session failure, see
 * `AuthContextError`) stays unset for this refusal, so the client keeps the
 * session and only changes the screen.
 */
export class AccountBlockedError extends Error {
  constructor(readonly reason: AccountBlockedRefusalReason) {
    super(reason);
    this.name = 'AccountBlockedError';
  }
}

export const TrpcZodFlattenedErrorSchema = z.object({
  formErrors: z.array(z.string()),
  fieldErrors: z.record(z.string(), z.array(z.string())),
});

export const TrpcErrorDataSchema = z
  .object({
    code: z.string(),
    httpStatus: z.number(),
    stack: z.string().optional(),
    path: z.string().optional(),
    zodError: TrpcZodFlattenedErrorSchema.nullable(),
    upstreamCode: z.string().optional(),
    retryAfterSeconds: z.number().int().positive().optional(),
    authRequired: z.boolean().optional(),
    accountBlocked: z.boolean().optional(),
    accountBlockedReason: z.enum(ACCOUNT_BLOCKED_REFUSAL_REASONS).optional(),
    stepUp: z
      .object({
        code: z.string(),
        actionClass: z.string(),
        purpose: z.string(),
        maxAgeSeconds: z.number(),
        binding: z
          .object({
            actionClass: z.string(),
            surface: z.string(),
            route: z.string(),
            method: z.string(),
            targetKind: z.string(),
            targetId: z.string().nullable(),
          })
          .nullable()
          .optional(),
      })
      .optional(),
    billingFailure: customerBillingFailureSchema.optional(),
    bearerRefusal: z.object({ error: z.string(), scope: z.string().optional() }).optional(),
    supportAccessReason: z.string().optional(),
    error: PublicErrorCodeSchema.optional(),
    retryable: z.boolean().optional(),
    clientError: z
      .object({ code: z.string(), message: z.string(), retryable: z.boolean() })
      .optional(),
  })
  .passthrough();

export const TrpcErrorResponseSchema = z.object({
  error: z.object({
    message: z.string(),
    code: z.number(),
    data: TrpcErrorDataSchema,
  }),
});

export function trpcSuccessResponseSchema<DataSchema extends z.ZodType>(dataSchema: DataSchema) {
  return z
    .object({
      result: z
        .object({
          data: dataSchema,
        })
        .passthrough(),
    })
    .passthrough();
}

export function trpcSuccessResponseJsonSchema(dataSchema: JsonSchema): JsonSchema {
  return {
    type: 'object',
    properties: {
      result: {
        type: 'object',
        properties: {
          data: dataSchema,
        },
        required: ['data'],
        additionalProperties: true,
      },
    },
    required: ['result'],
    additionalProperties: true,
  };
}

export type KiloTrpcErrorData = TRPCDefaultErrorShape['data'] & z.infer<typeof TrpcErrorDataSchema>;

export type KiloTrpcErrorShape = Omit<TRPCDefaultErrorShape, 'data'> & {
  data: KiloTrpcErrorData;
};

export const trpcErrorFormatter: TRPCErrorFormatter<unknown, KiloTrpcErrorShape> = ({
  shape,
  error,
}) => {
  // Cloud Agent's worker tRPC error is rethrown with a structured cause. Parse
  // it through the SDK contract before exposing it at the browser boundary.
  const billingFailure = parseCustomerBillingFailure({ data: error.cause });
  const supportAccessReason = readSupportAccessReason(error.cause);
  const explicitError = parseExplicitErrorCause(error.cause);

  return {
    ...shape,
    data: {
      ...shape.data,
      zodError:
        error.code === 'BAD_REQUEST' && error.cause instanceof z.ZodError
          ? z.flattenError(error.cause)
          : null,
      upstreamCode: error.cause instanceof UpstreamApiError ? error.cause.upstreamCode : undefined,
      ...(error.cause instanceof RetryAfterError
        ? { retryAfterSeconds: error.cause.retryAfterSeconds }
        : {}),
      authRequired: error.cause instanceof AuthContextError ? true : undefined,
      accountBlocked: error.cause instanceof AccountBlockedError ? true : undefined,
      accountBlockedReason:
        error.cause instanceof AccountBlockedError ? error.cause.reason : undefined,
      bearerRefusal: error.cause instanceof KiloApiUtsRefusal ? error.cause.code : undefined,
      stepUp:
        error.cause instanceof StepUpRequiredError
          ? {
              code: error.cause.code,
              actionClass: error.cause.actionClass,
              purpose: error.cause.purpose,
              maxAgeSeconds: error.cause.maxAgeSeconds,
              binding: error.cause.binding,
            }
          : undefined,
      ...(billingFailure ? { billingFailure } : {}),
      ...(supportAccessReason ? { supportAccessReason } : {}),
      ...(explicitError
        ? {
            error: explicitError.error,
            retryable: explicitError.retryable,
            clientError: {
              code: explicitError.error,
              message: error.message,
              retryable: explicitError.retryable,
            },
          }
        : {}),
      ...(isUnconfirmedInitialAdmission(error.code, error.message)
        ? {
            retryable: false,
            clientError: { code: error.code, message: error.message, retryable: false },
          }
        : {}),
      ...(isUnconfirmedMessageSend(error.code, error.message)
        ? {
            // A resend mints a new message id on this path, so the same request
            // is not safe to retry. Keep the distinct refusal, not a retry.
            retryable: false,
            clientError: { code: error.code, message: error.message, retryable: false },
          }
        : {}),
    },
  };
};

function readSupportAccessReason(cause: unknown): string | undefined {
  if (cause === null || typeof cause !== 'object') return undefined;
  const value = (cause as { supportAccessReason?: unknown }).supportAccessReason;
  return typeof value === 'string' ? value : undefined;
}

/**
 * Validate the explicit structured cause a worker or router attaches. Only the
 * public error code and retryability are exposed; arbitrary cause data stays
 * server-side.
 */
function parseExplicitErrorCause(
  cause: unknown
): { error: string; retryable: boolean } | undefined {
  if (cause === null || typeof cause !== 'object') return undefined;
  if (!('error' in cause) || !('retryable' in cause)) return undefined;
  const parsedError = PublicErrorCodeSchema.safeParse(cause.error);
  if (!parsedError.success || typeof cause.retryable !== 'boolean') return undefined;
  if ('message' in cause && cause.message !== undefined && typeof cause.message !== 'string') {
    return undefined;
  }
  return { error: parsedError.data, retryable: cause.retryable };
}
