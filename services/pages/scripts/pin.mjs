#!/usr/bin/env node
// Pin a published Pages release in `source.json`: `pnpm run pin pages-<build_id>`.
//
// Downloads the release's archive and digest file with `gh`, checks the
// digest, and verifies that nteract's release workflow attested the archive
// from `main` on GitHub-hosted runners before it writes the tag and digest.
// The deploy checks the digest; this is where the archive's origin is checked,
// once, in the pull request that moves the pin.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TAG, archiveName } from './package.mjs';

const service = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPOSITORY = 'nteract/nteract';
const SIGNER = `${REPOSITORY}/.github/workflows/pages-package-release.yml`;
const SOURCE_REF = 'refs/heads/main';

/** Arguments for `gh attestation verify`: only attestations produced from the
 * default branch by the release workflow on GitHub-hosted runners count. */
export function attestationArgs(archive) {
  return [
    'attestation',
    'verify',
    archive,
    '--repo',
    REPOSITORY,
    '--signer-workflow',
    SIGNER,
    '--source-ref',
    SOURCE_REF,
    '--deny-self-hosted-runners',
  ];
}

/** Download `tag`'s archive into `work`, check its digest, verify its
 * attestation with `gh`, and write `source.json` at `sourcePath`. */
export function pinRelease({ tag, work, gh, sourcePath }) {
  const archive = archiveName(tag);
  gh(
    'release',
    'download',
    tag,
    '--repo',
    REPOSITORY,
    '--pattern',
    archive,
    '--pattern',
    `${archive}.sha256`
  );

  const digest = createHash('sha256')
    .update(readFileSync(path.join(work, archive)))
    .digest('hex');
  const [published, name] = readFileSync(path.join(work, `${archive}.sha256`), 'utf8')
    .trim()
    .split(/\s+/);
  if (published !== digest || name !== archive)
    throw new Error(
      `${archive} has sha256 ${digest}, but the release's digest file says ${published}`
    );

  gh(...attestationArgs(archive));

  const source = { repository: REPOSITORY, tag, sha256: digest };
  writeFileSync(sourcePath, JSON.stringify(source, null, 2) + '\n');
  return source;
}

/** CLI entrypoint for `pin.mjs pages-<build_id>`, writing `<service>/source.json`. */
export function runPin(targetService, argv = process.argv.slice(2)) {
  const [tag, ...extra] = argv;
  if (!tag || extra.length || !TAG.test(tag)) {
    console.error('Usage: pin.mjs pages-<build_id>');
    process.exit(2);
  }

  const work = mkdtempSync(path.join(tmpdir(), 'pages-pin-'));
  try {
    const gh = (...args) =>
      execFileSync('gh', args, { cwd: work, stdio: ['ignore', 'pipe', 'inherit'] });
    const source = pinRelease({
      tag,
      work,
      gh,
      sourcePath: path.join(targetService, 'source.json'),
    });
    console.log(JSON.stringify(source, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) runPin(service);
