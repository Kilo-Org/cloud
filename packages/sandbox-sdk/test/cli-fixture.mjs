import { appendFileSync, writeFileSync } from 'node:fs';

const log = process.env.KILO_SANDBOX_FIXTURE_LOG;
const openMarker = process.env.KILO_SANDBOX_FIXTURE_OPEN;
const sandboxId = 'sandbox-1';

function record(entry) {
  if (log) appendFileSync(log, `${JSON.stringify(entry)}\n`);
}

const sandbox = {
  id: sandboxId,
  status: 'running',
  provider: 'kilo-managed',
  size: 'small',
  persistence: 'durable',
  workspaceMode: 'blank',
  repositories: [],
  label: null,
  environmentId: null,
  profileId: null,
  errorCode: null,
  idleTimeoutSeconds: 300,
  createdAt: null,
  updatedAt: null,
  deletionState: 'active',
};

globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  record({ type: 'fetch', method: request.method, url: request.url });
  if (
    request.method === 'GET' &&
    request.url === `https://cloud-agent.kiloapps.ai/v1/sandboxes/${sandboxId}`
  ) {
    return Response.json(sandbox);
  }
  if (
    request.method === 'DELETE' &&
    request.url.includes(`/v1/sandboxes/${sandboxId}/terminals/`)
  ) {
    return Response.json(
      {
        error: {
          kind: 'Internal',
          code: 'fixture_delete_failed',
          message: 'The terminal could not close',
          retryable: false,
          details: null,
        },
      },
      { status: 500 }
    );
  }
  return Response.json(
    {
      error: {
        kind: 'NotFound',
        code: 'not_found',
        message: 'Unexpected fixture request',
        retryable: false,
        details: null,
      },
    },
    { status: 404 }
  );
};

class FixtureWebSocket {
  binaryType = 'blob';
  readyState = 0;
  listeners = new Map();

  constructor(url, options) {
    this.url = url;
    this.headers = options?.headers ?? {};
    record({ type: 'socket', url, headers: this.headers });
    setTimeout(() => {
      this.readyState = 1;
      for (const listener of this.listeners.get('open') ?? []) listener({});
      if (openMarker) writeFileSync(openMarker, 'open');
    }, 0);
  }

  addEventListener(type, listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  send() {}

  close() {}
}

globalThis.WebSocket = FixtureWebSocket;
