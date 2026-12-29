import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const fixture = new URL('fixtures/cloudflare/d1-replication.json', import.meta.url);
const plan = JSON.parse(fs.readFileSync(fixture));
const [db, queue] = plan.resource_changes;
const cloudflare = {
  name: 'cloudflare',
  full_name: db.provider_name,
  version_constraint: '~> 5.0',
};
plan.configuration = { provider_config: { cloudflare } };
queue.change.actions = ['update'];
queue.change.after.settings.delivery_delay = 10;
queue.change.before.settings.delivery_paused = null;
delete queue.change.after.settings.delivery_paused;
queue.change.after_unknown.settings = { delivery_paused: true };
const settings = {
  d1_replication: { [db.index]: 'auto' },
  queue_settings: { [queue.index]: { delivery_delay: 10, message_retention_period: 345600 } },
};
const queueFields =
  'queue_id queue_name settings.delivery_paused settings.delivery_delay settings.message_retention_period';

const tofu = `#!/bin/bash
set -eu
case "$1" in
  apply)
    [[ \${!#} == "$PLAN_DIR/tfplan" && $CLOUDFLARE_V5_RETRIES == 0 ]] || exit 2
    curl -qfsS --noproxy '*' -X PUT "$LOCAL/write" ;;
  plan)
    [[ -z \${CLOUDFLARE_API_TOKEN:-} && $TF_CLI_ARGS_plan == -refresh=false ]] || exit 2
    exit_code=$(curl -qfsS --noproxy '*' "$LOCAL/verify")
    exit "$exit_code" ;;
  show) curl -qfsS --noproxy '*' "$LOCAL/show" ;;
  init) ;;
  *) exit 2 ;;
esac
`;

test('settings check every live target before apply, confirm afterward and verify state last', async t => {
  const cwd = fs.mkdtempSync(join(tmpdir(), 'live-settings-'));
  const at = file => join(cwd, file);
  const write = (file, contents, options) => fs.writeFileSync(at(file), contents, options);
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(at('infra/scripts'), { recursive: true });
  for (const name of ['plan-self-serve.sh', 'plan-report.mjs', 'check-plan-no-destroy.mjs'])
    fs.copyFileSync(new URL(name, import.meta.url), at(`infra/scripts/${name}`));
  write('infra/cloudflare_settings.auto.tfvars.json', JSON.stringify(settings));
  write('tofu', tofu, { mode: 0o755 });
  write(
    'redirect.mjs',
    `const request=fetch;
    globalThis.fetch=(url,options)=>{
      if(!url.startsWith('https://api.cloudflare.com/client/v4/')) throw Error('unexpected URL');
      return request(process.env.LOCAL+new URL(url).pathname,options);
    };`
  );
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', cwd);
  git('config', 'user.name', 'fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('commit', '-qm', 'fixture', '--allow-empty');
  const targets = new Map();
  for (const item of [db, queue]) {
    const { account_id, id } = item.change.before;
    const endpoint = item === db ? 'd1/database' : 'queues';
    targets.set(`/client/v4/accounts/${account_id}/${endpoint}/${id}`, item);
  }
  const events = [];
  let fault, target;
  const server = createServer((req, res) => {
    if (req.url === '/write' && req.method === 'PUT') {
      events.push('write');
      return fault === 'lost' ? res.destroy() : res.end();
    }
    if (req.url === '/show') {
      return res.end(
        fault === 'drift' ? JSON.stringify(plan) : '{"format_version":"1.2","resource_changes":[]}'
      );
    }
    if (req.url === '/verify') {
      events.push('verify');
      res.statusCode = fault === 'dirty' ? 500 : 200;
      return res.end(fault === 'drift' ? '2' : '0');
    }
    const item = targets.get(req.url);
    if (!item || req.method !== 'GET' || req.headers.authorization !== 'Bearer synthetic')
      return res.writeHead(403).end();
    const after = events.includes('write');
    events.push(item.index);
    const result = structuredClone(after ? item.change.after : item.change.before);
    delete result.jurisdiction;
    result.running_in_region = 'unmodeled';
    if (item === queue) result.settings.future_field = true;
    if (item === target) {
      if (fault === 'http') res.statusCode = 503;
      else if (fault === 'json') return res.end('private-sentinel');
      else if (fault === 'binary') fs.appendFileSync(at('tfplan'), 'changed');
      else if (fault === 'omitted') delete result.settings.delivery_paused;
      else if (fault === 'paused') result.settings.delivery_paused = true;
      else if (fault === 'stale' && after)
        return res.end(JSON.stringify({ success: true, result: item.change.before }));
      else if (fault && fault !== 'stale') {
        const [key, field] = fault.split('.');
        if (field) result[key][field] = 'private-sentinel';
        else result[key] = 'private-sentinel';
      }
    }
    res.end(JSON.stringify({ success: true, result }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const env = {
    PATH: `${cwd}:${process.env.PATH}`,
    ACTION: 'settings',
    SETTINGS_ENABLED: 'true',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_SHA: git('rev-parse', 'HEAD'),
    CLOUDFLARE_API_TOKEN: 'synthetic',
    PLAN_DIR: cwd,
    PLAN_SHA256: createHash('sha256').update('saved').digest('hex'),
    LOCAL: `http://127.0.0.1:${server.address().port}`,
    NODE_OPTIONS: `--import=${at('redirect.mjs')}`,
  };
  const before = [db.index, queue.index];
  const written = [...before, 'write'];
  const verified = [...written, ...before, 'verify'];
  async function run(item, problem, expected, message) {
    events.length = 0;
    target = item;
    fault = problem;
    write('tfplan', 'saved');
    write('tfplan.json', JSON.stringify(plan));
    const result = await exec('bash', ['infra/scripts/plan-self-serve.sh', 'apply'], {
      cwd,
      env,
    }).catch(error => error);
    const output = result.stdout + result.stderr;
    assert.deepEqual(events, expected, `${problem}: ${output}`);
    assert.equal(result.code ?? 0, message ? 1 : 0, output);
    assert.doesNotMatch(output, /private-sentinel|synthetic/);
    if (message) assert.ok(output.includes(message), output);
  }
  await run(null, null, verified);
  for (const [item, fields] of [
    [db, ['uuid', 'name', 'jurisdiction', 'read_replication']],
    [queue, queueFields.split(' ')],
  ]) {
    const reads = item === db ? [db.index] : before;
    for (const field of fields)
      await run(item, field, reads, `someone changed ${item.index} outside of IaC: ${field}.`);
    for (const error of ['http', 'json'])
      await run(item, error, reads, `Cannot read ${item.index}`);
    await run(item, 'stale', [...written, ...reads], `Cloudflare did not confirm ${item.index}`);
  }
  await run(queue, 'omitted', verified);
  await run(queue, 'paused', before, 'outside of IaC: settings.delivery_paused.');
  await run(queue, 'binary', before, 'checked plan changed');
  await run(null, 'lost', written, 'apply not confirmed');
  for (const problem of ['dirty', 'drift'])
    await run(null, problem, verified, 'verification plan is not clean');
});
