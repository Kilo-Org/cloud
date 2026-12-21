import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import * as z from 'zod';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { eq, and } from 'drizzle-orm';
import { cliSessions } from '@kilocode/db/schema';
import { generateSignedUploadUrl, getBlobKey } from '@/lib/r2/cli-sessions';
import { BLOB_TYPES, CLI_SESSION_BLOB_MAX_BYTES } from '@/lib/cli-sessions/session-copies';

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

export async function POST(request: NextRequest) {
  const { user, authFailedResponse } = await getUserFromAuth({
    adminOnly: false,
    requestPathname: '/api/upload-cli-session-blob-v2',
    uts: { scope: KILO_API_UTS_SCOPES.sessionsWrite },
  });
  if (authFailedResponse) return authFailedResponse;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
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

  const blobKey = getBlobKey(session_id, 'sessions', blob_type);

  const result = await db.transaction(async tx => {
    const [updatedSession] = await tx
      .update(cliSessions)
      .set({ [`${blob_type}_blob_url`]: blobKey })
      .where(and(eq(cliSessions.session_id, session_id), eq(cliSessions.kilo_user_id, user.id)))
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
