import { createHmac } from 'node:crypto';
import { NextResponse } from 'next/server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';

type IdentityResponse = { email: string; name: string; emailHash: string } | { error: string };

export async function GET(request: Request): Promise<NextResponse<IdentityResponse>> {
  const { user, authFailedResponse } = await getUserFromSessionForCredentialIssuance({
    requestHeaders: request.headers,
  });

  if (authFailedResponse) {
    return authFailedResponse;
  }

  const identitySecret = await readServerSecret('PYLON_IDENTITY_SECRET');
  if (!identitySecret) {
    return NextResponse.json({ error: 'Pylon not configured' }, { status: 503 });
  }

  const email = user.google_user_email;
  const name = user.google_user_name;
  // Pylon's identity secret is hex-encoded and must be decoded to raw bytes before HMAC.
  // See: https://docs.usepylon.com/pylon-docs/chat-widget/identity-verification
  const secretBytes = Buffer.from(identitySecret, 'hex');
  const emailHash = createHmac('sha256', secretBytes).update(email).digest('hex');

  return NextResponse.json(
    { email, name, emailHash },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
