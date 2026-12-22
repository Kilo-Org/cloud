import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { MAX_PROXY_RELEASE_BYTES, parseProxyReleaseManifest } from './proxy-release-contract.mjs';
import { canonicalProxyReleasePayload, signProxyRelease } from './sign-proxy-release.mjs';
import { digest, release } from './rollout.mjs';

function fixture(matching = []) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const url = sha => 'https://example.com/proxy/' + sha + '/stack-proxy.mjs';
  const targets = Array.from({ length: 4 }, (_, i) => ({
    installation: randomUUID(),
    region: 'us-east-1',
    account: '1'.repeat(12),
    optIn: true,
    environment: 'production',
    stage: i === 0 ? 'internal' : 'production',
  }));
  const artifacts = new Map();
  const previous = targets.map((_, i) => {
    const bytes = Buffer.from('export default ' + (matching.includes(i) ? 42 : i));
    artifacts.set(digest(bytes), bytes);
    return JSON.stringify(
      signProxyRelease({
        bytes,
        url: 'https://example.org/previous/' + i,
        version: 'previous-' + i,
        keyId: 'fixture',
        privateKeyPem: privateKey,
      })
    );
  });
  const current = [...previous];
  const writes = [];
  let clock = 100000;
  const index = t => targets.findIndex(row => row.installation === t.installation);
  const io = {
    state: { run: 0, pending: [] },
    load: () => structuredClone(io.state),
    save: s => {
      io.state = structuredClone(s);
    },
    now: () => clock,
    sleep: async ms => {
      clock += ms;
    },
    url,
    baselineOrigin: 'https://example.org',
    keys: { fixture: publicKey },
    sign: p => sign(null, p, privateKey).toString('base64'),
    upload: (sha, bytes) => artifacts.set(sha, bytes),
    checkArtifact: sha => assert.equal(digest(artifacts.get(sha)), sha),
    read: t => current[index(t)],
    write: (t, raw) => {
      const i = index(t);
      assert.equal(io.state.pending[i].raw, previous[i]);
      current[i] = raw;
      writes.push({ i, clock, restore: raw === previous[i] });
    },
    health: async t => {
      const version = JSON.parse(current[index(t)]).version;
      return {
        min: 3,
        max: 4,
        link: {
          version,
          protocol: version.startsWith('previous') && !matching.includes(index(t)) ? 3 : 4,
          connectedAt: 1,
          heartbeat: clock,
        },
      };
    },
  };
  return {
    io,
    previous,
    current,
    writes,
    request: {
      targets,
      run: 1,
      protocol: 4,
      bytes: Buffer.from('export default 42'),
      keyId: 'fixture',
    },
  };
}

test('shared release contract bounds artifact size and parses manifest shape', () => {
  assert.equal(MAX_PROXY_RELEASE_BYTES, 16 * 1024 * 1024);
  assert.throws(() => digest(Buffer.alloc(0)), /artifact size/);
  assert.throws(() => digest(Buffer.allocUnsafe(MAX_PROXY_RELEASE_BYTES + 1)), /artifact size/);
  const good = {
    format: 1,
    version: '2026.12.08-1',
    url: 'https://example.test/proxy/stack-proxy.mjs',
    sha256: 'a'.repeat(64),
    keyId: 'prod-2026-01',
    signature: 'c2ln',
  };
  assert.deepEqual(parseProxyReleaseManifest(good), good);
  assert.throws(() => parseProxyReleaseManifest({ ...good, extra: true }));
  assert.throws(() => parseProxyReleaseManifest({ ...good, format: 2 }));
  assert.throws(() => parseProxyReleaseManifest({ ...good, version: 'bad version' }));
  assert.throws(() => parseProxyReleaseManifest({ ...good, sha256: 'not-a-digest' }));
  assert.throws(() => parseProxyReleaseManifest({ ...good, url: 'http://example.test/proxy' }));
  const withCredentials = ['https://', 'u', ':', 'p', '@example.test/proxy'].join('');
  assert.throws(() => parseProxyReleaseManifest({ ...good, url: withCredentials }));
  assert.throws(() => parseProxyReleaseManifest({ ...good, keyId: 'bad key' }));
  assert.throws(() => parseProxyReleaseManifest({ ...good, signature: '' }));
});

