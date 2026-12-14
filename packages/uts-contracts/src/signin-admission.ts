import { z } from 'zod';

/**
 * The explicit sign-in admission verdict for one imported account in one organization, carried
 * in the organizations-list body (`signInAdmission`) instead of a response header. `member`
 * holds an active membership, `invited` holds a live WorkOS restoration invitation newer than
 * any removal tombstone, `denied` is a definitive refusal (no membership and no such
 * invitation, or no such or blocked account), and `unavailable` means the live read failed so
 * the caller must refuse and retry rather than fail open.
 */
export const UTS_SIGNIN_ADMISSION_MEMBER = 'member' as const;
export const UTS_SIGNIN_ADMISSION_INVITED = 'invited' as const;
export const UTS_SIGNIN_ADMISSION_DENIED = 'denied' as const;
export const UTS_SIGNIN_ADMISSION_UNAVAILABLE = 'unavailable' as const;

export const UTS_SIGNIN_ADMISSIONS = [
  UTS_SIGNIN_ADMISSION_MEMBER,
  UTS_SIGNIN_ADMISSION_INVITED,
  UTS_SIGNIN_ADMISSION_DENIED,
  UTS_SIGNIN_ADMISSION_UNAVAILABLE,
] as const;
/** The verdicts a settled organizations answer may carry: every verdict but `unavailable`. */
export const UTS_SIGNIN_ADMISSIONS_SETTLED = [
  UTS_SIGNIN_ADMISSION_MEMBER,
  UTS_SIGNIN_ADMISSION_INVITED,
  UTS_SIGNIN_ADMISSION_DENIED,
] as const;

export const UtsSignInAdmissionSchema = z.enum(UTS_SIGNIN_ADMISSIONS);
export type UtsSignInAdmission = z.output<typeof UtsSignInAdmissionSchema>;

/**
 * The name Web's settlement and mirror use for the wire's `invited` verdict: a live WorkOS
 * restoration invitation newer than any removal tombstone. The wire name stays `invited`; only
 * this translation is shared, so the two vocabularies cannot drift apart.
 */
export const UTS_SIGNIN_ADMISSION_PENDING_WORKOS_INVITE_INTERNAL = 'pending_workos_invite' as const;

export type UtsSignInAdmissionInternalName =
  | Exclude<UtsSignInAdmission, typeof UTS_SIGNIN_ADMISSION_INVITED>
  | typeof UTS_SIGNIN_ADMISSION_PENDING_WORKOS_INVITE_INTERNAL;

/** The internal settlement name for one wire admission verdict. */
export type UtsSignInAdmissionInternalNameFor<A extends UtsSignInAdmission> =
  A extends typeof UTS_SIGNIN_ADMISSION_INVITED
    ? typeof UTS_SIGNIN_ADMISSION_PENDING_WORKOS_INVITE_INTERNAL
    : A;

/** The internal settlement name for a wire admission verdict. */
export function utsSignInAdmissionInternalName<A extends UtsSignInAdmission>(
  admission: A
): UtsSignInAdmissionInternalNameFor<A> {
  // The conditional return type cannot be expressed by flow alone; the check is the mapping.
  return (
    admission === UTS_SIGNIN_ADMISSION_INVITED
      ? UTS_SIGNIN_ADMISSION_PENDING_WORKOS_INVITE_INTERNAL
      : admission
  ) as UtsSignInAdmissionInternalNameFor<A>;
}

/**
 * The wire headers of the organizations-list sign-in check. `x-uts-orgs-purpose: signin` marks
 * a sign-in admission read; a reader that understands the explicit body verdict additionally
 * sends `x-uts-signin-admission: explicit-v1`, and only then does the writer put
 * `signInAdmission` in the body and drop the legacy `x-uts-pending-workos-invite: 1` header.
 * A reader that never sends the negotiation header keeps the legacy shape exactly: no body
 * field (its strict schema refuses unknown keys) and the invitation attested by header alone.
 * The negotiation travels in a header because an old writer's strict request schema refuses an
 * unknown body field, while headers it does not know are simply ignored.
 */
export const UTS_ORGS_PURPOSE_HEADER = 'x-uts-orgs-purpose';
export const UTS_ORGS_PURPOSE_SIGNIN = 'signin';
export const UTS_SIGNIN_ADMISSION_HEADER = 'x-uts-signin-admission';
export const UTS_SIGNIN_ADMISSION_EXPLICIT = 'explicit-v1';
export const UTS_PENDING_WORKOS_INVITE_HEADER = 'x-uts-pending-workos-invite';
