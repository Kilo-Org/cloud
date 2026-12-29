import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { load } from 'js-yaml';

const root = new URL('../../', import.meta.url);
const workflow = suffix =>
  load(readFileSync(new URL(`.github/workflows/deploy-nested-proof${suffix}.yml`, root), 'utf8'));
const caller = workflow('');
const issuer = workflow('-issuer');
const middle = workflow('-middle');
const leaf = workflow('-leaf');
const origin = 'Kilo-Org/cloud/.github/workflows/deploy-nested-proof.yml@refs/heads/main';

test('only manual dispatch on canonical main can start the read-only local chain', () => {
  assert.deepEqual(Object.keys(caller.on), ['workflow_dispatch']);
  for (const reusable of [issuer, middle, leaf]) {
    assert.deepEqual(Object.keys(reusable.on), ['workflow_call']);
  }
  for (const doc of [caller, issuer, middle, leaf]) {
    assert.deepEqual(doc.permissions, { contents: 'read' });
    for (const job of Object.values(doc.jobs)) {
      assert.equal(job.permissions, undefined);
      assert.equal(job.environment, undefined);
      assert.equal(job.secrets, undefined);
      if (job.uses && job !== caller.jobs.issue) continue;
      for (const [repository, ref, expected] of [
        ['Kilo-Org/cloud', 'refs/heads/main', true],
        ['fork/cloud', 'refs/heads/main', false],
        ['Kilo-Org/cloud', 'refs/heads/topic', false],
      ]) {
        assert.equal(runInNewContext(job.if, { github: { repository, ref } }), expected);
      }
      if (job.uses) continue;
      const [checkout] = job.steps;
      assert.equal(checkout.with.ref, '${{ github.sha }}');
      assert.equal(checkout.with['persist-credentials'], false);
      assert.ok(checkout.with['fetch-depth'] >= 2);
    }
  }
  assert.equal(caller.jobs.issue.uses, './.github/workflows/deploy-nested-proof-issuer.yml');
  assert.equal(caller.jobs.middle.needs, 'issue');
  assert.equal(caller.jobs.middle.uses, './.github/workflows/deploy-nested-proof-middle.yml');
  assert.equal(middle.jobs.leaf.needs, 'compare');
  assert.equal(middle.jobs.leaf.uses, './.github/workflows/deploy-nested-proof-leaf.yml');
});

function render(fields, context) {
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [
      key,
      value.replace(/\$\{\{ ([\w.]+) \}\}/g, (_, path) =>
        path.split('.').reduce((v, k) => v[k], context)
      ),
    ])
  );
}

test('nested proof accepts fresh attempts, fails once, and requires a genuine stale rejection on retry', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'nested-proof-'));
  const output = join(cwd, 'output');
  const env = {
    PATH: process.env.PATH,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  };
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  try {
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'test');
    git('config', 'user.email', 'test@example.com');
    git('commit', '-qm', 'fixture', '--allow-empty');
    const fixture = git('rev-parse', 'HEAD');
    const validator = '.github/actions/require-deploy-gate/validate-release.sh';
    for (const file of ['scripts/ci/deploy-nested-proof.sh', validator]) {
      mkdirSync(dirname(join(cwd, file)), { recursive: true });
      copyFileSync(new URL(file, root), join(cwd, file));
    }
    git('add', '.');
    git('commit', '-qm', 'proof');
    const head = git('rev-parse', 'HEAD');
    const execute = (step, attempt, inputs, override) => {
      const github = {
        workflow_ref: origin,
        workflow_sha: head,
        run_id: '42',
        run_attempt: attempt,
      };
      return spawnSync('bash', ['-eo', 'pipefail', '-c', step.run], {
        cwd,
        encoding: 'utf8',
        env: {
          ...env,
          GITHUB_OUTPUT: output,
          GITHUB_SHA: head,
          GITHUB_REPOSITORY: 'Kilo-Org/cloud',
          GITHUB_EVENT_NAME: 'workflow_dispatch',
          GITHUB_REF: 'refs/heads/main',
          GITHUB_WORKFLOW_REF: origin,
          GITHUB_WORKFLOW_SHA: head,
          GITHUB_RUN_ID: '42',
          GITHUB_RUN_ATTEMPT: attempt,
          ...render(step.env ?? {}, { github, inputs }),
          ...override,
        },
      });
    };
    function issue(attempt) {
      writeFileSync(output, '');
      const job = issuer.jobs.issue;
      const step = job.steps[1];
      const result = execute(step, attempt);
      assert.equal(result.status, 0, result.stderr);
      const fields = Object.fromEntries(
        readFileSync(output, 'utf8')
          .trim()
          .split('\n')
          .map(line => line.split('='))
      );
      const issued = render(job.outputs, { steps: { [step.id]: { outputs: fields } } });
      const exported = Object.entries(issuer.on.workflow_call.outputs).map(([name, output]) => [
        name,
        output.value,
      ]);
      const outputs = render(Object.fromEntries(exported), {
        jobs: { issue: { outputs: issued } },
      });
      const inputs = render(caller.jobs.middle.with, { needs: { issue: { outputs } } });
      assert.deepEqual(inputs, {
        caller_ref: origin,
        fixture_sha: fixture,
        admission: `v1:${head}:42:${attempt}:${fixture}`,
      });
      return inputs;
    }
    const first = issue('1');
    const fresh = issue('3');
    for (const [level, job] of [
      ['B', middle.jobs.compare],
      ['C', leaf.jobs.retry],
    ]) {
      const check = (attempt, inputs, override) =>
        execute(
          job.steps[1],
          attempt,
          level === 'B' ? inputs : render(middle.jobs.leaf.with, { inputs }),
          override
        );
      for (const [attempt, inputs] of [
        ['1', first],
        ['2', first],
        ['3', fresh],
      ]) {
        const result = check(attempt, inputs);
        assert.equal(result.status, 0, result.stderr);
        assert.ok(result.stdout.includes(level + ' PASS:'));
        assert.ok(
          result.stdout.includes(attempt === '2' ? 'refused for attempt 2' : 'fresh attempt')
        );
      }
      assert.notEqual(check('2', issue('2')).status, 0, 'a full rerun is not proof of inheritance');
      assert.notEqual(check('3', first).status, 0);
      for (const patch of [
        { admission: '' },
        { fixture_sha: head },
        { caller_ref: 'different' },
        { admission: 'broken' },
      ]) {
        assert.notEqual(check('2', { ...first, ...patch }).status, 0);
      }
      for (const change of [
        { GITHUB_WORKFLOW_REF: '' },
        { GITHUB_RUN_ID: '43' },
        { GITHUB_RUN_ATTEMPT: '' },
        { OBSERVED: '' },
        { GITHUB_SHA: fixture },
      ]) {
        assert.notEqual(check('1', first, change).status, 0);
      }
      writeFileSync(join(cwd, validator), 'exit 0\n');
      for (const attempt of ['1', '2']) {
        const result = check(attempt, first);
        assert.equal(
          result.status,
          1,
          `${level} attempt ${attempt} accepted a permissive validator`
        );
        assert.match(result.stderr, /Expected an explicit refusal/);
        assert.doesNotMatch(result.stdout, /PASS:/);
      }
      copyFileSync(new URL(validator, root), join(cwd, validator));
    }
    const trip = leaf.jobs.retry.steps[2];
    for (const attempt of ['1', '2', '3']) {
      const active = runInNewContext(trip.if, { github: { run_attempt: attempt } });
      assert.equal(active, attempt === '1');
      if (active) assert.equal(execute(trip, attempt).status, 1);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
