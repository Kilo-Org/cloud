import * as z from 'zod';

import {
  ACCOUNT_BLOCKED_REFUSAL_REASONS,
  accountBlockedRefusalReason,
} from './auth/account-blocked-reason';

/**
 * Single source of truth for the platform-neutral tRPC error wire fields.
 *
 * The server formatter validates and emits these fields, while web and mobile
 * clients read them back from either a direct (`error.data`) or server-shaped
 * (`error.shape.data`) envelope. Keeping the neutral contract here stops the
 * server and client error classifications from drifting apart.
 */
export const TrpcZodFlattenedErrorSchema = z.object({
  formErrors: z.array(z.string()),
  fieldErrors: z.record(z.string(), z.array(z.string())),
});

export const TrpcErrorWireBaseDataSchema = z.object({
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
  bearerRefusal: z.object({ error: z.string(), scope: z.string().optional() }).optional(),
  supportAccessReason: z.string().optional(),
});

const wireFields = TrpcErrorWireBaseDataSchema.shape;
/**
 * Client-side validation reader for `zodError`: each flattened bucket is
 * optional so a partial or extended flattened form still exposes the buckets
 * it carries, while malformed buckets are dropped individually.
 */
const TrpcZodFlattenedErrorReaderSchema = z.object({
  formErrors: z.array(z.string()).optional().catch(undefined),
  fieldErrors: z.record(z.string(), z.array(z.string())).optional().catch(undefined),
});

/**
 * Client-side reader schema: every wire field is optional and an unrecognized
 * value is dropped on its own, so a newer server cannot make one unknown field
 * hide its siblings (for example an unknown `accountBlockedReason` must keep
 * `accountBlocked: true` readable).
 */
const TrpcErrorWireDataSchema = z.object({
  code: wireFields.code.optional().catch(undefined),
  httpStatus: wireFields.httpStatus.optional().catch(undefined),
  stack: wireFields.stack.optional().catch(undefined),
  path: wireFields.path.optional().catch(undefined),
  zodError: TrpcZodFlattenedErrorReaderSchema.nullable().optional().catch(undefined),
  upstreamCode: wireFields.upstreamCode.optional().catch(undefined),
  retryAfterSeconds: wireFields.retryAfterSeconds.optional().catch(undefined),
  authRequired: wireFields.authRequired.optional().catch(undefined),
  accountBlocked: wireFields.accountBlocked.optional().catch(undefined),
  accountBlockedReason: z
    .preprocess(
      (value: unknown) => accountBlockedRefusalReason(value) ?? undefined,
      z.enum(ACCOUNT_BLOCKED_REFUSAL_REASONS).optional()
    )
    .catch(undefined),
  bearerRefusal: wireFields.bearerRefusal.optional().catch(undefined),
  supportAccessReason: wireFields.supportAccessReason.optional().catch(undefined),
});

export type TrpcErrorWireData = z.infer<typeof TrpcErrorWireDataSchema>;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Read the raw tRPC error data object from an error. Direct `error.data` takes
 * precedence; when it is not an object the reader falls through to
 * `error.shape.data`. A malformed `shape` is tolerated whenever `data` is a
 * valid object.
 */
export function readTrpcErrorEnvelope(error: unknown): Record<string, unknown> | undefined {
  const root = asRecord(error);
  if (root === undefined) {
    return undefined;
  }
  const direct = asRecord(root['data']);
  if (direct !== undefined) {
    return direct;
  }
  const shape = asRecord(root['shape']);
  return shape === undefined ? undefined : asRecord(shape['data']);
}

/**
 * Read and validate the neutral tRPC wire fields from a direct or server-shaped
 * error envelope. Returns `undefined` when the error carries no data object.
 */
export function readTrpcErrorWireData(error: unknown): TrpcErrorWireData | undefined {
  const envelope = readTrpcErrorEnvelope(error);
  if (envelope === undefined) {
    return undefined;
  }
  const parsed = TrpcErrorWireDataSchema.safeParse(envelope);
  return parsed.success ? parsed.data : undefined;
}

/**
 * True only when the server flagged a context-level authentication failure
 * with the boolean `authRequired: true`. Non-boolean truthy stand-ins are not
 * accepted, so a procedure-level 401 cannot sign the user out.
 */
export function isAuthRequiredTrpcError(error: unknown): boolean {
  return readTrpcErrorWireData(error)?.authRequired === true;
}
