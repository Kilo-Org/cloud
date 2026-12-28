import type { Context } from 'hono';
import type { HonoContext } from '../hono-context.js';
import type { V1Auth } from './auth.js';

/** One `/v1` route handler. The router authenticates and passes the verified auth. */
export type V1Handler = (c: Context<HonoContext>, auth: V1Auth) => Promise<Response>;

export function json(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(value, {
    status,
    headers: { 'cache-control': 'no-store', ...headers },
  });
}
