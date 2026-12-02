import 'server-only';
import { NextResponse } from 'next/server';
import { createKiloChatEventServiceTokenResponse } from '@/lib/kilo-chat/token';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';

/**
 * POST /api/kilo-chat/event-token
 *
 * The Event service's legacy credential. The Event reader still verifies only the legacy HS256
 * Kilo JWT, so this mint stays on the legacy format whatever `KILO_CHAT_TOKEN_ISSUER` selects for
 * Chat. It is a distinct Event-only route, never a mode of the Chat mint, and reports
 * `chatIssuer` so the browser can share this mint with Chat only while Chat is also legacy.
 */
export async function POST() {
  const auth = await getUserFromAuth({ adminOnly: false });
  if (auth.authFailedResponse) return auth.authFailedResponse;
  if (!auth.user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  return NextResponse.json(await createKiloChatEventServiceTokenResponse(auth.user));
}
