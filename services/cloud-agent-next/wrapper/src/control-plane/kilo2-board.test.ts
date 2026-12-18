import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import type { ControlDiagnosticFields } from '../../../src/shared/control-diagnostics.js';
import {
  BOARD_STARTUP_TIMEOUT_MS,
  BOARD_UNAVAILABLE_CACHE_MAX_ENTRIES,
  BOARD_UNAVAILABLE_CACHE_TTL_MS,
  invalidateKilo2BoardCache,
  readKilo2AgentBoard,
} from './kilo2-board.js';
import { UnsupportedOperationError } from './harness.js';
import { createKilo2Api, type Kilo2Api } from './kilo2-api.js';
import { createControlPlaneKiloRequests } from './kilo-requests.js';
import { createKilo2Harness } from './kilo2-harness.js';
import { createKilo2Lifecycle } from './kilo2-lifecycle.js';
import type { ControlPlaneWrapperFrame } from '../../../src/shared/control-plane-protocol.js';

const board = {
  ownerSessionID: 'ses_root',
  revision: 2,
  messages: [
    {
      id: 'board_1',
      timestamp: 1,
      from: 'ses_child',
      to: 'main',
      fromLabel: 'Inspect commands',
      type: 'RESULT',
      body: 'Done',
    },
  ],
  hasMore: false,
};

async function rejected(result: Promise<unknown>) {
  try {
    await result;
  } catch (error) {
    return error;
  }
  throw new Error('Expected the board read to reject');
}

function apiFor(output: unknown, requests: unknown[] = []): Kilo2Api {
  return {
    request: async (path, options) => {
      requests.push({ path, method: options?.method, body: options?.body });
      return { output };
    },
    data: async () => {
      throw new Error('Unexpected data read');
    },
  };
}

test('reads the newest board page through the board RPC at the session location', async () => {
  const requests: unknown[] = [];
  const result = await readKilo2AgentBoard(
    apiFor(board, requests),
    'ses_root',
    '/workspace/app',
    new AbortController().signal
  );
  expect(result).toEqual(board);
  expect(requests).toEqual([
    {
      path: '/api/rpc/kilocode.board/get?location[directory]=%2Fworkspace%2Fapp',
      method: 'POST',
      body: { input: { sessionID: 'ses_root', limit: 50 } },
    },
  ]);
});

test('refuses a board owned by another session', async () => {
  const read = readKilo2AgentBoard(
    apiFor({ ...board, ownerSessionID: 'ses_other' }),
    'ses_root',
    '/workspace/app',
    new AbortController().signal
  );
  expect(await rejected(read)).toHaveProperty('message', 'Board owner mismatch');
});

test('refuses an unreadable board', async () => {
  const read = readKilo2AgentBoard(
    apiFor({ ...board, messages: [{ id: 'board_1' }] }),
    'ses_root',
    '/workspace/app',
    new AbortController().signal
  );
  expect(await rejected(read)).toBeInstanceOf(Error);
});

const directory = '/workspace/app';
const server = { url: 'http://127.0.0.1:1' };
const query = '?location[directory]=%2Fworkspace%2Fapp';
const boardPath = `/api/rpc/kilocode.board/get${query}`;
const pluginPath = `/api/plugin${query}`;
const unavailable = () => Response.json({ type: 'rpc.unavailable' }, { status: 400 });
const ready = () => Response.json({ data: [{ id: 'plugin-1' }] });
const emptyBoard = { ...board, messages: [] };

afterEach(() => mock.restore());

