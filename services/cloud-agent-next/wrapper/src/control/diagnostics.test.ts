import { afterEach, describe, expect, it } from 'bun:test';
import { createControlDiagnosticProjector } from '../../../src/shared/control-diagnostics.js';
import { createControlDiagnostics, type ControlDiagnostics } from './diagnostics.js';
import { createSandboxTransferClient } from './sandbox-transfer-client.js';

type RecordedRequest = { authorization: string | null; body: string; status: number };

type StubServer = {
  url: string;
  requests: RecordedRequest[];
  respond: (status: number) => void;
  stop(): void;
};

function startStubServer(initialStatus: number): StubServer {
  const requests: RecordedRequest[] = [];
  let status = initialStatus;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      requests.push({
        authorization: request.headers.get('authorization'),
        body: await request.text(),
        status,
      });
      return new Response(null, { status });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    respond(next) {
      status = next;
    },
    stop() {
      void server.stop(true);
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for condition');
    await new Promise(resolve => setTimeout(resolve, 2));
  }
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

function stub(initialStatus: number): StubServer {
  const server = startStubServer(initialStatus);
  cleanups.push(() => server.stop());
  return server;
}

function track(diagnostics: ControlDiagnostics): ControlDiagnostics {
  cleanups.push(() => diagnostics.finalize(50));
  return diagnostics;
}

function uploadedBody(request: RecordedRequest | undefined): {
  records: Array<{ event: string; fields: Record<string, unknown> }>;
} {
  return JSON.parse(request?.body ?? '{}') as {
    records: Array<{ event: string; fields: Record<string, unknown> }>;
  };
}

describe('control diagnostics HTTP 401 recovery', () => {
  it('recovers a startup flush when 401 precedes initial grant renewal', async () => {
    const server = stub(204);
    let renewed = false;
    const freshGrant = 'fresh-grant';
    server.respond(401);
    const client = createSandboxTransferClient({
      baseUrl: server.url,
      grant: 'expired-grant',
      renewGrant: () => {
        renewed = true;
        return Promise.resolve({ grant: freshGrant, expiresAt: Date.now() + 600_000 });
      },
      attempts: 1,
      baseDelayMs: 1,
      random: () => 0,
    });
    const diagnostics = track(
      createControlDiagnostics({
        client,
        logPathPrefix: 'logs',
        now: () => 1,
      })
    );

    diagnostics.onDiagnostic('wrapper.lifecycle', { phase: 'starting' });
    diagnostics.start();
    await diagnostics.flush();
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.authorization).toBe('Bearer expired-grant');
    expect(renewed).toBe(false);

    server.respond(204);
    diagnostics.onDiagnostic('wrapper.lifecycle', { phase: 'ready' });
    client.setConnected(true);
    await waitFor(() => renewed && client.currentGrant()?.grant === freshGrant);

    await diagnostics.flush();
    expect(server.requests).toHaveLength(2);
    expect(server.requests[1]?.authorization).toBe(`Bearer ${freshGrant}`);
    expect(uploadedBody(server.requests[1]).records[0]?.fields.phase).toBe('starting');

    await diagnostics.flush();
    expect(server.requests).toHaveLength(3);
    expect(server.requests[2]?.authorization).toBe(`Bearer ${freshGrant}`);
    expect(
      uploadedBody(server.requests[2]).records.some(
        record => record.event === 'wrapper.lifecycle' && record.fields.phase === 'ready'
      )
    ).toBe(true);

    await diagnostics.finalize(50);
  });

  it('recovers pending and newly buffered diagnostics on the periodic timer', async () => {
    const server = stub(401);
    const freshGrant = 'timer-fresh-grant';
    let renewed = false;
    const client = createSandboxTransferClient({
      baseUrl: server.url,
      grant: 'expired-grant',
      renewGrant: () => {
        renewed = true;
        return Promise.resolve({ grant: freshGrant, expiresAt: Date.now() + 600_000 });
      },
      attempts: 1,
      baseDelayMs: 1,
      random: () => 0,
    });
    const diagnostics = track(
      createControlDiagnostics({
        client,
        logPathPrefix: 'logs',
        intervalMs: 10,
        now: () => 1,
      })
    );

    diagnostics.onDiagnostic('wrapper.lifecycle', { phase: 'starting' });
    diagnostics.start();
    await diagnostics.flush();
    expect(server.requests).toHaveLength(1);

    server.respond(204);
    diagnostics.onDiagnostic('wrapper.lifecycle', { phase: 'ready' });
    client.setConnected(true);
    await waitFor(() => renewed && client.currentGrant()?.grant === freshGrant);
    await waitFor(() =>
      server.requests.some(request => request.authorization?.includes(freshGrant))
    );

    const recovered = server.requests.filter(request =>
      request.authorization?.includes(freshGrant)
    );
    expect(
      recovered.some(request =>
        uploadedBody(request).records.some(
          record => record.event === 'wrapper.lifecycle' && record.fields.phase === 'starting'
        )
      )
    ).toBe(true);

    await diagnostics.finalize(50);
  });

  it('recovers a 401 during a disconnect after the control socket reconnects', async () => {
    const server = stub(204);
    const now = { value: 1_000_000 };
    const grants = ['grant-v2', 'grant-v3'];
    let renewIndex = 0;
    const client = createSandboxTransferClient({
      baseUrl: server.url,
      grant: 'grant-v1',
      expiresAt: now.value + 600_000,
      renewGrant: () =>
        Promise.resolve({
          grant: grants[renewIndex++] ?? 'grant-v2',
          expiresAt: now.value + 600_000,
        }),
      now: () => now.value,
      attempts: 1,
      baseDelayMs: 1,
      random: () => 0,
    });
    client.setConnected(true);
    const diagnostics = track(
      createControlDiagnostics({
        client,
        logPathPrefix: 'logs',
        now: () => 1,
      })
    );

    diagnostics.onDiagnostic('wrapper.lifecycle', { phase: 'starting' });
    await diagnostics.flush();
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.authorization).toBe('Bearer grant-v1');

    client.setConnected(false);
    server.respond(401);
    now.value += 700_000;
    diagnostics.onDiagnostic('control.socket', { phase: 'closed' });
    await diagnostics.flush();
    expect(server.requests).toHaveLength(2);
    expect(server.requests[1]?.status).toBe(401);
    expect(uploadedBody(server.requests[1]).records[0]?.fields.phase).toBe('closed');

    server.respond(204);
    diagnostics.onDiagnostic('control.socket', { phase: 'reconnected' });
    client.setConnected(true);
    await waitFor(() => client.currentGrant()?.grant === 'grant-v2');

    await diagnostics.flush();
    expect(server.requests).toHaveLength(3);
    expect(server.requests[2]?.authorization).toBe('Bearer grant-v2');
    expect(server.requests[2]?.body).toBe(server.requests[1]?.body);
    expect(uploadedBody(server.requests[2]).records[0]?.fields.phase).toBe('closed');

    await diagnostics.flush();
    expect(server.requests).toHaveLength(4);
    expect(server.requests[3]?.authorization).toBe('Bearer grant-v2');
    expect(
      uploadedBody(server.requests[3]).records.some(record => record.fields.phase === 'reconnected')
    ).toBe(true);

    await diagnostics.finalize(50);
  });

  it('still permanently stops uploads on 403 while keeping native stderr projection', async () => {
    const server = stub(403);
    const lines: string[] = [];
    const projector = createControlDiagnosticProjector({
      enabled: true,
      write: line => lines.push(line),
      now: () => 1,
    });
    const client = createSandboxTransferClient({
      baseUrl: server.url,
      grant: 'grant',
      expiresAt: 1,
      attempts: 1,
      baseDelayMs: 1,
      random: () => 0,
    });
    const diagnostics = track(
      createControlDiagnostics({
        client,
        logPathPrefix: 'logs',
        projector,
        now: () => 1,
      })
    );

    diagnostics.onDiagnostic('wrapper.lifecycle', { phase: 'starting' });
    await diagnostics.flush();
    expect(server.requests).toHaveLength(1);
    expect(lines.some(line => line.includes('"statusCode":403'))).toBe(true);

    diagnostics.onDiagnostic('wrapper.lifecycle', { phase: 'ready' });
    expect(lines.some(line => line.includes('"phase":"ready"'))).toBe(true);
    await diagnostics.flush();
    expect(server.requests).toHaveLength(1);

    await diagnostics.finalize(50);
    expect(server.requests).toHaveLength(1);
  });

  it('finalizes after one failed attempt when a 401 persists while disconnected', async () => {
    const server = stub(401);
    const client = createSandboxTransferClient({
      baseUrl: server.url,
      grant: 'expired-grant',
      renewGrant: () => Promise.resolve({ grant: 'unused', expiresAt: Date.now() + 600_000 }),
      attempts: 1,
      baseDelayMs: 1,
      random: () => 0,
    });
    const diagnostics = track(
      createControlDiagnostics({
        client,
        logPathPrefix: 'logs',
        now: () => 1,
      })
    );

    diagnostics.onDiagnostic('wrapper.lifecycle', { phase: 'starting' });
    const startedAt = Date.now();
    await diagnostics.finalize(5_000);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(server.requests).toHaveLength(1);
  });
});
