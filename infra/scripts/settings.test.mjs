import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const path = name => fileURLToPath(new URL(name, import.meta.url));
const plan = JSON.parse(readFileSync(path('fixtures/cloudflare/d1-replication.json')));
plan.configuration = {
  provider_config: {
    cloudflare: {
      name: 'cloudflare',
      full_name: 'registry.opentofu.org/cloudflare/cloudflare',
      version_constraint: '~> 5.0',
    },
  },
};
const setting = 'read_replication.mode';
const key = 'demo_pilot_db';
const secret = 'private_sentinel';
const dir = t => {
  const root = mkdtempSync(join(tmpdir(), 'settings-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

test('each declared D1 database has exactly one supported replication setting', () => {
  const file = JSON.parse(readFileSync(path('../cloudflare_settings.auto.tfvars.json')));
  const hcl = readFileSync(path('../cloudflare_d1.tf'), 'utf8');
  const databases = /d1_databases = \{([\s\S]*?)\n  \}/.exec(hcl)[1];
  const keys = [...databases.matchAll(/^    (\w+) = \{/gm)].map(match => match[1]);
  assert.ok(keys.length);
  assert.deepEqual(Object.keys(file).sort(), ['d1_replication', 'queue_settings']);
  assert.deepEqual(Object.keys(file.d1_replication).sort(), keys.sort());
  for (const [name, mode] of Object.entries(file.d1_replication))
    assert.ok(['auto', 'disabled'].includes(mode), `${name}: choose auto or disabled`);
});

test('each declared queue has exactly the two supported settings in seconds', () => {
  const { queue_settings } = JSON.parse(
    readFileSync(path('../cloudflare_settings.auto.tfvars.json'))
  );
  const hcl = readFileSync(path('../cloudflare_queues.tf'), 'utf8');
  const queues = /production_queues = \{([\s\S]*?)\n  \}/.exec(hcl)[1];
  const keys = [...queues.matchAll(/^    "([^"]+)" +=/gm)].map(match => match[1]);
  assert.ok(keys.length);
  assert.deepEqual(Object.keys(queue_settings).sort(), keys.sort());
  for (const [name, settings] of Object.entries(queue_settings)) {
    assert.deepEqual(
      Object.keys(settings).sort(),
      ['delivery_delay', 'message_retention_period'],
      name
    );
    const { delivery_delay: delay, message_retention_period: retention } = settings;
    assert.ok(Number.isInteger(delay) && delay >= 0 && delay <= 43200, name);
    if (name.startsWith('kilo-audit'))
      assert.equal(delay, 0, `${name}: audit delivery cannot be delayed`);
    assert.ok(Number.isInteger(retention) && retention >= 60 && retention <= 1209600, name);
  }
});

const queue = 'demo-pilot-queue';
const desired = { delivery_delay: 43200, message_retention_period: 1209600 };

function guard(t, values = desired) {
  const root = dir(t);
  const names = [key, 'second', 'third', 'fourth'];
  const d1_replication = Object.fromEntries(names.map(name => [name, 'auto']));
  writeFileSync(
    join(root, 'cloudflare_settings.auto.tfvars.json'),
    JSON.stringify({ d1_replication, queue_settings: { [queue]: values } })
  );
  return (edit = () => {}, ...flags) => {
    const data = structuredClone(plan);
    const [target] = data.resource_changes;
    edit(target.change, target, data, names);
    const file = join(root, 'plan.json');
    writeFileSync(file, JSON.stringify(data));
    return spawnSync(
      process.execPath,
      [path('check-plan-no-destroy.mjs'), file, '--settings-only', '--root', root, ...flags],
      { encoding: 'utf8' }
    );
  };
}

const many = count => (_change, target, data, names) => {
  for (let n = 1; n < count; n++) {
    const copy = structuredClone(target);
    copy.address = copy.address.replace(key, names[n]);
    copy.index = names[n];
    for (const obj of [copy.change.before, copy.change.after])
      obj.id = obj.uuid = obj.id.slice(0, -1) + String(n + 1);
    data.resource_changes.push(copy);
  }
};

test('settings list contains only public replication transitions, zero to three', t => {
  const check = guard(t);
  const accepted = check();
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(accepted.stdout, `${key} ${setting} disabled -> auto\n`);
  assert.equal(
    check(many(3)).stdout,
    [key, 'second', 'third'].map(k => `${k} ${setting} disabled -> auto\n`).join('')
  );
  const empty = check(c => (c.actions = ['no-op']));
  assert.equal(empty.status, 0);
  assert.equal(empty.stdout, '');
  assert.notEqual(check(undefined, '--create-only').status, 0);
  assert.notEqual(check(undefined, '--import-only').status, 0);
});

const queueChange =
  (edit, databases = 0) =>
  (db, target, data, names) => {
    if (databases === 0) db.actions = ['no-op'];
    else many(databases)(db, target, data, names);
    const c = data.resource_changes[1].change;
    c.actions = ['update'];
    Object.assign(c.after.settings, desired);
    for (const field of [
      'consumers',
      'producers',
      'consumers_total_count',
      'producers_total_count',
      'modified_on',
    ]) {
      delete c.after[field];
      c.after_unknown[field] = true;
    }
    edit?.(c);
  };

test('both queue settings count as one resource alongside two databases', t => {
  const check = guard(t);
  const accepted = check(queueChange(null, 2));
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.deepEqual(accepted.stdout.trim().split('\n'), [
    `${queue} settings.delivery_delay 0 -> 43200`,
    `${queue} settings.message_retention_period 345600 -> 1209600`,
    `${key} ${setting} disabled -> auto`,
    `second ${setting} disabled -> auto`,
  ]);
  assert.match(check(queueChange(null, 3)).stderr, /at most three/);
  const min = guard(t, { delivery_delay: 0, message_retention_period: 61 });
  const change = min(
    queueChange(c => {
      Object.assign(c.before.settings, { delivery_delay: 1, message_retention_period: 60 });
      Object.assign(c.after.settings, { delivery_delay: 0, message_retention_period: 61 });
    })
  );
  assert.equal(change.status, 0, change.stderr);
  for (const leaf of Object.keys(desired)) {
    const only = check(
      queueChange(c => {
        c.before.settings[leaf] = desired[leaf];
      })
    );
    assert.equal(only.status, 0, only.stderr);
    assert.equal(only.stdout.trim().split('\n').length, 1);
  }
});

test('null delivery_paused in state accepts the real unknown-after shape, while other unknowns still block', t => {
  const check = guard(t);
  const realNull = check(
    queueChange(c => {
      c.before.settings.delivery_paused = null;
      delete c.after.settings.delivery_paused;
      c.after_unknown.settings = { delivery_paused: true };
    })
  );
  assert.equal(realNull.status, 0, realNull.stderr);
  assert.match(realNull.stdout, /demo-pilot-queue settings\.delivery_delay/);
  const otherUnknown = check(
    queueChange(c => {
      c.before.settings.delivery_paused = null;
      delete c.after.settings.delivery_paused;
      c.after_unknown.settings = { delivery_paused: true, delivery_delay: true };
    })
  );
  assert.equal(otherUnknown.status, 1);
  assert.match(otherUnknown.stderr, /demo-pilot-queue.*unknown or sensitive setting/);
  const sensitivePause = check(
    queueChange(c => {
      c.before.settings.delivery_paused = null;
      delete c.after.settings.delivery_paused;
      c.after_sensitive.settings = { delivery_paused: true };
    })
  );
  assert.equal(sensitivePause.status, 1);
  assert.match(sensitivePause.stderr, /demo-pilot-queue.*unknown or sensitive setting/);
});

test('queue limits, identity and sibling settings are mandatory', t => {
  const check = guard(t);
  for (const [name, edit] of Object.entries({
    paused: c => (c.after.settings.delivery_paused = true),
    unpause: c => (c.before.settings.delivery_paused = true),
    stillPaused: c => (c.before.settings.delivery_paused = c.after.settings.delivery_paused = true),
    missing: c => delete c.after.settings.delivery_paused,
    unknown: c => (c.after_unknown.settings = { delivery_paused: true }),
    identity: c => (c.before.queue_id = c.after.queue_id = 'f'.repeat(32)),
    renamed: c => (c.before.queue_name = c.after.queue_name = secret),
    badId: c => (c.before.id = c.after.id = c.before.queue_id = c.after.queue_id = 'bad'),
    extra: c => (c.after.settings.other = secret),
    name: c => (c.after.queue_name = secret),
    undeclared: c => (c.after.settings.delivery_delay = 1),
    lowRetention: c => (c.before.settings.message_retention_period = 59),
    short: c => (c.after.settings.message_retention_period = 60),
    noChange: c => Object.assign(c.before.settings, desired),
  })) {
    const result = check(queueChange(edit));
    assert.equal(result.status, 1, name);
    assert.doesNotMatch(result.stdout + result.stderr, new RegExp(secret));
  }
  for (const [field, value] of [
    ['delivery_delay', -1],
    ['delivery_delay', 43201],
    ['delivery_delay', 0.5],
    ['delivery_delay', '2'],
    ['message_retention_period', 1209601],
    ['message_retention_period', 345601.5],
    ['message_retention_period', 60],
  ]) {
    const checked = guard(t, { ...desired, [field]: value })(
      queueChange(c => (c.after.settings[field] = value))
    );
    assert.equal(checked.status, 1, `${field} ${value}`);
    assert.match(checked.stderr, new RegExp(field));
  }
});

test('every unsafe change is refused without printing private plan fields', t => {
  const check = guard(t);
  for (const [name, edit] of Object.entries({
    fourth: many(4),
    missing: (_c, _r, p) => delete p.resource_changes,
    duplicate: (_c, r, p) => p.resource_changes.push(r),
    drift: (_c, r, p) => (p.resource_drift = [r]),
    output: (_c, _r, p) => (p.output_changes = { [secret]: { actions: ['update'] } }),
    errored: (_c, _r, p) => (p.errored = true),
    invalid: (_c, _r, p) => delete p.format_version,
    move: (_c, r) => (r.previous_address = secret),
    import: c => (c.importing = { id: secret }),
    replace: c => (c.replace_paths = [['name']]),
    scope: (_c, r) => (r.type = secret),
    arrayType: (_c, r) => (r.type = [r.type]),
    unmanaged: (_c, r) => (r.mode = 'data'),
    provider: (_c, r) => (r.provider_name = secret),
    providerMissing: (_c, _r, p) => delete p.configuration,
    alternateSource: (_c, _r, p) => (p.configuration.provider_config.cloudflare.full_name = secret),
    alternateVersion: (_c, _r, p) =>
      (p.configuration.provider_config.cloudflare.version_constraint = '~> 6.0'),
    alias: (_c, _r, p) => (p.configuration.provider_config.other = { name: secret }),
    baseURL: (_c, _r, p) =>
      (p.configuration.provider_config.cloudflare.expressions = {
        base_url: { constant_value: secret },
      }),
    credentials: (_c, _r, p) =>
      (p.configuration.provider_config.cloudflare.expressions = {
        api_token: { references: [secret] },
      }),
    arrayAccount: c => (c.before.account_id = c.after.account_id = [c.before.account_id]),
    arrayId: c => (c.before.id = c.after.id = c.before.uuid = c.after.uuid = [c.before.id]),
    substitute: (_c, r) => (r.address = r.address.replace(key, secret)),
    account: c => (c.before.account_id = c.after.account_id = secret),
    id: c => (c.before.id = c.after.id = c.before.uuid = c.after.uuid = secret),
    uuid: c => (c.before.uuid = c.after.uuid = secret),
    identity: c => (c.after.id = secret),
    sibling: c => (c.after.jurisdiction = secret),
    nested: c => (c.after.read_replication.extra = secret),
    missingValue: c => delete c.before.read_replication.mode,
    mode: c => (c.before.read_replication.mode = secret),
    notRequested: c => {
      c.before.read_replication.mode = 'auto';
      c.after.read_replication.mode = 'disabled';
    },
    sensitive: c => (c.before_sensitive = { name: true }),
    unknown: c => (c.after_unknown.read_replication = { mode: true }),
    same: c => (c.before.read_replication.mode = 'auto'),
    ...Object.fromEntries(
      ['create', 'delete', 'read', 'forget', 'create,delete', 'delete,create'].map(a => [
        a,
        c => (c.actions = a.split(',')),
      ])
    ),
  })) {
    const result = check(edit);
    assert.equal(result.status, 1, name);
    assert.doesNotMatch(
      result.stdout + result.stderr,
      new RegExp(`${secret}|${plan.resource_changes[0].change.before.id}`)
    );
    assert.match(result.stderr, /::error::/, name);
    if (['missing', 'errored', 'invalid'].includes(name))
      assert.match(result.stderr, /Invalid settings plan/);
    if (name === 'sibling')
      assert.match(result.stderr, /demo_pilot_db.*read_replication.mode.*jurisdiction/);
  }
});

test('pending A cannot override a newer no-op revert B, but unrelated main changes pass', t => {
  const repo = dir(t);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', repo);
  const commit = (file, contents) => {
    writeFileSync(join(repo, file), contents);
    git('add', file);
    git(
      '-c',
      'user.name=fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qm',
      'fixture'
    );
    return git('rev-parse', 'HEAD');
  };
  mkdirSync(join(repo, 'infra'));
  const file = 'infra/cloudflare_settings.auto.tfvars.json';
  const baseline = JSON.stringify({ d1_replication: { pilot: 'disabled' } });
  commit(file, baseline);
  const sha = commit(file, baseline.replace('disabled', 'auto'));
  const check = (attempt = '1', enabled = 'true') =>
    spawnSync('bash', [path('plan-self-serve.sh'), 'check'], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        ACTION: 'settings',
        SETTINGS_ENABLED: enabled,
        GITHUB_RUN_ATTEMPT: attempt,
        GITHUB_SHA: sha,
      },
    });
  commit('unrelated', 'anything');
  git('checkout', '-q', '--detach', sha);
  assert.equal(check().status, 0);
  assert.match(check('2').stdout, /new run/);
  assert.match(check('1', 'false').stdout, /infrastructure owner/);
  git('checkout', '-q', 'main');
  commit(file, baseline);
  git('checkout', '-q', '--detach', sha);
  const refused = check();
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /main has newer infrastructure changes, start a new run/);
  for (const changed of [
    'scripts/ci/sts-deploy-token.sh',
    'scripts/ci/deploy-candidate.mjs',
    '.github/actions/require-deploy-gate/action.yml',
    'services/sts/policy/ci-cloud-self-serve-create.yaml',
    '.github/workflows/infra-self-serve-apply.yml',
  ]) {
    git('checkout', '-q', 'main');
    commit(file, baseline.replace('disabled', 'auto'));
    mkdirSync(join(repo, changed, '..'), { recursive: true });
    commit(changed, 'new controller');
    git('checkout', '-q', '--detach', sha);
    assert.equal(check().status, 1);
    git('checkout', '-q', 'main');
    git('rm', changed);
    git(
      '-c',
      'user.name=fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qm',
      'restore controller'
    );
    commit(file, baseline);
  }
});
