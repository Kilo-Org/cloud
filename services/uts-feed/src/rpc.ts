import { disposeRpcResult, withRpcResult } from '@kilocode/uts-contracts';

type SafeParseSchema<T> = {
  safeParse(input: unknown): { success: true; data: T } | { success: false };
};

/**
 * One timed RPC call to a mint Worker binding, validated against `schema` and disposed exactly
 * once. A call that throws answers `failed`, one that answers after `timeoutMs` answers
 * `timed_out` (its late result is only disposed), and one whose answer fails `schema` answers
 * `invalid`. Each outcome logs `${event}.failed`, `${event}.timed_out` or
 * `${event}.invalid_answer`, as the readers that call this logged before it was shared.
 */
export type TimedRpcResult<T> =
  | { status: 'ok'; data: T }
  | { status: 'failed' }
  | { status: 'timed_out' }
  | { status: 'invalid' };

const TIMED_OUT = Symbol('timed out');

export async function timedRpcCall<T>(
  call: () => Promise<unknown>,
  schema: SafeParseSchema<T>,
  timeoutMs: number,
  event: string
): Promise<TimedRpcResult<T>> {
  const pending = Promise.try(call);
  const timer = Promise.withResolvers<typeof TIMED_OUT>();
  const handle = setTimeout(() => timer.resolve(TIMED_OUT), timeoutMs);
  let result: unknown;
  try {
    result = await Promise.race([pending, timer.promise]);
  } catch (error) {
    console.error(JSON.stringify({ event: `${event}.failed`, error: String(error) }));
    return { status: 'failed' };
  } finally {
    clearTimeout(handle);
  }
  if (result === TIMED_OUT) {
    console.error(JSON.stringify({ event: `${event}.timed_out` }));
    void pending.then(disposeRpcResult, () => undefined);
    return { status: 'timed_out' };
  }
  // The parse copies the plain data out; the result is then disposed, whatever the parse said.
  const parsed = withRpcResult(result, raw => schema.safeParse(raw));
  if (!parsed.success) {
    console.error(JSON.stringify({ event: `${event}.invalid_answer` }));
    return { status: 'invalid' };
  }
  return { status: 'ok', data: parsed.data };
}
