import { CONTROL_PLANE_DEADLINE_MS, withDeadline } from '@kilocode/event-service';
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { createTRPCClient, httpLink, type TRPCClient } from '@trpc/client';
import { fetch } from 'expo/fetch';
import { z } from 'zod';

import { API_BASE_URL, WEB_BASE_URL } from '@/lib/config';
import { buildClientMetadataHeaders } from '@/lib/client-metadata';
import { getInstallationPushToken, getPlatform } from '@/lib/notifications';
import { getGlanceableDelivery } from '@/lib/glanceable/sink-registry';
import { buildAuthHeaders } from './auth-header';
import { PROFILE_SCOPE } from './uts-config';
import { MobileUtsError } from './uts-error';
import { type MobileUtsSession } from './uts-session';

const profileSchema = z.object({ id: z.string().min(1) });
const pushRows = z.array(
  z.object({
    token: z.string().min(1),
    platform: z.enum(['ios', 'android']),
    appVersion: z.string().nullable(),
    locale: z.string().nullable(),
  })
);
type PushRow = z.infer<typeof pushRows>[number];
type ReconnectDeliveryRecovery = {
  expo?: PushRow;
  activity?: (assertOwner: () => void) => Promise<void>;
};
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
  const recovery: ReconnectDeliveryRecovery = {};
  return {
    userId,
    unregisterIncumbentPush: async (assertCurrent: () => void) => {
      await withDeadline(
        CONTROL_PLANE_DEADLINE_MS,
        async cleanupSignal => {
          const result = await incumbent.user.getMyPushTokens.query(undefined, {
            signal: cleanupSignal,
          });
          const rows = pushRows.parse(result);
          const platform = getPlatform();
          if (rows.some(row => row.platform === platform)) {
            const token = await getInstallationPushToken();
            const registered = rows.find(row => row.token === token && row.platform === platform);
            if (registered && !cleanupSignal.aborted) {
              assertCurrent();
              recovery.expo = registered;
              await incumbent.user.unregisterPushToken.mutate({ token }, { signal: cleanupSignal });
            }
          }
        },
        signal
      );
      assertCurrent();
      const activity = await getGlanceableDelivery().unregisterTokens(undefined, undefined, {
        userId,
        signal,
        assertCurrent,
        restoreUsing: restore => {
          recovery.activity = restore;
        },
        deleteToken: async token => {
          // Once dispatched, drain the request even if the person cancels.
          // No later token can dispatch until the owner and signal pass again.
          await withDeadline(CONTROL_PLANE_DEADLINE_MS, async deleteSignal => {
            await incumbent.user.unregisterActivityToken.mutate(
              { token },
              { signal: deleteSignal }
            );
          });
        },
      });
      if (!activity.ok) {
        throw new MobileUtsError('push_cleanup_unavailable');
      }
    },
    restoreIncumbentPush: async (currentToken: string, assertOwner: () => void) => {
      const row = recovery.expo;
      if (!row) {
        await recovery.activity?.(assertOwner);
        return;
      }
      const client =
        currentToken === incumbentToken ? incumbent : accountClient(API_BASE_URL, currentToken);
      await Promise.allSettled([
        recovery.activity?.(assertOwner),
        withDeadline(CONTROL_PLANE_DEADLINE_MS, async restoreSignal => {
          assertOwner();
          await client.user.registerPushToken.mutate(
            {
              token: row.token,
              platform: row.platform,
              appVersion: row.appVersion ?? undefined,
              locale: row.locale ?? undefined,
            },
            { signal: restoreSignal }
          );
        }),
      ]);
    },
    revokeIncumbent: async () => {
      await withDeadline(CONTROL_PLANE_DEADLINE_MS, async revokeSignal => {
        await incumbent.user.revokeCurrentDeviceSession.mutate(undefined, { signal: revokeSignal });
      });
    },
  };
}
