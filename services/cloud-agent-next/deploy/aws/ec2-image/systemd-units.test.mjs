import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_STATE_DIR } from '../../../../sandbox-egress/src/proxy-paths.ts';
import { parseSystemdUnits } from './build-bundle.mjs';

const read = name => readFileSync(new URL(name, import.meta.url), 'utf8');
const section = (text, name) => {
  const match = new RegExp(`^\\[${name}\\]\\n([\\s\\S]*?)(?=\\n\\[|(?![\\s\\S]))`, 'm').exec(text);
  return match?.[1] ?? '';
};
const values = (text, key) =>
  text
    .split('\n')
    .filter(line => line.startsWith(`${key}=`))
    .map(line => line.slice(key.length + 1));

// A timer with a failing condition is skipped at boot and never retried. kilo-role writes
// proxy.env after the timers start on a first boot, so the condition belongs to the service.
for (const [timerName, serviceName] of [
  ['kilo-proxy-updater.timer', 'kilo-proxy-updater.service'],
]) {
  test(`${timerName} starts on a clean boot and leaves the proxy.env gate to its service`, () => {
    const timer = read(timerName);
    const service = read(serviceName);

    assert.deepEqual(values(section(timer, 'Unit'), 'ConditionPathExists'), []);
    assert.deepEqual(values(section(timer, 'Timer'), 'Unit'), [serviceName]);
    assert.deepEqual(values(section(timer, 'Install'), 'WantedBy'), ['timers.target']);
    assert.deepEqual(values(section(service, 'Unit'), 'ConditionPathExists'), [
      '/etc/kilo/proxy.env',
    ]);
  });
}

