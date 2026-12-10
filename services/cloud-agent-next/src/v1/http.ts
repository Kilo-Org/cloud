import type { Context } from 'hono';
import type { HonoContext } from '../hono-context.js';
import type { V1Auth } from './auth.js';
import { V1Failure } from './errors.js';

/** One `/v1` route handler. The router authenticates before it calls one. */
export type V1Handler = (c: Context<HonoContext>) => Promise<Response>;

export function json(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(value, {
    status,
    headers: { 'cache-control': 'no-store', ...headers },
  });
}

/** The one authentication of a request, cached so a handler never verifies twice. */
const v1Auths = new WeakMap<Request, V1Auth | null>();

export function rememberAuth(request: Request, auth: V1Auth | null): void {
  v1Auths.set(request, auth);
}

export function requireAuth(c: Context<HonoContext>): V1Auth {
  const auth = v1Auths.get(c.req.raw) ?? null;
  if (auth === null) throw new V1Failure(401, 'unauthorized', 'Authentication is required');
  return auth;
}
