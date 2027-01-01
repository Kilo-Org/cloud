import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClient } from '../src/index.js';
import {
  api,
  chunk,
  droppedJson,
  exitFrame,
  fail,
  mock,
  output,
  processId,
  processInfo,
  processPath,
  sandbox,
  sandboxId,
  sandboxPath,
  startFrame,
  stream,
} from './http.js';

void test('exec resumes split UTF-8 after both the stream and the first recovery response disconnect', async () => {
  const first = { ...output(0, ''), data: Buffer.from([0xe2, 0x82]).toString('base64') };
  const last = { ...output(1, ''), data: Buffer.from([0xac]).toString('base64') };
  let outputCalls = 0;
  const { client, calls } = mock(call => {
    if (call.url.pathname === sandboxPath) return Response.json(sandbox);
    if (call.url.pathname === `${sandboxPath}/exec`) return stream([startFrame, first], true);
    if (call.url.pathname === `${processPath}/output`) {
      outputCalls++;
      if (outputCalls === 1) return droppedJson(200);
      if (outputCalls === 2)
        return Response.json({ chunks: [first, last, chunk(2, 'error', 'stderr')] });
      return Response.json({ chunks: [] });
    }
    if (call.url.pathname === processPath) return Response.json(processInfo);
    return fail(400, 'unexpected');
  });
  const box = await client.sandboxes.get(sandboxId);
  const outputSeen: string[][] = [];
  const result = await box.exec(['printf', '%s', 'example'], {
    onOutput: (target, text) => {
      outputSeen.push([target, text]);
    },
    pollIntervalMs: 1,
  });
  assert.deepEqual(outputSeen, [
    ['stdout', '€'],
    ['stderr', 'error'],
  ]);
  assert.deepEqual(result, {
    pid: processId,
    exitCode: 7,
    signal: null,
    timedOut: null,
    stdout: '€',
    stderr: 'error',
    truncated: false,
    outputGaps: [],
  });
  assert.equal(calls[1]?.url.pathname, `${sandboxPath}/exec`);
  assert.ok(calls[1]?.headers.get('idempotency-key'));
  assert.equal(calls[1]?.headers.get('accept'), 'application/x-ndjson');
  assert.deepEqual(
    calls
      .filter(call => call.url.pathname.endsWith('/output'))
      .map(call => call.url.searchParams.get('from')),
    ['1', '1', '3']
  );
  assert.ok(calls[1]?.operationSignal);
  assert.ok(calls.slice(1).every(call => call.operationSignal));
});

void test('an HTTP 200 without exit recovers via JSON output and confirmed terminal process status', async () => {
  const steps = [
    Response.json(sandbox),
    stream([startFrame, output(0, 'a')]),
    Response.json({ chunks: [chunk(2, 'c')] }),
    Response.json(processInfo),
    Response.json({ chunks: [chunk(3, 'd')] }),
    Response.json({ chunks: [] }),
  ];
  const { client, calls } = mock(() => steps.shift() ?? fail(400, 'unexpected'));
  const box = await client.sandboxes.get(sandboxId);
  const result = await box.exec(['test']);
  assert.equal(result.exitCode, 7);
  assert.equal(result.stdout, 'acd');
  assert.equal(result.truncated, true);
  assert.deepEqual(result.outputGaps, [{ fromSeq: 1, toSeq: 1, reason: 'missing_output' }]);
  assert.deepEqual(
    calls
      .filter(call => call.url.pathname.endsWith('/output'))
      .map(call => call.url.searchParams.get('from')),
    ['1', '3', '4']
  );
});

void test('repeated HTTP 200 output without an exit frame fails at the deadline', async () => {
  const { client } = mock(call => {
    if (call.url.pathname === sandboxPath) return Response.json(sandbox);
    if (call.url.pathname === `${sandboxPath}/exec`) return stream([startFrame]);
    if (call.url.pathname === processPath)
      return Response.json({ ...processInfo, status: 'running', exitCode: null, endedAt: null });
    return Response.json({ chunks: [] });
  });
  const box = await client.sandboxes.get(sandboxId);
  await assert.rejects(box.exec(['test'], { timeoutMs: 60, pollIntervalMs: 5 }), {
    code: 'deadline_exceeded',
  });
});

