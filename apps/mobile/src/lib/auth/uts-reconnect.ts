import { CONTROL_PLANE_DEADLINE_MS, withDeadline } from '@kilocode/event-service';
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { createTRPCClient, httpLink, type TRPCClient } from '@trpc/client';
import { fetch } from 'expo/fetch';
import { z } from 'zod';

import { WEB_BASE_URL } from '@/lib/config';
import { buildClientMetadataHeaders } from '@/lib/client-metadata';
import { buildAuthHeaders } from './auth-header';
import { PROFILE_SCOPE } from './uts-config';
import { MobileUtsError } from './uts-error';
import { type MobileUtsSession } from './uts-session';

const profileSchema = z.object({ id: z.string().min(1) });
const requestUrlSchema = z.string();
const requestBodySchema = z.string().optional();

function accountClient(origin: string, token: string) {
  // No shared auth owner, query cache, cookies, redirect or unauthorized handler.
  // Each request checks exactly the credential it was given.
  return createTRPCClient<MobileRouter>({
    links: [
      httpLink({
        url: `${origin}/api/trpc`,
        methodOverride: 'POST',
        headers: () => ({ ...buildAuthHeaders(token), ...buildClientMetadataHeaders() }),
        fetch: async (input, init) => {
          const response = await fetch(requestUrlSchema.parse(input), {
            method: init?.method,
            headers: init?.headers,
            body: requestBodySchema.parse(init?.body),
            credentials: 'omit',
            redirect: 'error',
            signal: init?.signal ?? undefined,
          });
          return response;
        },
      }),
    ],
  });
}

export type DeliveryRetirementClient = Pick<
  TRPCClient<MobileRouter>['user'],
  | 'getMyPushTokens'
  | 'lookupDeliveryRegistrations'
  | 'unregisterActivityToken'
  | 'unregisterPushToken'
>;

export function createDeliveryRetirementClient(token: string): DeliveryRetirementClient {
  const {
    getMyPushTokens,
    lookupDeliveryRegistrations,
    unregisterActivityToken,
    unregisterPushToken,
  } = accountClient(WEB_BASE_URL, token).user;
  return {
    getMyPushTokens,
    lookupDeliveryRegistrations,
    unregisterActivityToken,
    unregisterPushToken,
  };
}

async function verifiedUserId(
  client: TRPCClient<MobileRouter>,
  signal: AbortSignal
): Promise<string> {
  const profile = await withDeadline(
    CONTROL_PLANE_DEADLINE_MS,
    async requestSignal => {
      const result = await client.user.getMe.query(undefined, { signal: requestSignal });
      return result;
    },
    signal
  );
  return profileSchema.parse(profile).id;
}

/**
 * Confirms a reconnect candidate with its own hosted profile credential. The
 * stored legacy credential is a local hint only: it is decoded by the caller and
 * never sent. A candidate for another account is refused so the person keeps the
 * session they were reconnecting, and no credential is deleted.
 */
export async function verifyReconnectAccount(
  candidate: MobileUtsSession,
  incumbentUserId: string | null,
  signal: AbortSignal
): Promise<string> {
  if (!incumbentUserId) {
    throw new MobileUtsError('account_mismatch');
  }
  const profileToken = candidate.tokens.get(PROFILE_SCOPE);
  if (!profileToken) {
    throw new MobileUtsError('invalid_response');
  }
  const managed = accountClient(WEB_BASE_URL, profileToken.value);
  const candidateUserId = await verifiedUserId(managed, signal);
  if (candidateUserId !== candidate.subject.userId) {
    throw new MobileUtsError('invalid_response');
  }
  if (candidateUserId !== incumbentUserId) {
    throw new MobileUtsError('account_mismatch');
  }
  return candidateUserId;
}
