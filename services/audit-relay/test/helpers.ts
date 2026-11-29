import type { AuditBatch, AuditEvent } from '@kilocode/sts-contracts';
import { runInDurableObject } from 'cloudflare:test';
import { env as bindings } from 'cloudflare:workers';
import { vi } from 'vitest';
import { z } from 'zod';
import type { HotStoreGap, StreamDO } from '../src/dos/StreamDO';
import type { PassResult, VerifierDO, VerifyPassKind } from '../src/dos/VerifierDO';
import type { Env } from '../src/env';
import { operatorPageText, runbookUrl, type RunbookAnchor } from '../src/page';
import { archiveObjectKey, readArchivedObject, type ArchivedBatch } from '../src/relay/archive';

export const env = bindings as unknown as Env;

export const STREAM = 'sts:production:bundle:o11y';

/** A stream name no other test shares, so Durable Object state never leaks between tests. */
export function uniqueStream(label: string): string {
  return `${STREAM}-${label}-${crypto.randomUUID()}`;
}

export function auditEvent(seq: number): AuditEvent {
  return {
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: 'kilo:sts:production',
    type: 'ai.kilo.sts.bundle.delivered',
    time: new Date(Date.UTC(2026, 10, 25, 10, 0, seq % 60)).toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: 6003,
      activityId: 2,
      outcome: 'success',
      actor: { kind: 'workload', id: 'sts' },
      attributes: { seq },
    },
  };
}

export function auditBatch(fromSeq: number, toSeq: number, stream = STREAM): AuditBatch {
  return {
    schemaVersion: 1,
    stream,
    fromSeq,
    toSeq,
    events: Array.from({ length: toSeq - fromSeq + 1 }, (_, index) => auditEvent(fromSeq + index)),
  };
}

export type CapturedRequest = { url: string; body: string | null };

/** A `fetch` replacement that records each request and answers through `respond`. */
export function recordingFetch(
  respond: (request: CapturedRequest) => Response | Promise<Response>
): { impl: typeof fetch; requests: CapturedRequest[] } {
  const requests: CapturedRequest[] = [];
  const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const body = typeof init?.body === 'string' ? init.body : null;
    const request = { url, body };
    requests.push(request);
    return respond(request);
  };
  return { impl, requests };
}

export function axiomOk(): Response {
  return new Response('{}', { status: 200 });
}

export function requestBodyOf(request: CapturedRequest | undefined): unknown[] {
  if (!request?.body) return [];
  return JSON.parse(request.body) as unknown[];
}

/** The archived object for `stream` at `toSeq`; fails the test when it is absent or corrupt. */
export async function readArchived(stream: string, toSeq: number): Promise<ArchivedBatch> {
  const read = await readArchivedObject(env.AUDIT_ARCHIVE, archiveObjectKey(stream, toSeq));
  if (read.kind !== 'ok') throw new Error(`archive object ${stream}@${toSeq} is ${read.kind}`);
  return read.object;
}

/** Every key under `prefix`, following R2's cursor until the listing is complete. */
export async function listObjectKeys(prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.AUDIT_ARCHIVE.list({ prefix, cursor, limit: 1000 });
    for (const object of page.objects) keys.push(object.key);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return keys;
}

/** The paging webhook the test config's local secrets name. */
export const SLACK_WEBHOOK = 'https://hooks.slack.test/audit-relay';

/**
 * Freezes only the JS Date clock ahead of the native clock. Workerd then keeps even immediate
 * alarms in the future while a test explicitly drives the real handler with
 * `runDurableObjectAlarm`. Timer-based assertions and fetch deadlines still use real timers.
 */
export function freezeClock(offsetMs = 60 * 60 * 1000): void {
  vi.useFakeTimers({ now: Date.now() + offsetMs, toFake: ['Date'] });
}

const PageSchema = z.object({ text: z.string() });
const IngestSchema = z.array(z.object({ id: z.string() }));

/** The exact `bot: ` text a page posts for an issue, its next step and its runbook anchor. */
export function page(message: string, nextStep: string, anchor: RunbookAnchor): string {
  return `bot: ${operatorPageText(message, nextStep, anchor)}`;
}

/** The exact suffix every page must carry: its next step and the runbook section for it. */
export function pageAction(nextStep: string, anchor: RunbookAnchor): string {
  return ` — next: ${nextStep} — runbook: ${runbookUrl(anchor)}`;
}

/** The text of every page posted, in order. */
export function pageTexts(requests: CapturedRequest[]): string[] {
  return requests
    .filter(request => request.url === SLACK_WEBHOOK)
    .map(request => PageSchema.parse(JSON.parse(request.body ?? '{}')).text);
}

