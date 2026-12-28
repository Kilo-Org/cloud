import 'server-only';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { PASSKEY_ENROLLMENT_CODE_LENGTH } from '@/lib/auth/passkey-enrollment-codes';
import {
  EMAIL_CODE_POLICY_DEFAULTS,
  MAGIC_LINK_TOKEN_PURPOSE,
} from '@kilocode/web-shared/lib/auth/email-code-policy';
import {
  createPurposeEmailCodeStore,
  type PurposeEmailCodeCheck,
  type PurposeEmailCodeRefusal,
} from '@/lib/auth/purpose-email-code';

/**
 * One-time codes that authorize adding one passkey from a browser session. The
 * code is sent to the account's email address as stored on the user. Wrong
 * codes count per account across codes, and at most five codes go to one
 * account per hour.
 */
const CODE_PURPOSE = MAGIC_LINK_TOKEN_PURPOSE.passkeyEnrollment;
export const PASSKEY_ENROLLMENT_CODE_EXPIRY_MINUTES = EMAIL_CODE_POLICY_DEFAULTS.expiryMinutes;

/** The account and browser session a code is minted for. Any other binding does not match. */
export type PasskeyEnrollmentCodeBinding = {
  userId: string;
  email: string;
  webSessionId: string;
};

/** A code the person entered, with the binding of the request that presents it. */
export type PasskeyEnrollmentEmailCode = {
  binding: PasskeyEnrollmentCodeBinding;
  emailCodeId: string;
  code: string;
};

export type CreatePasskeyEnrollmentCodeResult =
  | { status: 'created'; code: string; emailCodeId: string; expiresInSeconds: number }
  | { status: 'cooldown'; retryAfterSeconds: number }
  | { status: 'hourly_limit'; retryAfterSeconds: number }
  | { status: 'locked'; retryAfterSeconds: number };

/**
 * A refused code. `locked.lockedByThisAttempt` is true for the wrong code that
 * reached the attempt limit, and false while an earlier one keeps the account
 * locked; the audit stores only the first.
 */
export type PasskeyEnrollmentCodeRefusal = PurposeEmailCodeRefusal;

export type PasskeyEnrollmentCodeCheck = PurposeEmailCodeCheck;

/** A refused email code. The route maps `refusal` to its error contract. */
export class PasskeyEnrollmentCodeRefusedError extends Error {
  readonly refusal: PasskeyEnrollmentCodeRefusal;

  constructor(refusal: PasskeyEnrollmentCodeRefusal) {
    super(`passkey enrollment code ${refusal.status}`);
    this.name = 'PasskeyEnrollmentCodeRefusedError';
    this.refusal = refusal;
  }
}

const store = createPurposeEmailCodeStore<PasskeyEnrollmentCodeBinding>({
  purpose: CODE_PURPOSE,
  codeLength: PASSKEY_ENROLLMENT_CODE_LENGTH,
  expiryMinutes: PASSKEY_ENROLLMENT_CODE_EXPIRY_MINUTES,
  maxFailedAttempts: EMAIL_CODE_POLICY_DEFAULTS.maxFailedAttempts,
  lockoutMinutes: EMAIL_CODE_POLICY_DEFAULTS.lockoutMinutes,
  resendCooldownSeconds: EMAIL_CODE_POLICY_DEFAULTS.resendCooldownSeconds,
  maxSendsPerHour: EMAIL_CODE_POLICY_DEFAULTS.maxSendsPerHour,
  accountEmail: binding => binding.email,
  lockAccount: binding => binding.userId,
  // The hash binds the user and the browser session.
  hashInput: (binding, code) =>
    JSON.stringify([CODE_PURPOSE, binding.userId, binding.webSessionId, code]),
});

/** Makes a new code for the binding; see `PurposeEmailCodeStore.create`. */
export async function createPasskeyEnrollmentCode(
  binding: PasskeyEnrollmentCodeBinding
): Promise<CreatePasskeyEnrollmentCodeResult> {
  const created = await store.create(binding);
  if (created.status !== 'created') return created;
  return {
    status: 'created',
    code: created.code,
    emailCodeId: created.codeId,
    expiresInSeconds: created.expiresInSeconds,
  };
}

/**
 * Checks a code without using it, so a cancelled passkey ceremony can mint
 * options again with the same code. Wrong codes count as attempts.
 */
export async function checkPasskeyEnrollmentCode({
  binding,
  emailCodeId,
  code,
}: PasskeyEnrollmentEmailCode): Promise<PasskeyEnrollmentCodeCheck> {
  return db.transaction(tx => store.check(tx, binding, emailCodeId, code));
}

/**
 * Uses the code inside the caller's transaction. The code is spent only when
 * that transaction commits, so a rolled-back enrollment leaves it usable.
 */
export async function consumePasskeyEnrollmentCode(
  tx: DrizzleTransaction,
  { binding, emailCodeId, code }: PasskeyEnrollmentEmailCode
): Promise<PasskeyEnrollmentCodeCheck> {
  return store.consume(tx, binding, emailCodeId, code);
}

/** Removes a new code whose email was definitely not sent. */
export async function deletePasskeyEnrollmentCode(emailCodeId: string): Promise<void> {
  await store.delete(emailCodeId);
}

/**
 * Ends a new code whose send failed without a verdict. The row stays, so it
 * still counts toward the resend cooldown and the hourly limit.
 */
export async function expirePasskeyEnrollmentCode(emailCodeId: string): Promise<void> {
  await store.expire(emailCodeId);
}