void test('exec retries admission with the same idempotency key when a 200 has no start frame', async () => {
  const steps = [Response.json(sandbox), stream([]), stream([startFrame, exitFrame])];
  const { client, calls } = mock(() => steps.shift() ?? fail(400, 'unexpected'));
  const box = await client.sandboxes.get(sandboxId);
  assert.equal((await box.exec(['test'], { pollIntervalMs: 1 })).exitCode, 7);
  assert.equal(calls[1]?.headers.get('idempotency-key'), calls[2]?.headers.get('idempotency-key'));
  assert.equal(calls[1]?.body, calls[2]?.body);
});

void test('exec rejects an oversized process chunk during JSON recovery', async () => {
  const oversized = { ...chunk(0, ''), data: 'A'.repeat(4 * Math.ceil((1024 * 1024) / 3) + 4) };
  const { client } = mock(call => {
    if (call.url.pathname === sandboxPath) return Response.json(sandbox);
    if (call.method === 'POST') return stream([startFrame]);
    if (call.url.pathname === `${processPath}/output`)
      return Response.json({ chunks: [oversized] });
    return Response.json({ ...processInfo, status: 'running', exitCode: null, endedAt: null });
  });
  const box = await client.sandboxes.get(sandboxId);
  await assert.rejects(box.exec(['test']), {
    code: 'invalid_response',
    message: 'The process output chunk is too large.',
  });
});

void test('exec with no admission receipt stops replaying and reports a non-retryable error', async () => {
  const { client, calls } = mock(call =>
    call.method === 'GET' ? Response.json(sandbox) : stream([])
  );
  const box = await client.sandboxes.get(sandboxId);
  await assert.rejects(box.exec(['test'], { pollIntervalMs: 1 }), {
    code: 'exec_result_missing',
    retryable: false,
  });
  assert.equal(calls.length, 4);
  assert.equal(new Set(calls.slice(1).map(call => call.headers.get('idempotency-key'))).size, 1);
});

void test('process input and poll interval errors reject asynchronously', async () => {
  const { client, calls } = mock(() => Response.json(sandbox));
  const box = await client.sandboxes.get(sandboxId);
  await assert.rejects(box.exec(['test'], { pollIntervalMs: 0 }), { code: 'invalid_option' });
  await assert.rejects(box.processes.create({ argv: [] }), { code: 'invalid_option' });
  assert.equal(calls.length, 1);
});

void test('an explicit null exit without a signal or timeout is an error', async () => {
  const { client } = mock(call =>
    call.url.pathname === sandboxPath
      ? Response.json(sandbox)
      : stream([startFrame, { type: 'exit', exitCode: null }])
  );
  const box = await client.sandboxes.get(sandboxId);
  await assert.rejects(box.exec(['test']), { code: 'exec_result_missing' });
});

void test('exec keeps bounded output but delivers the entire stream to onOutput', async () => {
  const text = 'a'.repeat(600 * 1024);
  const { client } = mock(call =>
    call.url.pathname === sandboxPath
      ? Response.json(sandbox)
      : stream([startFrame, output(0, text), output(1, text), exitFrame])
  );
  const box = await client.sandboxes.get(sandboxId);
  let liveLength = 0;
  const result = await box.exec(['test'], {
    onOutput: (_target, data) => {
      liveLength += data.length;
    },
  });
  assert.equal(liveLength, text.length * 2);
  assert.equal(result.stdout.length, 1024 * 1024);
  assert.equal(result.truncated, true);
});

