import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { it } from 'vitest';

const helperUrl = pathToFileURL(
  fileURLToPath(new URL('../../scripts/register-stop-signals.ts', import.meta.url).href)
).href;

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
    try {
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', script],
        {
          cwd: fileURLToPath(new URL('../..', import.meta.url).href),
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      let output = '';
      child.stdout.on('data', chunk => (output += String(chunk)));
      const exited = new Promise<number | null>(resolve =>
        child.once('exit', code => resolve(code))
      );
      const deadline = Date.now() + 10_000;
      while (!output.includes('ready') && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.ok(output.includes('ready'));
      child.kill(signal);
      const code = await Promise.race([
        exited,
        new Promise<null>(resolve => setTimeout(() => resolve(null), 10_000)),
      ]);
      assert.equal(code, expected);
      assert.equal(readFileSync(marker, 'utf8'), 'stopped');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

it('ignores a repeated signal while stopping and completes cleanup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'uts-stop-signals-'));
  const marker = join(root, 'stopped');
  const script = `
import { writeFileSync } from 'node:fs';
import { registerStopSignals } from ${JSON.stringify(helperUrl)};
registerStopSignals(async () => {
  await new Promise(resolve => setTimeout(resolve, 200));
  writeFileSync(${JSON.stringify(marker)}, 'stopped');
});
process.stdout.write('ready\\n');
setInterval(() => {}, 1000);
`;
  try {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', script],
      {
        cwd: fileURLToPath(new URL('../..', import.meta.url).href),
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    let output = '';
    child.stdout.on('data', chunk => (output += String(chunk)));
    const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
    const deadline = Date.now() + 10_000;
    while (!output.includes('ready') && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(output.includes('ready'));
    child.kill('SIGTERM');
    child.kill('SIGTERM');
    const code = await Promise.race([
      exited,
      new Promise<null>(resolve => setTimeout(() => resolve(null), 10_000)),
    ]);
    assert.equal(code, 143);
    assert.equal(readFileSync(marker, 'utf8'), 'stopped');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
