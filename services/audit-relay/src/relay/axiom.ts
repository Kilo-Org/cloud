import type { AuditEvent } from '@kilocode/sts-contracts';
import { z } from 'zod';
import { errorName } from './error-name';
import { timedFetch } from './timed-fetch';

export type AxiomIngestConfig = { url: string; dataset: string; token: string };

/**
 * `unavailable`: transient (network, no answer within `AXIOM_INGEST_TIMEOUT_MS`, 5xx, 408, 429,
 * and 401/403, which follow a token rotation until the secrets client revalidates, at most
 * 240 s). `refused`: any other 4xx, such as a missing or renamed dataset (404); it is about the
 * destination, not the payload.
 * `payload_rejected`: 400, 413 or 422, the statuses about the request body.
 * `receipt`/`partial`: a 2xx answer whose receipt is unreadable or does not prove every event
 * ingested. The caller retries; nothing may be acked from a 2xx alone.
 */
export type AxiomIngestResult =
  | { kind: 'ok' }
  | { kind: 'unavailable'; detail: string }
  | { kind: 'refused'; status: number }
  | { kind: 'payload_rejected'; status: number }
  | { kind: 'receipt'; detail: string }
  | { kind: 'partial'; detail: string };

/** Bound both the request and the receipt read so a slow sink leaves delivery to Queues. */
export const AXIOM_INGEST_TIMEOUT_MS = 3_000;

/** A receipt above this is not a usable answer; it is never read whole. */
export const AXIOM_RECEIPT_MAX_BYTES = 64 * 1024;

const TRANSIENT_STATUSES = new Set([401, 403, 408, 429]);
const PAYLOAD_STATUSES = new Set([400, 413, 422]);

const AxiomReceiptSchema = z.object({
  ingested: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
});

/** Reads a response body up to `limit` bytes; null once it is larger or could not be read. */
async function readBoundedText(response: Response, limit: number): Promise<string | null> {
  const declared = response.headers.get('content-length');
  if (declared !== null && Number(declared) > limit) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (response.body === null) return '';
  const stream: ReadableStream<unknown> = response.body;
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      if (!(value instanceof Uint8Array)) {
        await reader.cancel();
        return null;
      }
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * The hot copy. Events keep their `id` so a downstream reader can dedupe at-least-once delivery;
 * `_time` is Axiom's event-time field and comes from the CloudEvents `time`. A 2xx is not enough:
 * its receipt must carry `failed` 0 and `ingested` equal to the event count.
 */
export async function ingestAuditEvents(
  config: AxiomIngestConfig,
  events: readonly AuditEvent[],
  http: typeof fetch,
  fromSeq?: number
): Promise<AxiomIngestResult> {
  // The Axiom copy carries the producer sequence (`seq`, fromSeq + index) so a reader
  // can prove per-stream coverage up to a sequence; the R2 archive keeps the originals.
  const body = events.map((event, index) => ({
    ...event,
    _time: event.time,
    ...(fromSeq === undefined ? {} : { seq: fromSeq + index }),
  }));
  try {
    return await timedFetch(
      http,
      `${config.url}/v1/datasets/${encodeURIComponent(config.dataset)}/ingest`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${config.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      },
      AXIOM_INGEST_TIMEOUT_MS,
      'Axiom ingest',
      response => readReceipt(response, events.length)
    );
  } catch (error) {
    return { kind: 'unavailable', detail: errorName(error) };
  }
}

async function readReceipt(response: Response, eventCount: number): Promise<AxiomIngestResult> {
  if (!response.ok) {
    await response.body?.cancel();
    if (TRANSIENT_STATUSES.has(response.status) || response.status >= 500) {
      return { kind: 'unavailable', detail: `http_${response.status}` };
    }
    if (PAYLOAD_STATUSES.has(response.status)) {
      return { kind: 'payload_rejected', status: response.status };
    }
    return { kind: 'refused', status: response.status };
  }

  const text = await readBoundedText(response, AXIOM_RECEIPT_MAX_BYTES);
  if (text === null) return { kind: 'receipt', detail: 'too_large' };
  let receipt: unknown;
  try {
    receipt = JSON.parse(text);
  } catch {
    return { kind: 'receipt', detail: 'unparseable' };
  }
  const parsed = AxiomReceiptSchema.safeParse(receipt);
  if (!parsed.success) return { kind: 'receipt', detail: 'counts_missing' };
  if (parsed.data.failed > 0) return { kind: 'partial', detail: `failed_${parsed.data.failed}` };
  if (parsed.data.ingested !== eventCount) {
    return { kind: 'partial', detail: `ingested_${parsed.data.ingested}_of_${eventCount}` };
  }
  return { kind: 'ok' };
}