test('release job sparse checkout contains modules imported by release scripts', async () => {
  const root = new URL('../../../../../', import.meta.url);
  const workflow = readFileSync(new URL('.github/workflows/byoc-proxy-release.yml', root), 'utf8');
  const releaseJob = workflow.slice(workflow.indexOf('\n  release:'));
  assert.ok(releaseJob.length > 0, 'release job not found');
  const lines = releaseJob.split('\n');
  const keyLine = lines.findIndex(line => /^\s*sparse-checkout:/.test(line));
  assert.ok(keyLine >= 0, 'release job sparse-checkout not found');
  const [, indent, inline] = lines[keyLine].match(/^(\s*)sparse-checkout:\s*(.*)$/);
  let patterns;
  if (inline === '|' || inline === '>') {
    patterns = [];
    for (const line of lines.slice(keyLine + 1)) {
      if (!line.trim()) continue;
      if (line.match(/^\s*/)[0].length <= indent.length) break;
      patterns.push(line.trim());
    }
  } else {
    patterns = [inline.trim()];
  }
  assert.ok(patterns.length > 0, 'release job sparse-checkout is empty');

  const dir = mkdtempSync(join(tmpdir(), 'ec2-image-sparse-'));
  try {
    for (const pattern of patterns) {
      cpSync(new URL(pattern, root), join(dir, pattern), { recursive: true });
    }
    const releaseDir = join(dir, 'services/cloud-agent-next/deploy/aws/ec2-image');
    const child = spawnSync(
      process.execPath,
      [join(releaseDir, 'release-production.mjs'), 'recover'],
      {
        cwd: dir,
        encoding: 'utf8',
        env: { PATH: process.env.PATH },
      }
    );
    // Without an OIDC token the release script stops in its own setup path after loading every
    // imported module, proving the sparse checkout contents resolve without ERR_MODULE_NOT_FOUND.
    assert.equal(child.status, 1);
    assert.match(child.stderr, /proxy_setup_failed/);
    assert.doesNotMatch(child.stderr, /ERR_MODULE_NOT_FOUND|Cannot find module/);

    const { signProxyRelease: signFromCheckout } = await import(
      pathToFileURL(join(releaseDir, 'sign-proxy-release.mjs')).href
    );
    const { privateKey } = generateKeyPairSync('ed25519');
    const signed = signFromCheckout({
      bytes: Buffer.from('artifact'),
      url: 'https://example.test/stack-proxy.mjs',
      version: '2026.12.20-test',
      keyId: 'test',
      privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    });
    assert.equal(signed.keyId, 'test');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reuses verified artifact checks for identical sha256 and url within one release', async () => {
  const { io, request } = fixture();
  const checks = new Map();
  const checkArtifact = io.checkArtifact;
  io.checkArtifact = async (sha, url) => {
    const key = sha + '\0' + url;
    checks.set(key, (checks.get(key) ?? 0) + 1);
    await checkArtifact(sha, url);
  };
  await release(io, request);
  assert.equal(checks.size, 5);
  assert.ok([...checks.values()].every(count => count === 1));
});

test('mixed rollout verifies the uploaded artifact even when preflight checked its url', async () => {
  const { io, request, current, writes } = fixture([0, 2]);
  const sha256 = digest(request.bytes);
  const manifest = {
    format: 1,
    version: 'p4.' + Buffer.from(sha256, 'hex').toString('base64url'),
    url: io.url(sha256),
    sha256,
    keyId: 'fixture',
  };
  current[0] = JSON.stringify({
    ...manifest,
    signature: io.sign(canonicalProxyReleasePayload(manifest)),
  });
  const put = io.upload;
  io.upload = sha => put(sha, Buffer.from('corrupt upload'));
  await assert.rejects(release(io, request));
  assert.deepEqual(writes, []);
});

test('verified internal soak, two at a time, idempotent release and stale run refusal', async () => {
  const { io, request, writes } = fixture();
  await release(io, request);
  assert.deepEqual(
    writes.map(w => [w.i, w.clock]),
    [
      [0, 100000],
      [1, 175000],
      [2, 175000],
      [3, 250000],
    ]
  );
  assert.deepEqual(io.state.pending, []);
  io.sign = () => assert.fail('unchanged bytes must not be signed again');
  await release(io, { ...request, run: 2 });
  await assert.rejects(release(io, request), /stale/);
  assert.equal(writes.length, 4);
});

for (const [name, change] of Object.entries({
  'unexpected baseline origin': ({ io }) => {
    io.baselineOrigin = undefined;
  },
  'test enrollment': ({ request }) => {
    request.targets[1].environment = 'test';
  },
  'missing opt-in': ({ request }) => {
    request.targets[2].optIn = false;
  },
  'missing internal': ({ request }) => {
    request.targets.shift();
  },
  duplicate: ({ request }) => {
    request.targets.push(request.targets[1]);
  },
  'candidate too new': ({ request }) => {
    request.protocol = 5;
  },
  'rollback too old': ({ io }) => {
    const read = io.health;
    io.health = async t => ({ ...(await read(t)), min: 4 });
  },
  baked: ({ current }) => {
    current[3] = 'baked';
  },
  'altered signature payload': ({ current }) => {
    current[2] = current[2].replace('previous', 'tampered');
  },
  'wrong signer': ({ io }) => {
    io.keys.fixture = generateKeyPairSync('ed25519').publicKey;
  },
  'corrupt upload': ({ io }) => {
    const put = io.upload;
    io.upload = sha => put(sha, Buffer.from('broken'));
  },
})) {
  test('no parameter writes for ' + name, async () => {
    const f = fixture();
    change(f);
    await assert.rejects(release(f.io, f.request));
    assert.deepEqual(f.writes, []);
  });
}

for (const problem of [
  'missing',
  'wrong version',
  'stale',
  'reconnecting',
  'frozen',
  'incompatible',
]) {
  test('failed internal health restores before any customer write: ' + problem, async () => {
    const { io, request, writes, current, previous } = fixture();
    const read = io.health;
    io.health = async t => {
      const h = await read(t);
      if (writes.length === 1) {
        if (problem === 'missing') throw new Error('offline');
        if (problem === 'wrong version') h.link.version = 'older';
        if (problem === 'stale') h.link.heartbeat -= 60000;
        if (problem === 'reconnecting') h.link.connectedAt = io.now() - 1;
        if (problem === 'frozen') h.link.heartbeat = 115000;
        if (problem === 'incompatible') h.min = 4;
      }
      return h;
    };
    await assert.rejects(release(io, request), /health timeout/);
    assert.deepEqual(
      writes.map(w => w.i),
      [0, 0]
    );
    assert.deepEqual(current, previous);
    assert.equal(io.state.pending.length, 0);
  });
}

test('lost reply halfway through a wave restores distinct signed baselines and verifies recovery', async () => {
  const { io, request, writes, current, previous } = fixture();
  const put = io.write;
  io.write = (t, raw) => {
    put(t, raw);
    if (writes.length === 3) throw new Error('lost reply');
  };
  const read = io.health;
  io.health = async t => (writes.length > 3 ? null : read(t));
  await assert.rejects(release(io, request), /health timeout/);
  assert.deepEqual(current, previous);
  assert.equal(io.state.pending.length, 3);
  assert.deepEqual(
    writes.map(w => w.i),
    [0, 1, 2, 0, 1, 2]
  );
  io.health = read;
  await release(io);
  assert.equal(io.state.pending.length, 0);
});

test('runner loss leaves a recoverable journal and never overwrites an unrelated change', async () => {
  const { io, request, current, previous } = fixture();
  const { load, sleep } = io;
  io.sleep = async () => {
    io.load = () => {
      throw new Error('runner lost');
    };
    throw new Error('stopped');
  };
  await assert.rejects(release(io, request), /runner lost/);
  const candidate = current[0];
  io.load = load;
  current[0] = 'operator change';
  await assert.rejects(release(io), /rollback incomplete/);
  assert.equal(current[0], 'operator change');
  current[0] = candidate;
  io.sleep = sleep;
  await release(io);
  assert.deepEqual(current, previous);
  assert.equal(io.state.pending.length, 0);
});

test('late internal outage during customer soak stops the next wave and restores all', async () => {
  const { io, request, current, previous, writes } = fixture();
  const read = io.health;
  io.health = async t => (writes.length === 3 && t === request.targets[0] ? null : read(t));
  await assert.rejects(release(io, request), /health timeout/);
  assert.deepEqual(
    writes.map(w => w.i),
    [0, 1, 2, 0, 1, 2]
  );
  assert.deepEqual(current, previous);
  assert.deepEqual(io.state.pending, []);
});

test('matching signed bytes keep their original versions without signing or writes', async () => {
  const { io, request, current, previous, writes } = fixture([0, 1, 2, 3]);
  io.sign = () => assert.fail('unexpected signing');
  await release(io, request);
  assert.deepEqual(current, previous);
  assert.deepEqual(writes, []);
  await assert.rejects(release(io, request), /stale release/);
});

test('mixed waves monitor original versions and update only changed digests', async () => {
  const { io, request, current, previous, writes } = fixture([0, 2]);
  await release(io, request);
  assert.deepEqual(
    writes.map(w => w.i),
    [1, 3]
  );
  assert.equal(current[0], previous[0]);
  assert.equal(current[2], previous[2]);
});

test('loss of internal health during customer preflight prevents customer writes', async () => {
  const { io, request, current, previous, writes } = fixture();
  const read = io.health;
  let lost = false;
  io.health = async t => {
    if (writes.length === 1 && t === request.targets[2]) lost = true;
    if (lost && writes.length === 1 && t === request.targets[0]) return null;
    return read(t);
  };
  await assert.rejects(release(io, request));
  assert.equal(lost, true);
  assert.deepEqual(
    writes.map(w => w.i),
    [0, 0]
  );
  assert.deepEqual(current, previous);
});

for (const [stage, prior, next, changed] of [
  ['internal', 0, 2, 1],
  ['earlier customer', 1, 3, 3],
]) {
  test(stage + ' reconnect during preflight blocks the next wave', async () => {
    const { io, request, current, previous, writes } = fixture();
    const read = io.health;
    let reconnectedAt;
    io.health = async target => {
      const health = await read(target);
      if (writes.length === changed && target === request.targets[next]) {
        reconnectedAt = io.now();
        await io.sleep(10000);
      }
      if (reconnectedAt && target === request.targets[prior]) {
        health.link.connectedAt = reconnectedAt;
      }
      return health;
    };
    await assert.rejects(release(io, request), /prior wave unhealthy/);
    assert.ok(reconnectedAt);
    assert.deepEqual(
      writes.filter(w => !w.restore).map(w => w.i),
      changed === 1 ? [0] : [0, 1, 2]
    );
    assert.deepEqual(current, previous);
    assert.deepEqual(io.state.pending, []);
  });
}
