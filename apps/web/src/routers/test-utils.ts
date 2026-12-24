import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import type { RequestSessionMintSession } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { rootRouter } from '@/routers/root-router';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';

const createCaller = createCallerFactory(rootRouter);

/** Test-only caller bound to a real user row and an optional device session. */
export async function createCallerForUser(
  userId: string,
  opts?: {
    deviceSessionId?: string;
    controlPlaneStartedAt?: number;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  }
) {
  const user = await findUserById(userId);
  if (!user) {
    throw new Error(`Test user not found: ${userId}`);
  }
  const context = {
    user,
    deviceSessionId: opts?.deviceSessionId,
    // Presence of this clock is what marks a caller as mobile in production;
    // tests set it to exercise the control-plane read budget.
    controlPlaneStartedAt: opts?.controlPlaneStartedAt,
    headersList: new Headers({
      ...opts?.headers,
      Authorization: `Bearer ${await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays })}`,
    }),
  };
  return opts?.signal === undefined
    ? createCaller(context)
    : createCaller(context, { signal: opts.signal });
}

/** Test-only caller that represents a browser session, not a bearer token. */
export async function createSessionCallerForUser(
  userId: string,
  opts?: {
    webSessionId?: string;
    webSessionPepper?: string | null;
    browserSessionFamily?: 'uts';
    interactiveUtsBrowser?: true;
    utsBrowserSession?: RequestSessionMintSession;
    ssoSourceOrganizationId?: string;
    browserSessionSsoOrganization?: string;
    headers?: Record<string, string>;
  }
) {
  const user = await findUserById(userId);
  if (!user) {
    throw new Error(`Test user not found: ${userId}`);
  }
  return createCaller({
    user,
    // A UTS browser session authenticates as `uts_session`, not `session`.
    credential: opts?.browserSessionFamily === 'uts' ? 'uts_session' : 'session',
    authViaToken: false,
    webSessionId: opts?.webSessionId ?? 'test-web-session',
    webSessionPepper: opts?.webSessionPepper ?? user.web_session_pepper,
    ...(opts?.browserSessionFamily === 'uts' && {
      browserSessionFamily: 'uts' as const,
      scopedUtsBrowserSession: true as const,
    }),
    ...((opts?.ssoSourceOrganizationId !== undefined ||
      opts?.browserSessionSsoOrganization !== undefined) && {
      browserSso: {
        ...(opts?.ssoSourceOrganizationId !== undefined && {
          ssoOrganizationId: opts.ssoSourceOrganizationId,
        }),
        ...(opts?.browserSessionSsoOrganization !== undefined && {
          workosOrganizationId: opts.browserSessionSsoOrganization,
        }),
      },
    }),
    ...(opts?.utsBrowserSession !== undefined && { utsBrowserSession: opts.utsBrowserSession }),
    ...(opts?.interactiveUtsBrowser === true && { interactiveUtsBrowser: true as const }),
    headersList: new Headers(opts?.headers),
  });
}

/** Test-only caller for the mobile app's UTS access-token bearer. */
export async function createUtsBearerCallerForUser(
  userId: string,
  opts?: {
    headers?: Record<string, string>;
    userBearerClientId?: string;
    utsInteractiveSso?: { amr: readonly string[] | undefined; ssoOrganizationId?: string };
    signedOrganizationId?: string;
    utsSignedOrganizationId?: string;
    utsPersonalScopeOnly?: true;
  }
) {
  const user = await findUserById(userId);
  if (!user) {
    throw new Error(`Test user not found: ${userId}`);
  }
  return createCaller({
    user,
    credential: 'human_bearer',
    authViaToken: true,
    userBearerFamily: 'uts' as const,
    ...(opts?.userBearerClientId !== undefined && {
      userBearerClientId: opts.userBearerClientId,
    }),
    ...(opts?.utsInteractiveSso !== undefined && { utsInteractiveSso: opts.utsInteractiveSso }),
    ...(opts?.signedOrganizationId !== undefined && {
      signedOrganizationId: opts.signedOrganizationId,
    }),
    ...(opts?.utsSignedOrganizationId !== undefined && {
      utsSignedOrganizationId: opts.utsSignedOrganizationId,
    }),
    ...(opts?.utsPersonalScopeOnly !== undefined && {
      utsPersonalScopeOnly: opts.utsPersonalScopeOnly,
    }),
    headersList: new Headers(
      opts?.headers ?? {
        Authorization: `Bearer ${await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays })}`,
      }
    ),
  });
}

/** Test-only caller with an explicit bearer credential and provenance. */
export async function createBearerCallerForUser(userId: string) {
  const user = await findUserById(userId);
  if (!user) {
    throw new Error(`Test user not found: ${userId}`);
  }
  return createCaller({
    user,
    credential: 'human_bearer',
    authViaToken: true,
    headersList: new Headers({
      Authorization: `Bearer ${await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays })}`,
    }),
  });
}

/** Test-only caller for a native app session bound to a device session. */
export async function createNativeCallerForUser(userId: string, deviceSessionId: string) {
  const user = await findUserById(userId);
  if (!user) {
    throw new Error(`Test user not found: ${userId}`);
  }
  return createCaller({
    user,
    deviceSessionId,
    credential: 'human_bearer',
    authViaToken: true,
    headersList: new Headers({
      Authorization: `Bearer ${await generateApiToken(user, { deviceSessionId }, { expiresIn: TOKEN_EXPIRY.thirtyDays })}`,
    }),
  });
}
