import { CONTROL_PLANE_DEADLINE_MS, withDeadline } from '@kilocode/event-service';
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { createTRPCClient, httpLink } from '@trpc/client';
import { fetch } from 'expo/fetch';
import { z } from 'zod';

import { API_BASE_URL, WEB_BASE_URL } from '@/lib/config';
import { buildAuthHeaders } from './auth-header';
import { PROFILE_SCOPE } from './uts-config';
import { MobileUtsError } from './uts-error';
import { type MobileUtsSession } from './uts-session';

const userIdSchema = z.string().min(1);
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
        headers: () => buildAuthHeaders(token),
        fetch: async (input, init) => {
          const response = await withDeadline(
            CONTROL_PLANE_DEADLINE_MS,
            async signal => {
              const result = await fetch(requestUrlSchema.parse(input), {
                method: init?.method,
                headers: init?.headers,
                body: requestBodySchema.parse(init?.body),
                credentials: 'omit',
                redirect: 'error',
                signal,
              });
              return result;
            },
            init?.signal ?? undefined
          );
          return response;
        },
      }),
    ],
  });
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
  const [existing, next] = await Promise.all([
    incumbent.user.getMe.query(undefined, { signal }),
    managed.user.getMe.query(undefined, { signal }),
  ]);
  const userId = userIdSchema.parse(existing.id);
  if (next.id !== candidate.subject.userId) {
    throw new MobileUtsError('invalid_response');
  }
  if (userId !== next.id) {
    throw new MobileUtsError('account_mismatch');
  }
  return {
    userId,
    revokeIncumbent: () => incumbent.user.revokeCurrentDeviceSession.mutate(),
  };
}
