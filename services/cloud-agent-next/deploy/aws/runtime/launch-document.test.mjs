import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rootCertificates } from 'node:tls';
import {
  drainUnitProcesses,
  installProxyTrust,
  loadLaunchFromProxy,
  parseLaunchEnvelope,
  readLaunchDocument,
  stackProxyAddress,
  startLaunchFromProxy,
} from './launch-document.mjs';

function fixture(override = {}) {
  const deadlineAt = Date.now() + 60_000;
  const document = {
    format: 1,
    deadlineAt,
    argv: ['/bin/echo', 'two words', '$(exit 79)', ''],
    env: { PATH: '/usr/bin:/bin', CALLER: 'value' },
    ...override,
  };
  const bytes = Buffer.from(JSON.stringify(document));
  const envelope = {
    url: 'https://customer-artifacts.s3.us-east-1.amazonaws.com/kilo/launch/allocation-1.json?test-signature=1',
    sha256: createHash('sha256').update(bytes).digest('hex'),
    deadlineAt,
  };
  return { envelope, bytes, document };
}

test('the loader preserves typed argv and supplies only the launch-owned environment', async () => {
  const { envelope, bytes, document } = fixture();
  const result = await readLaunchDocument(parseLaunchEnvelope(envelope), async (url, options) => {
    assert.equal(url, envelope.url);
    assert.equal(options.redirect, 'error');
    return new Response(bytes);
  });
  assert.deepEqual(result, { argv: document.argv, env: document.env });
  assert.equal(Object.hasOwn(result.env, 'AWS_ACCESS_KEY_ID'), false);
});

test('the loader refuses integrity failure, expired data and malformed execution data', async () => {
  const original = fixture();
  await assert.rejects(
    readLaunchDocument(
      { ...original.envelope, sha256: '0'.repeat(64) },
      async () => new Response(original.bytes)
    ),
    /integrity/
  );
  for (const data of [
    { deadlineAt: 0 },
    { argv: ['/bin/sh', 'bad\0value'] },
    { env: { 'bad=value': 'value' } },
    { argv: [] },
    { env: [] },
  ]) {
    const { envelope, bytes } = fixture(data);
    await assert.rejects(
      readLaunchDocument(envelope, async () => new Response(bytes)),
      /Invalid AWS launch document/
    );
  }
});

test('the loader cancels an oversized stream before parsing it', async () => {
  const { envelope } = fixture();
  let cancelled = false;
  const response = new Response(
    new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(65_536));
      },
      cancel() {
        cancelled = true;
      },
    })
  );
  await assert.rejects(
    readLaunchDocument(envelope, async () => response),
    /download failed/
  );
  assert.equal(cancelled, true);
});

test('the envelope cannot redirect launch authority to another host or storage prefix', () => {
  const { envelope } = fixture();
  for (const url of [
    'http://customer-artifacts.s3.us-east-1.amazonaws.com/kilo/launch/a.json',
    'https://127.0.0.1/kilo/launch/a.json',
    'https://customer-artifacts.s3.us-east-1.amazonaws.com/proxy/private/ca.key',
    'https://user:password@customer-artifacts.s3.us-east-1.amazonaws.com/kilo/launch/a.json',
  ])
    assert.throws(() => parseLaunchEnvelope({ ...envelope, url }));
  assert.throws(() => parseLaunchEnvelope({ ...envelope, deadlineAt: Date.now() - 1 }));
  assert.throws(() => parseLaunchEnvelope({ ...envelope, proxy: 'https://proxy:3128' }));
});

