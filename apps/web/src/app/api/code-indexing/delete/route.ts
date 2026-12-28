import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { TRPCError } from '@trpc/server';
import { getHTTPStatusCodeFromError } from '@trpc/server/http';
import {
  assertMinimumAppVersion,
  contextAuthRefusal,
  readContextAuth,
} from '@kilocode/web-shared/lib/trpc/init';
import { logTRPCError } from '@kilocode/web-shared/lib/trpc/error-utils';
import { AuthContextError } from '@kilocode/web-shared/lib/trpc/transport';
import { isAppOriginRequest } from '@kilocode/web-shared/lib/admin/admin-guard';
import {
  isBrowserSessionCredential,
  type PrivilegedCredentialKind,
} from '@kilocode/web-shared/lib/admin/privileged-access';
import {
  organizationRestAccessContext,
  StaffRequestRefusal,
} from '@kilocode/web-shared/routers/organizations/utils';
import * as z from 'zod';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import {
  codeIndexingGoneResponse,
  isCodeIndexingEnabled,
} from '@/lib/code-indexing/availability.server';
import { codeIndexingSsoContext, codeIndexingUtsRoute } from '@/lib/code-indexing/uts';
import {
  CodebaseIndexingDeleteRequestSchema,
  deleteCodeIndexFiles,
} from '@/routers/code-indexing/code-indexing-router';

/** Bounds the file list of one delete. */
const MAX_DELETE_BODY_BYTES = 1024 * 1024;

function isJsonContentType(headers: Headers): boolean {
  const contentType = headers.get('content-type');
  if (contentType === null) return false;
  const [mediaType] = contentType.split(';', 1);
  return mediaType.trim().toLowerCase() === 'application/json';
}

function isBrowserSessionAuth(
  auth: { credential?: PrivilegedCredentialKind },
  request: NextRequest
): boolean {
  if (isBrowserSessionCredential(auth.credential)) return true;
  return auth.credential === undefined && !request.headers.has('authorization');
}

/**
 * POST /api/code-indexing/delete
 *
 * Deletes indexed files of one project. The handler builds its REST context
 * from its own authentication, headers and method, so a staff branch admits as
 * this request (its pathname and `POST`) rather than as the tRPC procedure.
 * It keeps the answers of the tRPC adapter it replaced: the budgeted context
 * auth read and its account refusals (401, or 403 for a blocked mobile
 * account), the refusal of a Cloud Agent authority, the mobile minimum-version
 * gate, and each procedure error's status. An ordinary failure answers
 * `{ success: false }`, as before.
 */
export async function POST(request: NextRequest) {
  if (!isCodeIndexingEnabled()) {
    return codeIndexingGoneResponse();
  }

  let body: unknown;
  try {
    body = await readBoundedJson(request, MAX_DELETE_BODY_BYTES);
  } catch (error) {
    if (!(error instanceof BoundedJsonTooLargeError)) throw error;
    return NextResponse.json(
      { error: 'Request body too large', message: 'Request body too large' },
      { status: 413 }
    );
  }
  if (body === undefined) {
    return NextResponse.json(
      { error: 'Invalid JSON body', message: 'Invalid JSON body' },
      { status: 400 }
    );
  }

  try {
    // Only the organization is read before the gates, to bind a UTS token; the file list is
    // validated after them, where the tRPC adapter validated it.
    const bodyOrganizationId = z
      .uuid()
      .nullable()
      .optional()
      .safeParse(
        typeof body === 'object' && body !== null && 'organizationId' in body
          ? body.organizationId
          : undefined
      );
    const uts = codeIndexingUtsRoute(
      'delete',
      bodyOrganizationId.success ? bodyOrganizationId.data : null
    );
    const auth = await readContextAuth({
      headersList: request.headers,
      requestPathname: request.nextUrl.pathname,
      ...(uts && { uts }),
    });
    // Keep the selected session's refusal; tRPC error mapping loses its response headers.
    if (
      (auth.utsBrowserRefusal === true ||
        auth.utsRefusal ||
        auth.sessionCheckUnavailable !== undefined) &&
      auth.authFailedResponse
    ) {
      return auth.authFailedResponse;
    }
    const refusal = contextAuthRefusal(
      {
        ...auth,
        discoveryChallenge:
          uts === undefined
            ? null
            : (auth.authFailedResponse?.headers.get('www-authenticate') ?? null),
      },
      request.headers
    );
    if (refusal !== null || auth.authFailedResponse) {
      throw refusal ?? contextAuthRefusal({ user: null }, null);
    }
    // The tRPC adapter refused every Cloud Agent authority this procedure is
    // not granted to, and no authority grants a REST route. The credential
    // helper already rejects such a token for this pathname; this keeps the
    // route closed to one, with the middleware's answer, if that ever changes.
    if (auth.cloudAgentAuthority !== undefined) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Cloud Agent authority denied' });
    }
    await assertMinimumAppVersion(request.headers);

    if (isBrowserSessionAuth(auth, request)) {
      if (!isAppOriginRequest(request.headers)) {
        return NextResponse.json(
          { error: 'Cross-origin request refused', message: 'Cross-origin request refused' },
          { status: 403 }
        );
      }
      if (!isJsonContentType(request.headers)) {
        return NextResponse.json(
          {
            error: 'Content-Type must be application/json',
            message: 'Content-Type must be application/json',
          },
          { status: 415 }
        );
      }
    }

    const input = CodebaseIndexingDeleteRequestSchema.safeParse(body);
    if (!input.success) {
      const message = input.error.issues
        .map(issue => `${issue.path.join('.')}: ${issue.message}`)
        .join(', ');
      return NextResponse.json({ error: 'Validation failed', message }, { status: 400 });
    }

    const ctx = codeIndexingSsoContext(
      organizationRestAccessContext(auth, {
        headers: request.headers,
        method: request.method,
      })
    );
    return NextResponse.json(await deleteCodeIndexFiles(ctx, input.data));
  } catch (error) {
    if (error instanceof TRPCError) {
      // A refused staff admission keeps the adapter's status and step-up
      // detail; it happens before any index change.
      if (error.cause instanceof StaffRequestRefusal) {
        return error.cause.response;
      }
      logTRPCError(error, { extra: { url: request.url, method: request.method } });
      const challenge = error.cause instanceof AuthContextError ? error.cause.challenge : undefined;
      return NextResponse.json(
        { error: error.message, message: error.message },
        {
          status: getHTTPStatusCodeFromError(error),
          ...(challenge !== undefined && {
            headers: { 'www-authenticate': challenge, 'cache-control': 'no-store' },
          }),
        }
      );
    }
    captureException(error, { extra: { url: request.url, method: request.method } });
    return NextResponse.json(
      {
        error: 'Internal Server Error',
        message: 'An error occurred while processing the request',
      },
      { status: 500 }
    );
  }
}