function native(...responses: Array<(signal: AbortSignal) => Response | Promise<Response>>) {
  const requests: { path: string; method?: string; body: unknown; signal: AbortSignal }[] = [];
  const diagnostics: { event: string; fields: ControlDiagnosticFields }[] = [];
  const onDiagnostic = (event: string, fields: ControlDiagnosticFields) =>
    diagnostics.push({ event, fields });
  const fetchNative: typeof fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (!init?.signal) throw new Error('Missing request signal');
      const response = responses[requests.length];
      requests.push({
        path: url.pathname + url.search,
        method: init.method,
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
        signal: init.signal,
      });
      if (!response) throw new Error('Unexpected native request');
      return response(init.signal);
    },
    { preconnect: fetch.preconnect }
  );
  spyOn(globalThis, 'fetch').mockImplementation(fetchNative);
  const api = createKilo2Api(server);
  const read = (
    signal = new AbortController().signal,
    timeoutMs?: number,
    targetDirectory = directory
  ) =>
    readKilo2AgentBoard(
      api,
      board.ownerSessionID,
      targetDirectory,
      signal,
      onDiagnostic,
      timeoutMs
    );
  return { read, requests, diagnostics, onDiagnostic, api };
}

function diagnostic(fields: ControlDiagnosticFields) {
  return {
    event: 'control.request',
    fields: { elapsedMs: expect.any(Number), kiloSessionId: board.ownerSessionID, ...fields },
  };
}

const startupRetry = diagnostic({
  phase: 'retry_scheduled',
  boardRead: 'startup_retry',
  statusCode: 400,
});

test('a warm read makes one native request without a diagnostic', async () => {
  const { read, requests, diagnostics } = native(() => Response.json({ output: emptyBoard }));
  expect(await read()).toEqual(emptyBoard);
  expect(requests.map(request => request.path)).toEqual([boardPath]);
  expect(diagnostics).toEqual([]);
});

test('waits for a populated location plugin list before retrying the same board read', async () => {
  const { read, requests, diagnostics } = native(
    unavailable,
    () => Response.json({ data: [] }),
    ready,
    () => Response.json({ output: emptyBoard })
  );
  const signal = new AbortController().signal;
  expect(await read(signal)).toEqual(emptyBoard);
  expect(requests.map(request => request.path)).toEqual([
    boardPath,
    pluginPath,
    pluginPath,
    boardPath,
  ]);
  const [first, probe, poll, retry] = requests;
  expect(first).toMatchObject({ method: 'POST', signal });
  expect(poll?.signal).toBe(probe?.signal);
  expect(probe?.signal).not.toBe(signal);
  expect(retry).toMatchObject({ method: 'POST' });
  expect(retry?.signal).not.toBe(signal);
  expect(retry?.signal).not.toBe(probe?.signal);
  expect(diagnostics).toEqual([
    startupRetry,
    diagnostic({ phase: 'completed', boardRead: 'recovered' }),
  ]);
});

const cloudSessionId = 'workspace_test';

async function runBoardRequest(
  onDiagnostic: ReturnType<typeof native>['onDiagnostic'],
  timeoutMs?: number
) {
  const client = createKilo2Harness({ server, directory, lifecycle: createKilo2Lifecycle() });
  const emitted: ControlPlaneWrapperFrame[] = [];
  const handler = createControlPlaneKiloRequests({
    emit: frame => emitted.push(frame),
    preparedRoute: () => ({ runtimeKey: 'runtime-1', directory }),
    clientFor: () => client.reads,
    onDiagnostic,
    timeoutMs,
  });
  await handler.handle({
    type: 'kilo.request',
    requestId: 'req_1',
    session: { sessionId: cloudSessionId, kiloSessionId: board.ownerSessionID, directory },
    operation: { name: 'session.board' },
  });
  return emitted;
}

test('a second typed unavailable becomes the existing unsupported board result', async () => {
  const { requests, diagnostics, onDiagnostic } = native(unavailable, ready, unavailable);
  const emitted = await runBoardRequest(onDiagnostic);
  expect(emitted).toEqual([
    {
      type: 'kilo.result',
      requestId: 'req_1',
      ok: false,
      error: {
        code: 'unsupported',
        retryable: false,
        message: 'session.board is not supported by this runtime',
      },
    },
  ]);
  expect(requests.map(request => request.path)).toEqual([boardPath, pluginPath, boardPath]);
  expect(diagnostics).toEqual([
    diagnostic({
      phase: 'retry_scheduled',
      boardRead: 'startup_retry',
      statusCode: 400,
      sessionId: cloudSessionId,
    }),
    diagnostic({
      phase: 'completed',
      boardRead: 'unsupported',
      statusCode: 400,
      sessionId: cloudSessionId,
    }),
  ]);
});

