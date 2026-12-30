import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { authorizeInternalRouteRequest } from '@/lib/internal-api-auth';
import { DirectorySyncConflictError } from './directory-sync';

type BodySchema<T> = {
  safeParse(input: unknown): { success: true; data: T } | { success: false };
};

type Handler = (
  request: NextRequest,
  context?: { params: Promise<Record<string, string>> }
) => Promise<NextResponse>;

type Options =
  | {
      route: string;
      operation: string;
      paramKey?: string;
      schema: BodySchema<unknown>;
      identifier?: (body: unknown) => string;
      run(identifier: string, body: unknown): Promise<unknown>;
    }
  | {
      route: string;
      operation: string;
      paramKey: string;
      run(identifier: string): Promise<unknown>;
    };

/**
 * Wraps a directory-sync write in the shared transport pipeline: internal-route
 * authorization, path-parameter validation, JSON body parsing and schema
 * validation, and error mapping.
 */
export function createDirectorySyncHandler<T>(options: {
  route: string;
  operation: string;
  paramKey?: string;
  schema: BodySchema<T>;
  identifier?: (body: T) => string;
  run(identifier: string, body: T): Promise<unknown>;
}): Handler;
export function createDirectorySyncHandler(options: {
  route: string;
  operation: string;
  paramKey: string;
  run(identifier: string): Promise<unknown>;
}): Handler;
export function createDirectorySyncHandler(options: Options): Handler {
  return async (request, context) => {
    const auth = await authorizeInternalRouteRequest(request, 'scim_sync', options.route);
    if (auth instanceof Response) return auth;

    const params = await context?.params;
    const pathId = options.paramKey ? (params?.[options.paramKey] ?? '') : '';
    let identifier: string;
    let body: unknown;
    if ('schema' in options) {
      if (!options.identifier && pathId === '') {
        return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
      }
      const parsed = options.schema.safeParse(await request.json().catch(() => null));
      if (!parsed.success) {
        return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
      }
      body = parsed.data;
      identifier = options.identifier ? options.identifier(body) : pathId;
    } else {
      if (pathId === '') {
        return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
      }
      identifier = pathId;
    }

    try {
      return NextResponse.json(
        'schema' in options ? await options.run(identifier, body) : await options.run(identifier)
      );
    } catch (error) {
      return directorySyncErrorResponse(options.operation, identifier, error);
    }
  };
}

/**
 * Maps a directory-sync write failure to a response the Worker can act on.
 *
 * A conflict means the directory state cannot be applied yet — an event
 * arriving before the directory or user it depends on, or a group whose parent
 * is itself a sub-organization. 409 tells the caller to leave its cursor where
 * it is and retry, which is how out-of-order delivery recovers. Anything else
 * is 500 and equally retryable, but not expected.
 *
 * The 409 body carries the conflict's `code` as well as its message. The
 * message names the missing dependency for an operator reading a log; the code
 * is what the caller branches on, because a dependency that arrival order can
 * supply and a refusal that no retry can clear both answer 409, and only the
 * code separates them. See `DirectorySyncConflictCode`.
 *
 * A 500 returns a fixed string: an unexpected failure can carry driver detail,
 * including SQL and parameters, which belongs in the server log rather than a
 * response body.
 */
function directorySyncErrorResponse(
  operation: string,
  identifier: string,
  error: unknown
): NextResponse {
  const message = error instanceof Error ? error.message : String(error);
  console.error('[scim] directory sync write failed', { operation, identifier, error: message });

  if (error instanceof DirectorySyncConflictError) {
    return NextResponse.json({ error: message, code: error.code }, { status: 409 });
  }
  return NextResponse.json({ error: 'Directory sync write failed' }, { status: 500 });
}
