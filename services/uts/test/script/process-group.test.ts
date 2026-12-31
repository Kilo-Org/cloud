import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { it } from 'vitest';
import { processGroupAlive, stopProcessGroup } from '../../scripts/process-group';

function waitForOutput(
  child: ChildProcess,
  output: () => string,
  condition: (text: string) => boolean,
  label: string,
  timeoutMs = 5_000
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (condition(output())) {
      resolve();
      return;
    }
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off('data', onData);
      child.off('close', onClose);
    };
    const onData = () => {
      if (condition(output())) {
        cleanup();
        resolve();
      }
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(
        new Error(
          `child closed (code=${code}, signal=${signal}) before ${label}; output=${JSON.stringify(output())}`
        )
      );
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          `child did not reach ${label} within ${timeoutMs}ms; output=${JSON.stringify(output())}`
        )
      );
    }, timeoutMs);
    child.stdout?.on('data', onData);
    child.on('close', onClose);
  });
}

function pidGoneOrZombie(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    const state = close === -1 ? '' : stat.slice(close + 2, close + 3);
    return state === 'Z' || state === 'X' || state === 'x';
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
  }
}

async function waitForPidGoneOrZombie(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pidGoneOrZombie(pid)) return true;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return pidGoneOrZombie(pid);
}

async function spawnGroup(script: string): Promise<{
  child: ChildProcess;
  pid: number;
  grandchild: number;
  exited: Promise<void>;
  output: () => string;
}> {
  let output = '';
  const child = spawn('bash', ['-c', script], {
    detached: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  child.stdout?.on('data', chunk => (output += String(chunk)));
  const exited = new Promise<void>(resolve => {
    child.once('exit', () => resolve());
    child.once('error', () => resolve());
  });
  await waitForOutput(
    child,
    () => output,
    text => /^[1-9]\d*\n/.test(text),
    'a positive grandchild pid',
    5_000
  );
  const grandchild = Number.parseInt(output.trim(), 10);
  assert.ok(
    Number.isInteger(grandchild) && grandchild > 0,
    `stand-in printed ${JSON.stringify(output)}`
  );
  assert.ok(child.pid !== undefined && child.pid > 0);
  return { child, pid: child.pid, grandchild, exited, output: () => output };
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // The group already exited.
  }
}

it('waits for the leader and kills the remaining group with SIGTERM', async () => {
  const { pid, grandchild, exited } = await spawnGroup('sleep 60 & printf "%s\\n" $!; exit 0');
  try {
    assert.equal(processGroupAlive(pid), true, 'the descendant keeps the group alive');
    const start = Date.now();
    await stopProcessGroup(pid, exited, { termTimeoutMs: 5_000, killTimeoutMs: 1_000 });
    const elapsed = Date.now() - start;
    assert.equal(processGroupAlive(pid), false, 'the whole group is gone before returning');
    assert.equal(await waitForPidGoneOrZombie(grandchild), true, 'the descendant stopped');
    assert.ok(elapsed < 3_000, `SIGTERM stopped an obedient group promptly (${elapsed}ms)`);
  } finally {
    killGroup(pid);
  }
});

it('escalates to SIGKILL of the whole group at the deadline', async () => {
  const { child, pid, grandchild, exited } = await spawnGroup(
    'trap "" TERM; sleep 60 & printf "%s\\n" $!; while :; do sleep 0.05; done'
  );
  try {
    assert.ok(child.pid !== undefined);
    const start = Date.now();
    await stopProcessGroup(pid, exited, { termTimeoutMs: 200, killTimeoutMs: 2_000 });
    const elapsed = Date.now() - start;
    assert.equal(processGroupAlive(pid), false, 'the group is gone after escalation');
    assert.equal(await waitForPidGoneOrZombie(grandchild), true, 'the descendant was killed');
    assert.ok(elapsed >= 150, `SIGKILL escalation waited for the deadline (${elapsed}ms)`);
  } finally {
    killGroup(pid);
  }
});

it('lets a child process exit well before the deadline when the leader exits at once', () => {
  const moduleUrl = pathToFileURL(
    fileURLToPath(new URL('../../scripts/process-group.ts', import.meta.url).href)
  ).href;
  const script = `
import { spawn } from 'node:child_process';
import { stopProcessGroup } from ${JSON.stringify(moduleUrl)};
const leader = spawn('bash', ['-c', 'exit 0'], { detached: true, stdio: 'ignore' });
await new Promise(resolve => leader.once('exit', resolve));
await stopProcessGroup(leader.pid, Promise.resolve(), { termTimeoutMs: 6000, killTimeoutMs: 500 });
const timeouts = process.getActiveResourcesInfo().filter(name => name === 'Timeout').length;
console.log('timeouts=' + timeouts);
process.exit(0);
`;
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', script],
    {
      cwd: fileURLToPath(new URL('../..', import.meta.url).href),
      encoding: 'utf8',
      timeout: 20_000,
    }
  );
  assert.equal(result.status, 0, `stdout=${result.stdout} stderr=${result.stderr}`);
  const match = /timeouts=(\d+)/.exec(result.stdout);
  assert.ok(
    match,
    `stdout=${JSON.stringify(result.stdout)} stderr=${JSON.stringify(result.stderr)}`
  );
  assert.equal(
    Number(match[1]),
    0,
    `expected no pending Timeout resources after stopProcessGroup; stdout=${JSON.stringify(result.stdout)}`
  );
});

function procState(pid: number): string {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    return close === -1 ? 'unknown' : stat.slice(close + 2, close + 3);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return 'gone';
    throw error;
  }
}

