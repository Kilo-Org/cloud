/**
 * Default backend URL for Kilocode API calls when not configured via environment.
 * Used for balance checks, session linking, and other backend API calls.
 */
export const DEFAULT_BACKEND_URL = 'https://api.kilo.ai';
/** Above any valid tRPC request: prompts, commands and catalogs carry their own smaller limits. */
export const TRPC_MAX_BODY_BYTES = 16 * 1024 * 1024;
export const IDEMPOTENCY_WINDOW_MS = 24 * 60 * 60 * 1000;