test.each(['initial', 'retry'] as const)(
  'reports an aborted %s HTTP 400 body read without changing the timeout result',
  async attempt => {
    let bodyReads = 0;
    const pendingBody = (signal: AbortSignal) =>
      new Response(
        new ReadableStream({
          async pull() {
            bodyReads++;
            await pendingResponse(signal);
          },
        }),
        { status: 400 }
      );
    const { requests, diagnostics, onDiagnostic } = native(
      ...(attempt === 'initial' ? [pendingBody] : [unavailable, ready, pendingBody])
    );

    expect(await runBoardRequest(onDiagnostic, 50)).toEqual([
      {
        type: 'kilo.result',
        requestId: 'req_1',
        ok: false,
        error: { code: 'timeout', message: 'Native request timed out', retryable: true },
      },
    ]);
    expect(bodyReads).toBe(1);
    if (attempt === 'initial') {
      expect(requests.map(request => request.path)).toEqual([boardPath]);
      expect(diagnostics).toEqual([
        diagnostic({
          phase: 'failed',
          boardRead: 'initial_discriminator_aborted',
          statusCode: 400,
          aborted: true,
          sessionId: cloudSessionId,
        }),
      ]);
    } else {
      expect(requests.map(request => request.path)).toEqual([boardPath, pluginPath, boardPath]);
      expect(diagnostics).toEqual([
        diagnostic({
          phase: 'retry_scheduled',
          boardRead: 'startup_retry',
          statusCode: 400,
          sessionId: cloudSessionId,
        }),
        diagnostic({ phase: 'failed', boardRead: 'retry_failed', sessionId: cloudSessionId }),
      ]);
    }
  }
);

test.each([
  ['missing session', '{"type":"not_found"}'],
  ['wrong directory', '{"type":"invalid"}'],
  ['invalid input', '{"type":"rpc.invalid_input"}'],
  ['no type', '{}'],
  ['malformed type', '{"type":["rpc.unavailable"]}'],
  ['near match', '{"type":"rpc.unavailable "}'],
  ['malformed JSON', '{"type":"rpc.unavailable"'],
])('preserves an initial HTTP 400 for %s', async (_description, body) => {
  const { read, requests, diagnostics } = native(() => new Response(body, { status: 400 }));
  expect(await rejected(read())).toHaveProperty(
    'message',
    'Kilo v2 /api/rpc/kilocode.board/get failed: HTTP 400'
  );
  expect(requests.map(request => request.path)).toEqual([boardPath]);
  expect(diagnostics).toEqual([]);
});

test('exact unavailable type on another status is not startup', async () => {
  const { read, requests, diagnostics } = native(() =>
    Response.json({ type: 'rpc.unavailable' }, { status: 503 })
  );
  expect(await rejected(read())).toHaveProperty('status', 503);
  expect(requests.map(request => request.path)).toEqual([boardPath]);
  expect(diagnostics).toEqual([]);
});

test('a failed plugin list does not retry the board or expose native error text', async () => {
  const { read, requests, diagnostics } = native(unavailable, () =>
    Response.json({ type: 'rpc.unavailable', message: 'Synthetic native text' }, { status: 400 })
  );
  expect(await rejected(read())).toHaveProperty('message', 'Kilo v2 /api/plugin failed: HTTP 400');
  expect(requests.map(request => request.path)).toEqual([boardPath, pluginPath]);
  expect(diagnostics).toEqual([
    startupRetry,
    diagnostic({ phase: 'failed', boardRead: 'readiness_failed', statusCode: 400 }),
  ]);
});

