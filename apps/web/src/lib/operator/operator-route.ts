import 'server-only';

import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { authorizeInternalStsOnlyRequest, OPERATOR_SCOPES } from '@/lib/internal-api-auth';

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };
const OPERATOR_ERROR_CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;

export type OperatorBatchErrorStatus = 400 | 404 | 409 | 422 | 500 | 502 | 503;

/**
 * Typed domain failure thrown by an operator route batch handler. `code` is restricted to a
 * lowercase snake_case identifier so returning and logging it can never leak PII or raw records.
 */
export class OperatorBatchError extends Error {
  readonly code: string;
  readonly status: OperatorBatchErrorStatus;

  constructor(code: string, status: OperatorBatchErrorStatus = 500) {
    if (!OPERATOR_ERROR_CODE_RE.test(code)) {
      throw new Error('Invalid operator error code');
    }
    super(code);
    this.name = 'OperatorBatchError';
    this.code = code;
    this.status = status;
  }
}

const OperatorModeSchema = z.enum(['dry-run', 'apply']);
export type OperatorMode = z.infer<typeof OperatorModeSchema>;

const OperatorCursorSchema = z.string().min(1).max(2048).nullable();

const OperatorCountKeySchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/);

const OperatorBatchResultSchema = z.strictObject({
  nextCursor: OperatorCursorSchema,
  counts: z
    .record(OperatorCountKeySchema, z.number().int().min(0).max(Number.MAX_SAFE_INTEGER))
    .refine(counts => Object.keys(counts).length <= 64, 'too_many_count_keys'),
  retryAfterMs: z.number().int().min(0).max(300_000).optional(),
});

export type OperatorBatchResult = z.infer<typeof OperatorBatchResultSchema>;

export type OperatorBatchContext<TArgs> = {
  mode: OperatorMode;
  args: TArgs;
  cursor: string | null;
};

export type CreateOperatorRouteOptions<TArgsSchema extends z.ZodTypeAny> = {
  op: string;
  allowApply: boolean;
  argsSchema: TArgsSchema;
  run: (context: OperatorBatchContext<z.infer<TArgsSchema>>) => Promise<OperatorBatchResult>;
};

const EnvelopeSchema = z.strictObject({
  mode: OperatorModeSchema,
  args: z.unknown().default({}),
  cursor: OperatorCursorSchema.default(null),
});

/**
 * Wraps one narrow internal operator route (`POST /api/internal/operator/<op>`).
 *
 * Enforces STS scope separation (`web:operator.read` for `dry-run`, `web:operator.write` for
 * `apply`), strict Zod input validation, and counts-only output so no PII or raw row data can
 * leak into CI logs or artifacts.
 */
export function createOperatorRouteHandler<TArgsSchema extends z.ZodTypeAny>(
  options: CreateOperatorRouteOptions<TArgsSchema>
): (request: NextRequest) => Promise<NextResponse> {
  return async (request: NextRequest): Promise<NextResponse> => {
    const auth = await authorizeInternalStsOnlyRequest(
      request,
      'operator',
      `operator_${options.op}`
    );
    if (auth instanceof Response) {
      return auth;
    }
    if (auth.credential !== 'sts') {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    const rawBody = await request.json().catch(() => null);
    const envelope = EnvelopeSchema.safeParse(rawBody);
    if (!envelope.success) {
      return NextResponse.json(
        { error: 'invalid_envelope' },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const { mode, cursor } = envelope.data;
    const requiredScope = mode === 'apply' ? OPERATOR_SCOPES.write : OPERATOR_SCOPES.read;
    if (auth.scope !== requiredScope) {
      return NextResponse.json(
        { error: 'insufficient_scope' },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    if (mode === 'apply' && !options.allowApply) {
      return NextResponse.json(
        { error: 'apply_not_supported' },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const parsedArgs = options.argsSchema.safeParse(envelope.data.args);
    if (!parsedArgs.success) {
      return NextResponse.json(
        { error: 'invalid_args' },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    let result: OperatorBatchResult;
    try {
      result = await options.run({
        mode,
        args: parsedArgs.data,
        cursor,
      });
    } catch (error) {
      if (error instanceof OperatorBatchError) {
        console.error('operator_batch_failed', {
          op: options.op,
          mode,
          errorName: error.name,
          errorCode: error.code,
          status: error.status,
        });
        return NextResponse.json(
          { error: error.code },
          { status: error.status, headers: NO_STORE_HEADERS }
        );
      }
      console.error('operator_batch_failed', {
        op: options.op,
        mode,
        errorName: error instanceof Error ? error.name : 'unknown',
      });
      return NextResponse.json(
        { error: 'operator_batch_failed' },
        { status: 500, headers: NO_STORE_HEADERS }
      );
    }

    const validated = OperatorBatchResultSchema.safeParse(result);
    if (!validated.success) {
      console.error('operator_invalid_result', {
        op: options.op,
        mode,
      });
      return NextResponse.json(
        { error: 'invalid_operator_result' },
        { status: 500, headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(validated.data, { headers: NO_STORE_HEADERS });
  };
}
