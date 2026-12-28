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
import { sha256 } from '../../pages/scripts/pinned.mjs';
import { archiveOf, goodMembers } from '../../pages/scripts/test-archive.mjs';

const scripts = path.dirname(fileURLToPath(import.meta.url));
const serviceSource = path.resolve(scripts, '..');
const repositoryRoot = path.resolve(serviceSource, '../..');

const PROD_BUILD_ID = '0123456789ab';
const STAGING_BUILD_ID = 'ba9876543210';

/** A valid Pages package archive whose shell module is `module`. */
function packageArchive(buildId, module) {
  const contents = {
    'build-receipt.json': JSON.stringify({
      build_id: buildId,
      source_sha: 'f'.repeat(40),
      output_files: { 'output/worker.js': sha256(Buffer.from(module)) },
      output_frame_paths: ['/frame/v2/'],
    }),
    'output/worker.js': module,
    'output/wrangler.json': JSON.stringify({
      main: 'worker.js',
      no_bundle: true,
      compatibility_date: '2026-11-15',
    }),
  };
  return archiveOf(goodMembers.map(([name, data]) => [name, contents[name] ?? data]));
}

function pin(archive, buildId) {
  return {
    repository: 'nteract/nteract',
    tag: `pages-${buildId}`,
    sha256: sha256(archive),
  };
}

/** A scratch repository layout with divergent staging and production pins. */
function workspace(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'pages-output-build-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const pagesScripts = path.join(root, 'services', 'pages', 'scripts');
  const outputScripts = path.join(root, 'services', 'pages-output', 'scripts');
  const prodDir = path.join(root, 'services', 'pages-prod');
  for (const directory of [pagesScripts, outputScripts, prodDir])
    mkdirSync(directory, { recursive: true });

  for (const name of ['package.mjs', 'pinned.mjs'])
    copyFileSync(
      path.join(repositoryRoot, 'services', 'pages', 'scripts', name),
      path.join(pagesScripts, name)
    );
  for (const name of ['build.mjs', 'shell.mjs'])
    copyFileSync(path.join(scripts, name), path.join(outputScripts, name));
  copyFileSync(
    path.join(serviceSource, 'wrangler.jsonc'),
    path.join(root, 'services', 'pages-output', 'wrangler.jsonc')
  );

  for (const modules of [
    [path.join(repositoryRoot, 'node_modules'), path.join(root, 'node_modules')],
    [
      path.join(serviceSource, 'node_modules'),
      path.join(root, 'services', 'pages-output', 'node_modules'),
    ],
  ]) {
    const [source, target] = modules;
    if (existsSync(source)) symlinkSync(source, target, 'dir');
  }

  const prodModule = 'export default { fetch() { return new Response("production"); } }';
  const stagingModule = 'export default { fetch() { return new Response("staging"); } }';
  const prodArchive = packageArchive(PROD_BUILD_ID, prodModule);
  const stagingArchive = packageArchive(STAGING_BUILD_ID, stagingModule);
  const prodPin = pin(prodArchive, PROD_BUILD_ID);

  const archives = path.join(root, 'archives');
  mkdirSync(archives);
  const prodArchivePath = path.join(archives, 'prod.tar.gz');
  const stagingArchivePath = path.join(archives, 'staging.tar.gz');
  writeFileSync(prodArchivePath, prodArchive);
  writeFileSync(stagingArchivePath, stagingArchive);
  writeFileSync(path.join(prodDir, 'source.json'), JSON.stringify(prodPin, null, 2));
  writeFileSync(
    path.join(root, 'services', 'pages', 'source.json'),
    JSON.stringify(pin(stagingArchive, STAGING_BUILD_ID), null, 2)
  );

  return {
    root,
    service: path.join(root, 'services', 'pages-output'),
    build: path.join(outputScripts, 'build.mjs'),
    prodArchive: prodArchivePath,
    stagingArchive: stagingArchivePath,
    prodModule,
    stagingModule,
    prodPin,
  };
}

function build(sandbox, archive) {
  return spawnSync(process.execPath, [sandbox.build, '--archive', archive], {
    encoding: 'utf8',
  });
}

test('builds the shell from the production pin', t => {
  const sandbox = workspace(t);
  const result = build(sandbox, sandbox.prodArchive);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    readFileSync(path.join(sandbox.service, 'dist', 'worker.js'), 'utf8'),
    sandbox.prodModule
  );
  assert.equal(JSON.parse(result.stdout).build_id, PROD_BUILD_ID);
});

test('refuses an archive pinned only by the staging source', t => {
  const sandbox = workspace(t);
  const result = build(sandbox, sandbox.stagingArchive);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, new RegExp(`but source\\.json pins ${sandbox.prodPin.sha256}`));
  assert.equal(existsSync(path.join(sandbox.service, 'dist')), false);
});
