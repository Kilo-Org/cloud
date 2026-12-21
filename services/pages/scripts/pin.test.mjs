import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { archiveName } from './package.mjs';
import { attestationArgs, pinRelease } from './pin.mjs';

const TAG = 'pages-0123456789ab';

function withWork(fn) {
  const work = mkdtempSync(path.join(tmpdir(), 'pages-pin-test-'));
  try {
    return fn(work);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function writeRelease(work, contents = 'archive bytes') {
  const archive = archiveName(TAG);
  writeFileSync(path.join(work, archive), contents);
  const digest = createHash('sha256').update(contents).digest('hex');
  writeFileSync(path.join(work, `${archive}.sha256`), `${digest}  ${archive}\n`);
  return { archive, digest };
}

test('constrains attestation verification to main and GitHub-hosted runners', () => {
  const args = attestationArgs('pages-package-0123456789ab.tar.gz');
  assert.deepEqual(args, [
    'attestation',
    'verify',
    'pages-package-0123456789ab.tar.gz',
    '--repo',
    'nteract/nteract',
    '--signer-workflow',
    'nteract/nteract/.github/workflows/pages-package-release.yml',
    '--source-ref',
    'refs/heads/main',
    '--deny-self-hosted-runners',
  ]);
});

test('pins a release after digest and attestation verification', () => {
  withWork(work => {
    const { archive, digest } = writeRelease(work);
    const sourcePath = path.join(work, 'source.json');
    const calls = [];
    const source = pinRelease({
      tag: TAG,
      work,
      sourcePath,
      gh: (...args) => calls.push(args),
    });

    assert.deepEqual(source, {
      repository: 'nteract/nteract',
      tag: TAG,
      sha256: digest,
    });
    assert.deepEqual(JSON.parse(readFileSync(sourcePath, 'utf8')), source);
    assert.deepEqual(calls[0], [
      'release',
      'download',
      TAG,
      '--repo',
      'nteract/nteract',
      '--pattern',
      archive,
      '--pattern',
      `${archive}.sha256`,
    ]);
    assert.deepEqual(calls[1], attestationArgs(archive));
  });
});

test('refuses a digest mismatch without verifying or writing source.json', () => {
  withWork(work => {
    const { archive } = writeRelease(work);
    writeFileSync(path.join(work, `${archive}.sha256`), `${'0'.repeat(64)}  ${archive}\n`);
    const sourcePath = path.join(work, 'source.json');
    const calls = [];
    assert.throws(
      () =>
        pinRelease({
          tag: TAG,
          work,
          sourcePath,
          gh: (...args) => calls.push(args),
        }),
      /has sha256/
    );
    assert.equal(calls.length, 1);
    assert.equal(existsSync(sourcePath), false);
  });
});

test('refuses a failed attestation without writing source.json', () => {
  withWork(work => {
    writeRelease(work);
    const sourcePath = path.join(work, 'source.json');
    assert.throws(
      () =>
        pinRelease({
          tag: TAG,
          work,
          sourcePath,
          gh: (...args) => {
            if (args[0] === 'attestation') throw new Error('attestation failed');
          },
        }),
      /attestation failed/
    );
    assert.equal(existsSync(sourcePath), false);
  });
});
