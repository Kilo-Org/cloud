import { createClient, sandboxScopes, type ClientOptions, type SandboxInfo } from '../src/index.js';

export const api = 'https://sandbox.example.com';
export const sandboxId = 'sandbox-1';
export const sandboxPath = '/v1/sandboxes/sandbox-1';
export const chatId = 'chat-1';
export const chatPath = '/v1/chats/chat-1';
export const processPath = `${sandboxPath}/processes/process-1`;

export const sandbox: SandboxInfo = {
  id: sandboxId,
  status: 'running',
  provider: 'kilo-managed',
  size: 'small',
  persistence: 'durable',
  workspaceMode: 'blank',
  repositories: [],
  label: null,
  idleTimeoutSeconds: 300,
  createdAt: null,
  updatedAt: null,
  deletionState: 'active',
};
export const chat = {
  id: chatId,
  sandboxId,
  kiloSessionId: 'conversation-1',
  status: 'running',
  createdAt: null,
};
export const me = {
  userId: 'user-1',
  organizationId: null,
  scope: sandboxScopes.use,
  sandboxApiEnabled: true,
};
export const lifecycle = {
  operationId: 'operation-1',
  generation: 'generation-1',
  status: 'starting',
  retryAfterSeconds: 0,
};
export const processInfo = {
  pid: 'process-1',
  status: 'exited',
  exitCode: 7,
  signal: null,
  startedAt: 1,
  endedAt: 2,
};
export function turn(status: string = 'completed') {
  return {
    messageId: 'message-1',
    status,
    createdAt: 1,
    terminalAt: 2,
    failure: null,
    assistant: { messageId: 'assistant-1', text: 'Hello' },
    chatTotalCostMicrodollars: null,
    pendingInteractionsCount: 0,
  };
}

export function fail(
  status: number,
  code: string,
  details?: Record<string, unknown>,
  retryable = true
) {
  return Response.json(
    {
      error: {
        kind: status === 409 ? 'Conflict' : 'Unavailable',
        code,
        message: 'Mock refusal',
        retryable,
        details,
      },
    },
    { status, headers: { 'retry-after': '0' } }
  );
}

export type Call = {
  method: string;
  url: URL;
  headers: Headers;
  body: string;
  signal: AbortSignal | null | undefined;
};

export function mock(
  handler: (call: Call) => Response | Promise<Response>,
  options: Partial<ClientOptions> = {}
) {
  const calls: Call[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const call = {
      method: request.method,
      url: new URL(request.url),
      headers: request.headers,
      body: await request.text(),
      signal: init?.signal,
    };
    calls.push(call);
    return handler(call);
  };
  return {
    calls,
    fetch,
    client: createClient({ url: api, token: 'fixture-use', ...options, fetch }),
  };
}

const encoder = new TextEncoder();
export function droppedJson(status: number): Response {
  let sent = false;
  return new Response(
    new ReadableStream({
      pull(controller) {
        if (sent) controller.error(new TypeError('Connection closed'));
        else {
          sent = true;
          controller.enqueue(encoder.encode('{'));
        }
      },
    }),
    { status, headers: { 'content-type': 'application/json' } }
  );
}

export function stream(frames: unknown[], dropped = false): Response {
  let index = 0;
  return new Response(
    new ReadableStream({
      pull(controller) {
        if (index < frames.length) {
          controller.enqueue(encoder.encode(`${JSON.stringify(frames[index++])}\n`));
        } else if (dropped) {
          controller.error(new Error('Connection closed'));
        } else {
          controller.close();
        }
      },
    }),
    { headers: { 'content-type': 'application/x-ndjson' } }
  );
}

export function chunk(seq: number, text: string, output = 'stdout') {
  return { seq, stream: output, encoding: 'base64', data: Buffer.from(text).toString('base64') };
}

export function output(seq: number, text: string, target = 'stdout') {
  return { type: 'output', ...chunk(seq, text, target) };
}

export const startFrame = { type: 'start', pid: 'process-1' };
export const exitFrame = { type: 'exit', exitCode: 7 };
