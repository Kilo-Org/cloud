import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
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
import { fileURLToPath, pathToFileURL } from 'node:url';
import { archiveName } from '../../pages/scripts/package.mjs';

const service = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pagesService = path.resolve(service, '../pages');
const TAG = 'pages-0123456789ab';
const ARCHIVE_BYTES = 'archive bytes';
const ARCHIVE_DIGEST = createHash('sha256').update(ARCHIVE_BYTES).digest('hex');
const SOURCE = {
  repository: 'nteract/nteract',
  tag: TAG,
  sha256: ARCHIVE_DIGEST,
};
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

function withWorkspace(fn) {
  const root = mkdtempSync(path.join(tmpdir(), 'pages-prod-pin-'));
  const pages = path.join(root, 'services', 'pages');
  const prod = path.join(root, 'services', 'pages-prod');
  const pagesScripts = path.join(pages, 'scripts');
  const prodScripts = path.join(prod, 'scripts');
  const bin = path.join(root, 'bin');
  const tmp = path.join(root, 'tmp');
  const cwd = path.join(root, 'outside');
  const log = path.join(root, 'gh.log');
  for (const directory of [pagesScripts, prodScripts, bin, tmp, cwd]) {
    mkdirSync(directory, { recursive: true });
  }
  copyFileSync(path.join(pagesService, 'scripts', 'pin.mjs'), path.join(pagesScripts, 'pin.mjs'));
  copyFileSync(
    path.join(pagesService, 'scripts', 'package.mjs'),
    path.join(pagesScripts, 'package.mjs')
  );
  copyFileSync(path.join(service, 'scripts', 'pin.mjs'), path.join(prodScripts, 'pin.mjs'));
  const pagesSourcePath = path.join(pages, 'source.json');
  const prodSourcePath = path.join(prod, 'source.json');
  const pagesSource = '{"development":true}\n';
  const prodSource = '{"production":true}\n';
  writeFileSync(pagesSourcePath, pagesSource);
  writeFileSync(prodSourcePath, prodSource);
  writeFileSync(path.join(bin, 'gh'), GH_STUB, { mode: 0o755 });

  try {
    return fn({
      root,
      pages,
      prod,
      pagesScripts,
      prodScripts,
      bin,
      tmp,
      cwd,
      log,
      pagesSourcePath,
      prodSourcePath,
      pagesSource,
      prodSource,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function runCli(workspace, argv, env = {}) {
  return spawnSync(process.execPath, [path.join(workspace.prodScripts, 'pin.mjs'), ...argv], {
    cwd: workspace.cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${workspace.bin}${path.delimiter}${process.env.PATH ?? ''}`,
      TMPDIR: workspace.tmp,
      GH_LOG: workspace.log,
      ARCHIVE: archiveName(TAG),
      ARCHIVE_BYTES,
      EXPECTED_DIGEST: ARCHIVE_DIGEST,
      ...env,
    },
  });
}

function pinWorkDirs(workspace) {
  return readdirSync(workspace.tmp).filter(name => name.startsWith('pages-pin-'));
}

test('production pin CLI updates only production source.json from any working directory', () => {
  withWorkspace(workspace => {
    const result = runCli(workspace, [TAG]);

    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout, `${JSON.stringify(SOURCE, null, 2)}\n`);
    assert.deepEqual(JSON.parse(readFileSync(workspace.prodSourcePath, 'utf8')), SOURCE);
    assert.equal(readFileSync(workspace.pagesSourcePath, 'utf8'), workspace.pagesSource);
    assert.deepEqual(pinWorkDirs(workspace), []);
    const calls = readFileSync(workspace.log, 'utf8').trim().split('\n');
    assert.equal(calls.length, 2);
    assert.match(calls[0], /^release download pages-0123456789ab /);
    assert.match(calls[1], /^attestation verify pages-package-0123456789ab\.tar\.gz /);
  });
});

test('importing the development pin module does not run its CLI entrypoint or modify source.json', () => {
  withWorkspace(workspace => {
    const pagesUrl = pathToFileURL(path.join(workspace.pagesScripts, 'pin.mjs')).href;
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const mod = await import(${JSON.stringify(pagesUrl)});
if (typeof mod.runPin !== 'function') process.exit(3);
`,
      ],
      {
        cwd: workspace.cwd,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${workspace.bin}${path.delimiter}${process.env.PATH ?? ''}`,
          TMPDIR: workspace.tmp,
          GH_LOG: workspace.log,
        },
      }
    );

    assert.equal(result.status, 0);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '');
    assert.equal(readFileSync(workspace.pagesSourcePath, 'utf8'), workspace.pagesSource);
    assert.equal(readFileSync(workspace.prodSourcePath, 'utf8'), workspace.prodSource);
    assert.equal(existsSync(workspace.log), false);
    assert.deepEqual(pinWorkDirs(workspace), []);
  });
});

test('production pin CLI rejects invalid arguments without modifying either source.json', () => {
  withWorkspace(workspace => {
    for (const argv of [[], [TAG, 'extra'], ['not-a-tag'], ['pages-0123456789abc']]) {
      const result = runCli(workspace, argv);
      assert.equal(result.status, 2, `argv ${JSON.stringify(argv)}`);
      assert.equal(result.stdout, '', `argv ${JSON.stringify(argv)}`);
      assert.match(result.stderr, /^Usage: pin\.mjs pages-<build_id>\n$/);
      assert.equal(readFileSync(workspace.pagesSourcePath, 'utf8'), workspace.pagesSource);
      assert.equal(readFileSync(workspace.prodSourcePath, 'utf8'), workspace.prodSource);
      assert.equal(existsSync(workspace.log), false);
      assert.deepEqual(pinWorkDirs(workspace), []);
    }
  });
});

test('production pin CLI leaves both source.json files unchanged on a digest mismatch', () => {
  withWorkspace(workspace => {
    const result = runCli(workspace, [TAG], { PUBLISHED_DIGEST: '0'.repeat(64) });

    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /has sha256/);
    assert.equal(readFileSync(workspace.pagesSourcePath, 'utf8'), workspace.pagesSource);
    assert.equal(readFileSync(workspace.prodSourcePath, 'utf8'), workspace.prodSource);
    assert.deepEqual(pinWorkDirs(workspace), []);
    const calls = readFileSync(workspace.log, 'utf8').trim().split('\n');
    assert.equal(calls.length, 1);
  });
});

test('production pin CLI leaves both source.json files unchanged when attestation fails', () => {
  withWorkspace(workspace => {
    const result = runCli(workspace, [TAG], { STUB_FAIL: 'attestation' });

    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /attestation command failed/);
    assert.equal(readFileSync(workspace.pagesSourcePath, 'utf8'), workspace.pagesSource);
    assert.equal(readFileSync(workspace.prodSourcePath, 'utf8'), workspace.prodSource);
    assert.deepEqual(pinWorkDirs(workspace), []);
    const calls = readFileSync(workspace.log, 'utf8').trim().split('\n');
    assert.equal(calls.length, 2);
  });
});