void test('exec skips decoding output after the retention cap without onOutput', async () => {
  const cap = 1024 * 1024;
  const frames = [
    startFrame,
    {
      type: 'output',
      seq: 0,
      stream: 'stdout',
      encoding: 'base64',
      data: Buffer.alloc(cap, 'a').toString('base64'),
    },
    output(1, 'post-cap'),
    exitFrame,
  ];
  const typedArrayWithBase64 = Uint8Array as unknown as {
    fromBase64?: (value: string) => Uint8Array;
  };
  const original = typedArrayWithBase64.fromBase64;
  let decodes = 0;
  typedArrayWithBase64.fromBase64 = function (value: string) {
    decodes++;
    return new Uint8Array(Buffer.from(value, 'base64'));
  };
  try {
    const { client } = mock(call =>
      call.url.pathname === sandboxPath ? Response.json(sandbox) : stream(frames)
    );
    const box = await client.sandboxes.get(sandboxId);
    const result = await box.exec(['test']);
    assert.equal(result.stdout.length, cap);
    assert.equal(result.truncated, true);
    assert.equal(decodes, 1);
  } finally {
    if (original) typedArrayWithBase64.fromBase64 = original;
    else delete typedArrayWithBase64.fromBase64;
  }
});

void test('exec still rejects invalid base64 after the retention cap without onOutput', async () => {
  const cap = 1024 * 1024;
  const frames = [
    startFrame,
    {
      type: 'output',
      seq: 0,
      stream: 'stdout',
      encoding: 'base64',
      data: Buffer.alloc(cap, 'a').toString('base64'),
    },
    { type: 'output', seq: 1, stream: 'stdout', encoding: 'base64', data: 'not base64!' },
    exitFrame,
  ];
  const { client } = mock(call =>
    call.url.pathname === sandboxPath ? Response.json(sandbox) : stream(frames)
  );
  const box = await client.sandboxes.get(sandboxId);
  await assert.rejects(box.exec(['test']), {
    code: 'invalid_response',
    message: 'The sandbox API returned invalid process output.',
  });
});

void test('exec still decodes and delivers live output for chunks beyond the retention cap', async () => {
  const cap = 1024 * 1024;
  const frames = [
    startFrame,
    {
      type: 'output',
      seq: 0,
      stream: 'stdout',
      encoding: 'base64',
      data: Buffer.alloc(cap, 'a').toString('base64'),
    },
    output(1, 'post-cap'),
    exitFrame,
  ];
  const typedArrayWithBase64 = Uint8Array as unknown as {
    fromBase64?: (value: string) => Uint8Array;
  };
  const original = typedArrayWithBase64.fromBase64;
  let decodes = 0;
  typedArrayWithBase64.fromBase64 = function (value: string) {
    decodes++;
    return new Uint8Array(Buffer.from(value, 'base64'));
  };
  try {
    const { client } = mock(call =>
      call.url.pathname === sandboxPath ? Response.json(sandbox) : stream(frames)
    );
    const box = await client.sandboxes.get(sandboxId);
    let live = '';
    const result = await box.exec(['test'], {
      onOutput: (_target, text) => {
        live += text;
      },
    });
    assert.equal(result.stdout.length, cap);
    assert.equal(result.truncated, true);
    assert.equal(live.length, cap + 'post-cap'.length);
    assert.ok(live.endsWith('post-cap'));
    assert.equal(decodes, 2);
  } finally {
    if (original) typedArrayWithBase64.fromBase64 = original;
    else delete typedArrayWithBase64.fromBase64;
  }
});