test('a different retry error keeps its HTTP mapping without exposing native error text', async () => {
  const { read, requests, diagnostics } = native(unavailable, ready, () =>
    Response.json({ type: 'not_found', message: 'Synthetic native text' }, { status: 400 })
  );
  expect(await rejected(read())).toHaveProperty(
    'message',
    'Kilo v2 /api/rpc/kilocode.board/get failed: HTTP 400'
  );
  expect(requests.map(request => request.path)).toEqual([boardPath, pluginPath, boardPath]);
  expect(diagnostics).toEqual([
    startupRetry,
    diagnostic({ phase: 'failed', boardRead: 'retry_failed', statusCode: 400 }),
  ]);
});

function pendingResponse(signal: AbortSignal): Promise<Response> {
  return new Promise((_, reject) => {
    signal.throwIfAborted();
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

test('caller cancellation aborts readiness without starting a retry', async () => {
  const controller = new AbortController();
  const { read, requests, diagnostics } = native(unavailable, signal => {
    queueMicrotask(() => controller.abort());
    return pendingResponse(signal);
  });
  expect(await rejected(read(controller.signal))).toHaveProperty('name', 'AbortError');
  expect(requests.map(request => request.path)).toEqual([boardPath, pluginPath]);
  expect(diagnostics).toEqual([
    startupRetry,
    diagnostic({ phase: 'failed', boardRead: 'readiness_failed', aborted: true }),
  ]);
});

test('defaults the board startup cap to ten seconds', async () => {
  const timeout = spyOn(AbortSignal, 'timeout').mockImplementation(
    () => new AbortController().signal
  );
  const { read } = native(unavailable, ready, () => Response.json({ output: emptyBoard }));
  expect(await read()).toEqual(emptyBoard);
  expect(BOARD_STARTUP_TIMEOUT_MS).toBe(10_000);
  expect(timeout).toHaveBeenCalledWith(BOARD_STARTUP_TIMEOUT_MS);
});

test('the startup cap aborts a hung readiness request without starting a retry', async () => {
  const { read, requests, diagnostics } = native(unavailable, pendingResponse);
  const started = performance.now();
  expect(await rejected(read(undefined, 50))).toHaveProperty('name', 'TimeoutError');
  expect(performance.now() - started).toBeWithin(20, 2_000);
  expect(requests.map(request => request.path)).toEqual([boardPath, pluginPath]);
  expect(diagnostics).toEqual([
    startupRetry,
    diagnostic({ phase: 'failed', boardRead: 'readiness_failed', aborted: true }),
  ]);
}, 5_000);

test('caller cancellation during the retry is a retry failure, not unsupported', async () => {
  const controller = new AbortController();
  const { read, requests, diagnostics } = native(unavailable, ready, signal => {
    queueMicrotask(() => controller.abort());
    return pendingResponse(signal);
  });
  expect(await rejected(read(controller.signal))).toHaveProperty('name', 'AbortError');
  expect(requests.map(request => request.path)).toEqual([boardPath, pluginPath, boardPath]);
  expect(diagnostics).toEqual([
    startupRetry,
    diagnostic({ phase: 'failed', boardRead: 'retry_failed' }),
  ]);
});

test('concurrent cold-start reads share one plugin readiness poll', async () => {
  let pluginRequests = 0;
  const { read, requests } = native(
    unavailable,
    unavailable,
    () =>
      new Promise(resolve => {
        pluginRequests++;
        setTimeout(() => resolve(ready()), 10);
      }),
    () => Response.json({ output: emptyBoard }),
    () => Response.json({ output: emptyBoard })
  );
  const results = await Promise.all([read(), read()]);
  expect(results).toEqual([emptyBoard, emptyBoard]);
  expect(pluginRequests).toBe(1);
  expect(requests.map(request => request.path)).toEqual([
    boardPath,
    boardPath,
    pluginPath,
    boardPath,
    boardPath,
  ]);
});

test('aborting one waiter leaves other active waiters on the shared poll', async () => {
  let boardRequests = 0;
  let releaseBoards!: () => void;
  const boardsStarted = new Promise<void>(resolve => {
    releaseBoards = resolve;
  });
  const boardResponse = () => {
    boardRequests++;
    if (boardRequests === 2) releaseBoards();
    return boardsStarted.then(() => unavailable());
  };
  let pluginStarted!: () => void;
  const pluginRequested = new Promise<void>(resolve => {
    pluginStarted = resolve;
  });
  let releasePlugin!: () => void;
  const pluginGate = new Promise<void>(resolve => {
    releasePlugin = resolve;
  });
  let sharedPluginSignal: AbortSignal | undefined;
  const { read, requests } = native(
    boardResponse,
    boardResponse,
    signal => {
      sharedPluginSignal = signal;
      pluginStarted();
      return pluginGate.then(() => ready());
    },
    () => Response.json({ output: emptyBoard })
  );
  const firstController = new AbortController();
  const secondController = new AbortController();
  const first = read(firstController.signal);
  const second = read(secondController.signal);
  await pluginRequested;
  await new Promise(resolve => setTimeout(resolve, 0));
  firstController.abort();
  expect(await rejected(first)).toHaveProperty('name', 'AbortError');
  expect(sharedPluginSignal?.aborted).toBe(false);
  releasePlugin();
  expect(await second).toEqual(emptyBoard);
  expect(requests.map(request => request.path)).toEqual([
    boardPath,
    boardPath,
    pluginPath,
    boardPath,
  ]);
});

test('aborting the final waiter aborts and cleans up the shared poll', async () => {
  let firstPluginStarted!: () => void;
  const firstPluginRequested = new Promise<void>(resolve => {
    firstPluginStarted = resolve;
  });
  const { read, requests } = native(
    unavailable,
    signal => {
      firstPluginStarted();
      return pendingResponse(signal);
    },
    unavailable,
    ready,
    () => Response.json({ output: emptyBoard })
  );
  const firstController = new AbortController();
  const first = read(firstController.signal);
  await firstPluginRequested;
  const firstPlugin = requests.find(request => request.path === pluginPath);
  firstController.abort();
  expect(await rejected(first)).toHaveProperty('name', 'AbortError');
  expect(firstPlugin?.signal.aborted).toBe(true);

  expect(await read()).toEqual(emptyBoard);
  const pluginRequests = requests.filter(request => request.path === pluginPath);
  expect(pluginRequests).toHaveLength(2);
  expect(pluginRequests[1]?.signal).not.toBe(firstPlugin?.signal);
  expect(pluginRequests[1]?.signal.aborted).toBe(false);
});

test('caches confirmed board RPC unavailability per api and location', async () => {
  const { read, requests, diagnostics } = native(unavailable, ready, unavailable);
  expect(await rejected(read())).toBeInstanceOf(UnsupportedOperationError);
  expect(requests.map(request => request.path)).toEqual([boardPath, pluginPath, boardPath]);

  expect(await rejected(read())).toBeInstanceOf(UnsupportedOperationError);
  expect(requests).toHaveLength(3);
  expect(diagnostics).toEqual([
    startupRetry,
    diagnostic({ phase: 'completed', boardRead: 'unsupported', statusCode: 400 }),
    diagnostic({ phase: 'completed', boardRead: 'unsupported', statusCode: 400 }),
  ]);

  const aborted = new AbortController();
  aborted.abort();
  expect(await rejected(read(aborted.signal))).toHaveProperty('name', 'AbortError');
  expect(requests).toHaveLength(3);
  expect(diagnostics).toHaveLength(3);
});

test('a stale unavailable result does not overwrite a concurrent successful read', async () => {
  let retryStarted!: () => void;
  const retryRequested = new Promise<void>(resolve => {
    retryStarted = resolve;
  });
  let releaseRetry!: () => void;
  const retryGate = new Promise<void>(resolve => {
    releaseRetry = resolve;
  });
  const { read, requests } = native(
    unavailable,
    ready,
    () => {
      retryStarted();
      return retryGate.then(() => unavailable());
    },
    () => Response.json({ output: emptyBoard }),
    () => Response.json({ output: emptyBoard })
  );
  const stale = read();
  await retryRequested;
  expect(await read()).toEqual(emptyBoard);
  releaseRetry();
  expect(await rejected(stale)).toBeInstanceOf(UnsupportedOperationError);
  expect(await read()).toEqual(emptyBoard);
  expect(requests.map(request => request.path)).toEqual([
    boardPath,
    pluginPath,
    boardPath,
    boardPath,
    boardPath,
  ]);
});

test('a successful board read self-invalidates cached unavailability', async () => {
  let boardStarted!: () => void;
  const boardRequested = new Promise<void>(resolve => {
    boardStarted = resolve;
  });
  let releaseBoard!: () => void;
  const boardGate = new Promise<void>(resolve => {
    releaseBoard = resolve;
  });
  const { read, requests } = native(
    () => {
      boardStarted();
      return boardGate.then(() => Response.json({ output: emptyBoard }));
    },
    unavailable,
    ready,
    unavailable,
    unavailable,
    ready,
    unavailable
  );
  const successful = read();
  await boardRequested;
  expect(await rejected(read())).toBeInstanceOf(UnsupportedOperationError);
  expect(requests).toHaveLength(4);
  releaseBoard();
  expect(await successful).toEqual(emptyBoard);

  expect(await rejected(read())).toBeInstanceOf(UnsupportedOperationError);
  expect(requests).toHaveLength(7);
});

test('expires cached board unavailability after the TTL', async () => {
  let now = 1_000;
  spyOn(Date, 'now').mockImplementation(() => now);
  const { read, requests } = native(
    unavailable,
    ready,
    unavailable,
    unavailable,
    ready,
    unavailable
  );
  expect(await rejected(read())).toBeInstanceOf(UnsupportedOperationError);
  expect(requests).toHaveLength(3);

  now += BOARD_UNAVAILABLE_CACHE_TTL_MS;
  expect(await rejected(read())).toBeInstanceOf(UnsupportedOperationError);
  expect(requests).toHaveLength(6);
});

test('bounds cached board unavailability by evicting the oldest location', async () => {
  const directories = Array.from(
    { length: BOARD_UNAVAILABLE_CACHE_MAX_ENTRIES + 1 },
    (_, index) => `/workspace/dir-${index}`
  );
  const responses = directories.flatMap(() => [unavailable, ready, unavailable]);
  const { read, requests } = native(...responses, unavailable, ready, unavailable);
  for (const targetDirectory of directories) {
    expect(await rejected(read(undefined, undefined, targetDirectory))).toBeInstanceOf(
      UnsupportedOperationError
    );
  }
  const cachedRequests = requests.length;
  expect(cachedRequests).toBe(directories.length * 3);

  const oldest = directories[0]!;
  const newest = directories.at(-1)!;
  expect(await rejected(read(undefined, undefined, oldest))).toBeInstanceOf(
    UnsupportedOperationError
  );
  expect(requests).toHaveLength(cachedRequests + 3);

  expect(await rejected(read(undefined, undefined, newest))).toBeInstanceOf(
    UnsupportedOperationError
  );
  expect(requests).toHaveLength(cachedRequests + 3);
});

test('explicitly invalidates cached board unavailability', async () => {
  const { read, requests, api } = native(
    unavailable,
    ready,
    unavailable,
    unavailable,
    ready,
    unavailable,
    unavailable,
    ready,
    unavailable
  );
  expect(await rejected(read())).toBeInstanceOf(UnsupportedOperationError);
  invalidateKilo2BoardCache(api, directory);
  expect(await rejected(read())).toBeInstanceOf(UnsupportedOperationError);
  expect(requests).toHaveLength(6);

  invalidateKilo2BoardCache(api);
  expect(await rejected(read())).toBeInstanceOf(UnsupportedOperationError);
  expect(requests).toHaveLength(9);
});
