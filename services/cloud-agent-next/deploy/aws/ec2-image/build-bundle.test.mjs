import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  BUNDLE_FILES,
  BUILT_FILES,
  RELEASE_FILES,
  RELEASE_FILES_MANIFEST,
  RUNTIME_FILES,
  buildBundle,
  parseReleaseFiles,
  parseSystemdUnits,
} from './build-bundle.mjs';
import { signProxyRelease } from './sign-proxy-release.mjs';
import {
  AWS_STACK_PROXY_VM_ADDRESS,
  AWS_STACK_PROXY_VM_PORT,
} from '../../../../../packages/worker-utils/src/aws-stack-proxy-constants.mjs';
import {
  KEY_ID_PATTERN,
  PROXY_RELEASE_SIGNING_ALGORITHMS,
} from '../../../../sandbox-egress/src/proxy-release.ts';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/** A directory with the runtime bucket's layout and one release of two small artifacts. */
function runtimeStore(root) {
  const objects = join(root, 'runtime-artifacts/v1/objects');
  const releases = join(root, 'runtime-artifacts/v1/releases');
  mkdirSync(objects, { recursive: true });
  mkdirSync(releases, { recursive: true });
  const artifacts = ['cli', 'control'].map(role => {
    const bytes = Buffer.from(`${role} archive`);
    writeFileSync(join(objects, sha256(bytes)), bytes);
    return { role, sha256: sha256(bytes), transferBytes: bytes.byteLength };
  });
  const descriptor = Buffer.from(JSON.stringify({ artifacts }));
  writeFileSync(join(releases, `${sha256(descriptor)}.json`), descriptor);
  return { release: sha256(descriptor), artifacts, objects };
}

