import { captureException } from '@sentry/nextjs';
import { NextResponse } from 'next/server';
import { drainWebAuthority } from '@kilocode/web-shared/lib/uts-bff/web-authority-drain';
import { drainWebAuthorityHold } from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import { webAuthorityHoldEnabled } from '@kilocode/web-shared/lib/uts-bff/web-authority-events';
import { renewWebAuthorityReadiness } from '@kilocode/web-shared/lib/uts-bff/web-authority-readiness';
import { webAuthorityEnabled } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { webAuthorityEnvironment } from '@kilocode/web-shared/lib/uts-bff/web-authority-transport';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { softDeleteUser } from '@/lib/user';

export async function GET(request: Request) {
  if (!webAuthorityEnabled() || webAuthorityEnvironment() === null) {
    return NextResponse.json({ enabled: false });
  }
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;
  try {
    const [counts, holds] = await Promise.all([
      drainWebAuthority(),
      drainWebAuthorityHold(undefined, softDeleteUser),
    ]);
    const publish = process.env.UTS_WEB_AUTHORITY_HEARTBEAT === 'on';
    // withWebAuthorityReadiness is the single source of truth for global
    // outbox and hold-intent settlement.
    const ready =
      publish &&
      webAuthorityHoldEnabled() &&
      counts.enabled &&
      (await renewWebAuthorityReadiness(request.signal));
    const result = {
      ...counts,
      holds,
      ready,
    };
    console.info('[cron/uts-web-authority] completed', result);
    return NextResponse.json(result, {
      status: publish && !ready ? 503 : 200,
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    console.error('[cron/uts-web-authority] failed', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    captureException(error, {
      tags: { endpoint: 'cron/uts-web-authority' },
    });
    return NextResponse.json({ error: 'Authority dispatch failed' }, { status: 500 });
  }
}
