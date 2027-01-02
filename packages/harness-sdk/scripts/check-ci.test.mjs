import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import {
  CHECK_CI_TASKS,
  createRunState,
  defaultParallelism,
  exitCodeForSignal,
  runCheckCi,
} from './check-ci.mjs';

const fakeSpawn = behavior => {
  const spawned = [];
  const spawnProcess = (command, args, options) => {
    const script = args[0];
    const child = new EventEmitter();
    child.pid = undefined;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = signal => {
      child.killed = true;
      setImmediate(() => child.emit('close', null, signal ?? 'SIGTERM'));
      return true;
    };
    child.on('close', () => {
      child.stdout.end();
      child.stderr.end();
    });
    spawned.push({ script, command, options, child });
    behavior(script, child);
    return child;
  };
  return { spawnProcess, spawned };
};

const signalSourceWith = () => {
  const source = new EventEmitter();
  source.setMaxListeners(20);
  return source;
};

const writeCapture = () => {
  let text = '';
  return { write: chunk => (text += chunk), read: () => text };
};

const processIsAlive = pid => {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== 'linux') {
    return true;
  }
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
    const state = stat.charAt(stat.lastIndexOf(')') + 2);
    return state !== 'Z';
  } catch {
    return false;
  }
};

const tick = () => new Promise(resolve => setImmediate(resolve));

const drain = async manual => {
  for (let guard = 0; guard < 100; guard += 1) {
    if (manual.children.size === 0) {
      await tick();
      if (manual.children.size === 0) return;
    }
    for (const name of [...manual.children.keys()]) manual.finish(name);
    await tick();
  }
  throw new Error('spawned tasks did not drain');
};

const manualSpawn = () => {
  const children = new Map();
  const started = [];
  const spawnProcess = (command, args) => {
    const script = args[0];
    const child = new EventEmitter();
    child.pid = undefined;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = signal => {
      child.closed = true;
      setImmediate(() => child.emit('close', null, signal ?? 'SIGTERM'));
      return true;
    };
    child.on('close', () => {
      child.stdout.end();
      child.stderr.end();
    });
    children.set(script, child);
    started.push(script);
    return child;
  };
  const finish = (script, code = 0) => {
    const child = children.get(script);
    assert.ok(child, `${script} is running`);
    children.delete(script);
    child.emit('close', code, null);
  };
  return { children, finish, spawnProcess, started };
};

test('defaultParallelism is bounded to 2..6', () => {
  const previous = process.env.CHECK_CI_CONCURRENCY;
  delete process.env.CHECK_CI_CONCURRENCY;
  try {
    assert.equal(defaultParallelism(), Math.min(6, Math.max(2, availableParallelism())));
    assert.ok(defaultParallelism() >= 2 && defaultParallelism() <= 6);
  } finally {
    if (previous !== undefined) {
      process.env.CHECK_CI_CONCURRENCY = previous;
    }
  }
});

test('CHECK_CI_CONCURRENCY overrides defaultParallelism', () => {
  const previous = process.env.CHECK_CI_CONCURRENCY;
  process.env.CHECK_CI_CONCURRENCY = '3';
  try {
    assert.equal(defaultParallelism(), 3);
    process.env.CHECK_CI_CONCURRENCY = 'not-a-number';
    assert.equal(defaultParallelism(), Math.min(6, Math.max(2, availableParallelism())));
  } finally {
    if (previous === undefined) {
      delete process.env.CHECK_CI_CONCURRENCY;
    } else {
      process.env.CHECK_CI_CONCURRENCY = previous;
    }
  }
});

test('check:migrations depends on every other task', () => {
  const byName = new Map(CHECK_CI_TASKS.map(task => [task.name, task]));
  assert.deepEqual(byName.get('check:platform').dependsOn, ['build']);
  assert.deepEqual(byName.get('check:package').dependsOn, ['build']);
  assert.deepEqual(byName.get('check:migrations').dependsOn, [
    'build',
    'test',
    'typecheck',
    'typecheck:e2e',
    'lint',
    'check:boundaries',
    'test:ci-runner',
    'check:platform',
    'check:package',
  ]);
});

