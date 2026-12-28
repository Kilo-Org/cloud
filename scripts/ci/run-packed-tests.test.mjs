import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Writable } from 'node:stream';
import { decodeExecutionRecordLines } from './execution-record.mjs';
import {
  CONFIG_WORKER_LIMITS,
  PACKED_WORKER_CAP,
  computeKeys,
  installFiltersFor,
  memberEnv,
  packedWorkerCap,
  prepareMisses,
  runPacked,
} from './run-packed-tests.mjs';

const sink = () => {
  const chunks = [];
  const s = new Writable({
    write(c, _e, cb) {
      chunks.push(Buffer.from(c));
      cb();
    },
  });
  s.text = () => Buffer.concat(chunks).toString();
  return s;
};
const member = (name, lane, suite) => ({
  name,
  dir: `services/${name}`,
  ...(suite ? { suite } : {}),
  runner: 'r',
  lane,
});
// Real subprocess commands keyed by member name; each appends its name to $ORDER_FILE.
function resolver(behaviour) {
  return m => {
    const b = behaviour[m.name] ?? behaviour['*'] ?? { code: 0 };
    if (b.sleepChild)
      return [
        'node',
        '-e',
        `const{spawn}=require('child_process');const fs=require('fs');fs.appendFileSync(process.env.ORDER_FILE,'${m.name}\\n');const c=spawn('node',['-e','setTimeout(()=>{},30000)'],{stdio:'ignore'});fs.writeFileSync(process.env.ORDER_FILE+'.childpid',String(c.pid));setTimeout(()=>{},30000)`,
      ];
    if (b.graceful)
      return ['node', '-e', `process.on('SIGTERM',()=>process.exit(0));setTimeout(()=>{},30000)`];
    if (b.holdsStdout)
      return [
        'node',
        '-e',
        `const{spawn}=require('child_process');const fs=require('fs');fs.appendFileSync(process.env.ORDER_FILE,'${m.name}\\n');const c=spawn('node',['-e','setTimeout(()=>{},30000)'],{stdio:'inherit'});fs.writeFileSync(process.env.ORDER_FILE+'.childpid',String(c.pid));process.exit(0)`,
      ];
    if (b.loud)
      return ['node', '-e', `require('fs').writeSync(1,'x'.repeat(1 << 20));process.exit(3)`];
    if (b.envProbe)
      return [
        'node',
        '-e',
        `require('fs').appendFileSync(process.env.ORDER_FILE,(process.env.GITHUB_OUTPUT??'absent')+'|'+(process.env.GITHUB_ENV??'absent')+'|'+(process.env.GITHUB_STEP_SUMMARY??'absent')+'\\n');process.exit(0)`,
      ];
    if (b.sleep)
      return [
        'node',
        '-e',
        `require('fs').appendFileSync(process.env.ORDER_FILE,'${m.name}\\n');setTimeout(()=>process.exit(${b.code ?? 0}),${b.sleep})`,
      ];
    return [
      'node',
      '-e',
      `require('fs').appendFileSync(process.env.ORDER_FILE,'${m.name}\\n');process.exit(${b.code ?? 0})`,
    ];
  };
}
const fixtureDirs = [];
after(() => {
  for (const dir of fixtureDirs) rmSync(dir, { recursive: true, force: true });
});
function setup(members, behaviour, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'packed-run-'));
  fixtureDirs.push(dir);
  const order = join(dir, 'order.txt');
  writeFileSync(order, '');
  const out = sink(),
    err = sink();
  const summary = join(dir, 'summary.md'),
    output = join(dir, 'out.txt');
  return {
    dir,
    order,
    out,
    err,
    summary,
    output,
    args: {
      row: { name: 'packed-01', bin: 1, runner: 'r', members },
      cwd: dir,
      env: {
        ...process.env,
        ORDER_FILE: order,
        CI_EXECUTION_RECORDS: extra.records ? '1' : '0',
        GITHUB_WORKSPACE: dir,
      },
      stdout: out,
      stderr: err,
      summaryPath: summary,
      outputPath: output,
      commandResolver: resolver(behaviour),
      timeoutMs: extra.timeoutMs ?? 10000,
      graceMs: 200,
      closeGraceMs: 300,
      keys: extra.keys ?? [],
      hits: extra.hits ?? [],
    },
  };
}

test('a failed first command cannot hide behind a passing final command', async () => {
  const s = setup([member('a-ws', 0), member('b-ws', 0)], {
    'a-ws': { code: 3 },
    'b-ws': { code: 0 },
  });
  const { exitCode, results } = await runPacked(s.args);
  assert.equal(exitCode, 1);
  assert.deepEqual(
    results.map(r => r.status),
    ['failed', 'passed']
  );
  assert.ok(!readFileSync(s.output, 'utf8').includes('bin_01='));
});

