import 'server-only';
import type { AuthProviderId } from '@kilocode/db/schema-types';
import {
  getPendingLinkBySecret,
  readPendingLinkSecret,
  summarizePendingLink,
} from '@/lib/auth/pending-link';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';

/** The client-safe projection of a pending link, gated on the caller's own session. */
export type PendingLinkClientSummary =
  | {
      proven: false;
      provider: AuthProviderId;
      email: string;
      displayName: string | null;
      kind: 'existing_account' | 'explicit_link';
      emailCode: boolean;
      expiresAt: string;
    }
  | {
      proven: true;
      provider: AuthProviderId;
      email: string;
      displayName: string | null;
      kind: 'existing_account' | 'explicit_link';
      emailCode: boolean;
      expiresAt: string;
      accountEmail: string;
      methods: AuthProviderId[];
    };

/**
 * Reads the pending-link cookie and returns the summary its holder may see.
 * Skips both the pending-link and session reads when no cookie secret exists.
 */
export async function loadPendingLinkClientSummary(): Promise<PendingLinkClientSummary | null> {
  const secret = await readPendingLinkSecret();
  if (!secret) return null;
  const rowPromise = getPendingLinkBySecret(secret);
  const sessionPromise = getUserFromSessionForCredentialIssuance();
  // Keep the session read observed so a missing or failed pending-link lookup
  // does not leave its rejection unhandled while we only await the row first.
  sessionPromise.catch(() => {});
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