test('bundles the release layer and the runtime archives with a manifest that install verifies', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ec2-image-bundle-test-'));
  try {
    const store = runtimeStore(join(root, 'store'));
    const output = join(root, 'bundle.tar.gz');
    const bundle = await buildBundle(output, {
      root: join(root, 'store'),
      releases: [store.release],
    });
    const archive = readFileSync(output);
    assert.equal(bundle.sha256, sha256(archive));
    assert.equal(bundle.sha512, createHash('sha512').update(archive).digest('hex'));
    const listed = execFileSync('tar', ['-tzf', output], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .sort();
    assert.deepEqual(listed, bundle.files.map(name => './' + name).sort());
    assert.ok(
      listed.includes('./install') &&
        listed.includes(`./${RELEASE_FILES_MANIFEST}`) &&
        listed.includes('./systemd-units.manifest') &&
        listed.includes('./aws-stack-proxy-constants.mjs') &&
        listed.includes('./stack-proxy.mjs') &&
        listed.includes('./proxy-claim.mjs') &&
        listed.includes('./proxy-updater.mjs') &&
        listed.includes('./run-proxy')
    );
    for (const { unit } of parseSystemdUnits(
      readFileSync(new URL('./systemd-units.manifest', import.meta.url), 'utf8')
    ))
      assert.ok(listed.includes(`./${unit}`), unit);
    const unpacked = join(root, 'unpacked');
    execFileSync('mkdir', [unpacked]);
    execFileSync('tar', ['-xzf', output, '-C', unpacked]);
    execFileSync('shasum', ['-a', '256', '-c', 'manifest.sha256'], { cwd: unpacked });
    const bundledConstants = await import(
      pathToFileURL(join(unpacked, 'aws-stack-proxy-constants.mjs'))
    );
    assert.equal(bundledConstants.AWS_STACK_PROXY_VM_ADDRESS, AWS_STACK_PROXY_VM_ADDRESS);
    assert.equal(bundledConstants.AWS_STACK_PROXY_VM_PORT, AWS_STACK_PROXY_VM_PORT);
    assert.deepEqual(
      readFileSync(join(unpacked, 'release-keys.json')),
      readFileSync(new URL('./release-keys.json', import.meta.url))
    );
    for (const artifact of store.artifacts)
      assert.equal(
        readFileSync(join(unpacked, `runtime/${artifact.sha256}.tar.zst`), 'utf8'),
        `${artifact.role} archive`
      );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ships a proxy updater that verifies a signed release with the bundled key', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ec2-image-bundle-test-'));
  try {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const releaseKeys = join(root, 'test-keys.json');
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
    const pq = generateKeyPairSync('ml-dsa-87');
    const pqPem = pq.publicKey.export({ type: 'spki', format: 'pem' });
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    writeFileSync(
      releaseKeys,
      `{"test":${JSON.stringify(privatePem)},"test":${JSON.stringify(publicPem)},"pq":${JSON.stringify(pqPem)}}`
    );
    const output = join(root, 'bundle.tar.gz');
    await buildBundle(output, undefined, { releaseKeys });
    execFileSync('tar', ['-xzf', output, '-C', root]);
    const { verifyProxyReleaseSignature, canonicalProxyReleasePayload } = await import(
      pathToFileURL(join(root, 'proxy-updater.mjs'))
    );
    const bundledKeys = readFileSync(join(root, 'release-keys.json'), 'utf8');
    assert.equal(bundledKeys.includes('PRIVATE KEY'), false);
    const keys = JSON.parse(bundledKeys);
    const bytes = readFileSync(join(root, 'stack-proxy.mjs'));
    const release = signProxyRelease({
      bytes,
      url: 'https://example.com/stack-proxy.mjs',
      version: '2026.12.16-test',
      keyId: 'test',
      privateKeyPem: privateKey,
    });
    assert.equal(verifyProxyReleaseSignature(release, keys), true);
    assert.equal(verifyProxyReleaseSignature({ ...release, sha256: '0'.repeat(64) }, keys), false);
    const unsigned = {
      format: 2,
      url: release.url,
      version: release.version,
      keyId: 'pq',
      sha256: release.sha256,
      sha512: createHash('sha512').update(bytes).digest('hex'),
    };
    const payload = canonicalProxyReleasePayload(unsigned);
    const mlDsa87Signature = sign(null, payload, pq.privateKey).toString('base64');
    assert.equal(verifyProxyReleaseSignature({ ...unsigned, mlDsa87Signature }, keys), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('refuses to bundle an empty trust store or private key material', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ec2-image-bundle-test-'));
  try {
    const releaseKeys = join(root, 'test-keys.json');
    const output = join(root, 'bundle.tar.gz');
    writeFileSync(releaseKeys, '{}');
    await assert.rejects(
      buildBundle(output, undefined, { releaseKeys }),
      /at least one public key/
    );
    const { privateKey } = generateKeyPairSync('ed25519');
    writeFileSync(
      releaseKeys,
      JSON.stringify({ test: privateKey.export({ type: 'pkcs8', format: 'pem' }) })
    );
    await assert.rejects(
      buildBundle(output, undefined, { releaseKeys }),
      /Ed25519 or ML-DSA-87 public key/
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('refuses invalid key IDs and validates algorithms from the shared signing contract', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ec2-image-bundle-test-'));
  try {
    const releaseKeys = join(root, 'test-keys.json');
    const output = join(root, 'bundle.tar.gz');
    const { publicKey } = generateKeyPairSync('ed25519');
    assert.equal(KEY_ID_PATTERN.test('prod-2026-01'), true);
    assert.equal(KEY_ID_PATTERN.test('bad id!'), false);
    assert.deepEqual([...PROXY_RELEASE_SIGNING_ALGORITHMS], ['ed25519', 'ml-dsa-87']);
    for (const id of ['prod-2026-01', 'bad id!']) {
      const pem = publicKey.export({ type: 'spki', format: 'pem' });
      writeFileSync(releaseKeys, JSON.stringify({ [id]: pem }));
      if (KEY_ID_PATTERN.test(id)) {
        await buildBundle(output, undefined, { releaseKeys });
        assert.ok(existsSync(output));
      } else {
        await assert.rejects(
          buildBundle(output, undefined, { releaseKeys }),
          /Ed25519 or ML-DSA-87 public key and a valid key ID/
        );
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('refuses unsupported SPKI public key algorithms in the release trust store', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ec2-image-bundle-test-'));
  try {
    const releaseKeys = join(root, 'test-keys.json');
    const output = join(root, 'bundle.tar.gz');
    const ed25519Pem = generateKeyPairSync('ed25519').publicKey.export({
      type: 'spki',
      format: 'pem',
    });
    const unsupported = [
      generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey,
      generateKeyPairSync('ed448').publicKey,
    ];
    for (const algorithm of ['ec', 'ed448']) {
      assert.equal(PROXY_RELEASE_SIGNING_ALGORITHMS.includes(algorithm), false);
    }
    for (const key of unsupported) {
      assert.equal(PROXY_RELEASE_SIGNING_ALGORITHMS.includes(key.asymmetricKeyType), false);
      const pem = key.export({ type: 'spki', format: 'pem' });
      for (const keys of [{ unsupported: pem }, { test: ed25519Pem, unsupported: pem }]) {
        writeFileSync(releaseKeys, JSON.stringify(keys));
        await assert.rejects(
          buildBundle(output, undefined, { releaseKeys }),
          /Ed25519 or ML-DSA-87 public key/
        );
        assert.equal(existsSync(output), false);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('refuses a runtime archive that does not match its release', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ec2-image-bundle-test-'));
  try {
    const store = runtimeStore(join(root, 'store'));
    writeFileSync(join(store.objects, store.artifacts[0].sha256), 'cli archivX');
    await assert.rejects(
      buildBundle(join(root, 'bundle.tar.gz'), {
        root: join(root, 'store'),
        releases: [store.release],
      }),
      /does not match its release/
    );
    await assert.rejects(
      buildBundle(join(root, 'bundle.tar.gz'), { root: join(root, 'store'), releases: [] }),
      /At least one runtime release/
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('derives the release-layer file lists from release-files.manifest', () => {
  const manifest = readFileSync(new URL(`./${RELEASE_FILES_MANIFEST}`, import.meta.url), 'utf8');
  assert.deepEqual(RELEASE_FILES, parseReleaseFiles(manifest));
  const systemdUnits = parseSystemdUnits(
    readFileSync(new URL('./systemd-units.manifest', import.meta.url), 'utf8')
  );
  assert.deepEqual(BUNDLE_FILES, [
    ...RELEASE_FILES.filter(({ source }) => source === 'bundle').map(({ file }) => file),
    ...systemdUnits.map(({ unit }) => unit),
  ]);
  assert.deepEqual(
    RUNTIME_FILES,
    RELEASE_FILES.filter(({ source }) => source === 'runtime').map(({ file }) => file)
  );
  assert.deepEqual(
    BUILT_FILES,
    RELEASE_FILES.filter(({ source }) => source === 'built').map(({ file }) => file)
  );
  assert.ok(BUNDLE_FILES.includes(RELEASE_FILES_MANIFEST));
  const script = readFileSync(new URL('./install', import.meta.url), 'utf8')
    .split('\n')
    .filter(line => !line.trimStart().startsWith('#'))
    .join('\n');
  for (const { file, dest } of RELEASE_FILES) {
    if (dest === '-' || file === 'install') continue;
    assert.equal(script.includes(file), false, `install reads ${file} from the manifest`);
  }
});

test('parseReleaseFiles rejects malformed, duplicate and incomplete manifests', () => {
  for (const [input, pattern] of [
    ['', /no release files listed/],
    ['release-keys.json bundle 0644\n', /expected "<file> <source> <mode> <dest>"/],
    ['release-keys.json bundle 0644 /opt/x extra\n', /expected/],
    ['../release-keys.json bundle - -\n', /invalid filename/],
    ['release-keys.json other - -\n', /invalid source/],
    ['release-keys.json runtime - -\n', /bundle-only/],
    ['release-keys.json bundle 07555 /opt/x\n', /invalid mode/],
    ['release-keys.json bundle 0644 relative/x\n', /invalid destination/],
    ['release-keys.json bundle 0644 /opt/../etc/passwd\n', /invalid destination/],
    ['release-keys.json bundle 0644 /opt/./x\n', /invalid destination/],
    ['release-keys.json bundle - /opt/x\n', /bundle-only/],
    [
      'release-keys.json bundle 0644 /opt/x\nrelease-keys.json bundle 0644 /opt/y\n',
      /duplicate file/,
    ],
    ['release-keys.json bundle - -\r\n', /CRLF/],
    ['release-keys.json bundle - -', /trailing newline/],
  ]) {
    assert.throws(() => parseReleaseFiles(input), pattern);
  }
});

test('install installs release-layer manifest entries and rejects malformed rows', () => {
  const source = readFileSync(new URL('./install', import.meta.url), 'utf8');
  const block = source.match(
    /^while read -r file source mode dest(?: extra)?; do\n[\s\S]*?^done < release-files\.manifest$/m
  );
  assert.ok(block, 'install parses release-files.manifest');

  const root = mkdtempSync(join(tmpdir(), 'release-files-test-'));
  try {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const log = join(root, 'calls.log');
    const fakeInstall = join(bin, 'install');
    writeFileSync(
      fakeInstall,
      [
        '#!/bin/sh',
        'set -eu',
        'test "$1" = -D',
        'test "$2" = -m',
        'if [ ! -f "$4" ]; then',
        '  printf \'Missing source file: %s\\n\' "$4" >&2',
        '  exit 1',
        'fi',
        `printf '%s\\n' "$*" >> '${log}'`,
        '',
      ].join('\n')
    );
    chmodSync(fakeInstall, 0o755);
    for (const name of ['kilo-role', 'stack-proxy.mjs']) {
      writeFileSync(join(root, name), name);
    }
    const run = manifest => {
      writeFileSync(join(root, 'release-files.manifest'), manifest);
      execFileSync('sh', ['-eu', '-c', `PATH='${bin}':"$PATH"\n${block[0]}`], { cwd: root });
    };

    run(
      [
        'install bundle - -',
        'kilo-role bundle 0755 /opt/kilo/aws/kilo-role',
        'stack-proxy.mjs built 0644 /opt/kilo/proxy/stack-proxy.mjs',
        '',
      ].join('\n')
    );
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), [
      '-D -m 0755 kilo-role /opt/kilo/aws/kilo-role',
      '-D -m 0644 stack-proxy.mjs /opt/kilo/proxy/stack-proxy.mjs',
    ]);

    for (const [manifest, pattern] of [
      ['missing bundle 0644 /opt/kilo/missing\n', /Missing source file/],
      ['kilo-role other 0644 /opt/kilo/x\n', /Invalid release file source/],
      ['kilo-role runtime - -\n', /Bundle-only release file row/],
      ['kilo-role bundle 644 /opt/kilo/x\n', /Invalid release file mode/],
      ['kilo-role bundle 0644 relative/x\n', /Invalid release file destination/],
      ['kilo-role bundle 0644 /opt/kilo/x extra\n', /unexpected extra columns/],
      ['kilo-role bundle - /opt/kilo/x\n', /Invalid release file mode/],
      ['kilo-role bundle 0644 -\n', /Invalid release file destination/],
    ]) {
      assert.throws(
        () => run(manifest),
        error => error.status !== 0 && pattern.test(error.stderr),
        manifest
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('bundles no runtime archives without a runtime store, and install accepts that', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ec2-image-bundle-test-'));
  try {
    const output = join(root, 'bundle.tar.gz');
    const { files } = await buildBundle(output, undefined);
    assert.ok(files.includes('install'));
    assert.ok(!files.some(name => name.startsWith('runtime/')));
    // The archive step of `install`, run with no runtime directory and with one archive.
    const step = readFileSync(new URL('./install', import.meta.url), 'utf8').match(
      /^for archive in runtime\/\*\.tar\.zst; do\n[\s\S]*?^done$/m
    );
    assert.ok(step, 'install has the archive step');
    const archives = join(root, 'archives');
    mkdirSync(archives);
    const script = step[0].replaceAll('/opt/kilo-cloud/archives/', `${archives}/`);
    const work = join(root, 'work');
    mkdirSync(work);
    execFileSync('sh', ['-eu', '-c', script], { cwd: work });
    mkdirSync(join(work, 'runtime'));
    writeFileSync(join(work, 'runtime', `${sha256('a')}.tar.zst`), 'a');
    execFileSync('sh', ['-eu', '-c', script], { cwd: work });
    assert.equal(readFileSync(join(archives, `${sha256('a')}.tar.zst`), 'utf8'), 'a');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