void test('exec fallback decoders accept whitespace and unpadded base64', async () => {
  const typedArrayWithBase64 = Uint8Array as unknown as {
    fromBase64?: (value: string) => Uint8Array;
  };
  const originalFromBase64 = typedArrayWithBase64.fromBase64;
  const globalWithBuffer = globalThis as { Buffer?: typeof Buffer };
  const originalBuffer = globalWithBuffer.Buffer;
  const frames = [
    startFrame,
    { type: 'output', seq: 0, stream: 'stdout', encoding: 'base64', data: 'YW\nJj' },
    { type: 'output', seq: 1, stream: 'stdout', encoding: 'base64', data: 'YQ' },
    exitFrame,
  ];
  const run = async () => {
    const { client } = mock(call =>
      call.url.pathname === sandboxPath ? Response.json(sandbox) : stream(frames)
    );
    const box = await client.sandboxes.get(sandboxId);
    return box.exec(['test']);
  };
  try {
    typedArrayWithBase64.fromBase64 = undefined;
    const withBuffer = await run();
    assert.equal(withBuffer.stdout, 'abca');
    assert.equal(withBuffer.truncated, false);
    const sandboxResponse = Response.json(sandbox);
    const execResponse = stream(frames);
    let requests = 0;
    const client = createClient({
      url: api,
      token: 'fixture-use',
      fetch: async () => (++requests === 1 ? sandboxResponse : execResponse),
    });
    const box = await client.sandboxes.get(sandboxId);
    globalWithBuffer.Buffer = undefined;
    const withoutBuffer = await box.exec(['test']);
    assert.equal(withoutBuffer.stdout, 'abca');
    assert.equal(withoutBuffer.truncated, false);
  } finally {
    if (originalFromBase64) typedArrayWithBase64.fromBase64 = originalFromBase64;
    else delete typedArrayWithBase64.fromBase64;
    globalWithBuffer.Buffer = originalBuffer;
  }
});

void test('process creation preserves a generated key across wake and an ambiguous network failure', async () => {
  let posts = 0;
  const { client, calls } = mock(call => {
    if (call.method === 'GET') return Response.json(sandbox);
    if (++posts === 1) return fail(503, 'sandbox_starting', { dispatched: false });
    if (posts === 2) throw new TypeError('Connection closed');
    return Response.json({ pid: processId, status: 'running', replayed: false }, { status: 201 });
  });
  const box = await client.sandboxes.get(sandboxId);
  const process = await box.spawn(['test'], { detached: true });
  assert.equal(process.pid, processId);
  const requests = calls.filter(call => call.method === 'POST');
  const keys = requests.map(call => call.headers.get('idempotency-key'));
  assert.equal(keys.length, 3);
  assert.ok(keys[0]);
  assert.equal(new Set(keys).size, 1);
  assert.equal(new Set(requests.map(call => call.body)).size, 1);
});

void test('process creation replays the same request after the response body disconnects', async () => {
  const created = { pid: processId, status: 'running', replayed: false };
  const steps = [Response.json(sandbox), droppedJson(201), Response.json(created, { status: 201 })];
  const { client, calls } = mock(() => steps.shift() ?? fail(400, 'unexpected'));
  const box = await client.sandboxes.get(sandboxId);
  assert.deepEqual(await box.processes.create({ argv: ['test'] }), created);
  const [, initial, replay] = calls;
  assert.equal(calls.length, 3);
  assert.ok(initial?.headers.get('idempotency-key'));
  assert.equal(replay?.headers.get('idempotency-key'), initial.headers.get('idempotency-key'));
  assert.equal(replay?.body, initial.body);
  assert.equal(replay?.operationSignal, initial.operationSignal);
});

void test('process creation does not retry malformed JSON or a schema mismatch', async () => {
  for (const response of [
    new Response('{', { status: 201, headers: { 'content-type': 'application/json' } }),
    Response.json({ unexpected: true }, { status: 201 }),
  ]) {
    const { client, calls } = mock(call =>
      call.method === 'GET' ? Response.json(sandbox) : response
    );
    const box = await client.sandboxes.get(sandboxId);
    await assert.rejects(box.processes.create({ argv: ['test'] }), { code: 'invalid_response' });
    assert.equal(calls.length, 2);
  }
});

void test('a write without an idempotency key does not retry a response body disconnect', async () => {
  const { client, calls } = mock(call =>
    call.method === 'GET' ? Response.json(sandbox) : droppedJson(200)
  );
  const box = await client.sandboxes.get(sandboxId);
  await assert.rejects(box.processes.signal(processId, 'TERM'), { code: 'network_error' });
  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.headers.get('idempotency-key'), null);
});