test('proxy trust preserves public roots and is readable by the workload', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aws-trust-test-'));
  try {
    const publicRootsPath = join(directory, 'public.pem');
    const publicRoots = rootCertificates[0];
    const proxyCa = rootCertificates[1];
    await writeFile(publicRootsPath, publicRoots);
    const env = await installProxyTrust(
      {
        PATH: '/usr/bin',
        KILO_AWS_EGRESS_CA_CERTIFICATE: proxyCa,
        SSL_CERT_FILE: '/wrong',
        GIT_SSL_CAINFO: '/wrong',
      },
      { publicRootsPath, tempRoot: directory }
    );
    assert.equal(env.PATH, '/usr/bin');
    assert.equal(Object.hasOwn(env, 'KILO_AWS_EGRESS_CA_CERTIFICATE'), false);
    assert.equal(await readFile(env.NODE_EXTRA_CA_CERTS, 'utf8'), proxyCa);
    assert.equal(await readFile(env.SSL_CERT_FILE, 'utf8'), publicRoots + '\n' + proxyCa);
    assert.equal(env.GIT_SSL_CAINFO, env.SSL_CERT_FILE);
    assert.equal(env.CURL_CA_BUNDLE, env.SSL_CERT_FILE);
    assert.equal((await stat(env.SSL_CERT_FILE)).mode & 0o777, 0o644);
    assert.equal((await stat(join(env.SSL_CERT_FILE, '..'))).mode & 0o777, 0o755);
    await assert.rejects(installProxyTrust({ KILO_AWS_EGRESS_CA_CERTIFICATE: 'invalid' }));
    assert.deepEqual(await installProxyTrust({ PATH: '/usr/bin' }), { PATH: '/usr/bin' });
  } finally {
    await chmod(directory, 0o700);
    await rm(directory, { recursive: true, force: true });
  }
});

