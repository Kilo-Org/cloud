/**
 * Canonical feedback payload bounds shared by the HTTP route, tRPC schema, and
 * submission service.
 */
export const MAX_FEEDBACK_TEXT_LENGTH = 50_000;
export const MAX_FEEDBACK_LABEL_LENGTH = 256;
export const MAX_FEEDBACK_CONTEXT_BYTES = 64 * 1024;

/**
 * Largest submission stored, as serialized UTF-8 bytes. The user data export reads feedback in
 * pages sized from this cap (`services/user-data-export/src/source-adapters.ts`).
 */
export const MAX_FEEDBACK_BYTES = 128 * 1024;

export const FEEDBACK_TOO_LARGE_MESSAGE = `Feedback is too large. Shorten the text or the context to less than ${MAX_FEEDBACK_BYTES / 1024} KB and try again.`;
