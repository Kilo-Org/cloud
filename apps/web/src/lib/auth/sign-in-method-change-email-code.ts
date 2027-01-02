import 'server-only';
import type { AuthProviderId } from '@kilocode/db/schema-types';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { normalizeEmail, normalizeEmailVariants } from '@kilocode/web-shared/lib/email-address';
import {
  EMAIL_CODE_POLICY_DEFAULTS,
  MAGIC_LINK_TOKEN_PURPOSE,
} from '@kilocode/web-shared/lib/auth/email-code-policy';
import {
  SIGN_IN_METHOD_CHANGE_CODE_LENGTH,
  SIGN_IN_METHOD_CHANGE_CODE_LOCKOUT_MINUTES,
} from '@/lib/auth/sign-in-method-change-codes';
import type { SignInMethodChange } from '@/lib/auth/sign-in-method-change';
import { createPurposeEmailCodeStore } from '@/lib/auth/purpose-email-code';

/**
 * One-time codes that authorize one sign-in method link or unlink. The code is
 * sent to the account's primary email address. Wrong codes count per account
 * across codes.
 */
const CODE_PURPOSE = MAGIC_LINK_TOKEN_PURPOSE.signInMethodChange;
export const SIGN_IN_METHOD_CHANGE_CODE_EXPIRY_MINUTES = EMAIL_CODE_POLICY_DEFAULTS.expiryMinutes;

/** What one code authorizes. A code for another binding does not match. */
export type SignInMethodChangeCodeBinding = {
  userId: string;
  email: string;
  change: SignInMethodChange;
  provider: AuthProviderId;
  webSessionId: string;
};

const store = createPurposeEmailCodeStore<SignInMethodChangeCodeBinding>({
  purpose: CODE_PURPOSE,
  codeLength: SIGN_IN_METHOD_CHANGE_CODE_LENGTH,
  expiryMinutes: SIGN_IN_METHOD_CHANGE_CODE_EXPIRY_MINUTES,
  maxFailedAttempts: EMAIL_CODE_POLICY_DEFAULTS.maxFailedAttempts,
  lockoutMinutes: SIGN_IN_METHOD_CHANGE_CODE_LOCKOUT_MINUTES,
  resendCooldownSeconds: EMAIL_CODE_POLICY_DEFAULTS.resendCooldownSeconds,
  // The same hourly mailbox cap the passkey-enrollment codes carry: a held
  // session must not sustain sign-in change mail to the account owner.
  maxSendsPerHour: EMAIL_CODE_POLICY_DEFAULTS.maxSendsPerHour,
  accountEmail: binding => normalizeEmail(binding.email),
  accountEmailVariants: binding => normalizeEmailVariants(binding.email),
  lockAccount: binding => normalizeEmail(binding.email),
  // The hash binds the user, the change, the provider and the browser session.
  hashInput: (binding, code) =>
    [
      CODE_PURPOSE,
      binding.userId,
      binding.change,
      binding.provider,
      binding.webSessionId,
      code,
    ].join(':'),
});

export type CreateSignInMethodChangeCodeResult =
  | { status: 'created'; code: string; challengeId: string }
  | { status: 'cooldown' }
  | { status: 'locked' };

/**
 * Makes a new code for the binding. One code is live per account: a new code
 * ends the previous one, whose wrong attempts keep counting. No code is made
 * while the account is locked.
 */
export async function createSignInMethodChangeCode(
  binding: SignInMethodChangeCodeBinding
): Promise<CreateSignInMethodChangeCodeResult> {
  const created = await store.create(binding);
  switch (created.status) {
    case 'created':
      return { status: 'created', code: created.code, challengeId: created.codeId };
    case 'locked':
      return { status: 'locked' };
    case 'cooldown':
    case 'hourly_limit':
      return { status: 'cooldown' };
  }
}

/**
 * `locked_now`: this wrong code reached the attempt limit and locked the
 * account. `locked`: an earlier one keeps it locked. Both refuse the change;
 * the audit stores only `locked_now`.
 */
export type ConsumeSignInMethodChangeCodeResult = 'ok' | 'invalid' | 'locked' | 'locked_now';

/**
 * Checks the code and uses it. A correct code is used once only. A wrong code,
 * or a code for another user, change, provider or session, spends one of the
 * account's attempts. At the attempt limit the account is locked.
 */
export async function consumeSignInMethodChangeCode(
  binding: SignInMethodChangeCodeBinding,
  code: string,
  challengeId: string,
  transaction?: DrizzleTransaction
): Promise<ConsumeSignInMethodChangeCodeResult> {
  const consume = (tx: DrizzleTransaction) => store.consume(tx, binding, challengeId, code);
  const checked = await (transaction ? consume(transaction) : db.transaction(consume));
  switch (checked.status) {
    case 'ok':
      return 'ok';
    case 'invalid':
    case 'expired':
      return 'invalid';
    case 'locked':
      return checked.lockedByThisAttempt ? 'locked_now' : 'locked';
  }
}

/** Removes a new code when its email could not be sent. */
export async function deleteSignInMethodChangeCode(challengeId: string): Promise<void> {
  await store.delete(challengeId);
}
