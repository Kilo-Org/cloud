import 'server-only';
import type { NextResponse } from 'next/server';
import type { CloudAgentAuthority } from '@kilocode/worker-utils/cloud-agent-authority';
import type { FailureResult } from '@kilocode/web-shared/lib/maybe-result';
import { getUserFromAuth, type GetAuthResponse } from '@kilocode/web-shared/lib/user/server';
import { toClientUser, type ClientUser } from './client-user';

export const API_USER_REQUEST_PATHNAME = '/api/user';

export type ApiUser = ClientUser | { id: string; cloudAgentAuthority: CloudAgentAuthority };

type AuthenticatedApiUserAuth = Extract<GetAuthResponse, { authFailedResponse: null }>;

/**
 * Canonical projection of the `/api/user` snapshot. Delegated Cloud Agent
 * authority credentials receive only their id and authority; ordinary users
 * receive the sanitized client user.
 */
export function projectApiUser(auth: AuthenticatedApiUserAuth): ApiUser {
  return auth.cloudAgentAuthority
    ? { id: auth.user.id, cloudAgentAuthority: auth.cloudAgentAuthority }
    : toClientUser(auth.user);
}

export async function resolveApiUserAuth(): Promise<GetAuthResponse> {
  return getUserFromAuth({
    adminOnly: false,
    requestPathname: API_USER_REQUEST_PATHNAME,
  });
}

export type ApiUserResolution =
  | {
      auth: GetAuthResponse;
      authFailedResponse: NextResponse<FailureResult<string>>;
      user: null;
    }
  | {
      auth: GetAuthResponse;
      authFailedResponse: null;
      user: ApiUser;
    };

/**
 * Resolves authentication once and projects it exactly as `GET /api/user`
 * responds, so server-rendered seeds and client refetches share one source.
 */
export async function resolveApiUser(): Promise<ApiUserResolution> {
  const auth = await resolveApiUserAuth();
  if (auth.authFailedResponse) {
    return { auth, authFailedResponse: auth.authFailedResponse, user: null };
  }
  return { auth, authFailedResponse: null, user: projectApiUser(auth) };
}
