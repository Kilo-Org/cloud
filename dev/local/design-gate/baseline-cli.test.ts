import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

/* oxlint-disable typescript/no-floating-promises -- node:test schedules each test without an awaited return value. */

import { isLiveProcess } from '../../../scripts/ci/process-liveness.mjs';
import { compareProof, prepareProof, validatePreparedSource, type Preparation } from './baseline';
import { capture, error, syntheticRepo } from './baseline-test-helpers';

// These condition waits observe real child-process/filesystem state; fake time
// cannot advance the separately executing CLI, Git hooks or kernel signals.
async function waitForState(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await delay(20);
  }
}

function startProofCli(t: TestContext, repo: string, args: string[], imports: string[] = []) {
  const cli = fileURLToPath(new URL('./cli.ts', import.meta.url));
  const imported = imports.flatMap(file => ['--import', file]);
  const child = spawn(
    process.execPath,
    [...imported, '--import', import.meta.resolve('tsx'), cli, ...args],
    {
      cwd: repo,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  let output = '';
  child.stdout?.on('data', chunk => {
    output += String(chunk);
  });
  child.stderr?.on('data', chunk => {
    output += String(chunk);
  });
  const completion = Promise.withResolvers<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>();
  const watchdog = setTimeout(() => {
    child.kill('SIGKILL');
    completion.reject(new Error(`Proof CLI failed to finish: ${output}`));
  }, 25_000);
  child.once('error', error => {
    clearTimeout(watchdog);
    completion.reject(error);
  });
  child.once('close', (code, signal) => {
    clearTimeout(watchdog);
    completion.resolve({ code, signal });
  });
  t.after(() => {
    clearTimeout(watchdog);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  return { child, completed: completion.promise, output: () => output };
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  test(
    `actual prepare CLI ${signal} kills its real checkout hook group and rolls back`,
    { timeout: 40_000 },
    async t => {
      const fixture = syntheticRepo(t);
      const hook = path.join(fixture.repo, '.git/hooks/post-checkout');
      fixture.git('config', 'core.hooksPath', path.dirname(hook));
      const started = path.join(fixture.root, 'hook-started');
      const sleeper = path.join(fixture.root, 'hook-sleeper');
      const group = path.join(fixture.root, 'hook-process-group');
      const sleeperReady = path.join(fixture.root, 'hook-sleeper-ready');
      fs.writeFileSync(
        hook,
        `#!/bin/sh\nsh -c 'trap "" TERM; printf ready > "${sleeperReady}"; exec sleep 60' >/dev/null 2>&1 &\necho $! > '${sleeper}'\nps -o pgid= -p $$ > '${group}'\nprintf ready > '${started}'\nwait\n`
      );
      fs.chmodSync(hook, 0o755);
      const registered = fixture.git('worktree', 'list', '--porcelain');
      t.after(() => {
        if (!fs.existsSync(group)) return;
        const pgid = Number(fs.readFileSync(group, 'utf8').trim());
        if (!Number.isSafeInteger(pgid) || pgid <= 1) return;
        try {
          process.kill(-pgid, 'SIGKILL');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      });
      const invocation = startProofCli(t, fixture.repo, [
        'prepare',
        '--base',
        fixture.base,
        '--head',
        fixture.head,
        '--targets',
        fixture.targets,
        '--out',
        fixture.out,
      ]);
      await waitForState(
        () => fs.existsSync(started) && fs.existsSync(sleeperReady),
        `real Git checkout hook (${invocation.output()})`
      );
      const sleeperPid = Number(fs.readFileSync(sleeper, 'utf8').trim());
      invocation.child.kill(signal);
      invocation.child.kill(signal);
      const exited = await invocation.completed;
      assert.equal(exited.code, signal === 'SIGINT' ? 130 : 143, invocation.output());
      assert.equal(exited.signal, null);
      assert.equal(fs.existsSync(fixture.out), false);
      assert.equal(fixture.git('worktree', 'list', '--porcelain'), registered);
      // A killed descendant can remain a zombie until its new parent reaps it
      // when this test runs under an init that does not reap orphans; a zombie
      // is already terminated, so only a live process keeps this wait open.
      await waitForState(
        () => !isLiveProcess(sleeperPid),
        'owned checkout hook descendant termination'
      );
      fs.unlinkSync(hook);
      const retried = await prepareProof(fixture);
      validatePreparedSource(retried, 'head', retried.head.directory);
    }
  );

  for (const command of ['prepare', 'compare'] as const) {
    test(
      `actual ${command} CLI ${signal} during receipt publication rolls back and permits retry`,
      { timeout: 40_000 },
      async t => {
        const fixture = syntheticRepo(t);
        const phase = path.join(fixture.root, 'receipt-written');
        const preload = path.join(fixture.root, 'receipt-latch.mjs');
        const suffix = command === 'prepare' ? 'preparation.json' : '.comparison.json.tmp';
        // The real receipt is written first. A cancellable latch then holds this
        // actual child CLI in its publication phase until the OS signal arrives.
        fs.writeFileSync(
          preload,
          `import fs from 'node:fs';\nconst write = fs.promises.writeFile;\nfs.promises.writeFile = async (...args) => {\n  await write(...args);\n  if (!String(args[0]).endsWith(${JSON.stringify(suffix)})) return;\n  fs.writeFileSync(${JSON.stringify(phase)}, 'receipt really written');\n  const signal = args[2]?.signal;\n  if (!signal) throw new Error('Receipt publication must be abort-aware');\n  signal.throwIfAborted();\n  const pending = Promise.withResolvers();\n  const timeout = setTimeout(() => pending.reject(new Error('receipt test latch timed out')), 20000);\n  signal.addEventListener('abort', () => { clearTimeout(timeout); pending.reject(signal.reason); }, { once: true });\n  return pending.promise;\n};\n`
        );
        let out = fixture.out;
        let args = [
          'prepare',
          '--base',
          fixture.base,
          '--head',
          fixture.head,
          '--targets',
          fixture.targets,
          '--out',
          out,
        ];
        let preparation: Preparation | undefined;
        let baseRun = '';
        let headRun = '';
        if (command === 'compare') {
          preparation = await prepareProof(fixture);
          baseRun = path.join(fixture.root, 'base-run');
          headRun = path.join(fixture.root, 'head-run');
          capture(preparation, 'base', baseRun);
          capture(preparation, 'head', headRun);
          out = path.join(fixture.root, 'comparison');
          args = [
            'compare',
            '--preparation',
            path.join(fixture.out, 'preparation.json'),
            '--base-run',
            baseRun,
            '--head-run',
            headRun,
            '--out',
            out,
          ];
        }
        const registered = fixture.git('worktree', 'list', '--porcelain');
        const invocation = startProofCli(t, fixture.repo, args, [preload]);
        await waitForState(
          () => fs.existsSync(phase),
          `actual receipt publication (${invocation.output()})`
        );
        assert.equal(fs.existsSync(path.join(out, suffix)), true);
        invocation.child.kill(signal);
        invocation.child.kill(signal);
        const exited = await invocation.completed;
        assert.equal(exited.code, signal === 'SIGINT' ? 130 : 143, invocation.output());
        assert.equal(fs.existsSync(out), false);
        assert.equal(fixture.git('worktree', 'list', '--porcelain'), registered);
        if (command === 'prepare') {
          const retried = await prepareProof(fixture);
          validatePreparedSource(retried, 'head', retried.head.directory);
        } else if (preparation !== undefined) {
          const retried = await compareProof(preparation, baseRun, headRun, out);
          assert.equal(retried.status, 'comparable');
        }
      }
    );
  }
}
test(
  'the real compare CLI writes the advisory report and keeps the gate exit code',
  { timeout: 40_000 },
  async t => {
    const fixture = syntheticRepo(t);
    const preparation = await prepareProof(fixture);
    const baseRun = path.join(fixture.root, 'base-run');
    const headRun = path.join(fixture.root, 'head-run');
    // One introduced error, so a correct gate exits 1 with --pixel-diff set.
    capture(preparation, 'base', baseRun);
    capture(preparation, 'head', headRun, { findings: [error] });
    const out = path.join(fixture.root, 'comparison');
    const invocation = startProofCli(t, fixture.repo, [
      'compare',
      '--preparation',
      path.join(fixture.out, 'preparation.json'),
      '--base-run',
      baseRun,
      '--head-run',
      headRun,
      '--out',
      out,
      '--pixel-diff',
      '--pixel-diff-explain-shift',
    ]);
    const exited = await invocation.completed;
    assert.equal(exited.code, 1, invocation.output());
    assert.match(
      invocation.output(),
      /advisory pixel diff inconclusive: 0 changed, 0 unchanged, 1 inconclusive/
    );
    const written = JSON.parse(fs.readFileSync(path.join(out, 'pixel-diff.json'), 'utf8'));
    assert.equal(written.advisory, true);
    assert.equal(written.explainShift, true);
    // Synthetic non-PNG fixtures: the advisory pass says so instead of a clean zero.
    assert.equal(written.cells[0].status, 'inconclusive');
    assert.match(written.cells[0].reason, /not a PNG/);
    // The gate's own result is untouched by the advisory pass.
    const comparison = JSON.parse(fs.readFileSync(path.join(out, 'comparison.json'), 'utf8'));
    assert.equal(comparison.status, 'comparable');
    assert.equal(comparison.introduced.length, 1);
    assert.equal(comparison.pixelDiff, undefined);
  }
);
