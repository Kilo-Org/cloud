import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { RUNTIME_INPUT_PATHS, isRuntimeInputPath } from './runtime-input-paths.mjs';
import {
  assertRuntimeSourceCandidate,
  resolveRuntimeSourceSha,
} from './resolve-runtime-source-sha.mjs';

const resolverScript = fileURLToPath(new URL('./resolve-runtime-source-sha.mjs', import.meta.url));

function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'runtime-source-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, 'config', 'user.email', 'test@example.invalid']);
  execFileSync('git', ['-C', root, 'config', 'user.name', 'Test']);
  return root;
}

function commitFile(repo, relPath, content, message) {
  const full = join(repo, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  execFileSync('git', ['-C', repo, 'add', '-A']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', message]);
  return execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
}

test('resolves the last runtime-input commit and ignores non-runtime commits after it', t => {
  const repo = makeRepo(t);
  const initial = commitFile(
    repo,
    'services/cloud-agent-next/wrapper/src/entry.ts',
    'export const version = 1;\n',
    'initial runtime'
  );
  commitFile(repo, 'README.md', 'docs\n', 'non runtime');
  const runtime = commitFile(
    repo,
    'services/cloud-agent-next/wrapper/src/entry.ts',
    'export const version = 2;\n',
    'runtime change'
  );
  commitFile(repo, 'apps/web/src/page.tsx', 'export default 1;\n', 'web change');
  assert.equal(resolveRuntimeSourceSha({ repo, sourceSha: runtime }), runtime);
  assert.equal(
    resolveRuntimeSourceSha({
      repo,
      sourceSha: execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).trim(),
    }),
    runtime
  );
  assert.equal(resolveRuntimeSourceSha({ repo, sourceSha: initial }), initial);
});

test('treats every shared runtime input path as runtime-affecting', t => {
  const repo = makeRepo(t);
  for (const path of RUNTIME_INPUT_PATHS) {
    const file = path.includes('.') ? path : path + '/probe.txt';
    const commit = commitFile(repo, file, `content ${path}\n`, `change ${path}`);
    commitFile(repo, 'apps/web/src/non-runtime.ts', `non runtime ${path}\n`, 'non runtime');
    const head = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    assert.equal(resolveRuntimeSourceSha({ repo, sourceSha: head }), commit, path);
  }
});

test('recognizes representative runtime input paths and rejects non-runtime paths', t => {
  const repo = makeRepo(t);
  for (const file of [
    'services/cloud-agent-next/Dockerfile.containers.runtime-free',
    'services/cloud-agent-next/runtime-targets.json',
    'services/cloud-agent-next/package.json',
    'services/cloud-agent-next/wrapper/src/control-plane/main.ts',
    'services/cloud-agent-next/scripts/publish-runtime.ts',
    'services/cloud-agent-next/src/shared/runtime-distribution.ts',
    'services/cloud-agent-next/src/sandbox-control/runtime-release.ts',
    'packages/sandbox-sdk/src/sandbox-v1-contracts.ts',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'package.json',
    'patches/example.patch',
    '.github/workflows/cloud-agent-runtime-publish.yml',
  ]) {
    assert.equal(isRuntimeInputPath(file), true, `${file} must be a runtime input`);
    const commit = commitFile(repo, file, `content ${file}\n`, `change ${file}`);
    commitFile(repo, 'apps/web/src/non-runtime.ts', `non runtime ${file}\n`, 'non runtime');
    const head = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    assert.equal(resolveRuntimeSourceSha({ repo, sourceSha: head }), commit, file);
  }

  for (const file of [
    'README.md',
    'apps/web/src/page.tsx',
    'services/cloud-agent-next/wrapper-extra/main.ts',
    'services/cloud-agent-next/scripts-extra/a.mjs',
    'services/cloud-agent-next/src/shared-extra/a.ts',
    'patches-extra/example.patch',
    'package.json.bak',
    undefined,
    null,
    123,
  ]) {
    assert.equal(isRuntimeInputPath(file), false, `${String(file)} must not be a runtime input`);
  }
});

test('CLI resolves a runtime source SHA and rejects malformed requests', t => {
  const repo = makeRepo(t);
  commitFile(repo, 'package.json', '{}\n', 'package');
  const runtime = commitFile(
    repo,
    'services/cloud-agent-next/runtime-targets.json',
    '{"default":{"mode":"downloaded","image":"runtime-free"},"targets":{}}\n',
    'catalog'
  );
  commitFile(repo, 'README.md', 'docs\n', 'docs');
  const result = spawnSync(process.execPath, [resolverScript, '--repo', repo, runtime], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), runtime);
  const bad = spawnSync(process.execPath, [resolverScript, '--repo', repo, 'main'], {
    encoding: 'utf8',
  });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /exact 40-hex commit SHA/);
});