export function axiomRequests(requests: CapturedRequest[]): CapturedRequest[] {
  return requests.filter(request => request.url.startsWith('https://api.axiom.co/'));
}

/** The event ids one Axiom ingest request carried. */
export function eventIds(request: CapturedRequest): string[] {
  return IngestSchema.parse(JSON.parse(request.body ?? '[]')).map(event => event.id);
}

/** A stream's owed hot-copy rows, then its parked ones, each oldest first, read from storage. */
export async function hotRows(
  stub: DurableObjectStub<StreamDO>,
  limit = 1000
): Promise<HotStoreGap[]> {
  return runInDurableObject(stub, async (_instance, state) => {
    const [owed, parked] = await Promise.all([
      state.storage.list<HotStoreGap>({ prefix: 'hot_copy:', limit }),
      state.storage.list<HotStoreGap>({ prefix: 'hot_copy_parked:', limit }),
    ]);
    return [...owed.values(), ...parked.values()];
  });
}

/** A held out-of-order batch as the test reads it back; the envelope bytes stay in storage. */
type PendingRowView = {
  fromSeq: number;
  toSeq: number;
  stream: string;
  digest: string;
  admittedAt: number;
};

/** A stream's held out-of-order batches, oldest first, straight from the pending rows. */
export async function pendingRows(stub: DurableObjectStub<StreamDO>): Promise<PendingRowView[]> {
  return runInDurableObject(stub, async (_instance, state) => [
    ...(await state.storage.list<PendingRowView>({ prefix: 'pending:' })).values(),
  ]);
}

/** A dead-letter backup row as a test reads it back, bytes included. */
export type BackupRowView = {
  key: string;
  bytes: Uint8Array;
  retry: { attempts: number; notBefore: number; stage: string | null; stuck: boolean };
};

/** An object's dead-letter backup rows that still owe their R2 write, in key order. */
export async function backupRows(stub: DurableObjectStub<StreamDO>): Promise<BackupRowView[]> {
  return runInDurableObject(stub, async (_instance, state) => [
    ...(await state.storage.list<BackupRowView>({ prefix: 'dead_letter_backup:' })).values(),
  ]);
}

/**
 * Records every console line the Worker and its objects write while a test runs (they share the
 * test's isolate), with the `event` names of the structured ones.
 */
export function captureLogs(): { lines: string[]; events: () => string[] } {
  const lines: string[] = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
  }
  const EventLine = z.object({ event: z.string() });
  const events = () =>
    lines.flatMap(line => {
      try {
        const parsed = EventLine.safeParse(JSON.parse(line));
        return parsed.success ? [parsed.data.event] : [];
      } catch {
        return [];
      }
    });
  return { lines, events };
}

/**
 * Fills a stream's pending store to `rows` batches, as a long outage would, so a test can exercise
 * the caps without sending that many messages. The writes are chunked; the counters match them.
 */
export async function seedPendingRows(
  stub: DurableObjectStub<StreamDO>,
  stream: string,
  rows: number
): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    for (let start = 0; start < rows; start += 100) {
      const entries: Record<string, unknown> = {};
      for (let index = start; index < Math.min(start + 100, rows); index += 1) {
        const fromSeq = 10_000 + index;
        entries[`pending:${String(fromSeq).padStart(12, '0')}`] = {
          stream,
          fromSeq,
          toSeq: fromSeq,
          digest: 'seed',
          envelope: new Uint8Array([1]),
          admittedAt: Date.now(),
        };
      }
      await state.storage.put(entries);
    }
    await state.storage.put('pending_counters', { rows, bytes: rows });
  });
}

export type VerifierState = {
  running: VerifyPassKind[];
  lastVerifiedCheckpoint: string | null;
  daily: PassResult | null;
  full: PassResult | null;
};

/** The verifier's running passes, anchor and last results, read from its storage. */
export async function verifierStatus(stub: DurableObjectStub<VerifierDO>): Promise<VerifierState> {
  return runInDurableObject(stub, async (_instance, state) => {
    const storage = state.storage;
    const running: VerifyPassKind[] = [];
    if (await storage.get('pass:daily')) running.push('daily');
    if (await storage.get('pass:full')) running.push('full');
    return {
      running,
      lastVerifiedCheckpoint: (await storage.get<string>('verified_checkpoint')) ?? null,
      daily: (await storage.get<PassResult>('last:daily')) ?? null,
      full: (await storage.get<PassResult>('last:full')) ?? null,
    };
  });
}
