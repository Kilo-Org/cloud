import type { AuditBatch, AuditEvent } from '@kilocode/sts-contracts';
import { env as bindings } from 'cloudflare:workers';
import { vi } from 'vitest';
import { z } from 'zod';
import type { Env } from '../src/env';

export const env = bindings as unknown as Env;

export const STREAM = 'sts:production:bundle:o11y';
/** Index of the next non-trivia character, skipping whitespace and JSONC comments. */
function nextJsoncToken(source: string, start: number): number {
  let index = start;
  while (index < source.length) {
    const char = source.charAt(index);
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (char === '/' && source[index + 1] === '/') {
      index += 2;
      while (index < source.length && source[index] !== '\n') index += 1;
      continue;
    }
    if (char === '/' && source[index + 1] === '*') {
      index += 2;
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) {
        index += 1;
      }
      if (index < source.length) index += 2;
      continue;
    }
    return index;
  }
  return source.length;
}

/** Parses JSONC (comments and trailing commas) without altering string contents. */
export function parseJsonc(source: string): unknown {
  let out = '';
  let inString = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source.charAt(i);
    if (inString) {
      out += char;
      if (char === '\\') {
        out += source[i + 1] ?? '';
        i += 1;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      continue;
    }
    if (char === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (char === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    if (char === ',') {
      const next = source[nextJsoncToken(source, i + 1)];
      if (next === '}' || next === ']') continue;
    }
    out += char;
  }
  return JSON.parse(out);
}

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

export function axiomOk(request?: CapturedRequest): Response {
  return Response.json({ ingested: requestBodyOf(request).length, failed: 0 });
}

export function requestBodyOf(request: CapturedRequest | undefined): unknown[] {
  if (!request?.body) return [];
  return JSON.parse(request.body) as unknown[];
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

/** The text of every page posted, in order. */
export function pageTexts(requests: CapturedRequest[]): string[] {
  return requests
    .filter(request => request.url === SLACK_WEBHOOK)
    .map(request => PageSchema.parse(JSON.parse(request.body ?? '{}')).text);
}

export function axiomRequests(requests: CapturedRequest[]): CapturedRequest[] {
  return requests.filter(request => request.url.startsWith('https://axiom.test/'));
}

const IngestSchema = z.array(z.object({ id: z.string() }));

export function eventIds(request: CapturedRequest): string[] {
  return IngestSchema.parse(requestBodyOf(request)).map(event => event.id);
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
