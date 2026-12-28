/**
 * Shared outcome classification for read-only viewer commands.
 *
 * Every listing helper sends one command and classifies the same way: delivered
 * errors that name a permanently unsupported command, non-retryable relay codes,
 * and schema failures fail closed; transient transport failures and retryable
 * relay codes keep their `cause` so a caller can retry or report them.
 */
import { RELAY_ERROR_CODES } from '@kilocode/session-ingest-contracts';

import { CommandDeliveredError, UserWebCommandError } from './user-web-connection';

/**
 * Relay codes whose failure is transient for this connection. Every other
 * structured relay error repeats identically on retry, so it must not be
 * retried.
 */
export const RETRYABLE_RELAY_CODES = new Set<string>([
  RELAY_ERROR_CODES.SESSION_OWNER_CHANGED,
  RELAY_ERROR_CODES.CATALOG_REQUEST_PENDING,
  RELAY_ERROR_CODES.COMMAND_EXPIRED,
  RELAY_ERROR_CODES.PENDING_COMMAND_LIMIT,
]);

export type ListCommandOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; reason: 'unsupported' | 'invalid' }
  | { ok: false; reason: 'transport'; cause?: unknown };

/** Build the delivered-error set for one read-only command. */
export function unsupportedCommandErrors(
  command: string,
  invalidMessage = `invalid ${command} command`
): ReadonlySet<string> {
  return new Set([`unknown command: ${command}`, invalidMessage]);
}

/** Adapt a strict schema's `safeParse` into `runListCommand`'s parse callback. */
export function parseListCommandPayload<TData, TResult>(
  schema: { safeParse: (value: unknown) => { success: true; data: TData } | { success: false } },
  select: (data: TData) => TResult
): (raw: unknown) => { ok: true; value: TResult } | { ok: false } {
  return raw => {
    const parsed = schema.safeParse(raw);
    return parsed.success ? { ok: true, value: select(parsed.data) } : { ok: false };
  };
}

/**
 * Run one read-only command and classify its outcome without ever throwing.
 * `parse` returns `{ ok: false }` for a payload outside the strict schema; an
 * unexpected parse throw is captured as a `transport` failure.
 */
export async function runListCommand<T>(options: {
  send: () => Promise<unknown>;
  unsupportedDeliveredErrors: ReadonlySet<string>;
  parse: (raw: unknown) => { ok: true; value: T } | { ok: false };
}): Promise<ListCommandOutcome<T>> {
  let raw: unknown;
  try {
    raw = await options.send();
  } catch (error) {
    if (error instanceof CommandDeliveredError) {
      return options.unsupportedDeliveredErrors.has(error.message)
        ? { ok: false, reason: 'unsupported' }
        : { ok: false, reason: 'transport', cause: error };
    }
    if (error instanceof UserWebCommandError) {
      return RETRYABLE_RELAY_CODES.has(error.code)
        ? { ok: false, reason: 'transport', cause: error }
        : { ok: false, reason: 'unsupported' };
    }
    return { ok: false, reason: 'transport', cause: error };
  }

  try {
    const parsed = options.parse(raw);
    return parsed.ok ? { ok: true, value: parsed.value } : { ok: false, reason: 'invalid' };
  } catch (error) {
    return { ok: false, reason: 'transport', cause: error };
  }
}
