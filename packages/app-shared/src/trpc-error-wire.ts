import * as z from 'zod';

import {
  ACCOUNT_BLOCKED_REFUSAL_REASONS,
  accountBlockedRefusalReason,
} from './auth/account-blocked-reason';

/**
 * The neutral tRPC error wire contract shared by the server formatter and its
 * clients. Server-only fields (step-up, billing failures, explicit client
 * errors, retry metadata) are composed onto {@link TrpcErrorWireBaseSchema} by
 * `packages/web-shared/src/lib/trpc/transport.ts`.
 */
export const TrpcZodFlattenedErrorSchema = z.object({
  formErrors: z.array(z.string()),
  fieldErrors: z.record(z.string(), z.array(z.string())),
});

export const TrpcErrorWireBaseSchema = z.object({
  code: z.string(),
  httpStatus: z.number(),
  stack: z.string().optional(),
  path: z.string().optional(),
  zodError: TrpcZodFlattenedErrorSchema.nullable(),
  upstreamCode: z.string().optional(),
  authRequired: z.boolean().optional(),
  accountBlocked: z.boolean().optional(),
  accountBlockedReason: z.enum(ACCOUNT_BLOCKED_REFUSAL_REASONS).optional(),
  supportAccessReason: z.string().optional(),
});

/**
 * The tolerant client-side reader schema: every wire field is optional and an
 * unknown future account-blocked reason is dropped rather than failing the
 * whole parse, so sibling refusal flags stay readable on older builds.
 */
export const TrpcErrorClientDataSchema = TrpcErrorWireBaseSchema.pick({
  code: true,
  httpStatus: true,
  path: true,
  upstreamCode: true,
  authRequired: true,
  accountBlocked: true,
  supportAccessReason: true,
})
  .extend({
    zodError: z.unknown().optional(),
    accountBlockedReason: z.preprocess(
      (value: unknown) => accountBlockedRefusalReason(value) ?? undefined,
      z.enum(ACCOUNT_BLOCKED_REFUSAL_REASONS).optional()
    ),
  })
  .partial()
  .passthrough();

export type TrpcErrorClientData = z.infer<typeof TrpcErrorClientDataSchema>;

export type TrpcErrorEnvelope = {
  data?: unknown;
  shape?: { data?: unknown };
};

const StringSchema = z.string();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Read the direct (`data.*`) or server-shaped (`shape.data.*`) envelope off an
 * unknown error. Partial envelopes are tolerated, and non-object `data`/`shape`
 * values are kept as-is so callers can fall through to `shape.data`.
 */
export function parseTrpcErrorEnvelope(error: unknown): TrpcErrorEnvelope | undefined {
  if (!isRecord(error)) {
    return undefined;
  }
  const hasData = 'data' in error;
  const shape = error['shape'];
  if (isRecord(shape) && 'data' in shape) {
    return {
      ...(hasData ? { data: error['data'] } : {}),
      shape: { data: shape['data'] },
    };
  }
  return hasData ? { data: error['data'] } : undefined;
}

/** True when the value carries a direct or shaped object error envelope. */
export function hasTrpcErrorEnvelope(error: unknown): boolean {
  const envelope = parseTrpcErrorEnvelope(error);
  if (!envelope) {
    return false;
  }
  return isRecord(envelope.data) || isRecord(envelope.shape?.data);
}

/**
 * Read the serialized tRPC error data, from either the direct or shaped
 * variant. A non-object `data` value falls through to `shape.data`.
 */
export function readTrpcErrorEnvelopeData(error: unknown): TrpcErrorClientData | undefined {
  const envelope = parseTrpcErrorEnvelope(error);
  if (!envelope) {
    return undefined;
  }
  const direct = TrpcErrorClientDataSchema.safeParse(envelope.data);
  if (direct.success) {
    return direct.data;
  }
  const shaped = TrpcErrorClientDataSchema.safeParse(envelope.shape?.data);
  return shaped.success ? shaped.data : undefined;
}

/** Read one raw field from the direct envelope first, then `shape.data`. */
export function readTrpcErrorEnvelopeField(error: unknown, field: string): unknown {
  const envelope = parseTrpcErrorEnvelope(error);
  if (!envelope) {
    return undefined;
  }
  const direct = isRecord(envelope.data) ? envelope.data : undefined;
  if (direct !== undefined && direct[field] !== undefined) {
    return direct[field];
  }
  const shapedData = envelope.shape?.data;
  const shaped = isRecord(shapedData) ? shapedData : undefined;
  return shaped?.[field];
}

/** Read a string field from the direct envelope first, then `shape.data`. */
export function readTrpcErrorEnvelopeStringField(
  error: unknown,
  field: string
): string | undefined {
  const envelope = parseTrpcErrorEnvelope(error);
  for (const data of [envelope?.data, envelope?.shape?.data]) {
    if (!isRecord(data)) {
      continue;
    }
    const parsed = StringSchema.safeParse(data[field]);
    if (parsed.success) {
      return parsed.data;
    }
  }
  return undefined;
}

/** Read a string top-level `code` when the value carries one. */
export function readTrpcErrorTopLevelCode(error: unknown): string | undefined {
  if (!isRecord(error)) {
    return undefined;
  }
  const parsed = StringSchema.safeParse(error['code']);
  return parsed.success ? parsed.data : undefined;
}

/** Read the raw `zodError` field from the direct envelope or `shape.data`. */
export function readTrpcZodFlattenedError(error: unknown): unknown {
  const envelope = parseTrpcErrorEnvelope(error);
  if (!envelope) {
    return undefined;
  }
  const direct = isRecord(envelope.data) ? envelope.data : undefined;
  const shapedData = envelope.shape?.data;
  const shaped = isRecord(shapedData) ? shapedData : undefined;
  if (direct !== undefined && direct['zodError'] !== undefined) {
    return direct['zodError'];
  }
  return shaped?.['zodError'];
}
