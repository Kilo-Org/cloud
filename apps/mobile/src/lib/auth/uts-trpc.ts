import { type MobileRouter } from '@kilocode/trpc/mobile';
import { httpBatchLink, httpLink, type Operation, splitLink, type TRPCLink } from '@trpc/client';
import { z } from 'zod';

import { isCurrentAuthEpoch } from './auth-epoch';
import { isSignOutTeardownActive } from './auth-transition-state';
import { buildAuthHeaders } from './auth-header';
import { kiloApiOrigin } from './uts-api';
import {
  MOBILE_UTS_ORGANIZATION_BOUND_PROCEDURES,
  mobileUtsProcedureScopes,
} from './uts-procedures';
import { MobileUtsError } from './uts-error';
import { buildClientMetadataHeaders } from '@/lib/client-metadata';
import { WEB_BASE_URL } from '@/lib/config';
import { ORGANIZATION_STORAGE_KEY } from '@/lib/storage-keys';

const operationEpoch = z.number().int();
const requestUrl = z.string();
const requestBody = z.string().optional();
const url = '/api/trpc';

/**
 * The organization the person selected, from the same secure store the organization provider
 * writes. `null` for Personal, a blank value, or a read the keychain could not answer: the request
 * then mints a personal token and the receiver answers its own refusal.
 */
async function selectedOrganizationId(): Promise<string | null> {
  try {
    // Loaded lazily like `./uts-session` below: an ordinary personal request must not pull the
    // native keychain graph into its module graph.
    const { getItemAsync } = await import('./secure-store');
    const value = await getItemAsync(ORGANIZATION_STORAGE_KEY);
    return value === null || value === '' ? null : value;
  } catch {
    return null;
  }
}

/**
 * The headers for one request's operations, all of one scope. A request made only of
 * organization-bound procedures mints a token bound to the selected organization: the receiver
 * refuses a personal token there and a bound token everywhere else. Any other request, a Personal
 * selection, and an unreadable store stay personal.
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
  // Resolve the native credential store only when a UTS request is sent.
  const { mobileAccessToken } = await import('./uts-session');
  const organizationId = opList.every(op => MOBILE_UTS_ORGANIZATION_BOUND_PROCEDURES.has(op.path))
    ? await selectedOrganizationId()
    : null;
  const token =
    organizationId === null
      ? await mobileAccessToken(scope, kiloApiOrigin(), epoch)
      : await mobileAccessToken(scope, kiloApiOrigin(), epoch, organizationId);
  if (!isCurrentAuthEpoch(epoch) || isSignOutTeardownActive()) {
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
  'organizations.cloudAgentNext.getPendingInteractions',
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
  for (const [scope, paths] of [...mobileUtsProcedureScopes()].toReversed()) {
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
