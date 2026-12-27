import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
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
const started = Date.now();
await stopProcessGroup(leader.pid, Promise.resolve(), { termTimeoutMs: 6000, killTimeoutMs: 500 });
console.log('inner=' + (Date.now() - started));
`;
  const started = Date.now();
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', script],
    {
      cwd: fileURLToPath(new URL('../..', import.meta.url).href),
      encoding: 'utf8',
      timeout: 12_000,
    }
  );
  const elapsed = Date.now() - started;
  assert.equal(result.status, 0, `stdout=${result.stdout} stderr=${result.stderr}`);
  assert.match(result.stdout, /inner=\d+/);
  assert.ok(
    elapsed < 4_000,
    `the caller process exited after ${elapsed}ms; without clearing the losing timer it waits the full 6000ms deadline; stdout=${JSON.stringify(result.stdout)}`
  );
});
