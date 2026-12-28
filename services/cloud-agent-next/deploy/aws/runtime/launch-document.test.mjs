import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rootCertificates } from 'node:tls';
import { EventEmitter } from 'node:events';
import {
  createPrivilegedProxyFetch,
  drainUnitProcesses,
  installProxyTrust,
  loadLaunchFromProxy,
  parseLaunchEnvelope,
  readLaunchDocument,
  stackProxyAddress,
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
    await writeFile(path, 'nameserver 10.84.0.11\n');
    await assert.rejects(stackProxyAddress(path), /proxy address unavailable/);
    await writeFile(path, 'nameserver 10.84.0.10\nnameserver 8.8.8.8\n');
    await assert.rejects(stackProxyAddress(path), /proxy address unavailable/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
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

test('createPrivilegedProxyFetch binds localPort < 1024, retries EADDRINUSE, and handles 204/redirects', async () => {
  const seenOptions = [];
  let callIndex = 0;
  const fakeRequest = (options, onResponse) => {
    seenOptions.push(options);
    const req = new EventEmitter();
    req.end = () => {
      const current = callIndex++;
      queueMicrotask(() => {
        if (current === 0) {
          const err = Object.assign(new Error('in use'), { code: 'EADDRINUSE' });
          req.emit('error', err);
          return;
        }
        if (current === 1) {
          const err = Object.assign(new Error('time wait'), { code: 'EADDRNOTAVAIL' });
          req.emit('error', err);
          return;
        }
        const res = new EventEmitter();
        res.resume = () => {};
        res.destroy = () => {};
        if (current === 2) {
          res.statusCode = 200;
          res.headers = { 'content-type': 'application/json' };
          onResponse(res);
          res.emit('data', Buffer.from('{"ok":true}'));
          res.emit('end');
          return;
        }
        if (current === 3) {
          res.statusCode = 204;
          res.headers = {};
          onResponse(res);
          res.emit('end');
          return;
        }
        if (current === 4) {
          res.statusCode = 304;
          res.headers = {};
          onResponse(res);
          res.emit('end');
          return;
        }
        res.statusCode = 302;
        res.headers = { location: 'http://10.84.0.10:3129/elsewhere' };
        onResponse(res);
        res.emit('error', new Error('late stream reset'));
      });
    };
    return req;
  };

  const fetcher = createPrivilegedProxyFetch({
    request: fakeRequest,
    minPort: 600,
    maxPort: 605,
    randomInt: () => 2,
  });

  const launchRes = await fetcher('http://10.84.0.10:3129/launch', {
    headers: { 'x-test': '1' },
    redirect: 'error',
  });
  assert.equal(launchRes.status, 200);
  assert.deepEqual(await launchRes.json(), { ok: true });
  assert.equal(seenOptions[0].localPort, 602);
  assert.equal(seenOptions[1].localPort, 603);
  assert.equal(seenOptions[2].localPort, 604);
  assert.equal(seenOptions[2].agent, false);
  assert.deepEqual(seenOptions[2].headers, { 'x-test': '1' });

  const stopRes = await fetcher('http://10.84.0.10:3129/stopped', {
    method: 'POST',
    redirect: 'error',
  });
  assert.equal(stopRes.status, 204);
  assert.equal(seenOptions[3].method, 'POST');
  assert.deepEqual(seenOptions[3].headers, { 'content-length': '0' });
  assert.ok(seenOptions[3].localPort >= 600 && seenOptions[3].localPort <= 605);

  const notModifiedRes = await fetcher('http://10.84.0.10:3129/launch', { redirect: 'error' });
  assert.equal(notModifiedRes.status, 304);

  await assert.rejects(
    fetcher('http://10.84.0.10:3129/launch', { redirect: 'error' }),
    /Unexpected redirect/
  );
  await assert.rejects(
    fetcher('http://10.84.0.10:3129/stopped', { method: 'POST', body: 'payload' }),
    /does not support request bodies/
  );
  await assert.rejects(fetcher('https://10.84.0.10:3129/launch'), /supports http URLs only/);
});