test('resolves runtime input paths from a repository subdirectory', t => {
  const repo = makeRepo(t);
  const runtime = commitFile(
    repo,
    'services/cloud-agent-next/wrapper/src/entry.ts',
    'export const version = 1;\n',
    'runtime'
  );
  const docs = commitFile(repo, 'README.md', 'docs\n', 'docs');
  const subdir = join(repo, 'services/cloud-agent-next/scripts');
  mkdirSync(subdir, { recursive: true });
  assert.equal(resolveRuntimeSourceSha({ repo: subdir, sourceSha: docs }), runtime);
  const cli = spawnSync(process.execPath, [resolverScript, '--repo', subdir, docs], {
    encoding: 'utf8',
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stdout.trim(), runtime);
});

test('resolves a rename out of runtime inputs to the rename commit', t => {
  const repo = makeRepo(t);
  const before = commitFile(
    repo,
    'services/cloud-agent-next/wrapper/src/helper.ts',
    'export const helper = 1;\n',
    'runtime helper'
  );
  mkdirSync(join(repo, 'apps/web/src'), { recursive: true });
  execFileSync('git', [
    '-C',
    repo,
    'mv',
    'services/cloud-agent-next/wrapper/src/helper.ts',
    'apps/web/src/helper.ts',
  ]);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'move helper out of runtime']);
  const rename = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  assert.notEqual(rename, before);
  assert.equal(resolveRuntimeSourceSha({ repo, sourceSha: rename }), rename);
});

test('resolves a revert commit as the newest runtime source commit', t => {
  const repo = makeRepo(t);
  const path = 'services/cloud-agent-next/wrapper/src/helper.ts';
  commitFile(repo, path, 'export const helper = 1;\n', 'helper v1');
  const changed = commitFile(repo, path, 'export const helper = 2;\n', 'helper v2');
  const reverted = commitFile(repo, path, 'export const helper = 1;\n', 'revert helper');
  assert.notEqual(reverted, changed);
  assert.equal(resolveRuntimeSourceSha({ repo, sourceSha: reverted }), reverted);
});

test('fails closed when history is shallow or has no runtime input commit', t => {
  const origin = makeRepo(t);
  commitFile(origin, 'README.md', 'docs\n', 'non runtime only');
  assert.throws(
    () =>
      resolveRuntimeSourceSha({
        repo: origin,
        sourceSha: execFileSync('git', ['-C', origin, 'rev-parse', 'HEAD'], {
          encoding: 'utf8',
        }).trim(),
      }),
    /No runtime input commit/
  );

  const withRuntime = makeRepo(t);
  const runtime = commitFile(
    withRuntime,
    'services/cloud-agent-next/scripts/publish-runtime.ts',
    'export {};\n',
    'runtime'
  );
  const cloneRoot = mkdtempSync(join(tmpdir(), 'runtime-source-shallow-'));
  t.after(() => rmSync(cloneRoot, { recursive: true, force: true }));
  const clone = join(cloneRoot, 'clone');
  execFileSync('git', ['clone', '-q', '--depth=1', `file://${withRuntime}`, clone]);
  assert.throws(() => resolveRuntimeSourceSha({ repo: clone, sourceSha: runtime }), /not shallow/);
});

test('fails closed when a candidate differs in runtime inputs or is not an ancestor', t => {
  const repo = makeRepo(t);
  const first = commitFile(
    repo,
    'services/cloud-agent-next/Dockerfile.containers.runtime-free',
    'FROM debian:trixie-slim\n',
    'base v1'
  );
  const second = commitFile(
    repo,
    'services/cloud-agent-next/Dockerfile.containers.runtime-free',
    'FROM debian:trixie-slim\nENV V=2\n',
    'base v2'
  );
  assert.throws(
    () => assertRuntimeSourceCandidate({ repo, sourceSha: second, runtimeSourceSha: first }),
    /Runtime inputs differ/
  );
  execFileSync('git', ['-C', repo, 'checkout', '-q', '-b', 'side', first]);
  const side = commitFile(repo, 'README.md', 'side\n', 'side commit');
  execFileSync('git', ['-C', repo, 'checkout', '-q', '-']);
  assert.throws(
    () => assertRuntimeSourceCandidate({ repo, sourceSha: second, runtimeSourceSha: side }),
    /not an ancestor/
  );
});
