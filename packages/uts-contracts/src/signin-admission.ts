import { z } from 'zod';

/**
 * The explicit sign-in admission verdict for one imported account in one organization, carried
 * in the organizations-list body (`signInAdmission`) instead of a response header. `member`
 * holds an active membership, `invited` holds a live WorkOS restoration invitation newer than
 * any removal tombstone, `denied` is a definitive refusal (no membership and no such
 * invitation, or no such or blocked account), and `unavailable` means the live read failed so
 * the caller must refuse and retry rather than fail open.
 */
/** The verdicts a settled organizations answer may carry: every verdict but `unavailable`. */
export const UTS_SIGNIN_ADMISSIONS_SETTLED = ['member', 'invited', 'denied'] as const;

/** Every admission verdict: the settled subset plus `unavailable`, in wire order. */
export const UTS_SIGNIN_ADMISSIONS = [...UTS_SIGNIN_ADMISSIONS_SETTLED, 'unavailable'] as const;

export const UtsSignInAdmissionSchema = z.enum(UTS_SIGNIN_ADMISSIONS);
export type UtsSignInAdmission = z.output<typeof UtsSignInAdmissionSchema>;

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
