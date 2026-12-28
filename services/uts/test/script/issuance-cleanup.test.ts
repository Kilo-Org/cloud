import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { it } from 'vitest';
import {
  applyCleanupResult,
  buildCleanupFailure,
  cleanupFailure,
  finalizeIssuanceRun,
  portLeftListening,
} from '../../scripts/issuance-cleanup';

const cleanupUrl = pathToFileURL(
  fileURLToPath(new URL('../../scripts/issuance-cleanup.ts', import.meta.url).href)
).href;
const signalsUrl = pathToFileURL(
  fileURLToPath(new URL('../../scripts/register-stop-signals.ts', import.meta.url).href)
).href;

const cleanupMessage =
  'fixture cleanup failed: worker process group 4321 is still running; port 9291 is still listening; persist directory /tmp/uts-persist still exists';

function waitForReady(child: ReturnType<typeof spawn>, timeoutMs = 10_000): Promise<void> {
  return new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          `child did not print ready within ${timeoutMs}ms; output=${JSON.stringify(output)}`
        )
      );
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off('data', onData);
      child.stderr?.off('data', onData);
      child.off('close', onClose);
    };
    const onData = (chunk: Buffer | string) => {
      output += String(chunk);
      if (output.includes('ready')) {
        cleanup();
        resolve();
      }
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(
        new Error(
          `child closed (code=${code}, signal=${signal}) before printing ready; output=${JSON.stringify(output)}`
        )
      );
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('close', onClose);
  });
}

function waitForClose(
  child: ReturnType<typeof spawn>,
  timeoutMs = 10_000
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    let stderr = '';
    child.stderr?.on('data', chunk => (stderr += String(chunk)));
    const timer = setTimeout(() => {
      reject(
        new Error(`child did not close within ${timeoutMs}ms; stderr=${JSON.stringify(stderr)}`)
      );
    }, timeoutMs);
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stderr });
    });
  });
}

it('cleanupFailure names the worker group, listening port and persist directory left behind', () => {
  const failure = cleanupFailure(
    [
      'worker process group 4321 is still running',
      'port 9291 is still listening',
      'persist directory /tmp/uts-persist still exists',
    ],
    ['admin connection close failed']
  );
  assert.ok(failure);
  assert.match(failure.message, /worker process group 4321 is still running/);
  assert.match(failure.message, /port 9291 is still listening/);
  assert.match(failure.message, /persist directory \/tmp\/uts-persist still exists/);
  assert.match(failure.message, /admin connection close failed/);
  assert.equal(cleanupFailure([], []), undefined);
});

it('non-cancelled cleanup failure exits the script non-zero and names the leftovers', () => {
  const script = `
import { applyCleanupResult } from ${JSON.stringify(cleanupUrl)};
applyCleanupResult({
  cancelled: false,
  cleanupError: new Error(${JSON.stringify(cleanupMessage)}),
});
`;
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', script],
    {
      cwd: fileURLToPath(new URL('../..', import.meta.url).href),
      encoding: 'utf8',
      timeout: 10_000,
    }
  );
  assert.notEqual(result.status, 0, `stderr=${result.stderr}`);
  assert.match(result.stderr, /fixture cleanup failed/);
  assert.match(result.stderr, /worker process group 4321 is still running/);
  assert.match(result.stderr, /port 9291 is still listening/);
  assert.match(result.stderr, /persist directory \/tmp\/uts-persist still exists/);
});

it('a cancelled run keeps its signal exit status when cleanup fails', async () => {
  assert.doesNotThrow(() =>
    applyCleanupResult({
      cancelled: true,
      cleanupError: new Error(cleanupMessage),
    })
  );
  const script = `
import { applyCleanupResult } from ${JSON.stringify(cleanupUrl)};
import { registerStopSignals } from ${JSON.stringify(signalsUrl)};
const cleanupError = new Error(${JSON.stringify(cleanupMessage)});
registerStopSignals(() => Promise.reject(cleanupError));
applyCleanupResult({ cancelled: true, cleanupError });
process.stdout.write('ready\\n');
setInterval(() => {}, 1000);
await new Promise(() => {});
`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: fileURLToPath(new URL('../..', import.meta.url).href),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    await waitForReady(child);
    const closed = waitForClose(child);
    child.kill('SIGTERM');
    const { code, signal, stderr } = await closed;
    assert.equal(signal, null, `stderr=${stderr}`);
    assert.equal(code, 143, `stderr=${stderr}`);
    assert.match(stderr, /fixture cleanup failed/);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    child.stdout?.destroy();
    child.stderr?.destroy();
  }
});

