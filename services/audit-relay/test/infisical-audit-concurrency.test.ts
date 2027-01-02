import { describe, expect, it } from 'vitest';
import {
  createFetchBudget,
  fetchInfisicalAuditWindow,
  INFISICAL_AUDIT_MAX_WINDOW_BYTES,
  sanitizeInfisicalAuditLog,
} from '../src/relay/infisical-audit';

const BASE_URL = 'https://infisical.test';
const START = Date.parse('2026-12-08T13:00:00.000Z');
const MINUTE = 60_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

function rawLog(id: string, createdAt: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    createdAt,
    orgId: '00000000-0000-4000-8000-000000000001',
    projectId: 'project-1',
    projectName: 'Kilo',
    event: {
      type: 'get-secret',
      class: 'data-access',
      metadata: {
        environment: 'prod',
        secretPath: '/db',
        secretKey: 'DATABASE_URL',
        secretVersion: 3,
      },
    },
    actor: { type: 'user', metadata: { userId: 'user-1' } },
    ...overrides,
  };
}

type FixtureEntry = { raw: ReturnType<typeof rawLog>; at: number };

function entry(index: number, at: number, projectName?: string): FixtureEntry {
  const id = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
  const overrides = projectName === undefined ? {} : { projectName };
  return { raw: rawLog(id, new Date(at).toISOString(), overrides), at };
}

type ControlledRequest = {
  url: URL;
  start: number;
  end: number;
  offset: number;
  limit: number;
  aborted: boolean;
  settled: boolean;
  respond(response: Response): void;
  fail(error: unknown): void;
};

/** A deterministic fetch whose responses are released explicitly or by an auto-responder. */
function createControlledFetch() {
  const requests: ControlledRequest[] = [];
  const pending: ControlledRequest[] = [];
  const listeners = new Set<() => void>();
  let active = 0;
  let peak = 0;
  let autoResponder: ((request: ControlledRequest) => Response | undefined) | null = null;

  const notify = () => {
    for (const listener of [...listeners]) listener();
  };

  const waitFor = (predicate: () => boolean): Promise<void> => {
    if (predicate()) return Promise.resolve();
    return new Promise(resolve => {
      const check = () => {
        if (!predicate()) return;
        listeners.delete(check);
        resolve();
      };
      listeners.add(check);
    });
  };

  const http = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const signal = init?.signal ?? null;
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    }
    const request = {
      url,
      start: Date.parse(url.searchParams.get('startDate') ?? ''),
      end: Date.parse(url.searchParams.get('endDate') ?? ''),
      offset: Number(url.searchParams.get('offset') ?? '0'),
      limit: Number(url.searchParams.get('limit') ?? '1000'),
      aborted: false,
      settled: false,
    } as ControlledRequest;
    return new Promise<Response>((resolve, reject) => {
      let finished = false;
      let abortListener: (() => void) | null = null;
      const finish = (settle: () => void) => {
        if (finished) return;
        finished = true;
        request.settled = true;
        if (signal && abortListener) signal.removeEventListener('abort', abortListener);
        active -= 1;
        const index = pending.indexOf(request);
        if (index >= 0) pending.splice(index, 1);
        settle();
        notify();
      };
      request.respond = response => finish(() => resolve(response));
      request.fail = error => finish(() => reject(error));
      if (signal) {
        abortListener = () => {
          request.aborted = true;
          finish(() => reject(signal.reason ?? new DOMException('Aborted', 'AbortError')));
        };
        if (signal.aborted) {
          abortListener();
          return;
        }
        signal.addEventListener('abort', abortListener, { once: true });
      }
      active += 1;
      peak = Math.max(peak, active);
      requests.push(request);
      pending.push(request);
      notify();
      if (autoResponder) {
        const responder = autoResponder;
        queueMicrotask(() => {
          if (request.settled) return;
          const response = responder(request);
          if (response !== undefined) request.respond(response);
        });
      }
    });
  };

  const setAutoRespond = (
    responder: ((request: ControlledRequest) => Response | undefined) | null
  ) => {
    autoResponder = responder;
    if (responder === null) return;
    for (const request of [...pending]) {
      if (request.settled) continue;
      const response = responder(request);
      if (response !== undefined) request.respond(response);
    }
  };

  return {
    http,
    requests,
    pending,
    waitFor,
    setAutoRespond,
    get active() {
      return active;
    },
    get peak() {
      return peak;
    },
  };
}