test('a sandbox VM finds the stack proxy as its DHCP DNS server', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kilo-proxy-address-'));
  try {
    const path = join(root, 'resolv.conf');
    await writeFile(path, '# managed by resolved\nnameserver 10.84.0.10\nsearch .\n');
    assert.equal(await stackProxyAddress(path), '10.84.0.10');
    await writeFile(path, 'nameserver 8.8.8.8\n');
    await assert.rejects(stackProxyAddress(path), /proxy address unavailable/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const STOP_HEADER = 'x-kilo-stop-token';

test('the loader keeps the stop header out of the launch environment', async () => {
  const { bytes, document } = fixture();
  const ca = 'proxy-ca-fixture';
  const stopHeader = 'v1.stop-fixture';
  const result = await loadLaunchFromProxy({
    address: async () => '10.84.0.10',
    wait: async () => assert.fail('must not wait for a launch document'),
    fetch: async url =>
      url.endsWith('/ca.pem')
        ? new Response(ca)
        : new Response(bytes, { headers: { [STOP_HEADER]: stopHeader } }),
  });
  assert.equal(result.stopProof, stopHeader);
  assert.deepEqual(result.document.argv, document.argv);
  assert.deepEqual(result.document.env, { ...document.env, KILO_AWS_EGRESS_CA_CERTIFICATE: ca });
  assert.equal(
    Object.values(result.document.env).includes(stopHeader),
    false,
    'the stop token must never enter document.env'
  );
});

test('the loader stops polling when the allocation is no longer available', async () => {
  let waited = false;
  await assert.rejects(
    loadLaunchFromProxy({
      address: async () => '10.84.0.10',
      wait: async () => {
        waited = true;
      },
      fetch: async url =>
        url.endsWith('/ca.pem')
          ? new Response('proxy-ca-fixture')
          : new Response(null, { status: 410 }),
    }),
    /no longer available/
  );
  assert.equal(waited, false);
});

async function runCleanStop(stopHeader) {
  const { bytes } = fixture();
  const ca = rootCertificates[1];
  const calls = [];
  const tempRoot = await mkdtemp(join(tmpdir(), 'kilo-stop-test-'));
  let signal;
  let spawned;
  const spawnedChild = new Promise(resolve => {
    spawned = resolve;
  });
  let exitCode;
  const spawn = command => {
    const child = new EventEmitter();
    if (command === 'sync') {
      queueMicrotask(() => child.emit('close', 0));
      return child;
    }
    child.kill = () => queueMicrotask(() => child.emit('exit', 0, null));
    spawned();
    return child;
  };
  try {
    const pending = startLaunchFromProxy({
      address: async () => '10.84.0.10',
      wait: async () => assert.fail('must not wait for a launch document'),
      tempRoot,
      drain: async () => {},
      spawn,
      onSignal: handler => {
        signal = handler;
        return () => {};
      },
      exit: code => {
        exitCode = code;
      },
      fetch: async (url, init = {}) => {
        calls.push({ url, init });
        if (url.endsWith('/ca.pem')) return new Response(ca);
        if (url.endsWith('/launch'))
          return new Response(bytes, {
            headers: stopHeader ? { [STOP_HEADER]: stopHeader } : {},
          });
        return new Response(null, { status: 204 });
      },
    });
    await spawnedChild;
    signal();
    await pending;
    assert.equal(exitCode, 0);
    const stopped = calls.find(call => call.url.endsWith('/stopped'));
    assert.ok(stopped);
    assert.equal(stopped.init.method, 'POST');
    return new Headers(stopped.init.headers);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

test('a clean stop forwards the launch stop header', async () => {
  const headers = await runCleanStop('v1.stop-fixture');
  assert.equal(headers.get(STOP_HEADER), 'v1.stop-fixture');
});

test('a clean stop sends no stop header when the launch had none', async () => {
  const headers = await runCleanStop(undefined);
  assert.equal(headers.get(STOP_HEADER), null);
});

test('a sandbox VM polls the proxy until its grant and launch document exist', async () => {
  const { bytes, document } = fixture();
  const ca = '-----BEGIN CERTIFICATE-----\nproxy\n-----END CERTIFICATE-----\n';
  const launches = [new Response(null, { status: 403 }), new Response(null, { status: 404 })];
  const requested = [];
  let waits = 0;
  const result = await loadLaunchFromProxy({
    address: async () => '10.84.0.10',
    wait: async () => {
      waits += 1;
    },
    fetch: async url => {
      requested.push(url);
      if (url.endsWith('/ca.pem')) return new Response(ca);
      return launches.shift() ?? new Response(bytes);
    },
  });
  assert.equal(waits, 2);
  assert.equal(result.base, 'http://10.84.0.10:3129');
  assert.deepEqual(result.document.argv, document.argv);
  assert.deepEqual(result.document.env, { ...document.env, KILO_AWS_EGRESS_CA_CERTIFICATE: ca });
  assert.ok(requested.every(url => url.startsWith('http://10.84.0.10:3129/')));

  const expired = fixture({ deadlineAt: Date.now() - 1 }).bytes;
  await assert.rejects(
    loadLaunchFromProxy({
      address: async () => '10.84.0.10',
      wait: async () => assert.fail('an expired document must not be polled again'),
      fetch: async url => new Response(url.endsWith('/ca.pem') ? ca : expired),
    }),
    /Invalid AWS launch document/
  );
});

test('a clean stop waits until every other process of the unit exited', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kilo-drain-'));
  try {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(root, 'proc/self'), { recursive: true });
    await mkdir(join(root, 'cgroup/system.slice/kilo-sandbox.service'), { recursive: true });
    await writeFile(join(root, 'proc/self/cgroup'), '0::/system.slice/kilo-sandbox.service\n');
    const procs = join(root, 'cgroup/system.slice/kilo-sandbox.service/cgroup.procs');
    let running = [10, 20, 30];
    await writeFile(procs, running.join('\n') + '\n');
    const signalled = [];
    await drainUnitProcesses({
      procRoot: join(root, 'proc'),
      cgroupRoot: join(root, 'cgroup'),
      pid: 10,
      kill: (pid, signal) => signalled.push([pid, signal]),
      wait: async () => {
        running = running.slice(0, -1);
        await writeFile(procs, running.join('\n') + '\n');
      },
    });
    assert.deepEqual(signalled, [
      [20, 'SIGTERM'],
      [30, 'SIGTERM'],
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a clean stop drains the innermost owning unit cgroup only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kilo-drain-'));
  try {
    const { mkdir } = await import('node:fs/promises');
    const outer = join(root, 'cgroup/system.slice/outer.scope');
    const unit = join(outer, 'inner.service');
    await mkdir(join(root, 'proc/self'), { recursive: true });
    await mkdir(join(unit, 'kilo-runtime'), { recursive: true });
    await writeFile(
      join(root, 'proc/self/cgroup'),
      '0::/system.slice/outer.scope/inner.service/kilo-runtime\n'
    );
    const files = [
      [join(outer, 'cgroup.procs'), [99]],
      [join(unit, 'cgroup.procs'), [20]],
      [join(unit, 'kilo-runtime/cgroup.procs'), [30]],
    ];
    for (const [file, pids] of files) await writeFile(file, pids.join('\n') + '\n');
    const signalled = [];
    await drainUnitProcesses({
      procRoot: join(root, 'proc'),
      cgroupRoot: join(root, 'cgroup'),
      pid: 10,
      kill: (pid, signal) => signalled.push([pid, signal]),
      wait: async () => {
        for (const [file] of files) await writeFile(file, '');
      },
    });
    assert.deepEqual(
      signalled.sort(([a], [b]) => a - b),
      [
        [20, 'SIGTERM'],
        [30, 'SIGTERM'],
      ]
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a clean stop rejects when the unit cgroup cannot be read', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kilo-drain-'));
  try {
    const { mkdir } = await import('node:fs/promises');
    const unit = join(root, 'cgroup/system.slice/kilo-sandbox.service');
    await mkdir(join(root, 'proc/self'), { recursive: true });
    await mkdir(unit, { recursive: true });
    await writeFile(join(root, 'proc/self/cgroup'), '0::/system.slice/kilo-sandbox.service\n');
    const input = {
      procRoot: join(root, 'proc'),
      cgroupRoot: join(root, 'cgroup'),
      pid: 10,
      kill: () => assert.fail('must not signal while the unit cgroup is unreadable'),
      wait: async () => {},
    };
    // A missing root cgroup.procs must not be mistaken for an empty unit.
    await assert.rejects(drainUnitProcesses(input), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a clean stop rejects non-missing errors in descendant cgroups', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kilo-drain-'));
  try {
    const { mkdir } = await import('node:fs/promises');
    const unit = join(root, 'cgroup/system.slice/kilo-sandbox.service');
    await mkdir(join(root, 'proc/self'), { recursive: true });
    await mkdir(join(unit, 'kilo-runtime/cgroup.procs'), { recursive: true });
    await writeFile(join(root, 'proc/self/cgroup'), '0::/system.slice/kilo-sandbox.service\n');
    await writeFile(join(unit, 'cgroup.procs'), '10\n20\n');
    await assert.rejects(
      drainUnitProcesses({
        procRoot: join(root, 'proc'),
        cgroupRoot: join(root, 'cgroup'),
        pid: 10,
        kill: () => {},
        wait: async () => {},
      }),
      { code: 'EISDIR' }
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a clean stop drains descendant cgroups when launched in a delegated subgroup', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kilo-drain-'));
  try {
    const { mkdir } = await import('node:fs/promises');
    const unit = join(root, 'cgroup/system.slice/kilo-sandbox.service');
    await mkdir(join(root, 'proc/self'), { recursive: true });
    await mkdir(join(unit, 'kilo-runtime'), { recursive: true });
    await mkdir(join(unit, 'kilo-workloads/tools'), { recursive: true });
    await writeFile(
      join(root, 'proc/self/cgroup'),
      '0::/system.slice/kilo-sandbox.service/kilo-runtime\n'
    );
    const files = [
      [join(unit, 'cgroup.procs'), [10, 20]],
      [join(unit, 'kilo-runtime/cgroup.procs'), [10, 30]],
      [join(unit, 'kilo-workloads/tools/cgroup.procs'), [40]],
    ];
    for (const [file, pids] of files) await writeFile(file, pids.join('\n') + '\n');
    const signalled = [];
    await drainUnitProcesses({
      procRoot: join(root, 'proc'),
      cgroupRoot: join(root, 'cgroup'),
      pid: 10,
      kill: (pid, signal) => signalled.push([pid, signal]),
      wait: async () => {
        for (const [file] of files) await writeFile(file, '');
      },
    });
    assert.deepEqual(
      signalled.sort(([a], [b]) => a - b),
      [
        [20, 'SIGTERM'],
        [30, 'SIGTERM'],
        [40, 'SIGTERM'],
      ]
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
