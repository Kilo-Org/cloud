import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import * as z from 'zod';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { isSameOriginSubmission } from '@/lib/auth/same-origin';
import { isValidCallbackPath } from '@/lib/getSignInCallbackUrl';
import { completeAccountVerification } from '@/lib/account-verification';

const MAX_TELEMETRY_ID_LENGTH = 2048;
const MAX_CALLBACK_PATH_LENGTH = 2048;
const MAX_ACCOUNT_VERIFICATION_BODY_BYTES = 16 * 1024;

const requestSchema = z.object({
  telemetryId: z.string().min(1).max(MAX_TELEMETRY_ID_LENGTH),
  callbackPath: z
    .string()
    .max(MAX_CALLBACK_PATH_LENGTH)
    .refine(isValidCallbackPath, { message: 'Invalid callbackPath' })
    .optional(),
});

function jsonNoStore(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

export async function POST(request: NextRequest) {
  if (!isSameOriginSubmission(request)) {
    return jsonNoStore({ error: 'INVALID_ORIGIN' }, 403);
  }

  const auth = await getUserFromAuth({
    adminOnly: false,
    DANGEROUS_allowBlockedUsers: true,
    requestHeaders: request.headers,
    requestPathname: '/api/auth/account-verification',
    requestMethod: 'POST',
  });
  if (!auth.user) {
    auth.authFailedResponse.headers.set('Cache-Control', 'no-store');
    return auth.authFailedResponse;
  }
  if (isBlockedAccount(auth.user)) {
    return jsonNoStore({ error: 'ACCOUNT_BLOCKED' }, 403);
  }

  let body: unknown;
  try {
    body = await readBoundedJson(request, MAX_ACCOUNT_VERIFICATION_BODY_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return jsonNoStore({ error: 'PAYLOAD_TOO_LARGE' }, 413);
    }
    throw error;
  }
  const validation = requestSchema.safeParse(body);
  if (!validation.success) {
    return jsonNoStore({ error: 'Invalid request data' }, 400);
  }

  const { telemetryId, callbackPath } = validation.data;
  const { status, redirectUrl } = await completeAccountVerification(auth.user, {
    telemetryId,
    callbackPath: callbackPath ?? null,
    headers: request.headers,
  });

  return jsonNoStore({ status, redirectUrl }, 200);
}
