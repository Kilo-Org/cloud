import { NextResponse } from 'next/server';
import * as z from 'zod';
import { rotateRefreshToken } from '@/lib/auth/device-sessions';
import { isNativeTokenAddressRateLimited } from '@/lib/auth/native-token-rate-limit';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { withCredentialIssuanceReceipt } from '@/lib/auth/credential-issuance-receipts';
import { legacyCredentialIssuanceRefusal } from '@/lib/auth/legacy-credential-issuance';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';

const requestSchema = z.object({
  refreshToken: z.string().min(1).max(512),
});

/**
 * Native refresh endpoint. Accepts a refresh token and returns a new
 * access/refresh pair.
 *
 * Response contract (frozen — mobile client is built against it):
 *   200 { token, refreshToken, expiresIn }
 *   401 { error: 'INVALID_REFRESH_TOKEN' }  — unknown, expired, or reused refresh token
 *   401 { error: 'SESSION_REVOKED' }        — the parent device session was revoked
 *   401 { error: 'USER_BLOCKED' }           — the account is not eligible to renew
 *   429 { error: 'RATE_LIMITED' }           — the caller address is exchanging too fast
 *   400                                      — invalid request body
 */
export const POST = withRestTiming('/api/auth/native/refresh', async (request: Request) => {
  const refusal = legacyCredentialIssuanceRefusal();
  if (refusal) return refusal;

  // The same caller-address budget the other native credential endpoints
  // count, before the body is read or any token row is touched: a stolen
  // refresh token gets no unbounded rotation attempts from one address.
  if (await isNativeTokenAddressRateLimited(request)) {
    return NextResponse.json({ error: 'RATE_LIMITED' }, { status: 429 });
  }

  let body: unknown;
  try {
    body = await readBoundedJson(request, 8 * 1024);
  } catch (error) {
    if (!(error instanceof BoundedJsonTooLargeError)) throw error;
    return NextResponse.json({ error: 'PAYLOAD_TOO_LARGE' }, { status: 413 });
  }
  const validation = requestSchema.safeParse(body);

  if (!validation.success) {
    return NextResponse.json({ error: 'INVALID_REQUEST' }, { status: 400 });
  }

  const { refreshToken } = validation.data;

  const result = await rotateRefreshToken(refreshToken);

  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 401 });
  }

  // The rotation committed and signed the new pair before this response exists.
  return withCredentialIssuanceReceipt(
    NextResponse.json(
      {
        token: result.token,
        refreshToken: result.refreshToken,
        expiresIn: result.expiresIn,
      },
      { status: 200 }
    ),
    { route: 'native_refresh', returnedRefresh: true }
  );
});