it('treats a live group as alive and sends TERM when the proc root cannot be listed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'process-group-no-proc-'));
  const marker = join(dir, 'term');
  // The trap reaps its background child before exiting: on a host whose init
  // does not reap orphans, a zombie left in the group keeps kill(-pgid, 0)
  // succeeding and the unreadable-proc fallback would report it alive forever.
  const script = `trap 'printf term > ${JSON.stringify(marker)}; wait $! 2>/dev/null; exit 0' TERM; sleep 60 & printf "%s\\n" $!; while :; do sleep 0.05; done`;
  const { pid, exited } = await spawnGroup(script);
  try {
    const missing = join(dir, 'no-proc');
    assert.equal(processGroupAlive(pid, missing), true, 'fallback kill(-pgid,0) reports alive');
    await stopProcessGroup(pid, exited, {
      procRoot: missing,
      termTimeoutMs: 2_000,
      killTimeoutMs: 2_000,
    });
    assert.equal(existsSync(marker), true, 'the child recorded the SIGTERM');
    assert.equal(processGroupAlive(pid, missing), false, 'the stopped group is gone');
  } finally {
    killGroup(pid);
    rmSync(dir, { recursive: true, force: true });
  }
});

it('treats a gone group as gone when the proc root cannot be listed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'process-group-gone-proc-'));
  const child = spawn('bash', ['-c', 'exit 0'], { detached: true, stdio: 'ignore' });
  try {
    await new Promise<void>(resolve => child.once('exit', () => resolve()));
    assert.ok(child.pid !== undefined && child.pid > 0);
    const missing = join(dir, 'no-proc');
    assert.equal(processGroupAlive(child.pid, missing), false);
    await stopProcessGroup(child.pid, Promise.resolve(), {
      procRoot: missing,
      termTimeoutMs: 50,
      killTimeoutMs: 50,
    });
  } finally {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
    } catch {
      // The group already exited.
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

it('treats a malformed proc entry with a gone group as gone', async () => {
  const procRoot = mkdtempSync(join(tmpdir(), 'process-group-bad-proc-'));
  mkdirSync(join(procRoot, '12345'), { recursive: true });
  writeFileSync(join(procRoot, '12345', 'stat'), 'not a valid proc stat');
  const child = spawn('bash', ['-c', 'exit 0'], { detached: true, stdio: 'ignore' });
  try {
    await new Promise<void>(resolve => child.once('exit', () => resolve()));
    assert.ok(child.pid !== undefined && child.pid > 0);
    assert.equal(processGroupAlive(child.pid, procRoot), false);
    await stopProcessGroup(child.pid, Promise.resolve(), {
      procRoot,
      termTimeoutMs: 50,
      killTimeoutMs: 50,
    });
  } finally {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
    } catch {
      // The group already exited.
    }
    rmSync(procRoot, { recursive: true, force: true });
  }
});

it('treats a malformed proc entry with a live group as alive and stops it', async () => {
  const procRoot = mkdtempSync(join(tmpdir(), 'process-group-bad-proc-live-'));
  mkdirSync(join(procRoot, '12345'), { recursive: true });
  writeFileSync(join(procRoot, '12345', 'stat'), 'not a valid proc stat');
  const marker = join(procRoot, 'term');
  // The trap reaps its background child before exiting: on a host whose init
  // does not reap orphans, a zombie left in the group keeps kill(-pgid, 0)
  // succeeding and the unreadable-proc fallback would report it alive forever.
  const script = `trap 'printf term > ${JSON.stringify(marker)}; wait $! 2>/dev/null; exit 0' TERM; sleep 60 & printf "%s\\n" $!; while :; do sleep 0.05; done`;
  let groupPid;
  try {
    const { pid, exited } = await spawnGroup(script);
    groupPid = pid;
    assert.equal(processGroupAlive(pid, procRoot), true);
    await stopProcessGroup(pid, exited, {
      procRoot,
      termTimeoutMs: 2_000,
      killTimeoutMs: 2_000,
    });
    assert.equal(existsSync(marker), true, 'the child recorded the SIGTERM');
    assert.equal(processGroupAlive(pid, procRoot), false, 'the stopped group is gone');
  } finally {
    killGroup(groupPid);
    rmSync(procRoot, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== 'linux')(
  'ignores an unreaped zombie group leader (needs Linux /proc to observe zombie state)',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'process-group-zombie-'));
    const pidFile = join(dir, 'zombie.pid');
    const parent = spawn(
      'python3',
      [
        '-c',
        `import os, pathlib, time
child = os.fork()
if child == 0:
    os.setsid()
    os._exit(0)
pathlib.Path(os.environ["ZOMBIE_PID_FILE"]).write_text(str(child))
time.sleep(60)
`,
      ],
      {
        env: { ...process.env, ZOMBIE_PID_FILE: pidFile },
        stdio: 'ignore',
      }
    );
    try {
      let raw = '';
      const pidDeadline = Date.now() + 5_000;
      while (Date.now() < pidDeadline) {
        try {
          raw = readFileSync(pidFile, 'utf8').trim();
          if (/^[1-9]\d*$/.test(raw)) break;
        } catch {
          // The helper parent has not published the pid yet.
        }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.match(raw, /^[1-9]\d*$/, 'helper parent recorded a positive zombie pid');
      const pid = Number(raw);
      let state = 'not read';
      const zombieDeadline = Date.now() + 5_000;
      while (Date.now() < zombieDeadline) {
        state = procState(pid);
        if (state === 'Z') break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(state, 'Z', `forked child ${pid} is a zombie; last state ${state}`);
      assert.equal(
        processGroupAlive(pid),
        false,
        'an unreaped zombie group leader does not keep the group alive'
      );
      await stopProcessGroup(pid, Promise.resolve(), { termTimeoutMs: 100, killTimeoutMs: 100 });
    } finally {
      parent.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  }
);