it('portLeftListening reports a real listener and a closed port', async () => {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  try {
    assert.equal(await portLeftListening(address.port), true);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  assert.equal(await portLeftListening(address.port), false);
});

it('finalizeIssuanceRun reports leftover group, port and directory for a non-cancelled run and returns for a cancelled one', async () => {
  const resources = {
    workerPid: 4321,
    ports: [9291, 9292],
    persistDir: '/tmp/uts-persist',
    errors: [],
    workerGroupAlive: (pid: number) => pid === 4321,
    portListening: async (port: number) => port === 9291,
    directoryExists: (dir: string) => dir === '/tmp/uts-persist',
  };
  await assert.rejects(
    finalizeIssuanceRun({
      cancelled: false,
      cleanup: buildCleanupFailure(resources).then(failure => {
        if (failure !== undefined) throw failure;
      }),
    }),
    error => {
      assert.match((error as Error).message, /worker process group 4321 is still running/);
      assert.match((error as Error).message, /port 9291 is still listening/);
      assert.doesNotMatch((error as Error).message, /port 9292/);
      assert.match((error as Error).message, /persist directory \/tmp\/uts-persist still exists/);
      return true;
    }
  );
  await assert.doesNotReject(
    finalizeIssuanceRun({
      cancelled: true,
      cleanup: buildCleanupFailure(resources).then(failure => {
        if (failure !== undefined) throw failure;
      }),
    })
  );
  await assert.doesNotReject(
    finalizeIssuanceRun({
      cancelled: false,
      cleanup: buildCleanupFailure({
        ...resources,
        workerPid: undefined,
        portListening: async () => false,
        directoryExists: () => false,
      }).then(failure => {
        if (failure !== undefined) throw failure;
      }),
    })
  );
});

it('applyCleanupResult aggregates run and cleanup errors in order with joined messages', () => {
  const runError = new Error('run failed');
  const cleanupError = new Error('cleanup failed');
  assert.throws(
    () => applyCleanupResult({ cancelled: false, runError, cleanupError }),
    error => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors.length, 2);
      assert.equal(error.errors[0], runError);
      assert.equal(error.errors[1], cleanupError);
      assert.equal(error.message, 'run failed; cleanup failed');
      return true;
    }
  );
});

it('finalizeIssuanceRun aggregates a rejecting cleanup with the run error', async () => {
  const runError = new Error('run failed');
  const cleanupError = new Error('cleanup failed');
  await assert.rejects(
    finalizeIssuanceRun({ cancelled: false, runError, cleanup: Promise.reject(cleanupError) }),
    error => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors.length, 2);
      assert.equal(error.errors[0], runError);
      assert.equal(error.errors[1], cleanupError);
      assert.equal(error.message, 'run failed; cleanup failed');
      return true;
    }
  );
});

it('applyCleanupResult aggregates non-Error and falsy-defined failures', () => {
  assert.throws(
    () => applyCleanupResult({ cancelled: false, runError: 'run failed', cleanupError: 0 }),
    error => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, ['run failed', 0]);
      assert.equal(error.message, 'run failed; 0');
      return true;
    }
  );
  assert.throws(
    () => applyCleanupResult({ cancelled: false, runError: undefined, cleanupError: 0 }),
    error => {
      assert.equal(error, 0);
      return true;
    }
  );
});

it('cancelled runs suppress combined run and cleanup failures', async () => {
  assert.doesNotThrow(() =>
    applyCleanupResult({
      cancelled: true,
      runError: new Error('run failed'),
      cleanupError: new Error('cleanup failed'),
    })
  );
  await assert.doesNotReject(
    finalizeIssuanceRun({
      cancelled: true,
      runError: new Error('run failed'),
      cleanup: Promise.reject(new Error('cleanup failed')),
    })
  );
});

it('a run error without a cleanup error is rethrown directly', () => {
  const runError = new Error('run failed');
  assert.throws(
    () => applyCleanupResult({ cancelled: false, runError }),
    error => {
      assert.equal(error, runError);
      assert.ok(!(error instanceof AggregateError));
      return true;
    }
  );
});
