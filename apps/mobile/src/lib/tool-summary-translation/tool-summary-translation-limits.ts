/**
 * Canonical limits for tool-summary translation shared by the runtime batcher,
 * the gateway client and the persistent cache schema.
 *
 * Deliberately dependency-free so pure and native-free modules can import it.
 */

/** Longest single summary text the translator will queue or accept. */
export const TOOL_SUMMARY_TRANSLATION_MAX_TEXT_LENGTH = 500;

/** Longest single translated entry accepted from the model or cache. */
export const TOOL_SUMMARY_TRANSLATION_MAX_TRANSLATION_LENGTH = 2000;

/** Most distinct texts one request batch may carry. */
export const TOOL_SUMMARY_TRANSLATION_MAX_BATCH_TEXTS = 20;

/** Total source characters one request batch may carry. */
export const TOOL_SUMMARY_TRANSLATION_MAX_BATCH_CHARS = 4000;
