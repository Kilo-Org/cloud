import { NextResponse } from 'next/server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { backfillSsoAuthority } from '@kilocode/web-shared/lib/uts-bff/sso-authority-backfill';
import { drainWebAuthority } from '@kilocode/web-shared/lib/uts-bff/web-authority-drain';
import {
  drainWebAuthorityHold,
  webAuthorityHoldEnabled,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import { drainWebOrganizationAuthorityHold } from '@kilocode/web-shared/lib/uts-bff/web-organization-authority-hold';
import { renewWebAuthorityReadiness } from '@kilocode/web-shared/lib/uts-bff/web-authority-readiness';
import { webAuthorityEnabled } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { webAuthorityEnvironment } from '@kilocode/web-shared/lib/uts-bff/web-authority-transport';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { lookupSso } from '@/lib/organizations/workos-authority';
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
    // A failed pass leaves its organizations unsynced; the next run retries them.
    const ssoBackfill = await backfillSsoAuthority({ lookupSso }).catch(() => {
      console.error('[cron/uts-web-authority] SSO backfill failed');
      return 'failed' as const;
    });
    const [counts, holds, organizationHolds] = await Promise.all([
      drainWebAuthority({ lookupSso }),
      drainWebAuthorityHold(undefined, softDeleteUser),
      drainWebOrganizationAuthorityHold(),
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
      (organizationHolds === 'idle' ||
        organizationHolds === 'committed' ||
        organizationHolds === 'aborted') &&
      (await renewWebAuthorityReadiness(request.signal));
    const result = {
      ...counts,
      holds,
      organizationHolds,
      ...(ssoBackfill && { ssoBackfill }),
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
