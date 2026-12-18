import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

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
  ['kilo-proxy-reclaim.timer', 'kilo-proxy-reclaim.service'],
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
});

test('install adds every unit and enables the timers and services at boot', () => {
  const install = read('install');
  const enabled = install.slice(install.indexOf('systemctl enable'));
  for (const name of [
    'kilo-proxy-reclaim.service',
    'kilo-proxy-reclaim.timer',
    'kilo-proxy-updater.service',
    'kilo-proxy-updater.timer',
    'kilo-proxy-signal.service',
  ])
    assert.ok(install.includes(name), name);
  // The reclaim and updater services are timer-triggered, so only their timers are enabled.
  for (const name of [
    'kilo-proxy-reclaim.timer',
    'kilo-proxy-updater.timer',
    'kilo-proxy-signal.service',
  ])
    assert.ok(enabled.includes(name), name);
});

test('the release bundle carries the unit files it installs', () => {
  const bundle = read('build-bundle.mjs');
  for (const name of [
    'kilo-proxy-reclaim.timer',
    'kilo-proxy-reclaim.service',
    'kilo-proxy-updater.timer',
    'kilo-proxy-updater.service',
    'kilo-proxy-signal.service',
  ])
    assert.ok(bundle.includes(`'${name}'`), name);
});

test('the sandbox unit delegates a runtime subgroup inside its own limits', () => {
  const service = section(read('kilo-sandbox.service'), 'Service');
  assert.deepEqual(values(service, 'Delegate'), ['yes']);
  assert.deepEqual(values(service, 'DelegateSubgroup'), ['kilo-runtime']);
  assert.deepEqual(values(service, 'MemoryMax'), ['90%']);
  assert.deepEqual(values(service, 'TasksMax'), ['4096']);
  assert.deepEqual(values(service, 'KillMode'), ['mixed']);
});
