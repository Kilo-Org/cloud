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
const registrationVersion = z.object({ id: z.uuid(), updatedAt: z.string().min(1).max(64) });
const expoRows = z.array(
  registrationVersion.extend({
    token: z.string().min(1),
    platform: z.enum(['ios', 'android']),
    appVersion: z.string().nullable(),
    locale: z.string().nullable(),
  })
);
const deliveryVersionsSchema = z.object({
  reconnectDelivery: z.object({
    expo: expoRows,
    activity: z.array(registrationVersion.extend({ token: z.string().min(1) })),
  }),
});
type PushRow = z.infer<typeof expoRows>[number];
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
  async function readDeliveryVersions(activityTokens: readonly string[], readSignal: AbortSignal) {
    const response = await incumbent.user.getNotificationPreferences.query(
      { reconnectDelivery: { activityTokens: [...activityTokens] } },
      { signal: readSignal }
    );
    const parsed = deliveryVersionsSchema.safeParse(response);
    if (!parsed.success) {
      throw new MobileUtsError('push_cleanup_unavailable');
    }
    return parsed.data.reconnectDelivery;
  }
  return {
    userId,
    unregisterIncumbentPush: async (assertCurrent: () => void) => {
      await withDeadline(
        CONTROL_PLANE_DEADLINE_MS,
        async cleanupSignal => {
          const { expo: rows } = await readDeliveryVersions([], cleanupSignal);
          const platform = getPlatform();
          if (rows.some(row => row.platform === platform)) {
            const token = await getInstallationPushToken();
            const registered = rows.find(row => row.token === token && row.platform === platform);
            if (registered && !cleanupSignal.aborted) {
              assertCurrent();
              recovery.expo = registered;
              const { id, updatedAt } = registered;
              const removed = await incumbent.user.unregisterPushToken.mutate(
                { registration: { id, updatedAt } },
                { signal: cleanupSignal }
              );
              if (!removed.success) {
                throw new MobileUtsError('push_cleanup_unavailable');
              }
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
        deleteTokens: async (tokens, dispatched) => {
          const { activity: versions } = await withDeadline(
            CONTROL_PLANE_DEADLINE_MS,
            async readSignal => {
              const snapshot = await readDeliveryVersions(tokens, readSignal);
              return snapshot;
            },
            signal
          );
          if (versions.length === 0) {
            return;
          }
          assertCurrent();
          const registrations = versions.map(({ token, id, updatedAt }) => {
            dispatched.add(token);
            return { id, updatedAt };
          });
          // Do not abort an already dispatched write when the user cancels.
          const removed = await withDeadline(CONTROL_PLANE_DEADLINE_MS, async deleteSignal => {
            const result = await incumbent.user.unregisterActivityToken.mutate(
              { registrations },
              { signal: deleteSignal }
            );
            return result;
          });
          if (!removed.success) {
            throw new MobileUtsError('push_cleanup_unavailable');
          }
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
