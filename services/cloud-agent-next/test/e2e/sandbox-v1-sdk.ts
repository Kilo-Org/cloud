import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { runCli } from '../../../../packages/sandbox-sdk/src/cli.js';
import { routes } from '../../../../packages/sandbox-sdk/src/endpoints.js';
import {
  createClient,
  SandboxError,
  sandboxScopes,
  type SandboxV1Scope,
} from '../../../../packages/sandbox-sdk/src/index.js';
import { SANDBOX_V1_ROUTE_SCOPES } from '../../src/v1/scopes.js';

const documentSchema = z.object({
  openapi: z.string(),
  paths: z.record(
    z.string(),
    z.record(
      z.string(),
      z.object({
        parameters: z.array(z.object({ in: z.string(), name: z.string() })).optional(),
      })
    )
  ),
});

function routeKey(method: string, path: string) {
  return `${method.toUpperCase()} ${path.replace(/:[^/]+|\{[^}]+\}/g, '{}')}`;
}

async function verifyOpenApi(url: string, localFetch: typeof fetch) {
  const response = await localFetch(new URL('/v1/openapi.json', url));
  assert.equal(response.status, 200);
  const document = documentSchema.parse(await response.json());
  assert.equal(document.openapi, '3.1.0');
  const operations = new Map(
    Object.entries(document.paths).flatMap(([path, methods]) =>
      Object.entries(methods).map(
        ([method, operation]) => [routeKey(method, path), operation] as const
      )
    )
  );
  operations.delete('GET /v1/openapi.json');
  assert.deepEqual(
    [...operations.keys()].sort(),
    Object.values(routes)
      .map(route => routeKey(route.method, route.path))
      .sort()
  );
  const serverScopes = new Map(
    Object.entries(SANDBOX_V1_ROUTE_SCOPES).map(
      ([key, scopes]) =>
        [routeKey(key.slice(0, key.indexOf(' ')), key.slice(key.indexOf(' ') + 1)), scopes] as const
    )
  );
  for (const route of Object.values(routes)) {
    const key = routeKey(route.method, route.path);
    assert.deepEqual([...route.scopes].sort(), [...(serverScopes.get(key) ?? [])].sort(), key);
    const parameters = operations.get(key)?.parameters ?? [];
    assert.equal(
      parameters.some(
        parameter => parameter.in === 'header' && parameter.name === 'Idempotency-Key'
      ),
      Boolean(route.idempotency),
      key
    );
  }
  console.log(
    `OpenAPI 3.1 matches all ${operations.size} SDK methods, scopes and idempotency headers.`
  );
}

function isNotFound(error: unknown): boolean {
  return error instanceof SandboxError && error.status === 404;
}

async function waitForDeletion(getSandbox: () => Promise<unknown>) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      await getSandbox();
    } catch (error) {
      if (isNotFound(error)) return;
      if (!(error instanceof SandboxError) || error.code !== 'workspace_deleting') throw error;
    }
    assert.ok(Date.now() < deadline, 'Sandbox deletion did not complete.');
    await delay(1_000);
  }
}

