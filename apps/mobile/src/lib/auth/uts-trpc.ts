import { CONTROL_PLANE_DEADLINE_MS, withDeadline } from '@kilocode/event-service';
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { httpBatchLink, httpLink, splitLink, type TRPCLink } from '@trpc/client';
import { z } from 'zod';

import { isCurrentAuthEpoch } from './auth-epoch';
import { isSignOutTeardownActive } from './auth-transition-state';
import { buildAuthHeaders } from './auth-header';
import { mobileUtsProcedureScope } from './uts-procedures';
import { MOBILE_SESSION_SCOPE } from './uts-config';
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

export function createMobileUtsTrpcLink(): TRPCLink<MobileRouter> {
  // One link for every admitted procedure: the one mobile session scope covers the whole
  // allow-list, so a batch never mixes scopes. A path outside it keeps `route_not_available`.
  // The refusal link is built here, not at module load, so importing this module opens no
  // transport for a build whose sign-in is unavailable.
  return splitLink({
    condition: op => mobileUtsProcedureScope(op.path) !== null,
    true: scopedBatch(MOBILE_SESSION_SCOPE),
    false: httpLink({
      url,
      headers: () => {
        throw new MobileUtsError('route_not_available');
      },
    }),
  });
}
