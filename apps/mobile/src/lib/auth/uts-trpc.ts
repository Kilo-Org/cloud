import { type MobileRouter } from '@kilocode/trpc/mobile';
import { httpBatchLink, httpLink, type Operation, splitLink, type TRPCLink } from '@trpc/client';
import { ORG_PENDING_INTERACTIONS_PROCEDURE } from '@kilocode/uts-contracts';
import { z } from 'zod';

import { isCurrentAuthEpoch } from './auth-epoch';
import { isSignOutActive } from './sign-out-state';
import { buildAuthHeaders } from './auth-header';
import { kiloApiOrigin } from './uts-api';
import { mobileUtsProcedureScopes } from './uts-procedures';
import { MobileUtsError } from './uts-error';
import { buildClientMetadataHeaders } from '@/lib/client-metadata';
import { WEB_BASE_URL } from '@/lib/config';
const operationEpoch = z.number().int();
/**
 * Delivery cleanup procedures the leaving grant may still mint a token for while auth teardown
 * runs. Registration and every other procedure stay fenced once sign-out starts.
 */
const SIGN_OUT_TEARDOWN_PROCEDURES: ReadonlySet<string> = new Set([
  'user.lookupDeliveryRegistrations',
  'user.unregisterActivityToken',
]);
const requestUrl = z.string();
const requestBody = z.string().optional();
const url = '/api/trpc';

/**
 * The headers for one request's operations, all of one scope. The personal grant
 * serves organization procedures too: the receiver admits it there and decides by
 * membership, so no organization-bound token is minted from it.
 */
async function requestHeaders(
  scope: string,
  opList: readonly Operation[]
): Promise<Record<string, string>> {
  const first = opList[0];
  if (first === undefined) {
    throw new MobileUtsError('route_not_available');
  }
  const epoch = operationEpoch.parse(first.context.mobileAuthEpoch);
  if (opList.some(op => op.context.mobileAuthEpoch !== epoch)) {
    throw new MobileUtsError('superseded');
  }
  const allowSignOutTeardown = opList.every(op => SIGN_OUT_TEARDOWN_PROCEDURES.has(op.path));
  // Resolve the native credential store only when a UTS request is sent.
  const { mobileAccessToken } = await import('./uts-session');
  const token = await (allowSignOutTeardown
    ? mobileAccessToken(scope, kiloApiOrigin(), epoch, { allowSignOutTeardown: true })
    : mobileAccessToken(scope, kiloApiOrigin(), epoch));
  if (!isCurrentAuthEpoch(epoch) || (isSignOutActive() && !allowSignOutTeardown)) {
    throw new MobileUtsError('superseded');
  }
  return { ...buildAuthHeaders(token), ...buildClientMetadataHeaders() };
}

/**
 * One scope's transport. The batch link coalesces every call the split below routes here; the
 * single link carries the calls `createMobileUtsTrpcLink` splits out (see `UNBATCHED_PROCEDURES`
 * in `@/lib/trpc`).
 */
/** The organization pending read is admitted as a plain GET, never a POST. */
const MOBILE_UTS_GET_PROCEDURES: ReadonlySet<string> = new Set([
  ORG_PENDING_INTERACTIONS_PROCEDURE,
]);

function scopedLink(
  scope: string,
  fetchImpl: typeof fetch,
  mode: 'batch' | 'single' | 'get'
): TRPCLink<MobileRouter> {
  if (mode === 'get') {
    return httpLink({
      url: WEB_BASE_URL + url,
      headers: ({ op }) => requestHeaders(scope, [op]),
      fetch: (input, init) =>
        fetchImpl(requestUrl.parse(input), {
          method: init?.method,
          headers: init?.headers,
          body: requestBody.parse(init?.body),
          signal: init?.signal ?? undefined,
          credentials: 'omit',
          redirect: 'error',
        }),
    });
  }
  if (mode === 'batch') {
    return httpBatchLink({
      url: WEB_BASE_URL + url,
      methodOverride: 'POST',
      headers: ({ opList }) => requestHeaders(scope, opList),
      // The shared link fetch owns the control-plane deadline, the per-request latency sample and
      // the dev forced-state answer, so a UTS call keeps the same budget as every other call.
      fetch: (input, init) =>
        fetchImpl(requestUrl.parse(input), {
          method: init?.method,
          headers: init?.headers,
          body: requestBody.parse(init?.body),
          signal: init?.signal ?? undefined,
          credentials: 'omit',
          redirect: 'error',
        }),
    });
  }
  return httpLink({
    url: WEB_BASE_URL + url,
    methodOverride: 'POST',
    headers: ({ op }) => requestHeaders(scope, [op]),
    fetch: (input, init) =>
      fetchImpl(requestUrl.parse(input), {
        method: init?.method,
        headers: init?.headers,
        body: requestBody.parse(init?.body),
        signal: init?.signal ?? undefined,
        credentials: 'omit',
        redirect: 'error',
      }),
  });
}

export function createMobileUtsTrpcLink(
  fetchImpl: typeof fetch,
  unbatched: ReadonlySet<string>
): TRPCLink<MobileRouter> {
  let rest: TRPCLink<MobileRouter> = httpLink({
    url,
    headers: () => {
      throw new MobileUtsError('route_not_available');
    },
  });
  // Innermost first, so the first table group ends up the outermost split link.
  // eslint-disable-next-line unicorn/no-array-reverse -- Hermes lacks toReversed()
  for (const [scope, paths] of [...mobileUtsProcedureScopes()].reverse()) {
    rest = splitLink({
      condition: op => paths.has(op.path),
      true: splitLink({
        condition: op => MOBILE_UTS_GET_PROCEDURES.has(op.path),
        true: scopedLink(scope, fetchImpl, 'get'),
        false: splitLink({
          // A procedure that leaves the batch gets the same scope's credential on its own request.
          condition: op => op.context.skipBatch === true || unbatched.has(op.path),
          true: scopedLink(scope, fetchImpl, 'single'),
          false: scopedLink(scope, fetchImpl, 'batch'),
        }),
      }),
      false: rest,
    });
  }
  return rest;
}
