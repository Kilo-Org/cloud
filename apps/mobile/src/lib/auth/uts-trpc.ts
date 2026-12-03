import { CONTROL_PLANE_DEADLINE_MS, withDeadline } from '@kilocode/event-service';
import { KILO_API_UTS_PROCEDURE_SCOPES } from '@kilocode/uts-contracts';
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { httpBatchLink, httpLink, splitLink, type TRPCLink } from '@trpc/client';
import { z } from 'zod';

import { isCurrentAuthEpoch } from './auth-epoch';
import { isSignOutTeardownActive } from './auth-transition-state';
import { buildAuthHeaders } from './auth-header';
import { MOBILE_SCOPES } from './uts-config';
import { MobileUtsError } from './uts-error';
import { buildClientMetadataHeaders } from '@/lib/client-metadata';
import { WEB_BASE_URL } from '@/lib/config';

const operationEpoch = z.number().int();
const requestUrl = z.string();
const requestBody = z.string().optional();
const url = '/api/trpc';

function scopedBatch(scope: string): TRPCLink<MobileRouter> {
  return httpBatchLink({
    url: WEB_BASE_URL + url,
    methodOverride: 'POST',
    headers: async ({ opList }) => {
      const epoch = operationEpoch.parse(opList[0].context.mobileAuthEpoch);
      if (opList.some(op => op.context.mobileAuthEpoch !== epoch)) {
        throw new MobileUtsError('superseded');
      }
      // Resolve the native credential store only when a UTS request is sent.
      const { mobileAccessToken } = await import('./uts-session');
      const token = await mobileAccessToken(scope, WEB_BASE_URL, epoch);
      if (!isCurrentAuthEpoch(epoch) || isSignOutTeardownActive()) {
        throw new MobileUtsError('superseded');
      }
      return { ...buildAuthHeaders(token), ...buildClientMetadataHeaders() };
    },
    fetch: async (input, init) => {
      const { fetch } = await import('expo/fetch');
      // Same control-plane budget as the legacy transport (`deadlineFetch`):
      // a stalled connection must end as a deadline error so the surfaces that
      // gate on this read show their recovery action instead of loading
      // forever. The caller's signal still aborts the request on its own.
      const response = await withDeadline(
        CONTROL_PLANE_DEADLINE_MS,
        async signal => {
          const res = await fetch(requestUrl.parse(input), {
            method: init?.method,
            headers: init?.headers,
            body: requestBody.parse(init?.body),
            signal,
            credentials: 'omit',
            redirect: 'error',
          });
          return res;
        },
        init?.signal ?? undefined
      );
      return response;
    },
  });
}

const unavailableUtsLink: TRPCLink<MobileRouter> = httpLink({
  url,
  headers: () => {
    throw new MobileUtsError('route_not_available');
  },
});

/**
 * The procedures this sign-in's grant can mint a token for, grouped by the one scope each needs.
 * The table is shared with the Web receiver, so a path is routed here exactly when the Web accepts
 * it under a scope the grant holds; a path absent from the table falls through to the refusal.
 */
function proceduresByGrantScope(): ReadonlyMap<string, ReadonlySet<string>> {
  const grantScopes = new Set<string>(MOBILE_SCOPES);
  const groups = new Map<string, Set<string>>();
  for (const [path, scope] of Object.entries(KILO_API_UTS_PROCEDURE_SCOPES)) {
    if (grantScopes.has(scope)) {
      const paths = groups.get(scope) ?? new Set<string>();
      paths.add(path);
      groups.set(scope, paths);
    }
  }
  return groups;
}

export function createMobileUtsTrpcLink(): TRPCLink<MobileRouter> {
  let rest: TRPCLink<MobileRouter> = unavailableUtsLink;
  // Innermost first, so the first table group ends up the outermost split link.
  for (const [scope, paths] of [...proceduresByGrantScope()].toReversed()) {
    rest = splitLink({
      condition: op => paths.has(op.path),
      true: scopedBatch(scope),
      false: rest,
    });
  }
  return rest;
}
