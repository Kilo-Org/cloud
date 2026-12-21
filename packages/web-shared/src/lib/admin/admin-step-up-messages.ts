/**
 * Wire error messages for admin step-up and approval-confirmation refusals. Shared by the
 * server routers/error classes and the browser admin pages, which recover authentication or
 * restart an approval only on an exact match, so it imports nothing server-only.
 */
export const UTS_STEP_UP_REQUIRED_MESSAGE = 'uts_step_up_required';
export const APPROVAL_CONFIRMATION_EXPIRED_MESSAGE = 'approval_confirmation_expired';
