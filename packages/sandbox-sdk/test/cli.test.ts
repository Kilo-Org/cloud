import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createPublicKey, verify } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runCli } from '../src/cli.js';
import { connect, connection } from '../src/credentials.js';
import { sandboxScopes } from '../src/index.js';
import {
  api,
  chat,
  chatPath,
  exitFrame,
  fail,
  lifecycle,
  me,
  mock,
  output,
  processId,
  sandbox,
  sandboxPath,
  startFrame,
  stream,
} from './http.js';

function cli(
  fetch: typeof globalThis.fetch,
  env: NodeJS.ProcessEnv = { KILO_SANDBOX_TOKEN: 'fixture' },
  signal = new AbortController().signal
) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    run: (args: string[]) =>
      runCli(args, {
        env: { KILO_SANDBOX_URL: api, ...env },
        signal,
        fetch,
        stdout: value => {
          stdout.push(Buffer.from(value).toString());
        },
        stderr: value => {
          stderr.push(Buffer.from(value).toString());
        },
      }),
  };
}

void test('JSON output is a single parseable value and human listings show state', async () => {
  const { fetch } = mock(() =>
    Response.json({ items: [{ ...sandbox, label: 'Sample' }], nextCursor: null })
  );
  const machine = cli(fetch);
  assert.equal(await machine.run(['sandbox', '--json', 'ls']), 0);
  assert.deepEqual(JSON.parse(machine.stdout.join('')), {
    items: [{ ...sandbox, label: 'Sample' }],
    nextCursor: null,
  });
  assert.deepEqual(machine.stderr, []);
  const human = cli(fetch);
  assert.equal(await human.run(['ls']), 0);
  assert.equal(human.stdout.join(''), 'sandbox-1  running  Sample\n');
});

void test('CLI puts typed JSON errors on stderr and uses separate usage and service exit codes', async () => {
  const { fetch, calls } = mock(() =>
    fail(403, 'scope_required', { scope: sandboxScopes.use }, false)
  );
  const remote = cli(fetch);
  assert.equal(await remote.run(['me', '--json']), 1);
  assert.deepEqual(remote.stdout, []);
  assert.deepEqual(JSON.parse(remote.stderr.join('')), {
    error: {
      code: 'scope_required',
      kind: 'Unavailable',
      message: 'Mock refusal',
      status: 403,
      retryable: false,
      details: { scope: sandboxScopes.use },
    },
  });

  const invalid = cli(fetch);
  assert.equal(await invalid.run(['get', '--json']), 2);
  assert.deepEqual(invalid.stdout, []);
  assert.equal(JSON.parse(invalid.stderr.join('')).error.code, 'usage_error');
  assert.equal(calls.length, 1);
});

void test('CLI help accepts operands and leaves the API untouched', async () => {
  const { fetch, calls } = mock(() => fail(400, 'unexpected'));
  const command = cli(fetch);
  assert.equal(await command.run(['exec', 'sandbox-1', '--help']), 0);
  assert.match(command.stdout.join(''), /kilo sandbox exec/);
  assert.equal(calls.length, 0);
});

