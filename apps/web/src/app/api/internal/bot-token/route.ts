/**
 * Internal API: the retired Web bot mint.
 *
 * `POST /internal/bot-tokens` at UTS replaces this route: Bouncer Watch and Auto Routing
 * Benchmark mint their own scoped bot tokens there, and `BOT_TOKEN_MINT_SECRET` is no longer
 * enrolled. Every request answers 410 before a credential, a database read or a signer is
 * touched, so a caller that has not moved fails loudly instead of silently keeping the shared
 * secret.
 *
 * URL: POST /api/internal/bot-token
 */

import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

export function POST(_req: NextRequest) {
  return NextResponse.json(
    { error: 'use_uts_bot_token', path: '/internal/bot-tokens' },
    { status: 410 }
  );
}
