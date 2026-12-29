import { NextResponse } from 'next/server';
import { z } from 'zod';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { isUserBlacklistedByDomain } from '@kilocode/web-shared/lib/user/domain-gates';
import { observeInternalAuth } from '@kilocode/worker-utils/internal-auth-observation';
import { utsBrowserSessionServingEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { chaosAuthCaller } from '@/lib/chaos-auth/chaos-auth-caller';
import {
  CHAOS_AUTH_CODE_PATTERN,
  CHAOS_AUTH_CODE_VERIFIER_PATTERN,
  consumeChaosAuthCode,
} from '@/lib/chaos-auth/chaos-auth-code';
import { hasVerifiedPrimaryAddress } from '@/lib/user/verified-primary-address';
import { getUserAuthProviders, readAccountMailboxProofQuarantine } from '@/lib/user';

const MAX_EXCHANGE_BODY_BYTES = 64 * 1024;

/** Required fields are validated; additive members are ignored for forward compatibility. */
const ChaosAuthExchangeSchema = z.object({
  audience: z.string().min(1).max(200),
  code: z.string().regex(CHAOS_AUTH_CODE_PATTERN),
  code_verifier: z.string().regex(CHAOS_AUTH_CODE_VERIFIER_PATTERN),
});

function refuse(status: number, error: string) {
  return NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
}

/**
 * Trades a Kilo Chaos sign-in code for the person it names.
 *
 * The Kilo Chaos backend calls this from its server with its registered `audience`, the one-use
 * `code` its callback received and the PKCE `code_verifier` matching the challenge the browser
 * started with, and its dedicated scoped STS token. The code is consumed atomically here, so a
 * replay, a wrong verifier or audience, an expired code or a concurrent redemption succeeds at
 * most once.
 *
 * The answer is identity only and mints no Kilo token, bearer or browser session:
 *
 *     { "user": { "id", "verified_email"? } }
 *
 * `verified_email` is the account's primary address, present only when a signing method carries a
 * trusted primary-mailbox proof (`hasVerifiedPrimaryAddress`); otherwise the key is omitted,
 * never null or empty. The account is read again because the code was minted up to a minute ago:
 * a subject that no longer exists, is blocked, or is on a blacklisted email domain gets 403
 * `account_unavailable`.
 *
 * An `audience` that is not a registered Chaos client gets 401 `invalid_client` before the code
 * is checked; a missing or invalid STS credential gets the verifier's refusal; an STS deployment
 * that is not configured gets 503 `temporarily_unavailable`. A malformed or oversized body gets
 * 400 or 413 `invalid_request`, and a code that is forged, stale, replayed, or minted for another
 * audience, state or verifier gets 400 `invalid_code`.
 */
export async function POST(request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await readBoundedJson(request, MAX_EXCHANGE_BODY_BYTES);
  } catch (error) {
    if (!(error instanceof BoundedJsonTooLargeError)) throw error;
    return refuse(413, 'invalid_request');
  }
  const parsed = ChaosAuthExchangeSchema.safeParse(body);
  if (!parsed.success) return refuse(400, 'invalid_request');
  const { audience, code, code_verifier } = parsed.data;

  const caller = await chaosAuthCaller(request, audience);
  if ('refusal' in caller) return caller.refusal;
  observeInternalAuth('web', 'chaos_auth_exchange', caller.auth, caller.caller);

  const grant = await consumeChaosAuthCode({ audience, code, codeVerifier: code_verifier });
  if (grant === null) return refuse(400, 'invalid_code');

  const user = await findUserById(grant.userId);
  if (!user || isBlockedAccount(user) || (await isUserBlacklistedByDomain(user))) {
    return refuse(403, 'account_unavailable');
  }

  const [providers, quarantine] = await Promise.all([
    getUserAuthProviders(user.id),
    readAccountMailboxProofQuarantine(user.id),
  ]);
  const verified =
    !quarantine.quarantined &&
    hasVerifiedPrimaryAddress(user.google_user_email, providers, {
      servingProduction: utsBrowserSessionServingEnvironment() === 'production',
      handoffReceipts: quarantine.handoffReceipts,
    });

  return NextResponse.json(
    {
      user: {
        id: user.id,
        ...(verified ? { verified_email: user.google_user_email } : {}),
      },
    },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
