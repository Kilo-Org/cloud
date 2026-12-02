import 'server-only';
import {
  ACCOUNT_IMPORT_BATCH_MAX_ACCOUNTS,
  ACCOUNT_IMPORT_BATCH_MAX_BYTES,
  AuthorityImportAdmissionAnswerSchema,
  UTS_AUTHORITY_IMPORT_ADMISSION_PATH,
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
  | { kind: 'fenced' }
  | { kind: 'admission_refused' }
  | { kind: 'answered'; answer: AccountImportBatchAnswer; retryAfterMs: number }
  | {
      kind: 'unavailable';
      credentialStarted: boolean;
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

export type UtsBulkAdmission = {
  epoch: string;
  subject: string;
  sourceVersion: number;
  snapshotDigest: string;
};

export type UtsBulkSend = (
  request: {
    accounts: ReadonlyArray<{ app_user_id: string; encoded: string }>;
    admissions?: readonly UtsBulkAdmission[];
    preparedUntil: number;
  },
  beforeStart: (
    deadline: AbortSignal,
    admitted?: readonly number[]
  ) => Promise<number | null | 'fence'>,
  deadline: AbortSignal,
  canReserve?: () => Promise<boolean | 'fence'>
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
  const admissionUrl = new URL(UTS_AUTHORITY_IMPORT_ADMISSION_PATH, issuer);
  return async ({ accounts, admissions, preparedUntil }, beforeStart, budget, canReserve) => {
    if (
      accounts.length === 0 ||
      accounts.length > ACCOUNT_IMPORT_BATCH_MAX_ACCOUNTS ||
      new Set(accounts.map(account => account.app_user_id)).size !== accounts.length
    )
      throw new Error('Invalid Web UTS bulk dispatch count');
    const bytes = accounts.reduce(
      (total, account, index) => total + Buffer.byteLength(account.encoded) + Number(index > 0),
      '{"accounts":[]}'.length
    );
    if (bytes > ACCOUNT_IMPORT_BATCH_MAX_BYTES) {
      throw new Error('Invalid Web UTS bulk dispatch size');
    }
    if (
      admissions?.length &&
      (admissions.length !== accounts.length ||
        admissions.some((ref, i) => ref.subject !== accounts[i].app_user_id))
    )
      throw new Error('Invalid Web UTS admission subjects');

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
      return {
        kind: 'unavailable',
        credentialStarted: false,
        reason: 'mint_failed',
        status: null,
        retryAfterMs: 0,
      };
    } finally {
      mintDeadline.removeEventListener('abort', onAbort);
    }

    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    if (budget.aborted || performance.now() >= preparedUntil) return { kind: 'not_started' };
    let admitted: number[] | undefined;
    if (admissions?.length) {
      const reservation = await canReserve?.();
      if (reservation === 'fence') return { kind: 'fenced' };
      if (reservation === false) return { kind: 'not_started' };
      if (budget.aborted || performance.now() >= preparedUntil) return { kind: 'not_started' };
      const signal = AbortSignal.any([budget, AbortSignal.timeout(HTTP_BUDGET_MS)]);
      try {
        const response = await fetchImpl(admissionUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({ admissions }),
          redirect: 'error',
          signal,
        });
        const status = response.status;
        const delay = retryAfterMs(response.headers.get('Retry-After'));
        if (status !== 200) {
          void response.body?.cancel().catch(() => undefined);
          return {
            kind: 'unavailable',
            credentialStarted: false,
            reason: 'http_status',
            status,
            retryAfterMs: delay,
          };
        }
        const receipt = AuthorityImportAdmissionAnswerSchema.safeParse(
          await readReply(response)
        ).data;
        if (
          receipt?.results.length !== admissions.length ||
          !receipt.results.every((result, index) => {
            const ref = admissions[index];
            return (
              result.epoch === ref.epoch &&
              result.subject === ref.subject &&
              result.sourceVersion === ref.sourceVersion &&
              result.snapshotDigest === ref.snapshotDigest
            );
          })
        ) {
          return {
            kind: 'unavailable',
            credentialStarted: false,
            reason: 'invalid_receipt',
            status,
            retryAfterMs: delay,
          };
        }
        if (receipt.results.some(result => result.outcome !== 'admitted')) {
          admitted = receipt.results.flatMap((result, index) =>
            result.outcome === 'admitted' ? [index] : []
          );
        }
      } catch (error) {
        const reason =
          !signal.aborted || error !== signal.reason
            ? 'transport_error'
            : budget.aborted && signal.reason === budget.reason
              ? 'work_budget'
              : 'http_timeout';
        return {
          kind: 'unavailable',
          credentialStarted: false,
          reason,
          status: null,
          retryAfterMs: 0,
        };
      }
    }

    if (admitted?.length === 0) return { kind: 'admission_refused' };
    const selected = admitted ? admitted.map(index => accounts[index]) : accounts;
    const credentialBody = `{"accounts":[${selected.map(item => item.encoded).join(',')}]}`;
    if (budget.aborted || performance.now() >= preparedUntil) return { kind: 'not_started' };
    const allowedUntil = await beforeStart(budget, admitted);
    if (allowedUntil === 'fence') return { kind: 'fenced' };
    if (allowedUntil === null) return { kind: 'not_started' };
    const request = {
      method: 'POST',
      headers,
      body: credentialBody,
      redirect: 'error' as const,
    };
    // Use a fresh network budget after pacing, rather than expiring a request before it starts.
    const httpDeadline = AbortSignal.timeout(HTTP_BUDGET_MS);
    const signal = AbortSignal.any([budget, httpDeadline]);
    let status: number | null = null;
    let delay = 0;
    try {
      if (signal.aborted || performance.now() >= Math.min(preparedUntil, allowedUntil))
        return { kind: 'not_started' };
      const response = await fetchImpl(url, { ...request, signal });
      status = response.status;
      delay = retryAfterMs(response.headers.get('Retry-After'));
      if (status === 200) {
        const answer = validateAccountImportBatchAnswer(selected, await readReply(response));
        if (answer !== undefined) return { kind: 'answered', answer, retryAfterMs: delay };
        return {
          kind: 'unavailable',
          credentialStarted: true,
          reason: 'invalid_receipt',
          status,
          retryAfterMs: delay,
        };
      }
      void response.body?.cancel().catch(() => undefined);
      return {
        kind: 'unavailable',
        credentialStarted: true,
        reason: 'http_status',
        status,
        retryAfterMs: delay,
      };
    } catch (error) {
      const reason =
        !signal.aborted || error !== signal.reason
          ? 'transport_error'
          : budget.aborted && signal.reason === budget.reason
            ? 'work_budget'
            : 'http_timeout';
      return { kind: 'unavailable', credentialStarted: true, reason, status, retryAfterMs: delay };
    }
  };
}