void test('exec rejects invalid base64 process output', async () => {
  const typedArrayWithBase64 = Uint8Array as unknown as {
    fromBase64?: (value: string) => Uint8Array;
  };
  const originalFromBase64 = typedArrayWithBase64.fromBase64;
  const rejectInvalid = async () => {
    for (const data of ['not base64!', 'YQ=', 'YQ===', '=YQ', 'Y', 'YWJj=']) {
      const invalid = {
        type: 'output',
        seq: 0,
        stream: 'stdout',
        encoding: 'base64',
        data,
      };
      const { client } = mock(call =>
        call.url.pathname === sandboxPath ? Response.json(sandbox) : stream([startFrame, invalid])
      );
      const box = await client.sandboxes.get(sandboxId);
      await assert.rejects(box.exec(['test']), {
        code: 'invalid_response',
        message: 'The sandbox API returned invalid process output.',
      });
    }
  };
  await rejectInvalid();
  try {
    typedArrayWithBase64.fromBase64 = undefined;
    await rejectInvalid();
  } finally {
    if (originalFromBase64) typedArrayWithBase64.fromBase64 = originalFromBase64;
    else delete typedArrayWithBase64.fromBase64;
  }
});

void test('exec preserves split UTF-8 across the output truncation boundary', async () => {
  const max = 1024 * 1024;
  const prefix = Buffer.alloc(max, 'a');
  prefix[max - 2] = 0xe2;
  prefix[max - 1] = 0x82;
  const continuation = Buffer.concat([Buffer.from([0xac]), Buffer.from('tail')]);
  const frames = [
    startFrame,
    {
      type: 'output',
      seq: 0,
      stream: 'stdout',
      encoding: 'base64',
      data: prefix.toString('base64'),
    },
    {
      type: 'output',
      seq: 1,
      stream: 'stdout',
      encoding: 'base64',
      data: continuation.toString('base64'),
    },
    exitFrame,
  ];
  const { client } = mock(call =>
    call.url.pathname === sandboxPath ? Response.json(sandbox) : stream(frames)
  );
  const box = await client.sandboxes.get(sandboxId);
  const live: string[] = [];
  const result = await box.exec(['test'], {
    onOutput: (_target, text) => {
      live.push(text);
    },
  });
  assert.equal(live.join(''), `${'a'.repeat(max - 2)}€tail`);
  assert.equal(result.stdout, `${'a'.repeat(max - 2)}\uFFFD`);
  assert.equal(result.truncated, true);
});

void test('exec frames NDJSON split across chunks and skips whitespace-only lines', async () => {
  const encoder = new TextEncoder();
  const text = `${JSON.stringify(startFrame)}\n\n   \n${JSON.stringify(output(0, 'hello'))}\n${JSON.stringify(exitFrame)}\n`;
  const fragments: string[] = [];
  for (let index = 0; index < text.length; index += 7) fragments.push(text.slice(index, index + 7));
  const { client } = mock(call =>
    call.url.pathname === sandboxPath
      ? Response.json(sandbox)
      : new Response(
          new ReadableStream({
            start(controller) {
              for (const fragment of fragments) controller.enqueue(encoder.encode(fragment));
              controller.close();
            },
          }),
          { headers: { 'content-type': 'application/x-ndjson' } }
        )
  );
  const box = await client.sandboxes.get(sandboxId);
  const result = await box.exec(['test']);
  assert.equal(result.stdout, 'hello');
  assert.equal(result.exitCode, 7);
});

void test('exec rejects an NDJSON frame that exceeds the line length before joining', async () => {
  const encoder = new TextEncoder();
  const huge = 'a'.repeat(2 * 1024 * 1024 + 1);
  const pieces = [
    `${JSON.stringify(startFrame)}\n`,
    huge.slice(0, 1_000_000),
    huge.slice(1_000_000),
    '\n',
  ];
  const { client } = mock(call =>
    call.url.pathname === sandboxPath
      ? Response.json(sandbox)
      : new Response(
          new ReadableStream({
            start(controller) {
              for (const piece of pieces) controller.enqueue(encoder.encode(piece));
              controller.close();
            },
          }),
          { headers: { 'content-type': 'application/x-ndjson' } }
        )
  );
  const box = await client.sandboxes.get(sandboxId);
  await assert.rejects(box.exec(['test']), {
    code: 'invalid_response',
    message: 'The process output frame is too large.',
  });
});