test('a failed command does not prevent later commands from running', async () => {
  const s = setup([member('a-ws', 0), member('b-ws', 1), member('c-ws', 0)], {
    'a-ws': { code: 1 },
  });
  const { exitCode } = await runPacked(s.args);
  assert.equal(exitCode, 1);
  assert.deepEqual(readFileSync(s.order, 'utf8').trim().split('\n').sort(), [
    'a-ws',
    'b-ws',
    'c-ws',
  ]);
  const summary = readFileSync(s.summary, 'utf8');
  for (const n of ['a-ws', 'b-ws', 'c-ws']) assert.ok(summary.includes(n), n);
});

test('mixed hits run only misses and save only successful misses', async () => {
  const keys = [
    { key: 'k-hit', cacheable: true },
    { key: 'k-pass', cacheable: true },
    { key: 'k-fail', cacheable: true },
  ];
  const s = setup(
    [member('hit-ws', 0), member('pass-ws', 0), member('fail-ws', 1)],
    { 'fail-ws': { code: 2 } },
    { keys, hits: [true, false, false] }
  );
  const { exitCode, results } = await runPacked(s.args);
  assert.equal(exitCode, 1);
  assert.deepEqual(
    results.map(r => r.status),
    ['cached', 'passed', 'failed']
  );
  assert.ok(!readFileSync(s.order, 'utf8').includes('hit-ws'));
  const out = readFileSync(s.output, 'utf8');
  assert.ok(
    out.includes('save_1=false') && out.includes('save_2=true') && out.includes('save_3=false'),
    out
  );
  assert.ok(existsSync(join(s.dir, '.ci-check-cache', 'k-pass.pass')));
  assert.ok(!existsSync(join(s.dir, '.ci-check-cache', 'k-fail.pass')));
  const prep = prepareMisses(s.args.row, keys, [true, false, false]);
  assert.deepEqual(prep.installWorkspaces, ['pass-ws', 'fail-ws']);
  assert.equal(prep.installRequired, true);
});

test('all hits need no dependency installation', async () => {
  const keys = [
    { key: 'k1', cacheable: true },
    { key: 'k2', cacheable: true },
  ];
  const s = setup([member('a-ws', 0), member('b-ws', 1)], {}, { keys, hits: [true, true] });
  assert.equal(prepareMisses(s.args.row, keys, [true, true]).installRequired, false);
  const { exitCode } = await runPacked(s.args);
  assert.equal(exitCode, 0);
  assert.equal(readFileSync(s.order, 'utf8'), '');
  assert.ok(readFileSync(s.output, 'utf8').includes('bin_01=a-ws,b-ws'));
});

test('packed keys equal standalone keys including shard and uncacheable policy', () => {
  const calls = [];
  const fakeKey = args => {
    calls.push(args);
    const { target, shard } = args;
    return {
      key: `${target}|${shard}`,
      cacheable: !(target === 'cloudflare-sts' && shard.startsWith('node-')),
    };
  };
  const row = {
    name: 'packed-01',
    bin: 1,
    members: [
      member('cloudflare-sts', 0, 'rest-3'),
      member('@kilocode/db', 1),
      member('cloudflare-sts', 0, 'node-1'),
    ],
  };
  const keys = computeKeys(row, {
    os: 'Linux',
    arch: 'X64',
    cwd: '/repo',
    keyFn: fakeKey,
    scanFn: cwd => ({ fakeScanFor: cwd }),
  });
  // The full argument object is forwarded per member: kind, os, arch, cwd
  // and the shared scan, each with its own target+shard (never the first
  // member's key reused). The uncacheable policy itself is pinned against
  // the real key function in check-cache-key.test.mjs.
  assert.deepEqual(calls, [
    {
      kind: 'test',
      target: 'cloudflare-sts',
      shard: 'rest-3',
      os: 'Linux',
      arch: 'X64',
      cwd: '/repo',
      scan: { fakeScanFor: '/repo' },
    },
    {
      kind: 'test',
      target: '@kilocode/db',
      shard: '',
      os: 'Linux',
      arch: 'X64',
      cwd: '/repo',
      scan: { fakeScanFor: '/repo' },
    },
    {
      kind: 'test',
      target: 'cloudflare-sts',
      shard: 'node-1',
      os: 'Linux',
      arch: 'X64',
      cwd: '/repo',
      scan: { fakeScanFor: '/repo' },
    },
  ]);
  assert.deepEqual(
    keys.map(k => k.key),
    ['cloudflare-sts|rest-3', '@kilocode/db|', 'cloudflare-sts|node-1']
  );
  assert.equal(keys[2].cacheable, false);
});

