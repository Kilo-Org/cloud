import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { personalUtsBearerSsoContext } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { activeOrganizationAccessSql } from '@kilocode/worker-utils/organization-membership';
import { eq, and, isNull } from 'drizzle-orm';
import { cliSessions } from '@kilocode/db/schema';
import {
  assertSignedOrganizationScope,
  ensureOrganizationAccess,
  organizationRestAccessContext,
  StaffRequestRefusal,
} from '@kilocode/web-shared/routers/organizations/utils';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { isForgeableCookieSubmission } from '@/lib/auth/same-origin';
import { generateSignedUploadUrl, getBlobKey } from '@/lib/r2/cli-sessions';
import { BLOB_TYPES, CLI_SESSION_BLOB_MAX_BYTES } from '@/lib/cli-sessions/session-copies';
import { utsSignedOrganizationId } from '@/lib/trpc/uts-signed-organization';

const MAX_UPLOAD_REQUEST_BODY_BYTES = 16 * 1024;

const BodySchema = z.object({
  session_id: z.uuid(),
  blob_type: z.enum(BLOB_TYPES),
  content_length: z
    .number()
    .int()
    .positive()
    .max(
      CLI_SESSION_BLOB_MAX_BYTES,
      `Content length must not exceed ${CLI_SESSION_BLOB_MAX_BYTES} bytes (5MB)`
    ),
});

function organizationErrorResponse(error: unknown): NextResponse | null {
  if (error instanceof StaffRequestRefusal) return error.response;
  if (!(error instanceof TRPCError)) return null;
  if (error.cause instanceof StaffRequestRefusal) return error.cause.response;
  const status =
    error.code === 'UNAUTHORIZED'
      ? 401
      : error.code === 'FORBIDDEN'
        ? 403
        : error.code === 'NOT_FOUND'
          ? 404
          : error.code === 'SERVICE_UNAVAILABLE'
            ? 503
            : 500;
  return NextResponse.json({ error: error.message }, { status });
}

type AuthenticatedRequest = Extract<
  Awaited<ReturnType<typeof getUserFromAuth>>,
  { authFailedResponse: null }
>;

function isNonInteractiveCredential(authenticated: AuthenticatedRequest): boolean {
  return (
    authenticated.user.is_bot ||
    authenticated.botId !== undefined ||
    authenticated.cloudAgentAuthority !== undefined ||
    authenticated.internalApiUse === true ||
    authenticated.credential === 'delegated_workload' ||
    authenticated.credential === 'service_assertion'
  );
}

function organizationUploadAccessContext(
  authenticated: AuthenticatedRequest,
  request: NextRequest
) {
  const context = personalUtsBearerSsoContext(
    organizationRestAccessContext(authenticated, {
      headers: request.headers,
      method: request.method,
    })
  );
  if (
    context.userBearerFamily === 'uts' ||
    context.browserSso !== undefined ||
    isNonInteractiveCredential(authenticated)
  ) {
    return context;
  }
  return { ...context, browserSso: {} };
}

export async function POST(request: NextRequest) {
  if (isForgeableCookieSubmission(request)) {
    return NextResponse.json({ error: 'Cross-origin request refused' }, { status: 403 });
  }

  const signedOrganizationId = await utsSignedOrganizationId(request.headers.get('authorization'));
  const auth = await getUserFromAuth({
    adminOnly: false,
    requestPathname: '/api/upload-cli-session-blob-v2',
    uts: {
      scope: KILO_API_UTS_SCOPES.sessionsWrite,
      ...(signedOrganizationId !== undefined && { organizationId: signedOrganizationId }),
    },
  });
  if (auth.authFailedResponse) return auth.authFailedResponse;
  const authenticated = auth as Extract<typeof auth, { authFailedResponse: null }>;
  const { user } = authenticated;

  let body: unknown;
  try {
    body = await readBoundedJson(request, MAX_UPLOAD_REQUEST_BODY_BYTES);
  } catch (error) {
    if (!(error instanceof BoundedJsonTooLargeError)) throw error;
    return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
  }
  if (body === undefined) {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const bodyResult = BodySchema.safeParse(body);

  if (!bodyResult.success) {
    return NextResponse.json(
      {
        error: 'Invalid request body',
        details: z.treeifyError(bodyResult.error),
      },
      { status: 400 }
    );
  }

  const { session_id, blob_type, content_length } = bodyResult.data;

  const [session] = await db
    .select({ organization_id: cliSessions.organization_id })
    .from(cliSessions)
    .where(and(eq(cliSessions.session_id, session_id), eq(cliSessions.kilo_user_id, user.id)))
    .limit(1);

  if (!session) {
    return NextResponse.json({ error: 'Session not found' }, { status: 404 });
  }

  const organizationId = session.organization_id;

  try {
    assertSignedOrganizationScope(authenticated, organizationId ?? undefined);
    if (organizationId !== null) {
      await ensureOrganizationAccess(
        organizationUploadAccessContext(authenticated, request),
        organizationId
      );
    }
  } catch (error) {
    const response = organizationErrorResponse(error);
    if (response) return response;
    throw error;
  }

  const blobKey = getBlobKey(session_id, 'sessions', blob_type);

  const result = await db.transaction(async tx => {
    const [updatedSession] = await tx
      .update(cliSessions)
      .set({ [`${blob_type}_blob_url`]: blobKey })
      .where(
        and(
          eq(cliSessions.session_id, session_id),
          eq(cliSessions.kilo_user_id, user.id),
          organizationId === null
            ? isNull(cliSessions.organization_id)
            : and(
                eq(cliSessions.organization_id, organizationId),
                activeOrganizationAccessSql(cliSessions.organization_id, user.id)
              )
        )
      )
      .returning({
        session_id: cliSessions.session_id,
        updated_at: cliSessions.updated_at,
      });

    if (!updatedSession) return null;

    const { signedUrl } = await generateSignedUploadUrl(
      session_id,
      user.id,
      'sessions',
      blob_type,
      content_length
    );

    return { updatedSession, signedUrl };
  });

  if (!result) {
    return NextResponse.json({ error: 'Session not found' }, { status: 404 });
  }

  return NextResponse.json({
    signed_url: result.signedUrl,
    session_id: result.updatedSession.session_id,
    updated_at: result.updatedSession.updated_at,
  });
}
