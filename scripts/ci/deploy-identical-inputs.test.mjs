import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('./deploy-identical-inputs.mjs', import.meta.url));

test('identical inputs compare only literal Git entries and fail closed on missing evidence', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'deploy-inputs-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const env = {
    PATH: process.env.PATH,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  };
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  const commit = () => {
    git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'inputs');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  mkdirSync(join(cwd, 'app/nested'), { recursive: true });
  writeFileSync(join(cwd, 'unchanged'), 'same');
  git('add', '.');
  const first = commit();
  writeFileSync(join(cwd, 'app/nested/change'), 'a');
  writeFileSync(join(cwd, 'app/remove'), 'moved');
  writeFileSync(join(cwd, 'app/mode'), 'same');
  symlinkSync('unchanged', join(cwd, 'link'));
  git('add', '.');
  git('update-index', '--add', '--cacheinfo', `160000,${first},module`);
  const admitted = commit();
  git('mv', 'app/remove', 'app/add');
  writeFileSync(join(cwd, 'app/nested/change'), 'b');
  writeFileSync(join(cwd, 'app/new\n::error::unsafe'), 'new');
  rmSync(join(cwd, 'link'));
  symlinkSync('./unchanged', join(cwd, 'link'));
  git('add', 'app', 'link');
  git('update-index', '--chmod=+x', 'app/mode');
  git('update-index', '--cacheinfo', `160000,${admitted},module`);
  const dispatch = commit();
  writeFileSync(join(cwd, 'unchanged'), 'dirty');
  const run = (paths, status, a = admitted, d = dispatch, overrides = {}) => {
    const result = spawnSync(process.execPath, [helper, a, d, paths], {
      cwd,
      env: { ...env, ...overrides },
      encoding: 'utf8',
    });
    assert.equal(result.status, status, `${JSON.stringify(paths)}: ${result.stderr}`);
    assert.equal(result.stdout, status === 0 ? `${a}\n` : '');
    return result.stderr;
  };
  run('unchanged\n', 0);
  run('app/\nlink\nmodule', 0, dispatch, dispatch);
  const differences = run('app/\nlink\nmodule', 1);
  for (const path of ['app/remove', 'app/add', 'app/nested/change', 'app/mode', 'link', 'module']) {
    assert.ok(differences.includes(JSON.stringify(path)), path);
    run(path, 1);
  }
  assert.ok(differences.includes('"app/new\\n::error::unsafe"'));
  for (const root of [
    '',
    '/',
    '/app',
    '../app',
    'app/../unchanged',
    'app//mode',
    '.',
    ':(exclude)app',
    'app/*',
    'app\r',
    'unchanged\n\napp',
    'unchanged\nmissing',
    'C:\\app',
  ]) {
    run(root, 2);
  }
  for (const bad of [
    admitted.slice(0, 8),
    'HEAD',
    'f'.repeat(40),
    git('rev-parse', 'HEAD^{tree}'),
  ]) {
    run('unchanged', 2, bad);
    run('unchanged', 2, admitted, bad);
  }
  writeFileSync(
    join(cwd, 'git'),
    '#!/bin/sh\nif [ "$3" = diff ]; then exit 1; fi\nexec "$REAL_GIT" "$@"\n',
    { mode: 0o755 }
  );
  run('unchanged', 2, admitted, dispatch, {
    PATH: `${cwd}:${env.PATH}`,
    REAL_GIT: execFileSync('which', ['git'], { encoding: 'utf8' }).trim(),
  });
});
