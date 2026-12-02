import {
  ACCOUNT_IMPORT_BATCH_MAX_BYTES,
  type AccountImportBatchAnswer,
  AccountImportBatchRequestSchema,
} from '@kilocode/uts-contracts';
import { readBoundedText } from '../request-body';
import { jsonResponse } from '../responses';
import type { BulkImportDeps } from './bulk-readiness';
import { runAccountImport } from './operations';

const REQUEST_TIMEOUT_MS = 15_000;
export const BATCH_RETRY_SECONDS = 30;
const RETRY_HEADERS = { 'Retry-After': String(BATCH_RETRY_SECONDS), 'Cache-Control': 'no-store' };

export async function handleAccountImportBatch(
  request: Request,
  authorize: () => Promise<Response | string>,
  bulk: BulkImportDeps | null | undefined
): Promise<Response> {
  const controller = new AbortController();
  const signal = AbortSignal.any([request.signal, controller.signal]);
  const unavailable = () => jsonResponse({ error: 'temporarily_unavailable' }, 503, RETRY_HEADERS);
  if (signal.aborted) return unavailable();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const { promise: aborted, resolve } = Promise.withResolvers<Response>();
  const onAbort = () => {
    console.info(
      JSON.stringify({
        event: 'uts.accounts.import_batch_stopped',
        reason: controller.signal.aborted ? 'deadline' : 'client_abort',
      })
    );
    resolve(unavailable());
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([aborted, receive()]);
  } catch {
    if (!signal.aborted)
      console.error(JSON.stringify({ event: 'uts.accounts.import_batch_failed' }));
    return unavailable();
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }

  async function receive(): Promise<Response> {
    const workload = await authorize();
    signal.throwIfAborted();
    if (typeof workload !== 'string') return workload;
    const notReady = () => jsonResponse({ error: 'bulk_import_not_ready' }, 503, RETRY_HEADERS);
    if (!bulk) return notReady();

    const tooLarge = () => jsonResponse({ error: 'payload_too_large' }, 413);
    if (Number(request.headers.get('Content-Length')) > ACCOUNT_IMPORT_BATCH_MAX_BYTES) {
      return tooLarge();
    }
    let body: unknown;
    try {
      const text = await readBoundedText(request.body, ACCOUNT_IMPORT_BATCH_MAX_BYTES, signal);
      if (text === null) return tooLarge();
      body = JSON.parse(text);
    } catch {
      signal.throwIfAborted();
      return jsonResponse({ error: 'invalid_request' }, 400);
    }
    const parsed = AccountImportBatchRequestSchema.safeParse(body);
    if (!parsed.success) return jsonResponse({ error: 'invalid_request' }, 400);

    const response = await bulk.withBatch(signal, async connectedSubjects => {
      const results: AccountImportBatchAnswer['results'] = [];
      // Each call checks and consumes its admission in its own import transaction.
      // A request-wide failure has no receipt: replay only this batch, by its original app ids.
      for (const { enrollment, ...account } of parsed.data.accounts) {
        signal.throwIfAborted();
        const result = await runAccountImport(connectedSubjects, account, workload, {
          enrollment,
          requireEnrollment: true,
        });
        if (result.outcome === 'not_ready') return notReady();
        if (result.outcome === 'invalid_request') return unavailable();
        // A hold, a lock wait or another item-local failure must not turn healthy siblings
        // into a batch-wide retry. Readiness expiry alone stops the whole request.
        if (result.outcome === 'unavailable') {
          results.push({
            app_user_id: account.app_user_id,
            outcome: 'retry_later',
            error:
              result.writeState === 'not_started'
                ? 'item_not_started'
                : result.writeState === 'rolled_back'
                  ? 'item_rolled_back'
                  : 'item_unavailable',
          });
          continue;
        }
        results.push({ app_user_id: account.app_user_id, ...result });
      }
      signal.throwIfAborted();
      return jsonResponse({ results } satisfies AccountImportBatchAnswer, 200, {
        'Cache-Control': 'no-store',
      });
    });
    return response ?? notReady();
  }
}
