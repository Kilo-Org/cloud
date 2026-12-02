#!/usr/bin/env node
// The sha256 of a sequence of repository files at a revision, for the workflow stamp.
//
// Usage: node scripts/workflow-fingerprint.mjs --path <repo path> [--path <repo path> ...] [--ref <sha>]
// Prints the hex digest on stdout; a file it cannot read produces no output and
// exit 1, which the callers treat as "no fingerprint".
//
// The blob comes from the local object database first, then through the GitHub
// API with GH_TOKEN: a stage job checks out the candidate with a shallow clone,
// so the workflow revision is not in its history. The working tree is only read
// when no revision is named, because a caller that names a revision must not get
// the candidate's copy of the file instead.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

function fromGit(ref, path) {
  try {
    return execFileSync('git', ['show', `${ref}:${path}`], {
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

function fromApi(ref, path) {
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? '';
  const repository = process.env.GITHUB_REPOSITORY ?? '';
  if (!ref || !token || !repository) return null;
  const endpoint = `repos/${repository}/contents/${path}?ref=${encodeURIComponent(ref)}`;
  try {
    const encoded = execFileSync('gh', ['api', endpoint, '--jq', '.content'], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GH_TOKEN: token },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const buffer = Buffer.from(encoded.replace(/\s+/g, ''), 'base64');
    return buffer.length > 0 ? buffer : null;
  } catch {
    return null;
  }
}

function fromWorktree(path) {
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
}

function fingerprint({ paths, ref }) {
  const hash = createHash('sha256');
  for (const path of paths) {
    const content = ref ? (fromGit(ref, path) ?? fromApi(ref, path)) : fromWorktree(path);
    if (!content) return '';
    hash.update(path).update('\0').update(String(content.length)).update('\0').update(content);
  }
  return hash.digest('hex');
}

function main(argv) {
  const options = { paths: [], ref: '' };
  for (let index = 0; index < argv.length; index += 1) {
    if (!argv[index].startsWith('--')) continue;
    const name = argv[index].slice(2);
    const value = argv[index + 1];
    if (value !== undefined && !value.startsWith('--')) {
      if (name === 'path') options.paths.push(value);
      if (name === 'ref') options.ref = value;
      index += 1;
    }
  }
  if (!options.paths.length) {
    console.error(
      'usage: workflow-fingerprint.mjs --path <repo path> [--path <repo path> ...] [--ref <sha>]'
    );
    return 2;
  }
  const digest = fingerprint(options);
  if (!digest) {
    console.error(
      `no fingerprint for ${options.paths.join(', ')}${options.ref ? ` at ${options.ref}` : ''}`
    );
    return 1;
  }
  process.stdout.write(`${digest}\n`);
  return 0;
}

process.exitCode = main(process.argv.slice(2));