test('DAG runs tasks concurrently and starts work only after its dependencies', async () => {
  const events = [];
  const activeScripts = new Set();
  let active = 0;
  let maxActive = 0;
  const { spawnProcess } = fakeSpawn((script, child) => {
    active += 1;
    activeScripts.add(script);
    maxActive = Math.max(maxActive, active);
    events.push(`start:${script}`);
    const delay = script === 'build' ? 20 : script === 'test' ? 40 : 5;
    setTimeout(() => {
      active -= 1;
      activeScripts.delete(script);
      events.push(`end:${script}`);
      child.emit('close', 0, null);
    }, delay);
  });
  const out = writeCapture();
  const result = await runCheckCi({
    tasks: CHECK_CI_TASKS,
    parallelism: 3,
    spawnProcess,
    signalSource: signalSourceWith(),
    write: out.write,
  });
  assert.equal(result.ok, true);
  assert.ok(maxActive <= 3, `expected <= 3 concurrent, saw ${String(maxActive)}`);
  assert.equal(maxActive, 3, 'expected the pool to reach its bound');
  for (const task of CHECK_CI_TASKS) {
    assert.equal(events.filter(event => event === `start:${task.name}`).length, 1);
    for (const dependency of task.dependsOn) {
      assert.ok(
        events.indexOf(`end:${dependency}`) < events.indexOf(`start:${task.name}`),
        `${task.name} starts after ${dependency} ends`
      );
    }
  }
});

test('buffered output prints each task contiguously under its label', async () => {
  const { spawnProcess } = fakeSpawn((script, child) => {
    if (script === 'typecheck') {
      setTimeout(() => child.stdout.write('A1\n'), 1);
      setTimeout(() => child.stdout.write('A2\n'), 15);
      setTimeout(() => child.emit('close', 0, null), 20);
    } else {
      setTimeout(() => child.stderr.write('B1\n'), 2);
      setTimeout(() => child.stdout.write('B2\n'), 5);
      setTimeout(() => child.emit('close', 0, null), 10);
    }
  });
  const out = writeCapture();
  const result = await runCheckCi({
    tasks: [
      { name: 'typecheck', dependsOn: [] },
      { name: 'typecheck:e2e', dependsOn: [] },
    ],
    parallelism: 2,
    spawnProcess,
    signalSource: signalSourceWith(),
    write: out.write,
  });
  assert.equal(result.ok, true);
  const text = out.read();
  assert.match(text, /--- typecheck: passed ---\nA1\nA2\n/);
  assert.match(text, /--- typecheck:e2e: passed ---\nB1\nB2\n/);
  assert.ok(!/A1\n[^\n]*B1/.test(text));
});

test('multi-byte UTF-8 split across pipe reads is decoded intact', async () => {
  const bytes = Buffer.from('café 🚀 日本語\n', 'utf8');
  const { spawnProcess } = fakeSpawn((script, child) => {
    setTimeout(() => child.stdout.write(bytes.subarray(0, 3)), 1);
    setTimeout(() => child.stdout.write(bytes.subarray(3, 8)), 2);
    setTimeout(() => child.stderr.write(bytes.subarray(8)), 3);
    setTimeout(() => child.emit('close', 0, null), 10);
  });
  const out = writeCapture();
  const result = await runCheckCi({
    tasks: [{ name: 'utf8', dependsOn: [] }],
    parallelism: 1,
    spawnProcess,
    signalSource: signalSourceWith(),
    write: out.write,
  });
  assert.equal(result.ok, true);
  assert.match(out.read(), /--- utf8: passed ---\ncafé 🚀 日本語\n/);
});

test('spawn errors report the error message instead of a null signal', async () => {
  const spawnProcess = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    setImmediate(() => child.emit('error', new Error('spawn pnpm ENOENT')));
    return child;
  };
  const out = writeCapture();
  const result = await runCheckCi({
    tasks: [{ name: 'broken', dependsOn: [] }],
    parallelism: 1,
    spawnProcess,
    signalSource: signalSourceWith(),
    write: out.write,
  });
  assert.equal(result.ok, false);
  assert.equal(result.failed.script, 'broken');
  assert.equal(result.failed.error, 'spawn pnpm ENOENT');
  assert.match(out.read(), /--- broken: failed \(spawn pnpm ENOENT\) ---\nspawn pnpm ENOENT\n/);
});

