/**
 * Timeout for one gateway transcription request. Kept in a dependency-free
 * module so the voice-input controller can derive its own bounds without
 * pulling native, file-system, validation, or app modules into its graph.
 */
export const TRANSCRIPTION_REQUEST_TIMEOUT_MS = 30_000;
