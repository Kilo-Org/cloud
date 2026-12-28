import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'jsonc-parser';
import { readSource, sha256 } from '../../pages/scripts/pinned.mjs';
import { archiveOf, goodMembers } from '../../pages/scripts/test-archive.mjs';

const service = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(service, '../..');

const packagedConfig = JSON.stringify({
  main: 'worker/index.js',
  assets: {
    directory: 'public',
    binding: 'ASSETS',
    not_found_handling: 'single-page-application',
    run_worker_first: true,
  },
});

function temporaryWorkspace(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'pages-prod-build-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function packageArchive(root, buildId) {
  const receipt = JSON.stringify({
    build_id: buildId,
    source_sha: 'abcdef0123456789',
    document_formats: ['nbformat', 'marimo'],
  });
  const members = goodMembers.map(([name, contents]) => {
    if (name === 'build-receipt.json') return [name, receipt];
    if (name === 'wrangler.json') return [name, packagedConfig];
    return [name, contents];
  });
  const archive = archiveOf(members);
  const file = path.join(root, `${buildId}.tar.gz`);
  writeFileSync(file, archive);
  return {
    file,
    pin: {
      repository: 'nteract/nteract',
      tag: `pages-${buildId}`,
      sha256: sha256(archive),
    },
  };
}

function copyBuildWorkspace(root, { staging, production }) {
  const pages = path.join(root, 'services', 'pages');
  const prod = path.join(root, 'services', 'pages-prod');
  mkdirSync(path.join(pages, 'scripts'), { recursive: true });
  mkdirSync(path.join(prod, 'scripts'), { recursive: true });
  for (const name of ['pinned.mjs', 'package.mjs'])
    copyFileSync(path.join(service, '../pages/scripts', name), path.join(pages, 'scripts', name));
  copyFileSync(path.join(service, 'scripts', 'build.mjs'), path.join(prod, 'scripts', 'build.mjs'));
  copyFileSync(path.join(service, 'wrangler.jsonc'), path.join(prod, 'wrangler.jsonc'));
  writeFileSync(path.join(pages, 'source.json'), JSON.stringify(staging));
  writeFileSync(path.join(prod, 'source.json'), JSON.stringify(production));
  const nodeModules = [
    path.join(service, 'node_modules'),
    path.join(repoRoot, 'node_modules'),
  ].find(existsSync);
  assert.ok(nodeModules, 'workspace dependencies must be installed');
  symlinkSync(nodeModules, path.join(root, 'node_modules'), 'dir');
  return prod;
}

function runBuild(prod, archive) {
  return spawnSync(
    process.execPath,
    [path.join(prod, 'scripts', 'build.mjs'), '--archive', archive],
    { cwd: prod, encoding: 'utf8' }
  );
}

test('pins a valid Pages release in its own source.json', () => {
  const source = readSource(path.join(service, 'source.json'));
  assert.equal(source.repository, 'nteract/nteract');
  assert.match(source.tag, /^pages-[0-9a-f]{12}$/);
  assert.match(source.sha256, /^[0-9a-f]{64}$/);
});

test('build.mjs resolves its pin from the production source.json', t => {
  const root = temporaryWorkspace(t);
  const staging = packageArchive(root, 'aaaaaaaaaaaa');
  const production = packageArchive(root, 'bbbbbbbbbbbb');
  const prod = copyBuildWorkspace(root, {
    staging: staging.pin,
    production: production.pin,
  });

  const result = runBuild(prod, production.file);

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    worker: 'pages',
    repository: 'nteract/nteract',
    tag: production.pin.tag,
    build_id: 'bbbbbbbbbbbb',
    source_commit: 'abcdef0123456789',
    document_formats: ['nbformat', 'marimo'],
  });
  assert.equal(existsSync(path.join(prod, 'dist', 'build-receipt.json')), true);
});

test('build.mjs rejects an archive pinned only by the staging source.json', t => {
  const root = temporaryWorkspace(t);
  const staging = packageArchive(root, 'cccccccccccc');
  const production = packageArchive(root, 'dddddddddddd');
  const prod = copyBuildWorkspace(root, {
    staging: staging.pin,
    production: production.pin,
  });

  const result = runBuild(prod, staging.file);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /but source\.json pins/);
  assert.equal(existsSync(path.join(prod, 'dist')), false);
});

test('configures the production pages Worker on pages.kiloapps.io', () => {
  const committed = parse(readFileSync(path.join(service, 'wrangler.jsonc'), 'utf8'));
  assert.equal(committed.name, 'pages');
  assert.equal(committed.vars.NOTEBOOK_CLOUD_PUBLIC_ORIGIN, 'https://pages.kiloapps.io');
  assert.equal(committed.vars.PAGES_KILO_AUDIENCE, 'pages');
  assert.deepEqual(committed.services, [
    {
      binding: 'STS',
      service: 'sts',
      entrypoint: 'SecretsBroker',
      props: { caller: 'pages' },
    },
  ]);
});
