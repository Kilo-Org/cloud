import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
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

const ARCHIVE_BYTES = 'archive bytes';
const ARCHIVE_DIGEST = createHash('sha256').update(ARCHIVE_BYTES).digest('hex');
const PIN_URL = new URL('./pin.mjs', import.meta.url).href;
const PAGES_SOURCE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'source.json'
);
const GH_STUB = `#!/bin/sh
printf '%s\\n' "$*" >> "$GH_LOG"
if [ -n "\${STUB_FAIL:-}" ] && [ "$STUB_FAIL" = "$1" ]; then
  echo "$1 command failed" >&2
  exit 1
fi
if [ "$1" = "release" ]; then
  printf '%s' "$ARCHIVE_BYTES" > "$ARCHIVE"
  printf '%s  %s\\n' "\${PUBLISHED_DIGEST:-$EXPECTED_DIGEST}" "$ARCHIVE" > "$ARCHIVE.sha256"
fi
`;

function withCli(fn) {
  const root = mkdtempSync(path.join(tmpdir(), 'pages-pin-cli-'));
  const bin = path.join(root, 'bin');
  const target = path.join(root, 'service');
  const tmp = path.join(root, 'tmp');
  const driver = path.join(root, 'driver.mjs');
  const log = path.join(root, 'gh.log');
  mkdirSync(bin);
  mkdirSync(target);
  mkdirSync(tmp);
  writeFileSync(path.join(bin, 'gh'), GH_STUB, { mode: 0o755 });
  writeFileSync(
    driver,
    `import { runPin } from ${JSON.stringify(PIN_URL)};
runPin(process.env.PIN_TARGET, JSON.parse(process.env.PIN_ARGV));
`
  );
  try {
    return fn({ root, bin, target, tmp, driver, log });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function runCli(sandbox, argv, env = {}) {
  return spawnSync(process.execPath, [sandbox.driver], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${sandbox.bin}${path.delimiter}${process.env.PATH ?? ''}`,
      TMPDIR: sandbox.tmp,
      GH_LOG: sandbox.log,
      ARCHIVE: archiveName(TAG),
      ARCHIVE_BYTES,
      EXPECTED_DIGEST: ARCHIVE_DIGEST,
      PIN_TARGET: sandbox.target,
      PIN_ARGV: JSON.stringify(argv),
      ...env,
    },
  });
}

function pinWorkDirs(sandbox) {
  return readdirSync(sandbox.tmp).filter(name => name.startsWith('pages-pin-'));
}

test('runPin writes source.json to the caller-supplied service and cleans up', () => {
  const pagesSourceBefore = readFileSync(PAGES_SOURCE, 'utf8');
  withCli(sandbox => {
    const result = runCli(sandbox, [TAG]);

    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    const source = {
      repository: 'nteract/nteract',
      tag: TAG,
      sha256: ARCHIVE_DIGEST,
    };
    assert.equal(result.stdout, `${JSON.stringify(source, null, 2)}\n`);
    assert.deepEqual(
      JSON.parse(readFileSync(path.join(sandbox.target, 'source.json'), 'utf8')),
      source
    );
    assert.equal(readFileSync(PAGES_SOURCE, 'utf8'), pagesSourceBefore);
    assert.deepEqual(pinWorkDirs(sandbox), []);
    const calls = readFileSync(sandbox.log, 'utf8').trim().split('\n');
    assert.equal(calls.length, 2);
    assert.match(calls[0], /^release download pages-0123456789ab /);
    assert.match(calls[1], /^attestation verify pages-package-0123456789ab\.tar\.gz /);
  });
});

test('runPin rejects invalid arguments before invoking gh or writing source.json', () => {
  withCli(sandbox => {
    const cases = [[], [TAG, 'extra'], ['not-a-tag'], ['pages-0123456789abc']];
    for (const argv of cases) {
      const result = runCli(sandbox, argv);
      assert.equal(result.status, 2, `argv ${JSON.stringify(argv)}`);
      assert.equal(result.stdout, '', `argv ${JSON.stringify(argv)}`);
      assert.match(
        result.stderr,
        /^Usage: pin\.mjs pages-<build_id>\n$/,
        `argv ${JSON.stringify(argv)}`
      );
      assert.equal(existsSync(path.join(sandbox.target, 'source.json')), false);
      assert.equal(existsSync(sandbox.log), false);
      assert.deepEqual(pinWorkDirs(sandbox), []);
    }
  });
});

test('runPin reports a failed release download and writes no source.json', () => {
  withCli(sandbox => {
    const result = runCli(sandbox, [TAG], { STUB_FAIL: 'release' });

    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /release command failed/);
    assert.equal(existsSync(path.join(sandbox.target, 'source.json')), false);
    assert.deepEqual(pinWorkDirs(sandbox), []);
  });
});

test('runPin reports a digest mismatch without verifying or writing source.json', () => {
  withCli(sandbox => {
    const result = runCli(sandbox, [TAG], { PUBLISHED_DIGEST: '0'.repeat(64) });

    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /has sha256/);
    assert.equal(existsSync(path.join(sandbox.target, 'source.json')), false);
    assert.deepEqual(pinWorkDirs(sandbox), []);
    const calls = readFileSync(sandbox.log, 'utf8').trim().split('\n');
    assert.equal(calls.length, 1);
  });
});

test('runPin reports a failed attestation and leaves an existing source.json unchanged', () => {
  withCli(sandbox => {
    const sourcePath = path.join(sandbox.target, 'source.json');
    const sentinel = '{"existing":true}\n';
    writeFileSync(sourcePath, sentinel);
    const result = runCli(sandbox, [TAG], { STUB_FAIL: 'attestation' });

    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /attestation command failed/);
    assert.equal(readFileSync(sourcePath, 'utf8'), sentinel);
    assert.deepEqual(pinWorkDirs(sandbox), []);
  });
});

test('importing pin.mjs does not run the CLI entrypoint or modify source.json', () => {
  const pagesSourceBefore = readFileSync(PAGES_SOURCE, 'utf8');
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const mod = await import(${JSON.stringify(PIN_URL)});
if (typeof mod.runPin !== 'function') process.exit(3);
`,
    ],
    { encoding: 'utf8' }
  );

  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
  assert.equal(readFileSync(PAGES_SOURCE, 'utf8'), pagesSourceBefore);
});