void test('exec recovery skips status checks while output advances and drains tail output after exit', async () => {
  let outputCalls = 0;
  let processCalls = 0;
  const { client, calls } = mock(call => {
    if (call.url.pathname === sandboxPath) return Response.json(sandbox);
    if (call.url.pathname === `${sandboxPath}/exec`) return stream([startFrame, output(0, 'a')]);
    if (call.url.pathname === `${processPath}/output`) {
      outputCalls++;
      if (outputCalls === 1) return Response.json({ chunks: [chunk(1, 'b')] });
      if (outputCalls === 2) return Response.json({ chunks: [chunk(2, 'c')] });
      if (outputCalls === 5) return Response.json({ chunks: [chunk(3, 'tail')] });
      return Response.json({ chunks: [] });
    }
    if (call.url.pathname === processPath) {
      processCalls++;
      if (processCalls === 1)
        return Response.json({
          ...processInfo,
          status: 'running',
          exitCode: null,
          endedAt: null,
        });
      return Response.json(processInfo);
    }
    return fail(400, 'unexpected');
  });
  const box = await client.sandboxes.get(sandboxId);
  const result = await box.exec(['test'], { pollIntervalMs: 1 });
  assert.equal(result.stdout, 'abctail');
  assert.equal(calls.filter(call => call.url.pathname === processPath).length, 2);
  assert.equal(calls.filter(call => call.url.pathname === `${processPath}/output`).length, 6);
});

void test('exec aborts the sibling recovery request when one poll fails', async () => {
  let statusStarted: (() => void) | undefined;
  const statusReady = new Promise<void>(resolve => {
    statusStarted = resolve;
  });
  let statusAborted = false;
  const { client } = mock(call => {
    if (call.url.pathname === sandboxPath) return Response.json(sandbox);
    if (call.url.pathname === `${sandboxPath}/exec`) return stream([startFrame]);
    if (call.url.pathname === `${processPath}/output`) {
      return statusReady.then(() => fail(400, 'invalid_output', undefined, false));
    }
    if (call.url.pathname === processPath) {
      statusStarted?.();
      return new Promise<Response>((_, reject) => {
        const signal = call.operationSignal;
        if (!signal) return reject(new Error('Missing operation signal'));
        if (signal.aborted) {
          statusAborted = true;
          reject(signal.reason);
          return;
        }
        signal.addEventListener(
          'abort',
          () => {
            statusAborted = true;
            reject(signal.reason);
          },
          { once: true }
        );
      });
    }
    return fail(400, 'unexpected', undefined, false);
  });
  const box = await client.sandboxes.get(sandboxId);
  await assert.rejects(box.exec(['test'], { pollIntervalMs: 1 }), { code: 'invalid_output' });
  assert.equal(statusAborted, true);
});

void test('a process handle waits for exit, retrieves output, and can send a signal', async () => {
  const steps = [
    Response.json(sandbox),
    Response.json({ pid: processId, status: 'running', replayed: false }, { status: 201 }),
    Response.json({ ...processInfo, status: 'running', exitCode: null, endedAt: null }),
    Response.json(processInfo),
    Response.json({ chunks: [chunk(3, 'ok')] }),
    Response.json({ delivered: true }),
  ];
  const { client, calls } = mock(() => steps.shift() ?? fail(400, 'unexpected'));
  const box = await client.sandboxes.get(sandboxId);
  const process = await box.spawn(['test'], { idempotencyKey: 'operation-1' });
  assert.deepEqual(await process.wait({ pollIntervalMs: 1 }), processInfo);
  assert.deepEqual(await process.output(3), { chunks: [chunk(3, 'ok')] });
  assert.deepEqual(await process.kill('INT'), { delivered: true });
  assert.equal(calls[1]?.headers.get('idempotency-key'), 'operation-1');
  assert.equal(calls[4]?.url.searchParams.get('from'), '3');
  assert.equal(calls[5]?.body, '{"signal":"INT"}');
});
