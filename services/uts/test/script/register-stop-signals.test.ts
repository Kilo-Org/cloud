import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { it } from 'vitest';

const helperUrl = pathToFileURL(
  fileURLToPath(new URL('../../scripts/register-stop-signals.ts', import.meta.url).href)
).href;

function waitForOutput(
  child: ChildProcess,
  output: () => string,
  condition: (text: string) => boolean,
  label: string,
  timeoutMs: number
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
          `child closed (code=${code}, signal=${signal}) before ${label}; stdout=${JSON.stringify(output())}`
        )
      );
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          `child did not reach ${label} within ${timeoutMs}ms; stdout=${JSON.stringify(output())}`
        )
      );
    }, timeoutMs);
    child.stdout?.on('data', onData);
    child.on('close', onClose);
  });
}

function waitForClose(
  child: ChildProcess,
  timeoutMs: number
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      resolve({ code, signal });
    };
    child.once('close', onClose);
    const timer = setTimeout(() => {
      child.off('close', onClose);
      reject(new Error(`child did not close within ${timeoutMs}ms`));
    }, timeoutMs);
  });
}

function killChild(child: ChildProcess | undefined): void {
  if (child !== undefined && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
  }
  child?.stdout?.destroy();
}

const deadlineMs = 10_000;

for (const [signal, expected] of [
  ['SIGTERM', 143],
  ['SIGINT', 130],
  ['SIGHUP', 129],
] as const) {
  it(`stops the fixture worker and exits ${expected} on ${signal}`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'uts-stop-signals-'));
    const marker = join(root, 'stopped');
    const script = `
import { writeFileSync } from 'node:fs';
import { registerStopSignals } from ${JSON.stringify(helperUrl)};
registerStopSignals(async () => {
  writeFileSync(${JSON.stringify(marker)}, 'stopped');
});
process.stdout.write('ready\\n');
setInterval(() => {}, 1000);
`;
    let child: ChildProcess | undefined;
    try {
      child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
        cwd: fileURLToPath(new URL('../..', import.meta.url).href),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const deadline = Date.now() + deadlineMs;
      let output = '';
      child.stdout?.on('data', chunk => (output += String(chunk)));
      const remaining = () => Math.max(1, deadline - Date.now());
      await waitForOutput(
        child,
        () => output,
        text => text.includes('ready'),
        'ready',
        remaining()
      );
      child.kill(signal);
      const { code } = await waitForClose(child, remaining());
      assert.equal(code, expected, `stdout=${JSON.stringify(output)}`);
      assert.ok(existsSync(marker), 'the stop callback wrote its marker before exiting');
      assert.equal(readFileSync(marker, 'utf8'), 'stopped');
    } finally {
      killChild(child);
      rmSync(root, { recursive: true, force: true });
    }
  });
}

it('ignores a repeated signal delivered while the first stop is held and completes cleanup once', async () => {
  const root = mkdtempSync(join(tmpdir(), 'uts-stop-signals-'));
  const marker = join(root, 'stopped');
  const release = join(root, 'release');
  const script = `
import { existsSync, writeFileSync } from 'node:fs';
import { registerStopSignals } from ${JSON.stringify(helperUrl)};
let stopCalls = 0;
let signalsSeen = 0;
registerStopSignals(async () => {
  stopCalls += 1;
  process.stdout.write('stopping:' + stopCalls + '\\n');
  while (!existsSync(${JSON.stringify(release)})) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  writeFileSync(${JSON.stringify(marker)}, String(stopCalls));
});
process.on('SIGTERM', () => {
  signalsSeen += 1;
  process.stdout.write('signal-seen:' + signalsSeen + '\\n');
});
process.stdout.write('ready\\n');
setInterval(() => {}, 1000);
`;
  let child: ChildProcess | undefined;
  try {
    child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: fileURLToPath(new URL('../..', import.meta.url).href),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const deadline = Date.now() + deadlineMs;
    let output = '';
    child.stdout?.on('data', chunk => (output += String(chunk)));
    const remaining = () => Math.max(1, deadline - Date.now());
    await waitForOutput(
      child,
      () => output,
      text => text.includes('ready'),
      'ready',
      remaining()
    );
    child.kill('SIGTERM');
    await waitForOutput(
      child,
      () => output,
      text => text.includes('stopping:1') && text.includes('signal-seen:1'),
      'the first stop callback to start',
      remaining()
    );
    child.kill('SIGTERM');
    await waitForOutput(
      child,
      () => output,
      text => text.includes('signal-seen:2'),
      'the second signal to be delivered while the callback is held',
      remaining()
    );
    writeFileSync(release, 'release');
    const { code } = await waitForClose(child, remaining());
    assert.equal(code, 143, `stdout=${JSON.stringify(output)}`);
    assert.ok(existsSync(marker), 'the stop callback wrote its marker before exiting');
    assert.equal(
      readFileSync(marker, 'utf8'),
      '1',
      'the repeated signal did not start a second stop call'
    );
  } finally {
    killChild(child);
    rmSync(root, { recursive: true, force: true });
  }
});
