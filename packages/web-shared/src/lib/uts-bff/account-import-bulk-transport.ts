import 'server-only';
import {
  ACCOUNT_IMPORT_BATCH_MAX_ACCOUNTS,
  ACCOUNT_IMPORT_BATCH_MAX_BYTES,
  UTS_ACCOUNT_IMPORT_BATCH_PATH,
  UTS_ACCOUNT_IMPORT_SCOPE,
  UTS_INTERNAL_AUDIENCE,
  validateAccountImportBatchAnswer,
  type AccountImportBatchAnswer,
} from '@kilocode/uts-contracts';

const MAX_RESPONSE_BYTES = 128 * 1024;
const HTTP_BUDGET_MS = 15_000;

export type UtsBulkDelivery =
  | { kind: 'not_started' }
  | { kind: 'answered'; answer: AccountImportBatchAnswer; retryAfterMs: number }
  | {
      kind: 'unavailable';
      reason:
        | 'mint_failed'
        | 'http_status'
        | 'invalid_receipt'
        | 'transport_error'
        | 'http_timeout'
        | 'work_budget';
      status: number | null;
      retryAfterMs: number;
    };

export type UtsBulkSend = (
  request: { body: string; accounts: ReadonlyArray<{ app_user_id: string }> },
  beforeStart: (deadline: AbortSignal) => Promise<number | null>,
  deadline: AbortSignal
) => Promise<UtsBulkDelivery>;

function retryAfterMs(value: string | null): number {
  if (value === null) return 0;
  if (/^\d+$/.test(value)) return Math.min(Number(value), 2_147_483_647) * 1_000;
  const date = new Date(value);
  return date.toUTCString() === value ? Math.max(0, date.getTime() - Date.now()) : 0;
}

async function readReply(response: Response): Promise<unknown> {
  if (response.body === null) return null;
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        try {
          return JSON.parse(text + decoder.decode());
        } catch {
          return null;
        }
      }
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) return null;
      try {
        text += decoder.decode(value, { stream: true });
      } catch {
        return null;
      }
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

export function createUtsBulkImportTransport({
  issuer,
  mint,
  fetchImpl = fetch,
}: {
  issuer: string;
  mint: (request: {
    audience: typeof UTS_INTERNAL_AUDIENCE;
    scope: typeof UTS_ACCOUNT_IMPORT_SCOPE;
  }) => Promise<string>;
  fetchImpl?: typeof fetch;
}): UtsBulkSend {
  const url = new URL(UTS_ACCOUNT_IMPORT_BATCH_PATH, issuer);
  return async ({ body, accounts }, beforeStart, budget) => {
    if (
      accounts.length === 0 ||
      accounts.length > ACCOUNT_IMPORT_BATCH_MAX_ACCOUNTS ||
      new Set(accounts.map(account => account.app_user_id)).size !== accounts.length
    )
      throw new Error('Invalid Web UTS bulk dispatch count');
    if (Buffer.byteLength(body) > ACCOUNT_IMPORT_BATCH_MAX_BYTES) {
      throw new Error('Invalid Web UTS bulk dispatch size');
    }

    let token: string;
    const mintDeadline = AbortSignal.any([budget, AbortSignal.timeout(HTTP_BUDGET_MS)]);
    if (mintDeadline.aborted) return { kind: 'not_started' };
    const expired = Promise.withResolvers<null>();
    const onAbort = () => expired.resolve(null);
    mintDeadline.addEventListener('abort', onAbort, { once: true });
    try {
      const result = await Promise.race([
        mint({ audience: UTS_INTERNAL_AUDIENCE, scope: UTS_ACCOUNT_IMPORT_SCOPE }),
        expired.promise,
      ]);
      if (result === null || mintDeadline.aborted) return { kind: 'not_started' };
      token = result;
    } catch {
      return { kind: 'unavailable', reason: 'mint_failed', status: null, retryAfterMs: 0 };
    } finally {
      mintDeadline.removeEventListener('abort', onAbort);
    }

    // Gate exceptions deliberately propagate (they are database failures, not receiver errors).
    // No other awaited preparation may go between this last check and fetch.
    const request = {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body,
      redirect: 'error' as const,
    };
    if (budget.aborted) return { kind: 'not_started' };
    const allowedUntil = await beforeStart(budget);
    if (allowedUntil === null || budget.aborted || performance.now() > allowedUntil)
      return { kind: 'not_started' };
    // Use a fresh network budget after pacing, rather than expiring a request before it starts.
    const httpDeadline = AbortSignal.timeout(HTTP_BUDGET_MS);
    const signal = AbortSignal.any([budget, httpDeadline]);
    let status: number | null = null;
    let delay = 0;
    try {
      const response = await fetchImpl(url, { ...request, signal });
      status = response.status;
      delay = retryAfterMs(response.headers.get('Retry-After'));
      if (status === 200) {
        const answer = validateAccountImportBatchAnswer(accounts, await readReply(response));
        if (answer !== undefined) return { kind: 'answered', answer, retryAfterMs: delay };
        return { kind: 'unavailable', reason: 'invalid_receipt', status, retryAfterMs: delay };
      }
      void response.body?.cancel().catch(() => undefined);
      return { kind: 'unavailable', reason: 'http_status', status, retryAfterMs: delay };
    } catch (error) {
      const reason =
        !signal.aborted || error !== signal.reason
          ? 'transport_error'
          : budget.aborted && signal.reason === budget.reason
            ? 'work_budget'
            : 'http_timeout';
      return { kind: 'unavailable', reason, status, retryAfterMs: delay };
    }
  };
}
