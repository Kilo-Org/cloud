/** Default timeout for the condense operation (3 minutes). */
export const DEFAULT_CONDENSE_TIMEOUT_MS = 3 * 60 * 1000;

export type CondenseResult = {
  /** Whether the operation was aborted by cancellation. */
  wasAborted: boolean;
  /** Whether the operation completed successfully. */
  success: boolean;
  /** Error message if failed. */
  error?: string;
};
