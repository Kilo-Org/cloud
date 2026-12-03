import { CONTROL_PLANE_DEADLINE_MS, withDeadline } from '@kilocode/event-service';
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { httpBatchLink, httpLink, splitLink, type TRPCLink } from '@trpc/client';
import { z } from 'zod';

import { isCurrentAuthEpoch } from './auth-epoch';
import { isSignOutTeardownActive } from './auth-transition-state';
import { buildAuthHeaders } from './auth-header';
import {
  AGENT_HISTORY_SCOPE,
  DELIVERY_SCOPE,
  ORGANIZATIONS_SCOPE,
  PROFILE_SCOPE,
  SESSION_HISTORY_HYDRATE_SCOPE,
} from './uts-config';
import { MobileUtsError } from './uts-error';
import { buildClientMetadataHeaders } from '@/lib/client-metadata';
import { WEB_BASE_URL } from '@/lib/config';

const operationEpoch = z.number().int();
const requestUrl = z.string();
const requestBody = z.string().optional();
const url = '/api/trpc';

const deliveryPaths = {
  'user.lookupDeliveryRegistrations': true,
  'user.registerActivityToken': true,
  'user.unregisterActivityToken': true,
  'user.getMyPushTokens': true,
  'user.registerPushToken': true,
  'user.unregisterPushToken': true,
} satisfies Readonly<Record<string, true>>;

const agentHistoryPaths = {
  'activeSessions.list': true,
  'activeSessions.listInstances': true,
  'cliSessionsV2.list': true,
  'cliSessionsV2.search': true,
  'cliSessionsV2.get': true,
  'cliSessionsV2.getWithRuntimeState': true,
  'cliSessionsV2.getSessionMessagesPage': true,
  'cloudAgentNext.getSession': true,
} satisfies Readonly<Record<string, true>>;

const historyInput = z.looseObject({ organizationId: z.string().nullable().optional() });

const personalHistoryLink: TRPCLink<MobileRouter> =
  () =>
  ({ op, next }) => {
    const input = historyInput.optional().parse(op.input);
    if (input?.organizationId != null) {
      throw new MobileUtsError('route_not_available');
    }
    if (
      op.path === 'activeSessions.list' ||
      op.path === 'cliSessionsV2.list' ||
      op.path === 'cliSessionsV2.search'
    ) {
      return next({ ...op, input: { ...input, organizationId: null } });
    }
    return next(op);
  };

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
  return splitLink({
    condition: op => op.path === 'user.getMe' || op.path === 'user.getBalance',
    true: scopedBatch(PROFILE_SCOPE),
    false: splitLink({
      condition: op => op.path === 'organizations.list',
      true: scopedBatch(ORGANIZATIONS_SCOPE),
      false: splitLink({
        condition: op => Object.hasOwn(deliveryPaths, op.path),
        true: scopedBatch(DELIVERY_SCOPE),
        false: splitLink({
          condition: op =>
            op.type === 'query' && op.path === 'cloudAgentNext.getSessionMessagesPage',
          true: [personalHistoryLink, scopedBatch(SESSION_HISTORY_HYDRATE_SCOPE)],
          false: splitLink({
            condition: op => op.type === 'query' && Object.hasOwn(agentHistoryPaths, op.path),
            true: [personalHistoryLink, scopedBatch(AGENT_HISTORY_SCOPE)],
            false: httpLink({
              url,
              headers: () => {
                throw new MobileUtsError('route_not_available');
              },
            }),
          }),
        }),
      }),
    }),
  });
}