test('proxy reclaim runs as a persistent watch service ordered after role and claim', () => {
  const service = read('kilo-proxy-reclaim.service');
  const unit = section(service, 'Unit');
  const words = key => values(unit, key).flatMap(value => value.split(/\s+/));

  assert.equal(existsSync(new URL('kilo-proxy-reclaim.timer', import.meta.url)), false);
  assert.deepEqual(values(unit, 'ConditionPathExists'), ['/etc/kilo/proxy.env']);
  assert.equal(words('Requires').includes('kilo-role.service'), false);
  assert.ok(words('Wants').includes('kilo-role.service'));
  assert.ok(words('After').includes('kilo-role.service'));
  assert.ok(words('After').includes('kilo-proxy-claim.service'));
  assert.equal(words('Requires').includes('kilo-proxy-claim.service'), false);

  const body = section(service, 'Service');
  assert.deepEqual(values(body, 'Type'), ['simple']);
  assert.deepEqual(values(body, 'Restart'), ['on-failure']);
  assert.deepEqual(values(body, 'RestartSec'), ['15s']);
  assert.deepEqual(values(section(service, 'Install'), 'WantedBy'), ['multi-user.target']);
  const [start, extra] = values(body, 'ExecStart');
  assert.equal(extra, undefined);
  assert.match(start, /proxy-claim\.mjs watch'$/);
  assert.match(start, /\$\$\{KILO_EGRESS_ALLOCATION_ID:-\}/);
});

test('the readiness signal runs once per creation and never again on a completed stack', () => {
  const service = read('kilo-proxy-signal.service');
  assert.deepEqual(values(section(service, 'Unit'), 'ConditionPathExists'), [
    '/etc/kilo/proxy.env',
    '!/var/lib/kilo-proxy/signal-complete',
  ]);
  assert.deepEqual(values(section(service, 'Install'), 'WantedBy'), ['multi-user.target']);
});

test('oneshot shell guards leave the variable default to the shell', () => {
  // systemd expands ${NAME} before the shell and does not understand ${NAME:-}. An unescaped
  // guard can therefore see an empty value and skip the claim, signal, reclaim or update.
  for (const name of [
    'kilo-proxy-claim.service',
    'kilo-proxy-signal.service',
    'kilo-proxy-reclaim.service',
    'kilo-proxy-updater.service',
  ]) {
    const [start, extra] = values(read(name), 'ExecStart');
    assert.equal(extra, undefined, name);
    assert.match(start, /^\/bin\/sh -c '/, name);
    assert.match(start, /\$\$\{[A-Z_]+:-\}/, name);
    assert.doesNotMatch(start, /(?<!\$)\$\{[A-Z_]+:-\}/, name);
  }
});

test('the proxy keeps its claim dependency so the address is owned before it starts', () => {
  const service = read('kilo-proxy.service');
  const words = key => values(section(service, 'Unit'), key).flatMap(value => value.split(/\s+/));
  assert.ok(words('Requires').includes('kilo-proxy-claim.service'));
  assert.ok(words('After').includes('kilo-proxy-claim.service'));
  const stopPost = values(section(service, 'Service'), 'ExecStopPost');
  assert.equal(stopPost.length, 1);
  assert.match(stopPost[0], /rm -f .*KILO_READY_FILE:-.*\/run\/kilo-proxy\/ready/);
});

test('the manifest lists every unit on disk with [Install] matching its enablement mode', () => {
  const manifest = parseSystemdUnits(read('systemd-units.manifest'));
  const onDisk = readdirSync(new URL('./', import.meta.url))
    .filter(name => /\.(service|timer)$/.test(name))
    .sort();
  assert.equal(manifest.length, 10);
  assert.deepEqual(manifest.map(({ unit }) => unit).sort(), onDisk);
  assert.deepEqual(
    manifest.filter(({ mode }) => mode === 'enable').map(({ unit }) => unit),
    [
      'kilo-role.service',
      'kilo-proxy.service',
      'kilo-proxy-dns.service',
      'kilo-proxy-resolver.service',
      'kilo-proxy-claim.service',
      'kilo-proxy-signal.service',
      'kilo-proxy-reclaim.service',
      'kilo-proxy-updater.timer',
      'kilo-sandbox.service',
    ]
  );
  for (const { unit, mode } of manifest) {
    const install = section(read(unit), 'Install').trim();
    if (mode === 'enable') assert.match(install, /^WantedBy=/m, unit);
    else assert.equal(install, '', unit);
  }
});

test('image scripts and bundle builder carry no hardcoded systemd unit filenames', () => {
  const units = parseSystemdUnits(read('systemd-units.manifest')).map(({ unit }) => unit);
  for (const source of ['build-bundle.mjs', 'install', 'bake.sh']) {
    const text = read(source);
    for (const unit of units) assert.equal(text.includes(unit), false, `${source}: ${unit}`);
  }
});

test('parseSystemdUnits rejects malformed, duplicate and incomplete manifests', () => {
  for (const [input, pattern] of [
    ['', /no systemd units listed/],
    ['kilo-proxy.service\n', /expected "<unit> <mode>"/],
    ['kilo-proxy.service enable extra\n', /expected "<unit> <mode>"/],
    ['kilo-proxy.service boot\n', /unknown mode/],
    ['../kilo-proxy.service enable\n', /invalid unit filename/],
    ['notes.txt enable\n', /invalid unit filename/],
    ['kilo-proxy.service enable\nkilo-proxy.service enable\n', /duplicate unit/],
    ['kilo-proxy.service install-only\n', /no enabled systemd units/],
    ['kilo-proxy.service enable\r\n', /CRLF/],
    ['kilo-proxy.service enable', /trailing newline/],
  ]) {
    assert.throws(() => parseSystemdUnits(input), pattern);
  }
});

test('install installs every manifest unit and enables only the enable subset', () => {
  const manifest = read('systemd-units.manifest');
  const units = parseSystemdUnits(manifest);
  const install = read('install');
  const block = install.match(/^all_units=''\n[\s\S]*?^systemctl enable [^\n]*$/m);
  assert.ok(block, 'install parses systemd-units.manifest');

  const root = mkdtempSync(join(tmpdir(), 'systemd-units-test-'));
  try {
    const systemd = join(root, 'systemd');
    const bin = join(root, 'bin');
    mkdirSync(systemd);
    mkdirSync(bin);
    const log = join(root, 'calls.log');
    for (const name of ['install', 'systemctl']) {
      const path = join(bin, name);
      writeFileSync(path, `#!/bin/sh\nprintf '%s %s\\n' '${name}' "$*" >> '${log}'\n`);
      chmodSync(path, 0o755);
    }
    writeFileSync(join(root, 'systemd-units.manifest'), manifest);
    const script = [
      `PATH='${bin}':"$PATH"`,
      block[0].replaceAll('/etc/systemd/system/', `${systemd}/`),
    ].join('\n');
    execFileSync('sh', ['-eu', '-c', script], { cwd: root });
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    const installLine = calls.find(line => line.startsWith('install '));
    assert.ok(installLine);
    const installed = installLine
      .split(' ')
      .slice(1)
      .filter(arg => /\.(service|timer)$/.test(arg));
    assert.deepEqual(installed.sort(), units.map(({ unit }) => unit).sort());
    assert.ok(calls.includes('systemctl daemon-reload'));
    const enableLine = calls.find(line => line.startsWith('systemctl enable '));
    assert.ok(enableLine);
    assert.deepEqual(
      enableLine.split(' ').slice(2),
      units.filter(({ mode }) => mode === 'enable').map(({ unit }) => unit)
    );
    for (const unit of ['-t.service enable\n', '_t.service enable\n', '@t.service enable\n']) {
      writeFileSync(join(root, 'systemd-units.manifest'), unit);
      assert.throws(() => execFileSync('sh', ['-eu', '-c', script], { cwd: root }));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('run-proxy stages from KILO_PROXY_STATE_DIR and defaults to DEFAULT_STATE_DIR', () => {
  const baseEnv = { ...process.env };
  delete baseEnv.KILO_PROXY_STATE_DIR;
  const root = mkdtempSync(join(tmpdir(), 'run-proxy-test-'));
  try {
    const script = join(root, 'run-proxy');
    writeFileSync(script, read('run-proxy').replaceAll('/usr/local/bin/node', process.execPath));
    const run = stateDir =>
      spawnSync('sh', [script], {
        encoding: 'utf8',
        env: stateDir === undefined ? baseEnv : { ...baseEnv, KILO_PROXY_STATE_DIR: stateDir },
      });
    const staged = join(root, 'staged');
    mkdirSync(join(staged, 'current'), { recursive: true });
    writeFileSync(
      join(staged, 'current', 'stack-proxy.mjs'),
      'console.log(JSON.stringify({ script: process.argv[1], version: process.env.KILO_PROXY_VERSION }));\n'
    );
    writeFileSync(join(staged, 'current', 'version.txt'), '2027.01.02\r\n');
    for (const stateDir of [staged, `${staged}/`]) {
      const result = run(stateDir);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), {
        script: join(staged, 'current', 'stack-proxy.mjs'),
        version: '2027.01.02',
      });
    }

    const empty = join(root, 'empty');
    mkdirSync(empty);
    for (const result of [run(empty), run(undefined), run('')]) {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /\/opt\/kilo\/proxy\/stack-proxy\.mjs/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const source = read('run-proxy');
  assert.ok(source.includes(`state_dir=\${KILO_PROXY_STATE_DIR:-${DEFAULT_STATE_DIR}}`));
});

test('the sandbox unit delegates a runtime subgroup inside its own limits', () => {
  const service = section(read('kilo-sandbox.service'), 'Service');
  assert.deepEqual(values(service, 'Delegate'), ['yes']);
  assert.deepEqual(values(service, 'DelegateSubgroup'), ['kilo-runtime']);
  assert.deepEqual(values(service, 'MemoryMax'), ['90%']);
  assert.deepEqual(values(service, 'TasksMax'), ['4096']);
  assert.deepEqual(values(service, 'KillMode'), ['mixed']);
});
