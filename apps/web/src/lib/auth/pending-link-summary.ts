import 'server-only';
import type { PendingLinkClientSummary } from '@kilocode/app-shared/auth';
import {
  getPendingLinkBySecret,
  readPendingLinkSecret,
  summarizePendingLink,
} from '@/lib/auth/pending-link';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';

export type { PendingLinkClientSummary };

/**
 * Reads the pending-link cookie and returns the summary its holder may see.
 * Skips both the pending-link and session reads when no cookie secret exists.
 */
export async function loadPendingLinkClientSummary(): Promise<PendingLinkClientSummary | null> {
  const secret = await readPendingLinkSecret();
  if (!secret) return null;
  const rowPromise = getPendingLinkBySecret(secret);
  const sessionPromise = getUserFromSessionForCredentialIssuance();
  // If the pending-link lookup rejects or the row is missing, the overlapped
  // session read may reject too; avoid an unhandled rejection while still
  // propagating the session error when a row exists.
  void sessionPromise.catch(() => undefined);
  const row = await rowPromise;
  if (!row) return null;
  const session = await sessionPromise;

  // Only the target account's own session proves ownership. Anyone else (no
  // session, a different user, or a session check that could not complete)
  // gets the staged summary: no accountEmail, no methods.
  const proven = !session.sessionCheckUnavailable && session.user?.id === row.kilo_user_id;
  const summary = await summarizePendingLink(row, proven, proven ? session.user : undefined);
  const staged = {
    proven: false as const,
    provider: summary.provider,
    email: summary.email,
    displayName: summary.displayName,
    kind: summary.kind,
    emailCode: summary.emailCode,
    expiresAt: summary.expiresAt,
  };
  if (!summary.proven) return staged;
  return {
    ...staged,
    proven: true as const,
    accountEmail: summary.accountEmail,
    methods: summary.methods,
  };
}
