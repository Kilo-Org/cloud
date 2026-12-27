#!/usr/bin/env node
// Decide whether a job may use the host's verified pnpm seed. Prints four
// GITHUB_OUTPUT lines and never fails the job.
import { execFileSync } from 'node:child_process';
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

function realPnpmVersion(root) {
  return execFileSync('pnpm', ['--version'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 15000,
  }).trim();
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

function toolchainMatches(manifest, root) {
  let pnpm;
  try {
    pnpm = realPnpmVersion(root);
  } catch {
    return false;
  }
  return (
    manifest.platform === process.platform &&
    manifest.arch === process.arch &&
    manifest.libc === detectLibc(process.platform) &&
    manifest.nodeVersion === process.versions.node &&
    manifest.pnpmVersion === pnpm
  );
}

function storeWritable(storePath) {
  const stat = lstatOrNull(storePath);
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return false;
  try {
    accessSync(storePath, constants.R_OK | constants.W_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function decide({ root, manifestPath, storePath, runnerName }) {
  if (!String(runnerName ?? '').startsWith('kwf-spot-')) {
    return {
      source: 'workspace',
      reason: 'not-warm-runner',
      path: join(root, 'node_modules', '.pnpm-store'),
    };
  }
  const { manifest, reason } = readManifest(manifestPath);
  if (!manifest) return { source: 'legacy', reason };
  if (!toolchainMatches(manifest, root)) {
    return { source: 'legacy', reason: 'unsupported-toolchain' };
  }
  const computed = computePnpmSeedKey({ root });
  if (computed.status !== 'valid') {
    return { source: 'legacy', reason: 'unsupported-checkout' };
  }
  if (computed.key !== manifest.key) {
    return { source: 'legacy', reason: 'key-differs', seed_key: computed.key };
  }
  if (!storeWritable(storePath)) {
    return { source: 'legacy', reason: 'not-writable', seed_key: computed.key };
  }
  return { source: 'seed', reason: 'ok', seed_key: computed.key, path: storePath };
}

function main() {
  const args = parseArgs(process.argv);
  const root = args.root ?? process.cwd();
  const manifestPath = args.manifest ?? '/run/kwf-seed/manifest.json';
  const storePath = args.store ?? '/run/kwf-seed/store';
  let outputs;
  try {
    outputs = decide({ root, manifestPath, storePath, runnerName: process.env.RUNNER_NAME });
  } catch {
    outputs = { source: 'legacy', reason: 'probe-error' };
  }
  emit(outputs);
}

main();