function fixtureResponse(fixture: readonly FixtureEntry[]) {
  return (request: ControlledRequest): Response => {
    const matching = fixture.filter(entry => entry.at >= request.start && entry.at <= request.end);
    const logs = matching
      .slice(request.offset, request.offset + request.limit)
      .map(entry => entry.raw);
    return Response.json({ auditLogs: logs });
  };
}

function oversizedResponse(): Response {
  return new Response(null, {
    status: 200,
    headers: { 'content-length': String(MAX_RESPONSE_BYTES + 1) },
  });
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 30; index++) await Promise.resolve();
}

async function settlePendingResponses(): Promise<void> {
  await flushMicrotasks();
  await new Promise(resolve => setTimeout(resolve, 0));
  await flushMicrotasks();
}

const DUPLICATE_ID = '22222222-2222-4222-8222-222222222222';
const LEFT_ID = '11111111-1111-4111-8111-111111111111';
const RIGHT_ID = '33333333-3333-4333-8333-333333333333';

describe('Infisical audit window concurrent range fetching', () => {
  it('starts sibling ranges concurrently and deduplicates boundaries out of order', async () => {
    const controlled = createControlledFetch();
    const mid = START + 2 * MINUTE;
    const rootLogs = Array.from({ length: 1000 }, (_, index) => entry(index + 1, START + 1000).raw);
    const leftLogs = [
      rawLog(LEFT_ID, new Date(START + 2000).toISOString(), { projectName: 'left-range' }),
      rawLog(DUPLICATE_ID, new Date(mid + 500).toISOString(), { projectName: 'left-wins' }),
    ];
    const rightLogs = [
      rawLog(RIGHT_ID, new Date(START + 3 * MINUTE).toISOString(), { projectName: 'right-range' }),
      rawLog(DUPLICATE_ID, new Date(mid + 500).toISOString(), { projectName: 'right-loses' }),
    ];

    const promise = fetchInfisicalAuditWindow(
      BASE_URL,
      'token',
      new Date(START),
      new Date(START + 4 * MINUTE),
      controlled.http,
      createFetchBudget(10)
    );
    await controlled.waitFor(() => controlled.pending.length === 1);
    const root = controlled.pending[0];
    expect(root).toMatchObject({ start: START, end: START + 4 * MINUTE });
    root.respond(Response.json({ auditLogs: rootLogs }));

    await controlled.waitFor(() => controlled.pending.length >= 1);
    expect(controlled.requests).toHaveLength(3);
    expect(controlled.pending).toHaveLength(2);
    const left = controlled.pending.find(
      request => request.start === START && request.end === mid + 1000
    );
    const right = controlled.pending.find(
      request => request.start === mid && request.end === START + 4 * MINUTE
    );
    expect(left).toBeDefined();
    expect(right).toBeDefined();

    right?.respond(Response.json({ auditLogs: rightLogs }));
    await flushMicrotasks();
    left?.respond(Response.json({ auditLogs: leftLogs }));

    const result = await promise;
    expect(controlled.requests).toHaveLength(3);
    expect(result.logs.map(log => log.id)).toEqual([LEFT_ID, DUPLICATE_ID, RIGHT_ID]);
    expect(result.logs.find(log => log.id === DUPLICATE_ID)?.projectName).toBe('left-wins');
    const encoder = new TextEncoder();
    const expectedBytes = [...leftLogs, ...rightLogs].reduce((total, raw) => {
      const sanitized = sanitizeInfisicalAuditLog(raw);
      if (!sanitized.ok) throw new Error(`unexpected sanitize failure: ${sanitized.reason}`);
      return total + encoder.encode(JSON.stringify(sanitized.log)).byteLength + 1;
    }, 0);
    expect(result.bytes).toBe(expectedBytes);
  });

  it('bounds active requests on a deeper split tree and preserves exact request counts', async () => {
    const fixture = Array.from({ length: 8 * 500 }, (_, index) => {
      const leaf = Math.floor(index / 500);
      return entry(index + 1, START + leaf * MINUTE + 30_000);
    });
    const controlled = createControlledFetch();
    const responder = fixtureResponse(fixture);

    const promise = fetchInfisicalAuditWindow(
      BASE_URL,
      'token',
      new Date(START),
      new Date(START + 8 * MINUTE),
      controlled.http,
      createFetchBudget(100)
    );
    await controlled.waitFor(() => controlled.pending.length === 1);
    const root = controlled.pending[0];
    expect(root).toMatchObject({ start: START, end: START + 8 * MINUTE });
    root.respond(responder(root));

    await controlled.waitFor(() => controlled.pending.length === 2);
    const left240 = controlled.pending.find(
      request => request.start === START && request.end === START + 4 * MINUTE + 1000
    );
    const right240 = controlled.pending.find(
      request => request.start === START + 4 * MINUTE && request.end === START + 8 * MINUTE
    );
    expect(left240).toBeDefined();
    expect(right240).toBeDefined();
    left240?.respond(responder(left240));

    await controlled.waitFor(() => controlled.pending.length === 3);
    const left120a = controlled.pending.find(
      request => request.start === START && request.end === START + 2 * MINUTE + 1000
    );
    const left120b = controlled.pending.find(
      request => request.start === START + 2 * MINUTE && request.end === START + 4 * MINUTE + 1000
    );
    expect(left120a).toBeDefined();
    expect(left120b).toBeDefined();
    left120a?.respond(responder(left120a));

    await controlled.waitFor(() => controlled.pending.length === 4);
    expect(controlled.pending.map(request => `${request.start}:${request.end}`).sort()).toEqual(
      [
        `${START}:${START + MINUTE + 1000}`,
        `${START + MINUTE}:${START + 2 * MINUTE + 1000}`,
        `${START + 2 * MINUTE}:${START + 4 * MINUTE + 1000}`,
        `${START + 4 * MINUTE}:${START + 8 * MINUTE}`,
      ].sort()
    );
    left120b?.respond(responder(left120b));

    await controlled.waitFor(() => controlled.requests.length === 8);
    await flushMicrotasks();
    expect(controlled.pending).toHaveLength(4);
    expect(controlled.requests).toHaveLength(8);
    expect(
      controlled.requests.some(
        request => request.start === START + 3 * MINUTE && request.end === START + 4 * MINUTE + 1000
      )
    ).toBe(false);
    expect(controlled.peak).toBeLessThanOrEqual(4);
    expect(controlled.peak).toBe(4);

    controlled.setAutoRespond(responder);
    const result = await promise;
    expect(controlled.requests).toHaveLength(15);
    expect(result.logs).toHaveLength(4000);
    expect(result.logs.map(log => log.id)).toEqual(
      [...result.logs.map(log => log.id)].sort((left, right) => left.localeCompare(right))
    );
    expect(result.bytes).toBe(new TextEncoder().encode(result.jsonl).byteLength);
    expect(controlled.peak).toBeLessThanOrEqual(4);
  });

  it('shares the request and deadline budget across all concurrent branches', async () => {
    const fixture = Array.from({ length: 4000 }, (_, index) =>
      entry(index + 1, START + Math.floor((index * 4 * MINUTE) / 4000))
    );
    const responder = fixtureResponse(fixture);
    const controlled = createControlledFetch();
    const budget = createFetchBudget(3);
    const promise = fetchInfisicalAuditWindow(
      BASE_URL,
      'token',
      new Date(START),
      new Date(START + 4 * MINUTE),
      controlled.http,
      budget
    );

    await controlled.waitFor(() => controlled.pending.length === 1);
    const root = controlled.pending[0];
    root.respond(responder(root));
    await controlled.waitFor(() => controlled.pending.length === 2);
    const siblings = [...controlled.pending];
    expect(siblings).toHaveLength(2);
    for (const sibling of siblings) sibling.respond(responder(sibling));

    await expect(promise).rejects.toMatchObject({ stage: 'budget' });
    expect(controlled.requests).toHaveLength(3);
    expect(budget.requests).toBe(0);
    expect(controlled.active).toBe(0);
    expect(controlled.pending).toHaveLength(0);

    let deadlineRequests = 0;
    const deadlineHttp = async (): Promise<Response> => {
      deadlineRequests += 1;
      return Response.json({ auditLogs: [] });
    };
    await expect(
      fetchInfisicalAuditWindow(
        BASE_URL,
        'token',
        new Date(START),
        new Date(START + MINUTE),
        deadlineHttp,
        createFetchBudget(10, -1)
      )
    ).rejects.toMatchObject({ stage: 'budget' });
    expect(deadlineRequests).toBe(0);
  });

  it('rolls back only a failed attempt when a sibling commits during a retry', async () => {
    const leftFixture = Array.from({ length: 1000 }, (_, index) =>
      entry(index + 1, START + index * 50)
    );
    const rightEntry = entry(5000, START + 90_000);
    const fixture = [...leftFixture, rightEntry];
    const controlled = createControlledFetch();
    const responder = fixtureResponse(fixture);

    const promise = fetchInfisicalAuditWindow(
      BASE_URL,
      'token',
      new Date(START),
      new Date(START + 2 * MINUTE),
      controlled.http,
      createFetchBudget(50)
    );
    await controlled.waitFor(() => controlled.pending.length === 1);
    const root = controlled.pending[0];
    root.respond(responder(root));

    await controlled.waitFor(() => controlled.pending.length === 2);
    const left = controlled.pending.find(
      request => request.start === START && request.end === START + MINUTE + 1000
    );
    const right = controlled.pending.find(
      request => request.start === START + MINUTE && request.end === START + 2 * MINUTE
    );
    expect(left).toBeDefined();
    expect(right).toBeDefined();
    left?.respond(responder(left));

    await controlled.waitFor(() =>
      controlled.pending.some(
        request =>
          request.start === START &&
          request.end === START + MINUTE + 1000 &&
          request.offset === 1000
      )
    );
    const leftOversized = controlled.pending.find(request => request.offset === 1000);
    expect(leftOversized).toBeDefined();
    right?.respond(responder(right));
    await flushMicrotasks();
    leftOversized?.respond(oversizedResponse());

    await controlled.waitFor(() =>
      controlled.pending.some(
        request =>
          request.start === START &&
          request.end === START + MINUTE + 1000 &&
          request.offset === 0 &&
          request.limit === 500
      )
    );
    controlled.setAutoRespond(responder);
    const result = await promise;

    expect(controlled.requests).toHaveLength(8);
    expect(result.logs).toHaveLength(1001);
    expect(result.logs.some(log => log.id === rightEntry.raw.id)).toBe(true);
    expect(result.bytes).toBe(new TextEncoder().encode(result.jsonl).byteLength);
  });

  it('fails permanently when no split can shrink an oversized event and cancels in-flight work', async () => {
    const fixture = Array.from({ length: 2000 }, (_, index) =>
      entry(index + 1, START + Math.floor((index * 2 * MINUTE) / 2000))
    );
    const controlled = createControlledFetch();
    const budget = createFetchBudget(50);
    const responder = fixtureResponse(fixture);
    const promise = fetchInfisicalAuditWindow(
      BASE_URL,
      'token',
      new Date(START),
      new Date(START + 2 * MINUTE),
      controlled.http,
      budget
    );

    await controlled.waitFor(() => controlled.pending.length === 1);
    const root = controlled.pending[0];
    root.respond(responder(root));
    await controlled.waitFor(() => controlled.pending.length === 2);
    const left = controlled.pending.find(
      request => request.start === START && request.end === START + MINUTE + 1000
    );
    const right = controlled.pending.find(
      request => request.start === START + MINUTE && request.end === START + 2 * MINUTE
    );
    expect(left).toBeDefined();
    expect(right).toBeDefined();

    const limits: number[] = [];
    controlled.setAutoRespond(request => {
      if (request.start === START && request.end === START + MINUTE + 1000) {
        limits.push(request.limit);
        return oversizedResponse();
      }
      return undefined;
    });

    const outcome = await promise.then(
      value => ({ ok: true as const, value }),
      (reason: unknown) => ({ ok: false as const, reason })
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.reason).toMatchObject({ stage: 'size' });
    expect(limits).toEqual([1000, 500, 250, 125, 62, 31, 15, 7, 3, 1]);
    expect(controlled.requests).toHaveLength(12);
    expect(right?.aborted).toBe(true);
    expect(budget.requests).toBe(38);
    expect(controlled.pending).toHaveLength(0);
    expect(controlled.active).toBe(0);
  });

  it('surfaces the underlying failure after draining and cancelling sibling ranges', async () => {
    const fixture = Array.from({ length: 4000 }, (_, index) =>
      entry(index + 1, START + Math.floor((index * 4 * MINUTE) / 4000))
    );
    const responder = fixtureResponse(fixture);
    const controlled = createControlledFetch();
    const budget = createFetchBudget(10);
    const promise = fetchInfisicalAuditWindow(
      BASE_URL,
      'token',
      new Date(START),
      new Date(START + 4 * MINUTE),
      controlled.http,
      budget
    );

    await controlled.waitFor(() => controlled.pending.length === 1);
    const root = controlled.pending[0];
    root.respond(responder(root));
    await controlled.waitFor(() => controlled.pending.length === 2);
    const left240 = controlled.pending.find(
      request => request.start === START && request.end === START + 2 * MINUTE + 1000
    );
    const right240 = controlled.pending.find(
      request => request.start === START + 2 * MINUTE && request.end === START + 4 * MINUTE
    );
    expect(left240).toBeDefined();
    expect(right240).toBeDefined();
    right240?.respond(responder(right240));

    await controlled.waitFor(() => controlled.pending.length === 3);
    const leaves = controlled.pending.filter(request => request.start >= START + 2 * MINUTE);
    expect(leaves).toHaveLength(2);
    left240?.respond(new Response('', { status: 500 }));

    await expect(promise).rejects.toMatchObject({ stage: 'status' });
    expect(controlled.requests).toHaveLength(5);
    expect(leaves.every(request => request.aborted)).toBe(true);
    expect(budget.requests).toBe(5);
    expect(controlled.pending).toHaveLength(0);
    expect(controlled.active).toBe(0);
  });

  it('bounds combined in-flight reservations across concurrent ranges', async () => {
    const mid = START + MINUTE;
    const wide = 'é';
    const bloated = {
      projectName: wide.repeat(256),
      event: {
        type: wide.repeat(128),
        class: 'data-access',
        metadata: {
          environment: wide.repeat(64),
          secretPath: wide.repeat(512),
          secretKey: wide.repeat(256),
          secretVersion: 3,
        },
      },
      actor: { type: 'user', metadata: { userId: 'user-1' } },
    };
    const template = sanitizeInfisicalAuditLog(
      rawLog('00000000-0000-4000-8000-000000000001', new Date(START).toISOString(), bloated)
    );
    if (!template.ok) throw new Error('expected a sanitized log');
    const lineBytes = new TextEncoder().encode(JSON.stringify(template.log)).byteLength + 1;
    const pagesPerSide = Math.ceil(INFISICAL_AUDIT_MAX_WINDOW_BYTES / (2 * 1000 * lineBytes)) + 1;
    const logsPerSide = pagesPerSide * 1000;
    const makeSide = (side: number, at: number) =>
      Array.from({ length: logsPerSide }, (_, index) =>
        rawLog(
          `00000000-0000-4000-8000-${String(side * logsPerSide + index + 1).padStart(12, '0')}`,
          new Date(at).toISOString(),
          bloated
        )
      );
    const leftLogs = makeSide(0, START + 30_000);
    const rightLogs = makeSide(1, mid + 30_000);
    const controlled = createControlledFetch();
    const budget = createFetchBudget(1000);
    const promise = fetchInfisicalAuditWindow(
      BASE_URL,
      'token',
      new Date(START),
      new Date(START + 2 * MINUTE),
      controlled.http,
      budget
    );
    let settled = false;
    void promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );

    await controlled.waitFor(() => controlled.pending.length === 1);
    controlled.pending[0]?.respond(Response.json({ auditLogs: leftLogs.slice(0, 1000) }));
    await controlled.waitFor(() => controlled.pending.length === 2);

    const pageResponse = (logs: ReturnType<typeof rawLog>[], page: number) =>
      Response.json({ auditLogs: logs.slice(page * 1000, (page + 1) * 1000) });
    for (let page = 0; page < pagesPerSide && !settled; page++) {
      await settlePendingResponses();
      if (settled) break;
      const leftRequest = controlled.pending.find(
        request => request.start === START && request.offset === page * 1000
      );
      expect(leftRequest).toBeDefined();
      leftRequest?.respond(pageResponse(leftLogs, page));
      await settlePendingResponses();
      if (settled) break;
      const rightRequest = controlled.pending.find(
        request => request.start === mid && request.offset === page * 1000
      );
      expect(rightRequest).toBeDefined();
      rightRequest?.respond(pageResponse(rightLogs, page));
      await settlePendingResponses();
    }

    expect(settled).toBe(true);
    await expect(promise).rejects.toMatchObject({
      name: 'InfisicalAuditFetchError',
      stage: 'size',
    });
    expect(controlled.pending).toHaveLength(0);
    expect(controlled.active).toBe(0);
    expect(controlled.requests.some(request => request.aborted)).toBe(true);
  });
});
