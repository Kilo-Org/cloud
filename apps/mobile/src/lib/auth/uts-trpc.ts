import { canonicalOrganizationIdSchema } from '@kilocode/app-shared/organizations';
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { httpBatchLink, httpLink, type Operation, splitLink, type TRPCLink } from '@trpc/client';
import { KILO_API_UTS_SCOPES, ORG_PENDING_INTERACTIONS_PROCEDURE } from '@kilocode/uts-contracts';
import { z } from 'zod';

import { isCurrentAuthEpoch } from './auth-epoch';
import { isSignOutActive } from './sign-out-state';
import { buildAuthHeaders } from './auth-header';
import { kiloApiOrigin } from './uts-api';
import { MOBILE_UTS_ORG_BOUND_PROCEDURES, mobileUtsProcedureScopes } from './uts-procedures';
import { MobileUtsError } from './uts-error';
import { buildClientMetadataHeaders } from '@/lib/client-metadata';
import { WEB_BASE_URL } from '@/lib/config';
const operationEpoch = z.number().int();
const orgBoundInputSchema = z.object({ organizationId: canonicalOrganizationIdSchema });
const customRouterInputSchema = z
  .object({
    organizationId: canonicalOrganizationIdSchema.optional(),
    scope: z.enum(['user', 'org']).optional(),
  })
  .refine(
    input =>
      input.scope === undefined || (input.scope === 'org') === (input.organizationId !== undefined)
  );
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
 * The headers for one request's operations, all of one scope. Ordinary procedures use
 * personal access tokens; procedures in `MOBILE_UTS_ORG_BOUND_PROCEDURES` ride unbatched
 * single requests and mint an organization-bound token for their validated `organizationId`.
 * Only custom routers can omit it for personal ownership.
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
  const isOrgBound = opList.some(op => MOBILE_UTS_ORG_BOUND_PROCEDURES.has(op.path));
  let organizationId: string | undefined = undefined;
  if (isOrgBound) {
    if (opList.length !== 1) {
      throw new MobileUtsError('invalid_request');
    }
    const schema =
      scope === KILO_API_UTS_SCOPES.autoRoutingRead ||
      scope === KILO_API_UTS_SCOPES.autoRoutingWrite
        ? customRouterInputSchema
        : orgBoundInputSchema;
    const parsedInput = schema.safeParse(first.input);
    if (!parsedInput.success) {
      throw new MobileUtsError('invalid_request');
    }
    organizationId = parsedInput.data.organizationId;
  }
  const allowSignOutTeardown = opList.every(op => SIGN_OUT_TEARDOWN_PROCEDURES.has(op.path));
  if (allowSignOutTeardown && organizationId !== undefined) {
    throw new MobileUtsError('invalid_request');
  }
  // Resolve the native credential store only when a UTS request is sent.
  const { mobileAccessToken } = await import('./uts-session');
  let tokenOptions:
    | { readonly allowSignOutTeardown: true }
    | { readonly organizationId: string }
    | undefined = undefined;
  if (allowSignOutTeardown) {
    tokenOptions = { allowSignOutTeardown: true };
  } else if (organizationId !== undefined) {
    tokenOptions = { organizationId };
  }
  const token = await (tokenOptions === undefined
    ? mobileAccessToken(scope, kiloApiOrigin(), epoch)
    : mobileAccessToken(scope, kiloApiOrigin(), epoch, tokenOptions));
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
          // Organization-bound procedures never share a batch so each carries its own org token.
          condition: op =>
            MOBILE_UTS_ORG_BOUND_PROCEDURES.has(op.path) ||
            op.context.skipBatch === true ||
            unbatched.has(op.path),
          true: scopedLink(scope, fetchImpl, 'single'),
          false: scopedLink(scope, fetchImpl, 'batch'),
        }),
      }),
      false: rest,
    });
  }
  return rest;
}
