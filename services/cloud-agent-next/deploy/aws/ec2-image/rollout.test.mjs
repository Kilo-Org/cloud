import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { test } from 'node:test';
import { AWS_STACK_PROXY_FRESHNESS_MS } from '../../../../../packages/worker-utils/src/aws-stack-proxy-constants.mjs';
import { canonicalProxyReleasePayload } from '../../../../sandbox-egress/src/proxy-release.ts';
import { signProxyRelease } from './sign-proxy-release.mjs';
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
    const previousUrl = 'https://example.org/previous/' + i;
    artifacts.set(previousUrl, bytes);
    return JSON.stringify(
      signProxyRelease({
        bytes,
        url: previousUrl,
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
    keys: { fixture: publicKey.export({ type: 'spki', format: 'pem' }) },
    sign: p => sign(null, p, privateKey).toString('base64'),
    upload: (sha, bytes) => artifacts.set(url(sha), bytes),
    downloadArtifact: async url => artifacts.get(url),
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

async function dualBaseline(io, raw, sha512) {
  const { url, sha256, version } = JSON.parse(raw);
  const pq = generateKeyPairSync('ml-dsa-87');
  io.keys.pq = pq.publicKey.export({ type: 'spki', format: 'pem' });
  const unsigned = {
    format: 2,
    version,
    url,
    sha256,
    sha512:
      sha512 ??
      createHash('sha512')
        .update(await io.downloadArtifact(url))
        .digest('hex'),
    keyId: 'pq',
    ed25519: { keyId: 'fixture' },
  };
  const payload = canonicalProxyReleasePayload(unsigned);
  return JSON.stringify({
    ...unsigned,
    mlDsa87Signature: sign(null, payload, pq.privateKey).toString('base64'),
    ed25519: { keyId: 'fixture', signature: io.sign(payload) },
  });
}

test('rolls back to a dual-signed baseline while still publishing format 1', async () => {
  const { io, current, previous, request } = fixture();
  previous[0] = await dualBaseline(io, previous[0]);
  current[0] = previous[0];
  const health = io.health;
  let candidate;
  io.health = async target => {
    if (current[0] !== previous[0]) {
      candidate = JSON.parse(current[0]);
      return null;
    }
    return health(target);
  };
  await assert.rejects(release(io, request), /health timeout/);
  assert.equal(candidate.format, 1);
  assert.deepEqual(current, previous);
  assert.deepEqual(io.state.pending, []);
});

test('rejects a signed SHA-512 mismatch even after checking the same URL and SHA-256', async () => {
  const { io, current, request, writes } = fixture();
  current[1] = await dualBaseline(io, current[0], '0'.repeat(128));
  await assert.rejects(release(io, request), /SHA-512 mismatch/);
  assert.deepEqual(writes, []);
});

test('rejects a signed manifest with an extra field as untrusted', async () => {
  const { io, current, request, writes } = fixture();
  const manifest = JSON.parse(current[0]);
  manifest.extra = true;
  current[0] = JSON.stringify(manifest);
  await assert.rejects(release(io, request), /untrusted manifest/);
  assert.deepEqual(writes, []);
});

test('rejects a signed HTTP manifest even when the URL owns the artifact digest', async () => {
  const { io, current, request, writes } = fixture();
  io.url = sha => 'http://example.com/proxy/' + sha + '/stack-proxy.mjs';
  const sha256 = digest(request.bytes);
  const unsigned = {
    format: 1,
    version: 'previous-http',
    url: io.url(sha256),
    sha256,
    keyId: 'fixture',
  };
  current[0] = JSON.stringify({
    ...unsigned,
    signature: io.sign(canonicalProxyReleasePayload(unsigned)),
  });
  await assert.rejects(release(io, request), /untrusted manifest/);
  assert.deepEqual(writes, []);
});

test('reuses verified artifact checks for identical sha256 and url within one release', async () => {
  const { io, request } = fixture();
  const checks = new Map();
  const download = io.downloadArtifact;
  io.downloadArtifact = async url => {
    checks.set(url, (checks.get(url) ?? 0) + 1);
    return download(url);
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
  io.upload(sha256, request.bytes);
  const put = io.upload;
  io.upload = sha => put(sha, Buffer.from('corrupt upload'));
  await assert.rejects(release(io, request), /SHA-256 mismatch/);
  assert.deepEqual(writes, []);
});

test('rejects a baseline heartbeat exactly at the freshness limit', async () => {
  const { io, request, writes } = fixture();
  const read = io.health;
  io.health = async target => {
    const health = await read(target);
    if (io.now() === 100000) {
      health.link.heartbeat = io.now() - AWS_STACK_PROXY_FRESHNESS_MS;
      health.link.connectedAt = 1;
    }
    return health;
  };
  await assert.rejects(release(io, request), /baseline or compatibility/);
  assert.deepEqual(writes, []);
});

test('accepts a baseline heartbeat just inside the freshness limit', async () => {
  const { io, request, writes } = fixture();
  const read = io.health;
  io.health = async target => {
    const health = await read(target);
    if (io.now() === 100000) {
      health.link.heartbeat = io.now() - (AWS_STACK_PROXY_FRESHNESS_MS - 1);
      health.link.connectedAt = 1;
    }
    return health;
  };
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
});

test('sustain heartbeat gap exceeding the freshness window resets the soak window', async () => {
  const { io, request, writes } = fixture();
  const read = io.health;
  io.health = async target => {
    const health = await read(target);
    if (target === request.targets[0] && io.now() === 115000) {
      health.link.heartbeat = 105000;
    }
    if (target === request.targets[0] && io.now() === 130000) {
      health.link.heartbeat = 114999;
    }
    return health;
  };
  await release(io, request);
  assert.deepEqual(
    writes.map(w => [w.i, w.clock]),
    [
      [0, 100000],
      [1, 205000],
      [2, 205000],
      [3, 280000],
    ]
  );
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
    io.keys.fixture = generateKeyPairSync('ed25519').publicKey.export({
      type: 'spki',
      format: 'pem',
    });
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