test('synchronous spawn throws settle as a failed task', async () => {
  const spawnProcess = () => {
    throw new Error('spawn failed synchronously');
  };
  const out = writeCapture();
  const result = await runCheckCi({
    tasks: [{ name: 'broken', dependsOn: [] }],
    parallelism: 1,
    spawnProcess,
    signalSource: signalSourceWith(),
    write: out.write,
  });
  assert.equal(result.ok, false);
  assert.equal(result.failed.script, 'broken');
  assert.equal(result.failed.error, 'spawn failed synchronously');
  assert.match(
    out.read(),
    /--- broken: failed \(spawn failed synchronously\) ---\nspawn failed synchronously\n/
  );
});

test('non-positive and non-finite parallelism is rejected before any task starts', async () => {
  for (const parallelism of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    let spawned = 0;
    const spawnProcess = () => {
      spawned += 1;
      throw new Error('must not spawn');
    };
    await assert.rejects(
      runCheckCi({
        tasks: [{ name: 'task', dependsOn: [] }],
        parallelism,
        spawnProcess,
        signalSource: signalSourceWith(),
        write: () => {},
      }),
      RangeError
    );
    assert.equal(spawned, 0);
  }
});

test('check plan rejects duplicate dependencies, self-dependencies, and cycles', async () => {
  const cases = [
    {
      tasks: [
        { name: 'a', dependsOn: ['b', 'b'] },
        { name: 'b', dependsOn: [] },
      ],
      message: /duplicate dependency b for check task a/,
    },
    {
      tasks: [{ name: 'a', dependsOn: ['a'] }],
      message: /check task a cannot depend on itself/,
    },
    {
      tasks: [
        { name: 'a', dependsOn: ['b'] },
        { name: 'b', dependsOn: ['a'] },
      ],
      message: /dependency cycle: a, b/,
    },
  ];
  for (const { tasks, message } of cases) {
    await assert.rejects(
      runCheckCi({
        tasks,
        parallelism: 1,
        spawnProcess: () => {
          throw new Error('must not spawn');
        },
        signalSource: signalSourceWith(),
        write: () => {},
      }),
      message
    );
  }
});

