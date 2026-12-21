import { NextResponse } from 'next/server';
import { PENDING_LINK_FAILURES } from '@kilocode/app-shared/auth';
import {
  getPendingLinkBySecret,
  readPendingLinkSecret,
  summarizePendingLink,
} from '@/lib/auth/pending-link';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';

/** Every answer depends on the caller's cookies, so no shared or browser cache may keep it. */
const headers = { 'Cache-Control': 'no-store' };

export const GET = withRestTiming('/api/auth/pending-link', async () => {
  const secret = await readPendingLinkSecret();
  const row = secret ? await getPendingLinkBySecret(secret) : null;
  if (!row) {
    return NextResponse.json({ error: PENDING_LINK_FAILURES.expired }, { status: 404, headers });
  }
  // Only the target account's own session proves ownership. Anyone else (no
  // session, a different user, or a session check that could not complete)
  // gets the staged summary: no accountEmail, no methods.
  const session = await getUserFromSessionForCredentialIssuance();
  const proven = !session.sessionCheckUnavailable && session.user?.id === row.kilo_user_id;
  const summary = await summarizePendingLink(row, proven);
  const staged = {
    proven: false as const,
    provider: summary.provider,
    email: summary.email,
    displayName: summary.displayName,
    kind: summary.kind,
    emailCode: summary.emailCode,
    expiresAt: summary.expiresAt,
  };
  if (!summary.proven) {
    return NextResponse.json(staged, { headers });
  }
  return NextResponse.json(
    {
      ...staged,
      proven: true as const,
      accountEmail: summary.accountEmail,
      methods: summary.methods,
    },
    { headers }
  );
});