void test('CLI reports local --input failures and rejects conflicting create flags', async () => {
  const home = await mkdtemp(join(tmpdir(), 'sandbox-sdk-test-'));
  try {
    const { fetch, calls } = mock(() => fail(400, 'unexpected'));
    const large = join(home, 'large.json');
    await writeFile(large, ' '.repeat(1024 * 1024 + 1));
    for (const [flags, message] of [
      [['--input', join(home, 'missing.json')], /Could not open/],
      [['--input', large], /at most 1 MiB/],
      [['--input', large, '--label', 'fixture'], /cannot be combined/],
    ] as const) {
      const command = cli(fetch);
      assert.equal(await command.run(['create', ...flags]), 2);
      assert.match(command.stderr.join(''), message);
    }
    assert.equal(calls.length, 0);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

void test('CLI login maps a non-JSON issuer response to a typed error', async () => {
  const { fetch } = mock(() => new Response('<html>Fixture unavailable</html>', { status: 503 }));
  const command = cli(fetch, { KILO_SANDBOX_ISSUER: 'https://login.example.com' });
  assert.equal(await command.run(['login', '--json']), 1);
  const result = JSON.parse(command.stderr.join(''));
  assert.equal(result.error.code, 'invalid_oauth_response');
  assert.equal(result.error.status, 503);
});

void test('human exec returns 124 for a streamed timeout', async () => {
  const { fetch } = mock(call =>
    call.url.pathname === sandboxPath
      ? Response.json(sandbox)
      : stream([startFrame, { type: 'exit', exitCode: null, signal: 'SIGKILL', timedOut: true }])
  );
  assert.equal(await cli(fetch).run(['exec', 'sandbox-1', '--', 'test']), 124);
});

void test('chat events exits 130 on caller abort and reports the resume cursor in JSON', async t => {
  for (const json of [false, true]) {
    await t.test(json ? 'JSON' : 'human', async () => {
      const controller = new AbortController();
      const event = { entityId: 'message-1', type: 'message', timestamp: '1', data: {} };
      const { fetch } = mock(call => {
        if (call.url.pathname === chatPath) return Response.json(chat);
        if (call.url.searchParams.get('cursor') === 'next') {
          controller.abort();
          return new Response();
        }
        return Response.json({
          items: [event],
          cursor: 'next',
          hasMore: false,
          chatStatus: 'running',
        });
      });
      const command = cli(fetch, undefined, controller.signal);
      const args = ['chat', 'events', 'chat-1', '--follow'];
      if (json) args.push('--json');
      assert.equal(await command.run(args), 130);
      if (json) {
        assert.deepEqual(JSON.parse(command.stdout.join('')), event);
        const { error } = JSON.parse(command.stderr.join(''));
        assert.equal(error.code, 'aborted');
        assert.deepEqual(error.details, { cursor: 'next' });
      } else {
        assert.match(command.stdout.join(''), /message-1/);
        assert.match(command.stderr.join(''), /aborted/);
      }
    });
  }
});

void test('chat events still exits 1 on a deadline', async () => {
  const { fetch } = mock(call =>
    call.url.pathname === chatPath ? Response.json(chat) : new Promise<Response>(() => {})
  );
  const command = cli(fetch);
  assert.equal(
    await command.run(['chat', 'events', 'chat-1', '--follow', '--timeout-ms', '100', '--json']),
    1
  );
  assert.equal(JSON.parse(command.stderr.join('')).error.code, 'deadline_exceeded');
});

void test('cleanup commands use the supplied ID even when metadata reads are refused', async t => {
  const cases = [
    { args: ['stop', 'sandbox-1'], method: 'POST', path: `${sandboxPath}/stop`, result: lifecycle },
    { args: ['rm', 'sandbox-1'], method: 'DELETE', path: sandboxPath, result: lifecycle },
    { args: ['chat', 'interrupt', 'chat-1'], method: 'POST', path: `${chatPath}/interrupt` },
    { args: ['chat', 'stop', 'chat-1'], method: 'POST', path: `${chatPath}/stop` },
    {
      args: ['chat', 'rm', 'chat-1'],
      method: 'DELETE',
      path: chatPath,
      result: { deleted: true, cleanup: 'complete' },
    },
    {
      args: ['chat', 'interactions', 'reject', 'chat-1', 'question-1'],
      method: 'POST',
      path: `${chatPath}/interactions/question-1/reject`,
      body: '{}',
    },
  ];
  for (const { args, method, path, result = { accepted: true }, body = '' } of cases) {
    await t.test(args.join(' '), async () => {
      const { fetch, calls } = mock(call => {
        if (call.method === 'GET') return fail(403, 'access_denied', undefined, false);
        return Response.json(result, { status: path.startsWith(sandboxPath) ? 202 : 200 });
      });
      const command = cli(fetch);
      assert.equal(await command.run([...args, '--json']), 0, command.stderr.join(''));
      assert.deepEqual(JSON.parse(command.stdout.join('')), result);
      assert.deepEqual(command.stderr, []);
      assert.deepEqual(
        calls.map(call => [call.method, call.url.pathname, call.body]),
        [[method, path, body]]
      );
    });
  }
});

void test('human exec separates output streams and propagates the command exit code', async () => {
  const { fetch, calls } = mock(call =>
    call.url.pathname === sandboxPath
      ? Response.json(sandbox)
      : stream([startFrame, output(0, 'hello\n'), output(1, 'detail\n', 'stderr'), exitFrame])
  );
  const human = cli(fetch);
  assert.equal(await human.run(['exec', 'sandbox-1', '--', 'echo', '--json']), 7);
  assert.equal(human.stdout.join(''), 'hello\n');
  assert.equal(human.stderr.join(''), 'detail\n');
  assert.deepEqual(JSON.parse(calls[1]?.body ?? '{}'), { argv: ['echo', '--json'] });

  const machine = cli(fetch);
  assert.equal(await machine.run(['exec', 'sandbox-1', '--json', '--', 'echo', 'hello']), 0);
  assert.equal(machine.stderr.join(''), '');
  assert.deepEqual(JSON.parse(machine.stdout.join('')), {
    pid: processId,
    exitCode: 7,
    signal: null,
    stdout: 'hello\n',
    stderr: 'detail\n',
    timedOut: false,
    truncated: false,
    outputGaps: [],
  });
});

void test('human exec warns on stderr when output is missing and preserves the remote exit code', async () => {
  const { fetch } = mock(call =>
    call.url.pathname === sandboxPath
      ? Response.json(sandbox)
      : stream([startFrame, output(0, 'first\n'), output(2, 'last\n'), exitFrame])
  );
  const human = cli(fetch);
  assert.equal(await human.run(['exec', 'sandbox-1', '--', 'test']), 7);
  assert.equal(human.stdout.join(''), 'first\nlast\n');
  assert.match(human.stderr.join(''), /warning: .*output.*missing/i);
});

void test('human exec streams past the SDK buffer limit without a warning', async () => {
  const chunk = 'a'.repeat(600 * 1024);
  const { fetch } = mock(call =>
    call.url.pathname === sandboxPath
      ? Response.json(sandbox)
      : stream([startFrame, output(0, chunk), output(1, chunk), exitFrame])
  );
  const human = cli(fetch);
  assert.equal(await human.run(['exec', 'sandbox-1', '--', 'test']), 7);
  assert.equal(human.stdout.join('').length, 2 * chunk.length);
  assert.deepEqual(human.stderr, []);
});

void test('files get exposes binary content in JSON as base64', async () => {
  const { fetch } = mock(call =>
    call.url.pathname === sandboxPath ? Response.json(sandbox) : new Response(Uint8Array.of(0, 255))
  );
  const machine = cli(fetch);
  assert.equal(await machine.run(['files', 'get', 'sandbox-1', 'binary', '--json']), 0);
  assert.deepEqual(JSON.parse(machine.stdout.join('')), {
    path: 'binary',
    encoding: 'base64',
    data: 'AP8=',
  });
});

void test('device login stores one private grant and refreshes separate use and config bearer tokens', async () => {
  const home = await mkdtemp(join(tmpdir(), 'sandbox-sdk-test-'));
  try {
    const minted = [sandboxScopes.use, sandboxScopes.config].map(scope => ({
      audience: 'cloud-agent-next',
      scope,
      token_type: 'Bearer',
      expires_in: 300,
      access_token: `fixture-${scope}`,
    }));
    const uts = 'https://login.example.com';
    const oauth: { grant?: string; params: URLSearchParams; proof?: string }[] = [];
    const { fetch, calls } = mock(call => {
      const params = new URLSearchParams(call.body);
      if (call.url.pathname === '/device_authorization') {
        oauth.push({ params });
        return Response.json({
          device_code: 'fixture-device',
          user_code: 'CODE-TEST',
          verification_uri: `${uts}/device`,
          interval: 1,
          expires_in: 15,
        });
      }
      if (call.url.pathname === '/token') {
        const grant = params.get('grant_type') ?? undefined;
        oauth.push({ grant, params, proof: call.headers.get('dpop') ?? undefined });
        return Response.json(
          grant === 'refresh_token'
            ? { issued_tokens: minted.filter(item => item.scope === params.get('scope')) }
            : { issued_tokens: minted, refresh_token: 'fixture-refresh' }
        );
      }
      if (call.url.pathname === '/v1/me') return Response.json(me);
      if (call.url.pathname === '/v1/environments/environment-1/builds/build-1/logs')
        return Response.json({
          buildId: '00000000-0000-4000-8000-000000000020',
          lines: [],
          nextCursor: 0,
          truncated: false,
          complete: true,
        });
      return fail(400, 'unexpected');
    });
    const env = { XDG_CONFIG_HOME: home, KILO_SANDBOX_ISSUER: uts };
    const login = cli(fetch, env);
    assert.equal(await login.run(['login', '--scope', 'use', '--scope', 'config', '--json']), 0);
    assert.deepEqual(JSON.parse(login.stdout.join('')), {
      scopes: [sandboxScopes.use, sandboxScopes.config],
      organizationId: null,
    });
    assert.match(login.stderr.join(''), /CODE-TEST/);
    assert.doesNotMatch(
      login.stdout.join('') + login.stderr.join(''),
      /fixture-(device|refresh|cloud-agent-next:sandboxes\.v1\.)/
    );
    const path = join(home, 'kilo', 'sandbox-credentials.json');
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal(JSON.parse(await readFile(path, 'utf8')).refreshToken, 'fixture-refresh');

    assert.equal(await cli(fetch, env).run(['me']), 0);
    assert.equal(
      await cli(fetch, env).run(['envs', 'build-logs', 'environment-1', 'build-1', '--json']),
      0
    );
    assert.equal(oauth[0]?.params.get('client_id'), 'kilo-cli');
    assert.equal(oauth[0]?.params.get('scope'), `${sandboxScopes.use} ${sandboxScopes.config}`);
    assert.equal(oauth[1]?.grant, 'urn:ietf:params:oauth:grant-type:device_code');
    assert.deepEqual(
      oauth.slice(2).map(request => request.params.get('scope')),
      [sandboxScopes.use, sandboxScopes.config]
    );
    assert.deepEqual(
      calls
        .filter(call => call.url.host === 'sandbox.example.com')
        .map(call => call.headers.get('authorization')),
      [`Bearer fixture-${sandboxScopes.use}`, `Bearer fixture-${sandboxScopes.config}`]
    );
    const beforeConcurrent = oauth.length;
    const client = await connect(
      connection({ ...env, KILO_SANDBOX_URL: api }, { fetch, signal: new AbortController().signal })
    );
    await Promise.all([client.me(), client.me()]);
    assert.equal(oauth.length - beforeConcurrent, 1);
    const proofIds = new Set<string>();
    const publicKeys = new Set<string>();
    for (const request of oauth.slice(1)) {
      const [header = '', claims = '', signature = ''] = request.proof?.split('.') ?? [];
      const { jwk, alg } = JSON.parse(Buffer.from(header, 'base64url').toString());
      const { htu, htm, jti } = JSON.parse(Buffer.from(claims, 'base64url').toString());
      assert.equal(htu, `${uts}/token`);
      assert.equal(htm, 'POST');
      assert.equal(alg, 'ES256');
      assert.ok(
        verify(
          'sha256',
          Buffer.from(`${header}.${claims}`),
          {
            key: createPublicKey({ key: jwk, format: 'jwk' }),
            dsaEncoding: 'ieee-p1363',
          },
          Buffer.from(signature, 'base64url')
        )
      );
      proofIds.add(jti);
      publicKeys.add(JSON.stringify(jwk));
    }
    assert.equal(proofIds.size, 4);
    assert.equal(publicKeys.size, 1);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

void test('the bin entry preserves machine-readable stdout over loopback HTTP', async () => {
  const server = createServer((request, response) => {
    response.writeHead(request.url === '/v1/me' ? 200 : 404, {
      'content-type': 'application/json',
    });
    response.end(JSON.stringify(me));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const { stdout, stderr } = await promisify(execFile)(
      process.execPath,
      [
        '--import',
        'tsx',
        fileURLToPath(new URL('../src/bin.ts', import.meta.url)),
        'sandbox',
        'me',
        '--json',
        '--url',
        `http://127.0.0.1:${addr.port}`,
      ],
      { timeout: 10_000, env: { ...process.env, KILO_SANDBOX_TOKEN: 'fixture-use' } }
    );
    assert.deepEqual(JSON.parse(stdout), me);
    assert.equal(stderr, '');
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close(error => (error ? reject(error) : resolve()))
    );
  }
});
