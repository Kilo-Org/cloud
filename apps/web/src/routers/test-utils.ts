import { rootRouter } from '@/routers/root-router';
import {
  createBearerCallerForRouter,
  createCallerForRouter,
  createNativeCallerForRouter,
  createSessionCallerForRouter,
  createUtsBearerCallerForRouter,
  type CallerForRouterOptions,
  type SessionCallerForRouterOptions,
  type UtsBearerCallerForRouterOptions,
} from '@/routers/router-test-caller';

/** Test-only caller bound to a real user row and an optional device session. */
export async function createCallerForUser(userId: string, opts?: CallerForRouterOptions) {
  return createCallerForRouter(rootRouter, userId, opts);
}

/** Test-only caller that represents a browser session, not a bearer token. */
export async function createSessionCallerForUser(
  userId: string,
  opts?: SessionCallerForRouterOptions
) {
  return createSessionCallerForRouter(rootRouter, userId, opts);
}

/** Test-only caller for the mobile app's UTS access-token bearer. */
export async function createUtsBearerCallerForUser(
  userId: string,
  opts?: UtsBearerCallerForRouterOptions
) {
  return createUtsBearerCallerForRouter(rootRouter, userId, opts);
}

/** Test-only caller with an explicit bearer credential and provenance. */
export async function createBearerCallerForUser(userId: string) {
  return createBearerCallerForRouter(rootRouter, userId);
}

/** Test-only caller for a native app session bound to a device session. */
export async function createNativeCallerForUser(userId: string, deviceSessionId: string) {
  return createNativeCallerForRouter(rootRouter, userId, deviceSessionId);
}
