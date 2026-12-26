import { TRPCError } from '@trpc/server';
import { getHTTPStatusCodeFromError } from '@trpc/server/http';
import { NextResponse } from 'next/server';
import { trpcErrorResponse } from '@/lib/trpc/error-response';

declare const outcome: { code: 'UNAUTHORIZED' | 'FORBIDDEN' };
declare const error: TRPCError;
declare const unknownError: unknown;
declare function delay(ms: number): Promise<void>;

export async function delayCallIsNotStatusMapping(error: TRPCError) {
  if (error.code === 'UNAUTHORIZED') {
    await delay(500);
    console.warn('auth check delayed', { code: error.code });
  }
  if (error.code === 'FORBIDDEN') {
    return NextResponse.json({ error: 'sso_required' }, { status: 403 });
  }
  return NextResponse.json({ error: error.message }, { status: 503 });
}

export function standardHelperUsage(error: TRPCError) {
  const response = trpcErrorResponse(error);
  if (response) return response;
  return NextResponse.json({ error: error.message }, { status: getHTTPStatusCodeFromError(error) });
}

export function standardStatusVariableUsage(error: TRPCError) {
  return NextResponse.json({ error: error.message }, { status: getHTTPStatusCodeFromError(error) });
}

export function narrowSsoPolicyMapping(error: TRPCError) {
  if (!(error instanceof TRPCError)) throw error;
  const forbidden = error.code === 'FORBIDDEN';
  return NextResponse.json(
    { error: forbidden ? 'sso_required' : error.message },
    { status: forbidden ? 403 : 503 }
  );
}

export function narrowSingleCodeTernary(error: TRPCError) {
  return error.code === 'SERVICE_UNAVAILABLE' ? 503 : 500;
}

export function narrowSingleCodeIf(error: TRPCError) {
  if (error.code === 'FORBIDDEN') {
    return NextResponse.json({ error: 'sso_required' }, { status: 403 });
  }
  return NextResponse.json({ error: error.message }, { status: 503 });
}

export function narrowSingleCodeSwitch(error: TRPCError) {
  switch (error.code) {
    case 'FORBIDDEN':
      return NextResponse.json({ error: 'sso_required' }, { status: 403 });
    default:
      return NextResponse.json({ error: error.message }, { status: 503 });
  }
}

export function narrowSingleCodeLookup(error: TRPCError) {
  const ssoStatus = { FORBIDDEN: 403 } as const;
  return ssoStatus[error.code];
}

export function loggingOnlyCodeChecks(error: TRPCError) {
  if (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN') {
    console.warn('auth refusal', { code: error.code });
  }
  switch (error.code) {
    case 'NOT_FOUND':
      console.warn('missing resource');
      break;
    case 'CONFLICT':
      console.warn('conflict');
      break;
    default:
      break;
  }
  return NextResponse.json({ error: error.message }, { status: getHTTPStatusCodeFromError(error) });
}

export function nonStatusMessageMapping(error: TRPCError) {
  return error.code === 'UNAUTHORIZED'
    ? 'Please sign in'
    : error.code === 'FORBIDDEN'
      ? 'Access denied'
      : 'Unexpected error';
}

export function nonTrpcStatusMapping() {
  return outcome.code === 'UNAUTHORIZED' ? 401 : outcome.code === 'FORBIDDEN' ? 403 : 500;
}

export function nonTrpcAliasStatusMapping() {
  const aliased = outcome;
  return aliased.code === 'UNAUTHORIZED' ? 401 : aliased.code === 'FORBIDDEN' ? 403 : 500;
}

export function nonTrpcMemberAliasStatusMapping() {
  const holder = { outcome };
  const aliased = holder.outcome;
  return aliased.code === 'UNAUTHORIZED' ? 401 : aliased.code === 'FORBIDDEN' ? 403 : 500;
}

export function conditionalConfigWithoutStatusMapping(error: TRPCError) {
  const fallback = true;
  if (error.code === 'BAD_REQUEST') {
    return NextResponse.json(
      { error: error.message },
      fallback ? { headers: { 'x-a': '1' } } : { headers: { 'x-b': '2' } }
    );
  }
  if (error.code === 'CONFLICT') {
    return NextResponse.json({ error: error.message }, { status: 409 });
  }
  return NextResponse.json({ error: error.message }, { status: 500 });
}

export function logicalConfigWithoutStatusMapping(error: TRPCError) {
  const override = { headers: { 'x-a': '1' } };
  if (error.code === 'BAD_REQUEST') {
    return NextResponse.json({ error: error.message }, override || { headers: { 'x-b': '2' } });
  }
  if (error.code === 'CONFLICT') {
    return NextResponse.json({ error: error.message }, { status: 409 });
  }
  return NextResponse.json({ error: error.message }, { status: 500 });
}

export function responseBodyStatusIsNotStatusMapping(error: TRPCError) {
  if (error.code === 'BAD_REQUEST') {
    return NextResponse.json({ status: 400 });
  }
  if (error.code === 'CONFLICT') {
    return NextResponse.json({ status: 409 });
  }
  return NextResponse.json({ error: error.message }, { status: 500 });
}

export function nonTrpcCodeStatusMapping(error: TRPCError) {
  return error.code === 'CUSTOM_REFUSAL' ? 401 : error.code === 'OTHER_REFUSAL' ? 403 : 500;
}

export function nonTrpcLookup() {
  const outcomeStatus = { UNAUTHORIZED: 401, FORBIDDEN: 403 } as const;
  return outcomeStatus[outcome.code];
}

export function typeNarrowedUnknown(error: unknown) {
  if (!(error instanceof Error)) return null;
  return trpcErrorResponse(error);
}

export const unusedTypedError = error;
export const unusedUnknownError = unknownError;
