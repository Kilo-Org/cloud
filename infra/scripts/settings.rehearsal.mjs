// Run with SETTINGS_BASE pointing at the pre-change git revision and a local provider mirror.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const read = file => readFileSync(file, 'utf8');
const json = JSON.stringify;
const script = 'infra/scripts/plan-self-serve.sh';
const data = 'infra/cloudflare_settings.auto.tfvars.json';
const current = read('infra/cloudflare_d1.tf');
const original = execFileSync(
  'git',
  ['show', `${process.env.SETTINGS_BASE}:infra/cloudflare_d1.tf`],
  { encoding: 'utf8' }
);
const account = '1'.repeat(32);
const workflow = read('.github/workflows/infra-self-serve-apply.yml');
const apply = workflow
  .split('      - name: Apply the checked plan\n')[1]
  .split('        run: |\n')[1]
  .split('\n      - name:')[0];

test('current D1 data is neutral and the actual workflow applies only a checked change', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'd1-settings-'));
  const at = file => join(dir, file);
  mkdirSync(at('infra/scripts'), { recursive: true });
  for (const file of ['plan-self-serve.sh', 'plan-report.mjs', 'check-plan-no-destroy.mjs'])
    copyFileSync(`infra/scripts/${file}`, at(`infra/scripts/${file}`));
  copyFileSync('infra/.terraform.lock.hcl', at('infra/.terraform.lock.hcl'));
  const objects = new Map();
  const writes = [];
  const calls = [];
  const instances = [];
  for (const [, index, name, id, mode] of original.matchAll(
    /^    (\w+) = \{\n +name += "([^"]+)"\n +id += "([^"]+)"(?:\n +read_replication_mode = "(\w+)")?/gm
  )) {
    instances.push({ index, id, name });
    objects.set(`/accounts/${account}/d1/database/${id}`, {
      uuid: id,
      name,
      created_at: '2025-03-15T18:25:44.442097Z',
      running_in_region: 'WEUR',
      file_size: 4096,
      num_tables: 2,
      version: 'production',
      read_replication: { mode: mode ?? 'disabled' },
    });
  }
  const settings = JSON.parse(read(data));
  assert.deepEqual(Object.keys(settings.d1_replication).sort(), instances.map(i => i.index).sort());
  let fault = '';
  const server = createServer(async (req, res) => {
    calls.push(req.method);
    const obj = objects.get(req.url.split('?')[0]);
    if (!obj || req.headers.authorization !== 'Bearer synthetic') {
      res.writeHead(403);
      res.end();
      return;
    }
    if (req.method !== 'GET') {
      let text = '';
      for await (const chunk of req) text += chunk;
      writes.push([req.method, req.url, JSON.parse(text)]);
      Object.assign(obj, JSON.parse(text));
      if (fault === 'lost') {
        res.destroy();
        return;
      }
    }
    let result = obj;
    if (req.headers['user-agent'] === 'settings-test') {
      if (fault === 'dashboard') result = { ...obj, jurisdiction: 'private_sentinel' };
      if (fault === 'rename') result = { ...obj, name: 'private_sentinel' };
      if (fault === 'mode') result = { ...obj, read_replication: { mode: 'auto' } };
      if (fault === 'replacement') result = { ...obj, uuid: 'private_sentinel' };
      if (fault === 'readback' && writes.length)
        result = { ...obj, read_replication: { mode: 'private_sentinel' } };
      if (fault === 'dirty' && writes.length)
        configure({ ...settings.d1_replication, pages_dev_usage: 'disabled' });
    }
    res.setHeader('content-type', 'application/json');
    res.end(json({ success: true, result, errors: [], messages: [] }));
  });
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  writeFileSync(
    at('infra/local.tf'),
    `terraform {
 required_providers {
 cloudflare={source="cloudflare/cloudflare",version="~> 5.0"}
 }
}
provider "cloudflare" {}
variable "cloudflare_account_id" { default="${account}" }
`
  );
  writeFileSync(
    at('local.mjs'),
    `const request=globalThis.fetch;
globalThis.fetch=(url,options)=>{
 if(!url.startsWith('https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/'))throw Error('unexpected URL');
 options.headers['User-Agent']='settings-test';
 return request(url.replace('https://api.cloudflare.com/client/v4','${endpoint}'),options);
};`
  );
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    TF_CLI_CONFIG_FILE: process.env.TF_CLI_CONFIG_FILE,
    CLOUDFLARE_BASE_URL: `${endpoint}/`,
    HTTPS_PROXY: 'http://127.0.0.1:1',
    NODE_OPTIONS: `--import=${at('local.mjs')}`,
    RUNNER_TEMP: dir,
    GITHUB_OUTPUT: at('output'),
    GITHUB_STEP_SUMMARY: at('summary'),
    GITHUB_RUN_ID: '7',
    GITHUB_RUN_ATTEMPT: '1',
    ACTION: 'settings',
    SETTINGS_ENABLED: 'true',
    TF_CLI_ARGS_plan: '-refresh=false',
  };
  const git = (...args) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' }).trim();
  const tofu = (...args) => exec('tofu', ['-chdir=infra', ...args], { cwd: dir, env });
  const configure = values => writeFileSync(at(data), json({ d1_replication: values }));
  writeFileSync(at('infra/cloudflare_d1.tf'), original);
  await tofu('init', '-lockfile=readonly');
  for (const { index, id } of instances) {
    await exec(
      'tofu',
      ['-chdir=infra', 'import', `cloudflare_d1_database.all["${index}"]`, `${account}/${id}`],
      { cwd: dir, env: { ...env, CLOUDFLARE_API_TOKEN: 'synthetic' } }
    );
  }
  assert.equal(writes.length, 0);
  assert.ok(calls.length >= instances.length);
  await tofu('plan', '-input=false', '-detailed-exitcode');
  writeFileSync(at('infra/cloudflare_d1.tf'), current);
  configure(settings.d1_replication);
  await tofu('plan', '-input=false', '-detailed-exitcode');
  for (const values of [
    { ...settings.d1_replication, extra: 'auto' },
    { ...settings.d1_replication, factory: 'invalid' },
    {},
  ]) {
    configure(values);
    await assert.rejects(tofu('plan', '-input=false'));
  }
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', dir);
  const run = async (args, extra = {}, success = true) => {
    writeFileSync(env.GITHUB_OUTPUT, '');
    const result = await exec('bash', args, { cwd: dir, env: { ...env, ...extra } }).catch(e => e);
    const text = result.stdout + result.stderr;
    assert.doesNotMatch(text, /private_sentinel|synthetic|[a-f0-9]{8}-[a-f0-9]{4}-/);
    assert.equal(result.code ?? 0, success ? 0 : 1, text);
    return {
      text,
      ...Object.fromEntries(
        read(env.GITHUB_OUTPUT)
          .trim()
          .split('\n')
          .map(l => l.split('='))
      ),
    };
  };
  async function change(to, reason = '') {
    writes.length = 0;
    calls.length = 0;
    fault = reason;
    configure({ ...settings.d1_replication, factory: to });
    git('add', data);
    git(
      '-c',
      'user.name=fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qm',
      'fixture'
    );
    env.GITHUB_SHA = git('rev-parse', 'HEAD');
    await run([script, 'check']);
    const plan = await run([script], { TF_CLI_ARGS_plan: '-refresh=false -lock=false' });
    assert.match(plan.text, new RegExp(`factory read_replication.mode .* -> ${to}`));
    assert.match(plan.digest, /^[0-9a-f]{64}$/);
    if (!reason && to === 'auto') {
      const stateFile = at('infra/terraform.tfstate');
      const saved = read(stateFile);
      const oldId = instances.find(i => i.index === 'factory').id;
      writeFileSync(stateFile, saved.replaceAll(oldId, '11111111-2222-4333-8444-555555555555'));
      await assert.rejects(
        tofu('plan', '-input=false', '-no-color'),
        /D1 database ID does not match/
      );
      await run([script], {}, false);
      const changed = JSON.parse(saved);
      const db = changed.resources.flatMap(r => r.instances).find(i => i.index_key === 'factory');
      db.attributes.created_at = '2024-01-01T00:00:00Z';
      writeFileSync(stateFile, json(changed));
      const substituted = await run([script], { APPROVED_DIGEST: plan.digest }, false);
      assert.match(substituted.text, /list changed/);
      writeFileSync(stateFile, saved);
      const provider = at('infra/local.tf');
      const standard = read(provider);
      writeFileSync(
        provider,
        standard.replace(
          'provider "cloudflare" {}',
          `provider "cloudflare" { base_url="${endpoint}/" }`
        )
      );
      assert.match(
        (await run([script], {}, false)).text,
        /standard Cloudflare provider without overrides/
      );
      writeFileSync(provider, standard);
    }
    const second = await run([script], { APPROVED_DIGEST: plan.digest });
    await run([script, 'check']);
    assert.deepEqual(calls, []);
    const doApply = ok =>
      run(
        ['-c', apply],
        {
          CLOUDFLARE_API_TOKEN: 'synthetic',
          PLAN_DIR: second.plan_dir,
          PLAN_SHA256: second.sha256,
        },
        ok
      );
    if (!reason && to === 'auto') {
      for (fault of ['dashboard', 'replacement', 'rename', 'mode']) {
        const { text } = await doApply(false);
        assert.match(text, /someone changed factory outside of IaC:/);
        assert.match(text, /infra-apply.*root infra.*mode apply/);
      }
      fault = '';
      const binary = join(second.plan_dir, 'tfplan');
      const bytes = readFileSync(binary);
      appendFileSync(binary, 'altered');
      assert.match((await doApply(false)).text, /checked plan changed/);
      writeFileSync(binary, bytes);
      assert.equal(writes.length, 0);
    }
    const result = await doApply(!reason);
    if (reason === 'readback') assert.match(result.text, /did not confirm factory/);
    if (reason === 'dirty') assert.match(result.text, /verification plan is not clean/);
    if (reason === 'lost') assert.match(result.text, /infra-apply.*root infra.*mode apply/);
    const entry = instances.find(i => i.index === 'factory');
    assert.deepEqual(writes, [
      [
        'PUT',
        `/accounts/${account}/d1/database/${entry.id}`,
        { name: entry.name, read_replication: { mode: to } },
      ],
    ]);
    if (!reason) assert.match((await run([script])).text, /No D1 settings differ/);
  }
  await change('auto');
  await change('disabled');
  await change('auto', 'readback');
  await change('disabled', 'dirty');
  await change('auto', 'lost');
});