test('executor inputs invalidate test pass markers', async () => {
  const { ROOT_FILES_BY_KIND } = await import('./check-cache-key.mjs');
  assert.ok(ROOT_FILES_BY_KIND.test.includes('scripts/ci/run-packed-tests.mjs'));
  assert.ok(ROOT_FILES_BY_KIND.test.includes('scripts/ci/pack-selected-tests.mjs'));
});

test('packed installation equals the union of standalone miss closures', () => {
  const filters = installFiltersFor(['cloudflare-uts', 'cloudflare-o11y', 'cloudflare-uts']);
  assert.deepEqual(filters, [
    'cloudflare-uts...',
    'cloudflare-o11y...',
    'kilocode-monorepo',
    'web...',
    'cloudflare-sts...',
    'cloudflare-internal-read-proxy...',
  ]);
});

test('a timeout terminates descendants and continues the lane', async () => {
  const s = setup(
    [member('slow-ws', 0), member('next-ws', 0)],
    { 'slow-ws': { sleepChild: true } },
    { timeoutMs: 600 }
  );
  const { exitCode, results } = await runPacked(s.args);
  assert.equal(exitCode, 1);
  assert.equal(results[0].status, 'timed-out');
  assert.equal(results[1].status, 'passed');
  const childPid = Number(readFileSync(s.order + '.childpid', 'utf8'));
  await new Promise(r => setTimeout(r, 300));
  assert.throws(() => process.kill(childPid, 0), /ESRCH/);
});

test('cancellation terminates both process groups without starting pending work', async () => {
  const s = setup(
    [member('a-ws', 0), member('b-ws', 1), member('c-ws', 0)],
    { '*': { sleep: 30000 } },
    { timeoutMs: 60000 }
  );
  const promise = runPacked(s.args);
  await new Promise(r => setTimeout(r, 500));
  process.emit('SIGTERM');
  const { exitCode, results } = await promise;
  assert.equal(exitCode, 143);
  assert.ok(results.every(r => r.status === 'cancelled'));
  assert.ok(!readFileSync(s.order, 'utf8').includes('c-ws'));
  assert.ok(!readFileSync(s.output, 'utf8').includes('bin_01='));
});

test('decoded records retain logical identities and complete trailers', async () => {
  const keys = [
    { key: 'k1', cacheable: true },
    { key: 'k2', cacheable: true },
  ];
  const s = setup(
    [member('cloudflare-sts', 0, 'rest-3'), member('hit-ws', 1)],
    {},
    { records: true, keys, hits: [false, true] }
  );
  const { exitCode } = await runPacked(s.args);
  assert.equal(exitCode, 0);
  const decoded = decodeExecutionRecordLines(s.out.text());
  assert.equal(decoded.complete, true, JSON.stringify(decoded.batches));
  const byId = new Map(decoded.records.map(r => [r.commandId, r]));
  assert.ok(byId.has('cloudflare-sts#rest-3'), JSON.stringify([...byId.keys()]));
  assert.ok(![...byId.keys()].some(k => k.includes('packed')));
  if (byId.has('hit-ws')) assert.equal(byId.get('hit-ws').status, 'skipped');
});

test('a timed-out member that exits 0 on SIGTERM records failed, no receipt, no save', async () => {
  const keys = [{ key: 'k-grace', cacheable: true }];
  const s = setup(
    [member('grace-ws', 0)],
    { 'grace-ws': { graceful: true } },
    { keys, hits: [false], timeoutMs: 400, records: true }
  );
  const { exitCode, results } = await runPacked(s.args);
  assert.equal(exitCode, 1);
  assert.equal(results[0].status, 'timed-out');
  assert.equal(results[0].exitCode, 0, 'the child really did exit 0 on SIGTERM');
  const decoded = decodeExecutionRecordLines(s.out.text());
  assert.equal(decoded.records.find(r => r.commandId === 'grace-ws')?.status, 'failed');
  const out = readFileSync(s.output, 'utf8');
  assert.ok(out.includes('save_1=false'), out);
  assert.ok(!out.includes('bin_01='), out);
  assert.ok(!existsSync(join(s.dir, '.ci-check-cache', 'k-grace.pass')));
});

test('a helper holding stdout does not stall a passed member', async () => {
  const s = setup(
    [member('hold-ws', 0)],
    { 'hold-ws': { holdsStdout: true } },
    { timeoutMs: 30000 }
  );
  const started = Date.now();
  const { exitCode, results } = await runPacked(s.args);
  const elapsed = Date.now() - started;
  assert.equal(exitCode, 0);
  assert.equal(results[0].status, 'passed');
  assert.ok(elapsed < 5000, `member must finish on exit, took ${elapsed}ms`);
  const childPid = Number(readFileSync(s.order + '.childpid', 'utf8'));
  await new Promise(r => setTimeout(r, 300));
  assert.throws(() => process.kill(childPid, 0), /ESRCH/);
});