async function main() {
  const url = new URL(z.string().parse(process.env.SANDBOX_E2E_URL));
  assert.equal(url.protocol, 'http:');
  assert.ok(['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname));
  assert.ok(!url.username && !url.password);
  const localFetch: typeof fetch = (input, init) => {
    const request = new Request(input, init);
    assert.equal(new URL(request.url).origin, url.origin);
    return fetch(request, { redirect: 'error' });
  };
  const credentials: Record<SandboxV1Scope, string> = {
    [sandboxScopes.read]: z.string().min(1).parse(process.env.SANDBOX_E2E_READ_PAT),
    [sandboxScopes.use]: z.string().min(1).parse(process.env.SANDBOX_E2E_USE_PAT),
    [sandboxScopes.config]: z.string().min(1).parse(process.env.SANDBOX_E2E_CONFIG_PAT),
  };
  assert.equal(new Set(Object.values(credentials)).size, 3);
  await verifyOpenApi(url.href, localFetch);

  const use = createClient({
    url: url.href,
    token: credentials[sandboxScopes.use],
    fetch: localFetch,
  });
  const identity = await use.me();
  assert.equal(identity.scope, sandboxScopes.use);
  assert.equal(identity.sandboxApiEnabled, true);
  const sandbox = await use.sandboxes.create({ provider: 'kilo-managed' }, { timeoutMs: 120_000 });
  try {
    await sandbox.waitReady({ timeoutMs: 120_000 });
    const sentinel = 'sandbox sdk fixture\n';
    await sandbox.files.write('factory-fixture.txt', sentinel);
    assert.equal(await sandbox.files.readText('factory-fixture.txt'), sentinel);
    assert.ok(
      (await sandbox.files.list()).entries.some(file => file.name === 'factory-fixture.txt')
    );
    let streamed = '';
    const result = await sandbox.exec(['cat', 'factory-fixture.txt'], {
      onOutput(stream, text) {
        if (stream === 'stdout') streamed += text;
      },
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, sentinel);
    assert.equal(streamed, sentinel);
    assert.deepEqual(result.outputGaps, []);
    console.log(
      'One use PAT created a sandbox, round-tripped a file and streamed exec output with exit 0.'
    );

    let stdout = '';
    const cliExit = await runCli(
      ['sandbox', 'files', 'get', sandbox.id, 'factory-fixture.txt', '--json'],
      {
        env: { KILO_SANDBOX_URL: url.href, KILO_SANDBOX_TOKEN: credentials[sandboxScopes.use] },
        fetch: localFetch,
        signal: AbortSignal.timeout(30_000),
        stdout(value) {
          stdout += value.toString();
        },
        stderr() {
          throw new Error('The CLI wrote to stderr.');
        },
      }
    );
    assert.equal(cliExit, 0);
    const returned = z
      .object({ encoding: z.literal('base64'), data: z.string() })
      .parse(JSON.parse(stdout));
    assert.equal(Buffer.from(returned.data, 'base64').toString(), sentinel);
    console.log('The CLI returned the same file bytes as base64 JSON.');

    const model = 'kilo/fake-deterministic';
    const { chat, initialTurn } = await sandbox.chats.create({
      model,
      prompt: 'hello from the sandbox SDK factory test',
    });
    assert.ok(initialTurn.messageId, 'The first turn must have a message ID.');
    const turn = await chat.waitTurn(initialTurn.messageId, { timeoutMs: 180_000 });
    assert.equal(turn.status, 'completed');
    assert.ok(turn.assistant?.text?.includes('hello from the sandbox SDK factory test'));
    assert.ok((await chat.digest(initialTurn.messageId)).text.includes(turn.assistant.text));
    assert.ok((await sandbox.chats.list()).items.some(item => item.id === chat.id));
    assert.ok((await use.chats.list()).items.some(item => item.id === chat.id));
    const events = [];
    for await (const item of chat.events({ limit: 2 })) events.push(item);
    assert.ok(events.length > 0);
    console.log('The fake-model turn completed. The SDK read its digest, events and chat lists.');

    const seen = new Set<SandboxV1Scope>();
    const scoped = createClient({
      url: url.href,
      fetch: localFetch,
      token(scope) {
        seen.add(scope);
        return credentials[scope];
      },
    });
    assert.equal((await scoped.me()).scope, sandboxScopes.read);
    assert.equal(
      await (await scoped.sandboxes.get(sandbox.id)).files.readText('factory-fixture.txt'),
      sentinel
    );
    assert.ok(Array.isArray((await scoped.environments.list()).items));
    const profile = await scoped.profiles.create({ name: 'Sandbox SDK Factory' });
    try {
      assert.ok((await scoped.profiles.list()).items.some(item => item.id === profile.id));
      assert.equal((await scoped.profiles.get(profile.id)).name, 'Sandbox SDK Factory');
      assert.equal(
        (await scoped.profiles.update(profile.id, { description: 'local fixture' })).success,
        true
      );
      assert.equal((await scoped.profiles.get(profile.id)).description, 'local fixture');
    } finally {
      assert.equal((await scoped.profiles.delete(profile.id)).success, true);
    }
    await assert.rejects(scoped.profiles.get(profile.id), isNotFound);
    assert.deepEqual([...seen].sort(), Object.values(sandboxScopes).sort());
    console.log(
      'The resolver used read, use and config PATs for their scopes and completed profile CRUD.'
    );
  } finally {
    await sandbox.delete();
    await waitForDeletion(() => use.sandboxes.get(sandbox.id, { timeoutMs: 5_000 }));
    console.log('The use PAT deleted the sandbox. A subsequent GET returned 404.');
  }
}

try {
  await main();
} catch (error) {
  if (error instanceof SandboxError) {
    console.error(`Sandbox API returned ${error.status ?? 'no HTTP status'}: ${error.code}.`);
  } else {
    console.error(
      error instanceof Error ? error.name + ': ' + error.message : 'Verification failed.'
    );
  }
  process.exitCode = 1;
}
