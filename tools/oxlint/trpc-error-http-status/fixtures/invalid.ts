import type { TRPCError } from '@trpc/server';
import { NextResponse } from 'next/server';

const STATUS_BY_CODE = { UNAUTHORIZED: 401, FORBIDDEN: 403, NOT_FOUND: 404 } as const;
const STATUS_MAP = new Map<string, number>([
  ['BAD_REQUEST', 400],
  ['CONFLICT', 409],
]);

export function ternaryStatusMapping(error: TRPCError) {
  return error.code === 'UNAUTHORIZED' ? 401 : error.code === 'FORBIDDEN' ? 403 : 500; // reported
}

export function responseTernaryMapping(error: TRPCError) {
  return error.code === 'CONFLICT' // reported
    ? NextResponse.json({ error: error.message }, { status: 409 })
    : error.code === 'TOO_MANY_REQUESTS'
      ? NextResponse.json({ error: error.message }, { status: 429 })
      : NextResponse.json({ error: error.message }, { status: 500 });
}

export function reversedComparisonMapping(error: TRPCError) {
  return 'NOT_FOUND' === error.code ? 404 : 'CONFLICT' === error.code ? 409 : 500; // reported
}

export function ifElseStatusMapping(error: TRPCError) {
  if (
    error.code === 'UNAUTHORIZED' // reported
  ) {
    return NextResponse.json({ error: error.message }, { status: 401 });
  } else if (error.code === 'FORBIDDEN') {
    return NextResponse.json({ error: error.message }, { status: 403 });
  }
  return NextResponse.json({ error: error.message }, { status: 500 });
}

export function sequentialIfStatusMapping(error: TRPCError) {
  if (
    error.code === 'BAD_REQUEST' // reported
  ) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }
  if (error.code === 'CONFLICT') {
    return NextResponse.json({ error: error.message }, { status: 409 });
  }
  return NextResponse.json({ error: error.message }, { status: 500 });
}

export function groupedConditionStatusMapping(error: TRPCError) {
  if (
    error.code === 'BAD_GATEWAY' || // reported
    error.code === 'BAD_REQUEST'
  ) {
    return NextResponse.json({ error: error.message }, { status: 502 });
  }
  return NextResponse.json({ error: error.message }, { status: 500 });
}

export function assignedStatusMapping(error: TRPCError) {
  let status = 500;
  if (
    error.code === 'PRECONDITION_FAILED' // reported
  ) {
    status = 412;
  } else if (error.code === 'PAYLOAD_TOO_LARGE') {
    status = 413;
  }
  return status;
}

export function switchStatusMapping(error: TRPCError) {
  switch (
    error.code // reported
  ) {
    case 'BAD_REQUEST':
    case 'PAYLOAD_TOO_LARGE':
      return 413;
    case 'TOO_MANY_REQUESTS':
      return 429;
    default:
      return 500;
  }
}

export function objectLookupStatusMapping(error: TRPCError) {
  return STATUS_BY_CODE[error.code]; // reported
}

export function inlineObjectLookupStatusMapping(error: TRPCError) {
  return ({ BAD_REQUEST: 400, CONFLICT: 409 } as const)[error.code]; // reported
}

export function frozenObjectLookupStatusMapping(error: TRPCError) {
  const frozen = Object.freeze({ UNAUTHORIZED: 401, FORBIDDEN: 403 });
  return frozen[error.code]; // reported
}

export function mapGetStatusMapping(error: TRPCError) {
  return STATUS_MAP.get(error.code); // reported
}

export function narrowedErrorStatusMapping(error: Error & { code?: string }) {
  return error.code === 'UNAUTHORIZED' ? 401 : error.code === 'FORBIDDEN' ? 403 : 500; // reported
}

export function parameterTypedStatusMapping(cause: TRPCError) {
  return cause.code === 'BAD_REQUEST' ? 400 : cause.code === 'CONFLICT' ? 409 : 500; // reported
}

export function requiredCodesStatusMapping(error: TRPCError) {
  return error.code === 'PAYMENT_REQUIRED' // reported
    ? 402
    : error.code === 'PRECONDITION_REQUIRED'
      ? 428
      : 500;
}

export function aliasedErrorStatusMapping(error: TRPCError) {
  const cause = error;
  return cause.code === 'BAD_REQUEST' ? 400 : cause.code === 'CONFLICT' ? 409 : 500; // reported
}

export function memberAliasedErrorStatusMapping(context: { error: TRPCError }) {
  const wrapped = context.error;
  return wrapped.code === 'BAD_REQUEST' ? 400 : wrapped.code === 'CONFLICT' ? 409 : 500; // reported
}

export function conditionalStatusArgumentMapping(error: TRPCError) {
  if (
    error.code === 'BAD_REQUEST' // reported
  ) {
    const fallback = false;
    return NextResponse.json(
      { error: error.message },
      fallback ? { status: 400 } : { status: 500 }
    );
  }
  if (error.code === 'CONFLICT') {
    return NextResponse.json({ error: error.message }, { status: 409 });
  }
  return NextResponse.json({ error: error.message }, { status: 500 });
}

export function logicalStatusArgumentMapping(error: TRPCError) {
  if (
    error.code === 'PAYLOAD_TOO_LARGE' // reported
  ) {
    const override: { status: number } | undefined = undefined;
    return NextResponse.json({ error: error.message }, override || { status: 413 });
  }
  if (error.code === 'CONFLICT') {
    return NextResponse.json({ error: error.message }, { status: 409 });
  }
  return NextResponse.json({ error: error.message }, { status: 500 });
}

export function booleanAliasedConditionStatusMapping(error: TRPCError) {
  const forbidden = error.code === 'FORBIDDEN'; // reported
  const isUnauthorized = error.code === 'UNAUTHORIZED';
  if (forbidden || isUnauthorized) {
    return NextResponse.json({ error: error.message }, { status: 403 });
  }
  return NextResponse.json({ error: error.message }, { status: 500 });
}

export function switchFallthroughStatusMapping(error: TRPCError) {
  switch (
    error.code // reported
  ) {
    case 'BAD_REQUEST':
      console.warn(error.code);
    case 'PAYLOAD_TOO_LARGE':
      return NextResponse.json({ error: error.message }, { status: 413 });
    default:
      return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
