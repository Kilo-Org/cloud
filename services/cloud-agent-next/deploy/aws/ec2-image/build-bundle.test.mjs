import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildBundle } from './build-bundle.mjs';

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
    const { files } = await buildBundle(output, {
      root: join(root, 'store'),
      releases: [store.release],
    });
    const listed = execFileSync('tar', ['-tzf', output], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .sort();
    assert.deepEqual(listed, files.map(name => './' + name).sort());
    assert.ok(
      listed.includes('./install') &&
        listed.includes('./stack-proxy.mjs') &&
        listed.includes('./proxy-claim.mjs') &&
        listed.includes('./proxy-updater.mjs') &&
        listed.includes('./run-proxy') &&
        listed.includes('./kilo-proxy-claim.service') &&
        listed.includes('./kilo-proxy-signal.service') &&
        listed.includes('./kilo-proxy-reclaim.timer') &&
        listed.includes('./kilo-proxy-updater.timer')
    );
    const unpacked = join(root, 'unpacked');
    execFileSync('mkdir', [unpacked]);
    execFileSync('tar', ['-xzf', output, '-C', unpacked]);
    execFileSync('shasum', ['-a', '256', '-c', 'manifest.sha256'], { cwd: unpacked });
    for (const artifact of store.artifacts)
      assert.equal(
        readFileSync(join(unpacked, `runtime/${artifact.sha256}.tar.zst`), 'utf8'),
        `${artifact.role} archive`
      );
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