test('members do not receive runner command-file variables', async () => {
  const s = setup([member('probe-ws', 0)], { 'probe-ws': { envProbe: true } });
  s.args.env.GITHUB_OUTPUT = '/tmp/should-not-leak';
  s.args.env.GITHUB_ENV = '/tmp/should-not-leak';
  s.args.env.GITHUB_STEP_SUMMARY = '/tmp/should-not-leak';
  const { exitCode } = await runPacked(s.args);
  assert.equal(exitCode, 0);
  assert.equal(readFileSync(s.order, 'utf8').trim(), 'absent|absent|absent');
});

test('member temp directories are removed after the member settles', async () => {
  const before = new Set(readdirSync(tmpdir()).filter(name => name.startsWith('packed-test-')));
  const s = setup([member('a-ws', 0), member('b-ws', 1)], { 'b-ws': { code: 1 } });
  await runPacked(s.args);
  const leaked = readdirSync(tmpdir()).filter(
    name => name.startsWith('packed-test-') && !before.has(name)
  );
  assert.deepEqual(leaked, []);
});

test('a loud member streams through and still records its failure', async () => {
  const s = setup([member('loud-ws', 0)], { 'loud-ws': { loud: true } }, { records: true });
  const { results } = await runPacked(s.args);
  assert.equal(results[0].status, 'failed');
  // Output was cleared after the record was emitted; decode proves the flow.
  const decoded = decodeExecutionRecordLines(s.out.text());
  assert.equal(decoded.records.find(r => r.commandId === 'loud-ws')?.status, 'failed');
  assert.ok(s.out.text().length > 1 << 20, 'the job log still receives the full stream');
});

test('worker caps honor lower workspace config limits', () => {
  const capOf = m => memberEnv(m, {}, '/tmp/x').VITEST_MAX_WORKERS;
  assert.equal(capOf(member('event-service', 0)), '1');
  assert.equal(capOf(member('cloudflare-sts', 0, 'node-1')), '1');
  assert.equal(capOf(member('cloudflare-uts', 0, 'shard-1')), '2');
  assert.equal(capOf(member('cloudflare-uts', 0, 'repo-script')), '2');
  assert.equal(capOf(member('@kilocode/db', 0)), String(PACKED_WORKER_CAP));
  assert.equal(packedWorkerCap(member('kiloclaw', 0)), 4);
});

test('no packable vitest config caps workers below the packed table', () => {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const offenders = [];
  for (const area of ['services', 'packages']) {
    for (const entry of readdirSync(join(root, area), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = join(root, area, entry.name);
      let manifest;
      try {
        manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      } catch {
        continue;
      }
      for (const file of readdirSync(dir)) {
        if (!/^vitest\.config\.(ts|mts|js|mjs)$/.test(file)) continue;
        const text = readFileSync(join(dir, file), 'utf8');
        const cap =
          /Math\.min\(\s*(\d+)/.exec(text)?.[1] ?? /maxWorkers\s*:\s*(\d+)/.exec(text)?.[1];
        if (cap !== undefined && Number(cap) < PACKED_WORKER_CAP) {
          if (!(CONFIG_WORKER_LIMITS[manifest.name] <= Number(cap)))
            offenders.push(`${manifest.name}: config caps at ${cap}`);
        }
        if (
          /fileParallelism\s*:\s*false/.test(text) &&
          packedWorkerCap({ name: manifest.name }) !== 1
        )
          offenders.push(`${manifest.name}: fileParallelism false but packed cap is not 1`);
      }
    }
  }
  assert.deepEqual(offenders, []);
  // The one listed limit still matches its config.
  const utsConfig = readFileSync(join(root, 'services/uts/vitest.config.ts'), 'utf8');
  assert.match(utsConfig, /maxWorkers:\s*Math\.min\(2,/);
});

test('concurrency stays fixed regardless of host CPU count', async () => {
  const src = readFileSync(new URL('./run-packed-tests.mjs', import.meta.url), 'utf8');
  assert.ok(
    !/availableParallelism\s*\(/.test(src),
    'executor must never scale fan-out by CPU count'
  );
  // Behavioural: 4 members across 2 lanes, max simultaneous <= 2 via barrier file counting.
  const members = [member('a-ws', 0), member('b-ws', 1), member('c-ws', 0), member('d-ws', 1)];
  const s = setup(members, { '*': { sleep: 400 } });
  const started = Date.now();
  const { exitCode } = await runPacked(s.args);
  const elapsed = Date.now() - started;
  assert.equal(exitCode, 0);
  assert.ok(
    elapsed >= 700,
    `two serial lane steps expected, got ${elapsed}ms (would be ~400ms if all 4 ran at once)`
  );
});
