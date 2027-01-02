import { createCallerFactory, type TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import type { RequestSessionMintSession } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import type { AnyTRPCRouter, TRPCRouterRecord } from '@trpc/server';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';

// Deliberately free of rootRouter: importing rootRouter pulls every tRPC router
// and its service SDKs into a Jest worker. Each test binds only the router it
// exercises, so cold workers pay for that router's imports alone.

/** The procedure record a router's `_def.record` carries. */
type RouterRecordOf<TRouter extends AnyTRPCRouter> = TRouter extends {
  _def: { record: infer TRecord extends TRPCRouterRecord };
}
  ? TRecord
  : never;

type CallerFactoryFor<TRouter extends AnyTRPCRouter> = ReturnType<
  typeof createCallerFactory<RouterRecordOf<TRouter>>
>;

/** The caller proxy a router's procedures are invoked through in tests. */
export type RouterCaller<TRouter extends AnyTRPCRouter> = ReturnType<CallerFactoryFor<TRouter>>;

export type CallerForRouterOptions = {
  deviceSessionId?: string;
  controlPlaneStartedAt?: number;
  headers?: Record<string, string>;
  signal?: AbortSignal;
};

export type SessionCallerForRouterOptions = {
  webSessionId?: string;
  webSessionPepper?: string | null;
  browserSessionFamily?: 'uts';
  interactiveUtsBrowser?: true;
  utsBrowserSession?: RequestSessionMintSession;
  browserSso?: TRPCContext['browserSso'];
  headers?: Record<string, string>;
};

export type UtsBearerCallerForRouterOptions = {
  headers?: Record<string, string>;
  userBearerClientId?: string;
  utsInteractiveSso?: { amr: readonly string[] | undefined; ssoOrganizationId?: string };
  signedOrganizationId?: string;
  utsSignedOrganizationId?: string;
  utsPersonalScopeOnly?: true;
};

const callerFactories = new WeakMap<AnyTRPCRouter, unknown>();

function createCallerFactoryForRouter<TRouter extends AnyTRPCRouter>(
  router: TRouter
): CallerFactoryFor<TRouter> {
  const cached = callerFactories.get(router);
  if (cached !== undefined) {
    return cached as CallerFactoryFor<TRouter>;
  }
  const factory = createCallerFactory(
    router as Parameters<typeof createCallerFactory<RouterRecordOf<TRouter>>>[0]
  ) as CallerFactoryFor<TRouter>;
  callerFactories.set(router, factory);
  return factory;
}

/** Test-only caller bound to a real user row and an optional device session. */
export async function createCallerForRouter<TRouter extends AnyTRPCRouter>(
  router: TRouter,
  userId: string,
  opts?: CallerForRouterOptions
) {
  const user = await findUserById(userId);
  if (!user) {
    throw new Error(`Test user not found: ${userId}`);
  }
  const context: TRPCContext = {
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
  const createCaller = createCallerFactoryForRouter(router);
  return opts?.signal === undefined
    ? createCaller(context)
    : createCaller(context, { signal: opts.signal });
}

/** Test-only caller that represents a browser session, not a bearer token. */
export async function createSessionCallerForRouter<TRouter extends AnyTRPCRouter>(
  router: TRouter,
  userId: string,
  opts?: SessionCallerForRouterOptions
) {
  const user = await findUserById(userId);
  if (!user) {
    throw new Error(`Test user not found: ${userId}`);
  }
  const context: TRPCContext = {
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
    ...(opts?.utsBrowserSession !== undefined && { utsBrowserSession: opts.utsBrowserSession }),
    ...(opts?.interactiveUtsBrowser === true && { interactiveUtsBrowser: true as const }),
    ...(opts?.browserSso !== undefined && { browserSso: opts.browserSso }),
    headersList: new Headers(opts?.headers),
  };
  return createCallerFactoryForRouter(router)(context);
}

/** Test-only caller for the mobile app's UTS access-token bearer. */
export async function createUtsBearerCallerForRouter<TRouter extends AnyTRPCRouter>(
  router: TRouter,
  userId: string,
  opts?: UtsBearerCallerForRouterOptions
) {
  const user = await findUserById(userId);
  if (!user) {
    throw new Error(`Test user not found: ${userId}`);
  }
  const context: TRPCContext = {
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
  };
  return createCallerFactoryForRouter(router)(context);
}

/** Test-only caller with an explicit bearer credential and provenance. */
export async function createBearerCallerForRouter<TRouter extends AnyTRPCRouter>(
  router: TRouter,
  userId: string
) {
  const user = await findUserById(userId);
  if (!user) {
    throw new Error(`Test user not found: ${userId}`);
  }
  const context: TRPCContext = {
    user,
    credential: 'human_bearer',
    authViaToken: true,
    headersList: new Headers({
      Authorization: `Bearer ${await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays })}`,
    }),
  };
  return createCallerFactoryForRouter(router)(context);
}

/** Test-only caller for a native app session bound to a device session. */
export async function createNativeCallerForRouter<TRouter extends AnyTRPCRouter>(
  router: TRouter,
  userId: string,
  deviceSessionId: string
) {
  const user = await findUserById(userId);
  if (!user) {
    throw new Error(`Test user not found: ${userId}`);
  }
  const context: TRPCContext = {
    user,
    deviceSessionId,
    credential: 'human_bearer',
    authViaToken: true,
    headersList: new Headers({
      Authorization: `Bearer ${await generateApiToken(user, { deviceSessionId }, { expiresIn: TOKEN_EXPIRY.thirtyDays })}`,
    }),
  };
  return createCallerFactoryForRouter(router)(context);
}
