import { NextResponse } from 'next/server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { drainWebAuthority } from '@kilocode/web-shared/lib/uts-bff/web-authority-drain';
import { drainWebAuthorityHold } from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import { webAuthorityHoldEnabled } from '@kilocode/web-shared/lib/uts-bff/web-authority-events';
import { renewWebAuthorityReadiness } from '@kilocode/web-shared/lib/uts-bff/web-authority-readiness';
import { webAuthorityEnabled } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { webAuthorityEnvironment } from '@kilocode/web-shared/lib/uts-bff/web-authority-transport';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { softDeleteUser } from '@/lib/user';

export async function GET(request: Request) {
  if (!webAuthorityEnabled() || webAuthorityEnvironment() === null) {
    return NextResponse.json({ enabled: false });
  }
  const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
  if (!isCronAuthorizationValid(request.headers.get('authorization'), cronSecret)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const [counts, holds] = await Promise.all([
      drainWebAuthority(),
      drainWebAuthorityHold(undefined, softDeleteUser),
    ]);
    const publish = process.env.UTS_WEB_AUTHORITY_HEARTBEAT === 'on';
    const ready =
      publish &&
      webAuthorityHoldEnabled() &&
      counts.enabled &&
      counts.dead === 0 &&
      counts.retry === 0 &&
      counts.expired === 0 &&
      (holds === 'idle' || holds === 'committed' || holds === 'aborted') &&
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
  } catch {
    console.error('[cron/uts-web-authority] failed');
    return NextResponse.json({ error: 'Authority dispatch failed' }, { status: 500 });
  }
}
