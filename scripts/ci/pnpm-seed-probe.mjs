#!/usr/bin/env node
// Decide whether a job may use the host's pnpm seed view. Prints four
// GITHUB_OUTPUT lines and never fails the job. A job uses the seed when the
// manifest, toolchain, key computation, and writable store view all validate.
// A checkout whose key differs (lockfile, workspace manifest, or patch drift)
// still uses the seed: its store is a content-addressed cache behind a private
// per-job overlay upper layer, so pnpm reads unchanged content from the
// read-only lower layer and fetches only missing integrity hashes; patches and
// hooks affect node_modules linking, never immutable store blobs. The checks
// protect against stale or foreign seeds, they are not a boundary against the
// job itself (the probe and key code run from the pull request checkout). A
// job can only write to its own private layer. Platform facts can be injected
// only through CLI flags for tests; the action passes none.
import { accessSync, constants, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { computePnpmSeedKey } from './pnpm-seed-key.mjs';
import { validatePnpmSeedManifest } from './publish-pnpm-seed.mjs';

const MAX_MANIFEST_BYTES = 65536;

function parseArgs(argv) {
  const args = {};
  for (let index = 2; index < argv.length; index += 2) {
    args[argv[index].replace(/^--/, '')] = argv[index + 1];
  }
  return args;
}

function detectLibc(platform) {
  if (platform !== 'linux') return platform;
  return process.report?.getReport?.()?.header?.glibcVersionRuntime ? 'glibc' : 'musl';
}

function lstatOrNull(path) {
  return lstatSync(path, { throwIfNoEntry: false }) ?? null;
}

function emit(outputs) {
  const lines = [
    `source=${outputs.source}`,
    `seed_key=${outputs.seed_key ?? ''}`,
    `reason=${outputs.reason}`,
    `path=${outputs.path ?? ''}`,
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

function readManifest(manifestPath) {
  const stat = lstatOrNull(manifestPath);
  if (!stat) return { reason: 'absent' };
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_MANIFEST_BYTES) {
    return { reason: 'invalid-manifest' };
  }
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
    return { manifest: validatePnpmSeedManifest(parsed) };
  } catch {
    return { reason: 'invalid-manifest' };
  }
}

function checkoutToolchain(root) {
  try {
    const nodeVersion = readFileSync(join(root, '.nvmrc'), 'utf8').trim();
    const rootManifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const match = /^pnpm@([0-9A-Za-z.+-]+)$/.exec(String(rootManifest.packageManager ?? '').trim());
    if (!nodeVersion || !match) return null;
    return { nodeVersion, pnpmVersion: match[1] };
  } catch {
    return null;
  }
}

function platformFacts(args) {
  const platform = args.platform ?? process.platform;
  return {
    platform,
    arch: args.arch ?? process.arch,
    libc: args.libc ?? detectLibc(platform),
  };
}

function toolchainMatches(manifest, expected, facts) {
  return (
    Boolean(expected) &&
    manifest.platform === facts.platform &&
    manifest.arch === facts.arch &&
    manifest.libc === facts.libc &&
    manifest.nodeVersion === expected.nodeVersion &&
    manifest.pnpmVersion === expected.pnpmVersion
  );
}

function storeView(storePath, storeVersion) {
  const root = lstatOrNull(storePath);
  if (!root || root.isSymbolicLink() || !root.isDirectory()) return 'not-writable';
  try {
    accessSync(storePath, constants.R_OK | constants.W_OK | constants.X_OK);
  } catch {
    return 'not-writable';
  }
  const versionPath = join(storePath, storeVersion);
  const version = lstatOrNull(versionPath);
  const files = lstatOrNull(join(versionPath, 'files'));
  const index = lstatOrNull(join(versionPath, 'index.db'));
  const valid =
    version &&
    !version.isSymbolicLink() &&
    version.isDirectory() &&
    files &&
    !files.isSymbolicLink() &&
    files.isDirectory() &&
    index &&
    !index.isSymbolicLink() &&
    index.isFile();
  return valid ? null : 'invalid-store';
}

function decide({ root, manifestPath, storePath, runnerName, args }) {
  if (!String(runnerName ?? '').startsWith('kwf-spot-')) {
    return {
      source: 'workspace',
      reason: 'not-warm-runner',
      path: join(root, 'node_modules', '.pnpm-store'),
    };
  }
  const { manifest, reason } = readManifest(manifestPath);
  if (!manifest) return { source: 'legacy', reason };
  const expected = checkoutToolchain(root);
  const facts = platformFacts(args);
  if (!toolchainMatches(manifest, expected, facts)) {
    return { source: 'legacy', reason: 'unsupported-toolchain' };
  }
  let computed;
  try {
    computed = computePnpmSeedKey({
      root,
      platform: facts.platform,
      arch: facts.arch,
      libc: facts.libc,
      nodeVersion: expected.nodeVersion,
      pnpmVersion: expected.pnpmVersion,
    });
  } catch {
    return { source: 'legacy', reason: 'key-error' };
  }
  if (typeof computed !== 'string' || !/^[0-9a-f]{64}$/.test(computed)) {
    return { source: 'legacy', reason: 'key-error' };
  }
  const storeIssue = storeView(storePath, manifest.storeVersion);
  if (storeIssue) {
    return { source: 'legacy', reason: storeIssue, seed_key: computed };
  }
  if (computed !== manifest.key) {
    return { source: 'seed', reason: 'key-differs-overlay', seed_key: computed, path: storePath };
  }
  return { source: 'seed', reason: 'ok', seed_key: computed, path: storePath };
}

function main() {
  const args = parseArgs(process.argv);
  const root = args.root ?? process.cwd();
  const manifestPath = args.manifest ?? '/run/kwf-seed/manifest.json';
  const storePath = args.store ?? '/run/kwf-seed/store';
  let outputs;
  try {
    outputs = decide({
      root,
      manifestPath,
      storePath,
      runnerName: process.env.RUNNER_NAME,
      args,
    });
  } catch {
    outputs = { source: 'legacy', reason: 'probe-error' };
  }
  emit(outputs);
}

main();