test(
  'real detached child process group is killed on POSIX',
  { skip: process.platform === 'win32' },
  async () => {
    const parent = spawn(
      process.execPath,
      [
        '-e',
        `const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
process.stdout.write(String(child.pid) + '\\n');
setInterval(() => {}, 1000);`,
      ],
      { detached: true, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const closed = new Promise(resolve =>
      parent.on('close', (code, signal) => resolve({ code, signal }))
    );
    const grandchild = await new Promise((resolve, reject) => {
      let text = '';
      parent.stdout.on('data', chunk => {
        text += chunk.toString('utf8');
        const newline = text.indexOf('\n');
        if (newline !== -1) {
          resolve(Number(text.slice(0, newline)));
        }
      });
      parent.on('error', reject);
    });
    const state = createRunState();
    try {
      state.register(parent);
      state.abort({ kind: 'signal', signal: 'SIGTERM' });
      const exit = await closed;
      assert.equal(exit.signal, 'SIGTERM');
      for (let attempt = 0; attempt < 100 && processIsAlive(grandchild); attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(
        processIsAlive(grandchild),
        false,
        'grandchild in the process group should be dead'
      );
    } finally {
      state.unregister(parent);
      try {
        process.kill(grandchild, 'SIGKILL');
      } catch {
        /* already dead */
      }
      try {
        process.kill(-parent.pid, 'SIGKILL');
      } catch {
        /* already dead */
      }
    }
  }
);

test('win32 kills the full process tree with taskkill', () => {
  const kills = [];
  const groupKills = [];
  const taskkillCalls = [];
  let taskkill;
  const state = createRunState({
    platform: 'win32',
    kill: (pid, signal) => groupKills.push([pid, signal]),
    spawnTaskkill: (command, args, options) => {
      taskkillCalls.push([command, args, options]);
      taskkill = new EventEmitter();
      return taskkill;
    },
  });
  const child = {
    pid: 6000,
    kill: signal => {
      kills.push(signal);
      return true;
    },
  };
  state.register(child);
  state.abort({ kind: 'signal', signal: 'SIGTERM' });
  assert.deepEqual(taskkillCalls, [
    ['taskkill', ['/pid', '6000', '/T', '/F'], { stdio: 'ignore' }],
  ]);
  taskkill.emit('exit', 0, null);
  taskkill.emit('close', 0, null);
  assert.deepEqual(kills, []);
  assert.deepEqual(groupKills, []);
  state.unregister(child);
});

test('win32 falls back to child.kill when taskkill cannot spawn', () => {
  const kills = [];
  let taskkill;
  const state = createRunState({
    platform: 'win32',
    spawnTaskkill: () => {
      taskkill = new EventEmitter();
      return taskkill;
    },
  });
  const child = {
    pid: 6001,
    kill: signal => {
      kills.push(signal);
      return true;
    },
  };
  state.register(child);
  state.abort({ kind: 'signal', signal: 'SIGTERM' });
  taskkill.emit('error', new Error('taskkill failed to spawn'));
  assert.deepEqual(kills, ['SIGTERM']);
  state.unregister(child);
});

test('win32 falls back to child.kill when taskkill throws synchronously', () => {
  const kills = [];
  const state = createRunState({
    platform: 'win32',
    spawnTaskkill: () => {
      throw new Error('EINVAL');
    },
  });
  const child = {
    pid: 6003,
    kill: signal => {
      kills.push(signal);
      return true;
    },
  };
  state.register(child);
  state.abort({ kind: 'signal', signal: 'SIGTERM' });
  assert.deepEqual(kills, ['SIGTERM']);
  state.unregister(child);
});

test('win32 falls back to child.kill when taskkill exits non-zero without double killing', () => {
  for (const [event, code] of [
    ['exit', 1],
    ['close', 128],
  ]) {
    const kills = [];
    let taskkill;
    const state = createRunState({
      platform: 'win32',
      spawnTaskkill: () => {
        taskkill = new EventEmitter();
        return taskkill;
      },
    });
    const child = {
      pid: 6002,
      kill: signal => {
        kills.push(signal);
        return true;
      },
    };
    state.register(child);
    state.abort({ kind: 'signal', signal: 'SIGTERM' });
    taskkill.emit(event, code, null);
    assert.deepEqual(kills, ['SIGTERM']);
    taskkill.emit('error', new Error('late failure'));
    taskkill.emit('exit', 3, null);
    taskkill.emit('close', 3, null);
    assert.deepEqual(kills, ['SIGTERM']);
    state.unregister(child);
  }
});

test('win32 runs pnpm through cmd.exe and linux spawns pnpm', async () => {
  for (const [platform, expected] of [
    ['linux', ['pnpm', ['typecheck']]],
    ['win32', ['cmd.exe', ['/d', '/s', '/c', 'pnpm typecheck']]],
  ]) {
    const commands = [];
    const spawnProcess = (command, args) => {
      commands.push([command, args]);
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      setImmediate(() => child.emit('close', 0, null));
      return child;
    };
    const result = await runCheckCi({
      tasks: [{ name: 'typecheck', dependsOn: [] }],
      parallelism: 1,
      spawnProcess,
      platform,
      signalSource: signalSourceWith(),
      write: () => {},
    });
    assert.equal(result.ok, true);
    assert.deepEqual(commands, [expected]);
  }
});

test('fail-fast stops queued work and skips dependents', async () => {
  const spawned = [];
  const { spawnProcess } = fakeSpawn((script, child) => {
    spawned.push(script);
    setTimeout(() => child.emit('close', 1, null), 5);
  });
  const out = writeCapture();
  const result = await runCheckCi({
    tasks: [
      { name: 'first', dependsOn: [] },
      { name: 'second', dependsOn: [] },
      { name: 'third', dependsOn: [] },
      { name: 'after', dependsOn: ['second'] },
    ],
    parallelism: 1,
    spawnProcess,
    signalSource: signalSourceWith(),
    write: out.write,
  });
  assert.equal(result.ok, false);
  assert.equal(result.failed.script, 'first');
  assert.deepEqual(spawned, ['first']);
  assert.match(out.read(), /--- first: failed \(exit 1\) ---/);
});

test('fail-fast kills running siblings and never starts dependents', async () => {
  const spawned = [];
  const killed = [];
  const { spawnProcess } = fakeSpawn((script, child) => {
    spawned.push(script);
    if (script === 'bad') {
      setTimeout(() => child.emit('close', 2, null), 5);
    } else {
      child.on('close', (code, signal) => {
        if (signal !== null) {
          killed.push(script);
        }
      });
      /* Long-running siblings settle only when terminated. */
    }
  });
  const out = writeCapture();
  const result = await runCheckCi({
    tasks: [
      { name: 'good-1', dependsOn: [] },
      { name: 'bad', dependsOn: [] },
      { name: 'good-2', dependsOn: [] },
      { name: 'after', dependsOn: ['bad'] },
    ],
    parallelism: 3,
    spawnProcess,
    signalSource: signalSourceWith(),
    write: out.write,
  });
  assert.equal(result.ok, false);
  assert.equal(result.failed.script, 'bad');
  assert.deepEqual(spawned.sort(), ['bad', 'good-1', 'good-2']);
  assert.deepEqual(killed.sort(), ['good-1', 'good-2']);
  assert.match(out.read(), /--- bad: failed \(exit 2\) ---/);
});

test('SIGTERM terminates detached child groups, stops queued work, and removes listeners', async () => {
  const spawned = [];
  const children = [];
  const killCalls = [];
  let onFirstSpawn;
  const firstSpawned = new Promise(resolve => {
    onFirstSpawn = resolve;
  });
  const spawnProcess = (command, args) => {
    const script = args[0];
    const child = new EventEmitter();
    child.pid = 4000 + spawned.length;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      throw new Error('the detached group should be signalled, not the child');
    };
    child.on('close', () => {
      child.stdout.end();
      child.stderr.end();
    });
    spawned.push(script);
    children.push(child);
    onFirstSpawn();
    return child;
  };
  const source = signalSourceWith();
  const running = runCheckCi({
    tasks: [
      { name: 'first', dependsOn: [] },
      { name: 'second', dependsOn: [] },
      { name: 'after', dependsOn: ['first'] },
    ],
    parallelism: 1,
    spawnProcess,
    signalSource: source,
    write: () => {},
    platform: 'linux',
    kill: (pid, signal) => {
      killCalls.push([pid, signal]);
      if (signal === 'SIGTERM') {
        setImmediate(() => children[0].emit('close', null, 'SIGTERM'));
      }
    },
  });
  await firstSpawned;
  assert.equal(source.listenerCount('SIGTERM'), 1);
  source.emit('SIGTERM');
  const result = await running;
  assert.deepEqual(result, { ok: false, signal: 'SIGTERM' });
  assert.deepEqual(spawned, ['first']);
  assert.deepEqual(killCalls, [[-4000, 'SIGTERM']]);
  assert.equal(exitCodeForSignal('SIGTERM'), 143);
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    assert.equal(source.listenerCount(signal), 0);
  }
});

test('build unblocks check:platform and check:package while test is still running', async () => {
  const manual = manualSpawn();
  const running = runCheckCi({
    tasks: CHECK_CI_TASKS,
    parallelism: 6,
    spawnProcess: manual.spawnProcess,
    signalSource: signalSourceWith(),
    write: () => {},
  });
  await tick();
  assert.deepEqual(manual.started, [
    'build',
    'test',
    'typecheck',
    'typecheck:e2e',
    'lint',
    'check:boundaries',
  ]);
  manual.finish('build');
  await tick();
  assert.deepEqual(manual.started.slice(6), ['check:platform']);
  assert.ok(!manual.started.includes('check:package'));
  assert.ok(!manual.started.includes('check:migrations'));

  manual.finish('lint');
  await tick();
  assert.ok(manual.started.includes('check:package'));
  assert.ok(!manual.started.includes('check:migrations'));

  manual.finish('check:platform');
  await tick();
  assert.ok(manual.started.includes('test:ci-runner'), 'a free slot launches the other root tasks');
  assert.ok(!manual.started.includes('check:migrations'), 'migrations waits for check:package');

  manual.finish('check:package');
  await tick();
  assert.ok(!manual.started.includes('check:migrations'), 'migrations waits for every sibling');
  assert.ok(manual.children.has('test'), 'test is still running');

  for (const name of ['typecheck', 'typecheck:e2e', 'check:boundaries', 'test:ci-runner']) {
    manual.finish(name);
    await tick();
    assert.ok(
      !manual.started.includes('check:migrations'),
      `migrations waits for ${name} and test`
    );
    assert.ok(manual.children.has('test'), 'test is still running');
  }
  assert.ok(!manual.started.includes('check:migrations'), 'migrations waits for test');

  manual.finish('test');
  await tick();
  assert.ok(
    manual.started.includes('check:migrations'),
    'migrations starts only after all nine siblings finish'
  );

  await drain(manual);
  assert.deepEqual(await running, { ok: true });
});

test('unlocked dependents jump ahead of queued root tasks', async () => {
  const manual = manualSpawn();
  const running = runCheckCi({
    tasks: CHECK_CI_TASKS,
    parallelism: 4,
    spawnProcess: manual.spawnProcess,
    signalSource: signalSourceWith(),
    write: () => {},
  });
  await tick();
  assert.deepEqual(manual.started, ['build', 'test', 'typecheck', 'typecheck:e2e']);
  manual.finish('build');
  await tick();
  assert.deepEqual(manual.started.slice(4), ['check:platform']);
  assert.ok(!manual.started.includes('lint'));
  await drain(manual);
  assert.deepEqual(await running, { ok: true });
});

test('build failure cancels running siblings and skips every dependent', async () => {
  const spawned = [];
  const killed = [];
  const { spawnProcess } = fakeSpawn((script, child) => {
    spawned.push(script);
    if (script === 'build') {
      setTimeout(() => child.emit('close', 1, null), 5);
    } else {
      child.on('close', (code, signal) => {
        if (signal !== null) {
          killed.push(script);
        }
      });
    }
  });
  const result = await runCheckCi({
    tasks: CHECK_CI_TASKS,
    parallelism: 6,
    spawnProcess,
    signalSource: signalSourceWith(),
    write: () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.failed.script, 'build');
  assert.deepEqual(spawned.sort(), [
    'build',
    'check:boundaries',
    'lint',
    'test',
    'typecheck',
    'typecheck:e2e',
  ]);
  assert.deepEqual(killed.sort(), [
    'check:boundaries',
    'lint',
    'test',
    'typecheck',
    'typecheck:e2e',
  ]);
  assert.ok(!spawned.includes('check:platform'));
  assert.ok(!spawned.includes('check:package'));
  assert.ok(!spawned.includes('check:migrations'));
  assert.ok(!spawned.includes('test:ci-runner'));
});

test('check:package failure skips check:migrations', async () => {
  const manual = manualSpawn();
  const running = runCheckCi({
    tasks: CHECK_CI_TASKS,
    parallelism: 6,
    spawnProcess: manual.spawnProcess,
    signalSource: signalSourceWith(),
    write: () => {},
  });
  await tick();
  manual.finish('build');
  await tick();
  manual.finish('lint');
  await tick();
  assert.ok(manual.started.includes('check:platform'));
  assert.ok(manual.started.includes('check:package'));
  manual.finish('check:platform');
  await tick();
  manual.finish('check:package', 1);
  await tick();
  assert.ok(!manual.started.includes('check:migrations'));
  const result = await running;
  assert.equal(result.ok, false);
  assert.equal(result.failed.script, 'check:package');
});

test('signal escalation sends SIGKILL after the grace period and awaits exit', async () => {
  const killCalls = [];
  let active;
  let onSpawn;
  const spawned = new Promise(resolve => {
    onSpawn = resolve;
  });
  const spawnProcess = () => {
    const child = new EventEmitter();
    child.pid = 5000;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      throw new Error('the detached group should be signalled, not the child');
    };
    child.on('close', () => {
      child.stdout.end();
      child.stderr.end();
    });
    active = child;
    onSpawn();
    return child;
  };
  const source = signalSourceWith();
  const running = runCheckCi({
    tasks: [{ name: 'slow', dependsOn: [] }],
    parallelism: 1,
    spawnProcess,
    signalSource: source,
    write: () => {},
    platform: 'linux',
    graceMs: 20,
    kill: (pid, signal) => {
      killCalls.push([pid, signal]);
      if (signal === 'SIGKILL') {
        setImmediate(() => active.emit('close', null, 'SIGKILL'));
      }
    },
  });
  await spawned;
  source.emit('SIGTERM');
  const result = await running;
  assert.deepEqual(result, { ok: false, signal: 'SIGTERM' });
  assert.deepEqual(killCalls, [
    [-5000, 'SIGTERM'],
    [-5000, 'SIGKILL'],
  ]);
});
