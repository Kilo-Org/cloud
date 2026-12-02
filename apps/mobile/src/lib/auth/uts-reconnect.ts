import { CONTROL_PLANE_DEADLINE_MS, withDeadline } from '@kilocode/event-service';
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { createTRPCClient, httpLink, type TRPCClient } from '@trpc/client';
import { fetch } from 'expo/fetch';
import { z } from 'zod';

import { API_BASE_URL, WEB_BASE_URL } from '@/lib/config';
import { buildClientMetadataHeaders } from '@/lib/client-metadata';
import { getDevicePushTokenOutcome } from '@/lib/notifications';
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

export async function verifyReconnectAccount(
  incumbentToken: string,
  candidate: MobileUtsSession,
  signal: AbortSignal
) {
  const profileToken = candidate.tokens.get(PROFILE_SCOPE);
  if (!profileToken) {
    throw new MobileUtsError('invalid_response');
  }
  const incumbent = accountClient(API_BASE_URL, incumbentToken);
  const managed = accountClient(WEB_BASE_URL, profileToken.value);
  const [userId, candidateUserId] = await Promise.all([
    verifiedUserId(incumbent, signal),
    verifiedUserId(managed, signal),
  ]);
  if (candidateUserId !== candidate.subject.userId) {
    throw new MobileUtsError('invalid_response');
  }
  if (userId !== candidateUserId) {
    throw new MobileUtsError('account_mismatch');
  }
  return {
    userId,
    unregisterIncumbentPush: async () => {
      await withDeadline(
        CONTROL_PLANE_DEADLINE_MS,
        async cleanupSignal => {
          const outcome = await getDevicePushTokenOutcome();
          if (outcome.kind === 'lookup-failed') {
            throw new MobileUtsError('push_cleanup_unavailable');
          }
          if (outcome.kind === 'token') {
            await incumbent.user.unregisterPushToken.mutate(
              { token: outcome.token },
              { signal: cleanupSignal }
            );
          }
        },
        signal
      );
    },
    revokeIncumbent: async () => {
      await withDeadline(CONTROL_PLANE_DEADLINE_MS, async revokeSignal => {
        await incumbent.user.revokeCurrentDeviceSession.mutate(undefined, { signal: revokeSignal });
      });
    },
  };
}
