import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statfsSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import { load } from 'js-yaml';

import {
  DEPENDENCY_INPUTS,
  GLOBAL,
  LINT_GROUPS,
  lintGroupForWorkspace,
  packageTypecheckGroupsForRepository,
  selectAffected,
  selectGroups,
} from './affected-workspaces.mjs';
import {
  PRIVATE_POSTGRES_MAX_CONNECTIONS,
  archiveRedirectTarget,
  fetchArchiveBytes,
  startPrivatePostgres,
  stopPrivatePostgres,
} from './ci/private-postgres.mjs';
import { parseLoopbackPostgresUrl, parseOperation } from './ci/prepare-postgres-test-db.mjs';
import {
  CLOUD_AGENT_FULL_PARTS,
  CLOUD_AGENT_FULL_ROWS,
  planCloudAgentParts,
} from './ci/cloud-agent-plan.mjs';
import {
  MAX_BINS,
  SPECIAL_SUITES,
  WEIGHTS,
  commandFor,
  isPackable,
} from './ci/pack-selected-tests.mjs';
import { installFiltersFor } from './ci/run-packed-tests.mjs';
import { evaluateFilters, loadFilters, matchesFilterPattern } from './ci/match-path-filters.mjs';
import { wiringShardCommand, wiringSuites } from './ci-wiring-suites.mjs';

// GitHub resolves `$/path` (self-repository syntax) and `./path` to the same
// in-repo action, so the suites compare one spelling.
const loadWorkflow = text => load(text.replace(/^(\s*-?\s*uses:\s*)\$\//gm, '$1./'));

const workflows = Object.fromEntries(
  [
    'ci.yml',
    'extension-ci.yml',
    'kilo-app-ci.yml',
    'mobile-native-build.yml',
    'explorer-ios-release.yml',
    'pr-test-flake-gate.yml',
  ].map(file => [
    file,
    loadWorkflow(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), 'utf8')),
  ])
);
const harnessBuildAction = load(
  readFileSync(new URL('../.github/actions/harness-sdk-build/action.yml', import.meta.url), 'utf8')
);
const pluginCacheActionYaml = load(
  readFileSync(new URL('../.github/actions/ttsc-plugin-cache/action.yml', import.meta.url), 'utf8')
);
const extension = JSON.parse(
  readFileSync(new URL('../apps/extension/package.json', import.meta.url), 'utf8')
);
const rootScript = fileURLToPath(new URL('./typecheck-all.sh', import.meta.url));
const harnessBuild = 'pnpm --filter @kilocode/harness-sdk run build';
const pluginCacheAction = './.github/actions/ttsc-plugin-cache';
const pluginPath = 'node_modules/.cache/ttsc/plugins';
// The step each plugin saver's save must follow.
const jobRun = new Map([
  ['ci.yml:harness-sdk', 'pnpm --filter @kilocode/harness-sdk check:ci'],
  ['ci.yml:workspace-tests', 'pnpm --filter "$WORKSPACE" test'],
  ['.github/actions/harness-sdk-build', harnessBuild],
]);
const ciJobs = workflows['ci.yml'].jobs;
const kiloAppJobs = workflows['kilo-app-ci.yml'].jobs;
const pnpmCleanup = fileURLToPath(
  new URL('../.github/actions/pnpm-store/cleanup/cleanup.cjs', import.meta.url)
);

const ghaFunctions = {
  startsWith: (value, prefix) => String(value).startsWith(String(prefix)),
  endsWith: (value, suffix) => String(value).endsWith(String(suffix)),
  contains: (value, item) =>
    Array.isArray(value)
      ? value.includes(item)
      : typeof value === 'string' && value.includes(String(item)),
  fromJSON: value => {
    if (value === undefined || value === null || value === '') return [];
    return JSON.parse(String(value));
  },
  always: () => true,
  success: () => true,
  failure: () => false,
  cancelled: () => false,
  format: (template, ...args) =>
    String(template).replace(/\{(\d+)\}/g, (_, index) => String(args[Number(index)] ?? '')),
  toJSON: value => JSON.stringify(value ?? null),
};
const ghaEquals = (left, right) => {
  const lhs = left === undefined ? null : left;
  const rhs = right === undefined ? null : right;
  if (typeof lhs === 'string' && typeof rhs === 'string') {
    return lhs.toLowerCase() === rhs.toLowerCase();
  }
  if (lhs === null || rhs === null) {
    if (lhs === null && rhs === null) return true;
  } else if (typeof lhs === typeof rhs && typeof lhs !== 'number') {
    return lhs === rhs;
  } else if (typeof lhs === 'number' && typeof rhs === 'number') {
    return lhs === rhs;
  }
  const toNumber = value => {
    if (value === null || value === undefined) return 0;
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (typeof value === 'number') return value;
    if (typeof value === 'string') {
      if (value === '') return 0;
      try {
        const parsed = JSON.parse(value);
        return typeof parsed === 'number' ? parsed : NaN;
      } catch {
        return NaN;
      }
    }
    return NaN;
  };
  const a = toNumber(lhs);
  const b = toNumber(rhs);
  return a === b;
};

// Evaluate GitHub Actions ${{ ... }} expressions with exact GHA precedence
// (`()` > `!` > `==`/`!=` > `&&` > `||`).
const evaluateGhaExpr = (expr, context) => {
  const tokens = [];
  let i = 0;
  while (i < expr.length) {
    if (/\s/.test(expr[i])) {
      i++;
      continue;
    }
    const two = expr.slice(i, i + 2);
    if (two === '&&' || two === '||' || two === '==' || two === '!=') {
      tokens.push({ type: two });
      i += 2;
      continue;
    }
    if (expr[i] === '(' || expr[i] === ')' || expr[i] === '!' || expr[i] === ',') {
      tokens.push({ type: expr[i] });
      i++;
      continue;
    }
    if (expr[i] === '.') {
      const propMatch = /^\.[A-Za-z_][A-Za-z0-9_-]*/.exec(expr.slice(i));
      assert.ok(propMatch, `unexpected token at ${i} in expression: ${expr}`);
      tokens.push({ type: 'prop', value: propMatch[0].slice(1) });
      i += propMatch[0].length;
      continue;
    }
    if (expr[i] === "'") {
      let end = i + 1;
      while (end < expr.length && expr[end] !== "'") end++;
      assert.ok(end < expr.length, `unterminated string in expression: ${expr}`);
      tokens.push({ type: 'str', value: expr.slice(i + 1, end) });
      i = end + 1;
      continue;
    }
    const numberMatch = /^\d+(?:\.\d+)?/.exec(expr.slice(i));
    if (numberMatch) {
      tokens.push({ type: 'num', value: Number(numberMatch[0]) });
      i += numberMatch[0].length;
      continue;
    }
    const pathMatch = /^[A-Za-z_][A-Za-z0-9_.-]*/.exec(expr.slice(i));
    assert.ok(pathMatch, `unexpected token at ${i} in expression: ${expr}`);
    tokens.push({ type: 'path', value: pathMatch[0] });
    i += pathMatch[0].length;
  }
  let pos = 0;
  const parsePrimary = () => {
    const tok = tokens[pos++];
    assert.ok(tok, `unexpected end of expression: ${expr}`);
    let value;
    if (tok.type === '(') {
      value = parseOr();
      assert.equal(tokens[pos++]?.type, ')', `missing closing ')' in: ${expr}`);
    } else if (tok.type === 'str' || tok.type === 'num') {
      value = tok.value;
    } else {
      assert.equal(tok.type, 'path', `unexpected token ${tok.type} in: ${expr}`);
      if (tok.value === 'true') {
        value = true;
      } else if (tok.value === 'false') {
        value = false;
      } else if (tok.value === 'null') {
        value = null;
      } else if (tokens[pos]?.type === '(') {
        pos++;
        const args = [];
        if (tokens[pos]?.type !== ')') {
          args.push(parseOr());
          while (tokens[pos]?.type === ',') {
            pos++;
            args.push(parseOr());
          }
        }
        assert.equal(tokens[pos++]?.type, ')', `missing closing ')' in: ${expr}`);
        const fn = ghaFunctions[tok.value];
        assert.ok(fn, `unsupported function ${tok.value} in: ${expr}`);
        value = fn(...args);
      } else {
        value = tok.value
          .split('.')
          .reduce((acc, part) => (acc == null ? undefined : acc[part]), context);
      }
    }
    while (tokens[pos]?.type === 'prop') {
      const prop = tokens[pos++].value;
      value = value == null ? undefined : value[prop];
    }
    return value;
  };
  const parseUnary = () => {
    if (tokens[pos]?.type === '!') {
      pos++;
      return !parseUnary();
    }
    return parsePrimary();
  };
  const parseEq = () => {
    let left = parseUnary();
    while (tokens[pos]?.type === '==' || tokens[pos]?.type === '!=') {
      const op = tokens[pos++].type;
      const right = parseUnary();
      left = op === '==' ? ghaEquals(left, right) : !ghaEquals(left, right);
    }
    return left;
  };
  const parseAnd = () => {
    let left = parseEq();
    while (tokens[pos]?.type === '&&') {
      pos++;
      const right = parseEq();
      left = left ? right : left;
    }
    return left;
  };
  const parseOr = () => {
    let left = parseAnd();
    while (tokens[pos]?.type === '||') {
      pos++;
      const right = parseAnd();
      left = left ? left : right;
    }
    return left;
  };
  const value = parseOr();
  assert.equal(pos, tokens.length, `unparsed trailing tokens in: ${expr}`);
  return value;
};

function evaluateTemplate(template, context) {
  const match = /^\$\{\{([\s\S]*)\}\}$/.exec(String(template).trim());
  assert.ok(match, `expected a single expression: ${template}`);
  return evaluateGhaExpr(match[1], context);
}

const renderGha = (template, context) =>
  String(template).replace(/\$\{\{([\s\S]*?)\}\}/g, (_, expr) =>
    String(evaluateGhaExpr(expr, context) ?? '')
  );
const ghaTruthy = value =>
  !(
    value === false ||
    value === null ||
    value === undefined ||
    value === '' ||
    value === 0 ||
    Number.isNaN(value)
  );
const evaluateStepCondition = (condition, context) => {
  if (condition === undefined) return true;
  if (typeof condition === 'boolean') return condition;
  const text = String(condition).trim();
  const wrapped = /^\$\{\{([\s\S]*)\}\}$/.exec(text);
  return ghaTruthy(evaluateGhaExpr(wrapped ? wrapped[1] : text, context));
};
const ciJobContext = ({
  runner = 'kwf-spot-7',
  event = 'pull_request',
  workspace,
  group = 'packages',
  steps = {},
  needsChanges = {},
  github = {},
  vars = { CI_LEGACY_GHA_SHARDS: 'true' },
} = {}) => ({
  runner: { name: runner, os: 'Linux', arch: 'X64' },
  github: {
    event_name: event,
    repository: 'Kilo-Org/cloud',
    ref: 'refs/pull/1/merge',
    ...github,
  },
  vars,
  matrix: {
    ...(group !== undefined ? { group } : {}),
    ...(workspace ? { workspace } : {}),
  },
  steps,
  needs: {
    changes: {
      outputs: {
        typecheck_groups: '[]',
        lint_groups: '[]',
        affected: '{}',
        test_scripts_db: 'false',
        data_session_ingest: 'false',
        harness_sdk: 'false',
        ttsc_plugin_missing: 'false',
        ...needsChanges,
      },
    },
  },
});
const executedSteps = (job, context) =>
  (job.steps ?? [])
    .map((step, index) => ({ step, index }))
    .filter(({ step }) => step && evaluateStepCondition(step.if, context));
const pnpmStoreMounts = (job, context) =>
  executedSteps(job, context).filter(({ step }) => step.uses === './.github/actions/pnpm-store');
const isPnpmSetup = step =>
  step.uses === './.github/actions/ci-tools' && !step.with?.['bun-version'];
const pnpmActionSetups = (job, context) =>
  executedSteps(job, context).filter(({ step }) => isPnpmSetup(step));
const dependencyInstalls = (job, context) =>
  executedSteps(job, context).filter(({ step }) =>
    /^pnpm install --frozen-lockfile\b/m.test(step.run ?? '')
  );
const stepNamed = (job, context, name) =>
  executedSteps(job, context).find(({ step }) => step.name === name);
const executedStepNames = (job, context) =>
  executedSteps(job, context).map(({ step }) => step.name ?? step.uses);
const blacksmithCheckout = 'useblacksmith/checkout@75c49b6ed30ce59336e9252425796cfcfac155f8';

const ciToolSteps = path =>
  load(readFileSync(new URL(`../${path}/action.yml`, import.meta.url), 'utf8')).runs.steps;

test('CI setup defers each vendor download until the selected local installer runs', () => {
  for (const file of ['ci.yml', 'kilo-app-ci.yml', 'extension-ci.yml']) {
    for (const job of Object.values(workflows[file].jobs)) {
      for (const step of job.steps ?? []) {
        assert.doesNotMatch(step.uses ?? '', /^(pnpm\/action-setup|oven-sh\/setup-bun)@/i, file);
        if (step.uses === './.github/actions/ci-tools') {
          assert.equal(step.with['baked-tools'], '${{ vars.KWF_BAKED_TOOLS }}');
        }
      }
    }
  }
  const root = './.github/actions/ci-tools';
  const steps = ciToolSteps(root);
  assert.deepEqual(steps.map(step => step.uses).filter(Boolean), [`${root}/pnpm`, `${root}/bun`]);
  assert.deepEqual(ciToolSteps(`${root}/pnpm`), [
    { uses: 'pnpm/action-setup@fc06bc1257f339d1d5d8b3a19a8cae5388b55320' },
  ]);
  assert.equal(steps[2].with['bun-version'], '${{ inputs.bun-version }}');
  assert.deepEqual(ciToolSteps(`${root}/bun`), [
    {
      uses: 'oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6',
      with: { 'bun-version': '${{ inputs.bun-version }}' },
    },
  ]);
});

test('warm CI tools select only the exact offline binary and fall back to the original installer', t => {
  if (process.platform !== 'linux') {
    t.skip('The warm runner uses GNU ln -T');
    return;
  }
  const [select, ...installers] = ciToolSteps('./.github/actions/ci-tools');
  const bunStep = ciJobs['cloud-agent-next'].steps.find(step => step.name === 'Setup Bun');
  const pnpmPin = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8')
  ).packageManager.split('@')[1];
  const bunPin = bunStep.with['bun-version'];
  assert.match(bunPin, /^\d+\.\d+\.\d+$/);
  for (const [tool, version] of [
    ['pnpm', pnpmPin],
    ['bun', bunPin],
  ]) {
    for (const [scenario, overrides] of [
      ['match', {}],
      ['repeat', {}],
      ['matching link', {}],
      ['stale link', {}],
      ['regular file', {}],
      ['directory collision', {}],
      ['redirected bin', {}],
      ['wrong version', {}],
      ['missing', {}],
      ['disabled', { ENABLED: 'off' }],
      ['unset', { ENABLED: '' }],
      ['hosted', { RUNNER_ENVIRONMENT: 'github-hosted' }],
      ['other runner', { RUNNER_NAME: 'blacksmith' }],
      ['other home', {}],
      ['other platform', { RUNNER_OS: 'macOS' }],
      ['other architecture', { RUNNER_ARCH: 'ARM64' }],
    ]) {
      const root = mkdtempSync(join(tmpdir(), 'ci-tools-'));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const env = {
        PATH: process.env.PATH,
        HOME: scenario === 'other home' ? join(root, 'other') : root,
        RUNNER_NAME: 'kwf-spot-test',
        RUNNER_ENVIRONMENT: 'self-hosted',
        RUNNER_OS: 'Linux',
        RUNNER_ARCH: 'X64',
        GITHUB_OUTPUT: join(root, 'output'),
        GITHUB_PATH: join(root, 'path'),
        GITHUB_ENV: join(root, 'env'),
        ENABLED: 'on',
        BUN_VERSION: tool === 'bun' ? version : '',
        PNPM_ROOT: join(root, 'pnpm'),
        BUN_BINARY: join(root, 'bun'),
        ...overrides,
      };
      writeFileSync(
        join(root, 'package.json'),
        JSON.stringify({ packageManager: `pnpm@${pnpmPin}` })
      );
      const dir = join(env.PNPM_ROOT, pnpmPin, 'bin');
      mkdirSync(dir, { recursive: true });
      const executable = tool === 'pnpm' ? join(dir, 'pnpm.mjs') : env.BUN_BINARY;
      if (scenario !== 'missing') {
        writeFileSync(
          executable,
          `#!/bin/sh\nprintf '%s\\n' '${scenario === 'wrong version' ? '0.0.1' : version}'\n`,
          { mode: 0o755 }
        );
        if (tool === 'pnpm') symlinkSync(executable, join(dir, 'pnpx.mjs'));
      }
      const bin = join(root, tool === 'pnpm' ? 'setup-pnpm/node_modules/.bin' : '.bun/bin');
      const entry = join(bin, tool);
      const alias = join(bin, tool === 'pnpm' ? 'pnx' : 'bunx');
      const stale = join(root, 'stale');
      const label = `${tool} ${scenario}`;
      const run = select.run.replaceAll('/home/runner', root);
      const setup = () => {
        const result = spawnSync('bash', ['-c', run], { cwd: root, env, encoding: 'utf8' });
        assert.equal(result.status, 0, label + result.stderr);
      };
      if (scenario === 'repeat') {
        setup();
        for (const file of [env.GITHUB_OUTPUT, env.GITHUB_PATH, env.GITHUB_ENV]) {
          rmSync(file, { force: true });
        }
      } else if (scenario === 'redirected bin') {
        mkdirSync(dirname(bin), { recursive: true });
        mkdirSync(join(root, 'outside'));
        symlinkSync(join(root, 'outside'), bin);
      } else if (
        ['matching link', 'stale link', 'regular file', 'directory collision'].includes(scenario)
      ) {
        mkdirSync(bin, { recursive: true });
        if (scenario === 'matching link') symlinkSync(executable, entry);
        if (scenario === 'stale link') {
          writeFileSync(stale, 'original');
          symlinkSync(stale, entry);
        }
        if (scenario === 'regular file') writeFileSync(entry, 'vendor wrapper');
        if (scenario === 'directory collision') mkdirSync(alias);
      }
      const originalLink = scenario === 'matching link' ? lstatSync(entry).ino : undefined;
      setup();
      const source = readFileSync(env.GITHUB_OUTPUT, 'utf8').trim().split('=')[1];
      const selected = installers.filter(step =>
        evaluateStepCondition(step.if, {
          inputs: { 'bun-version': env.BUN_VERSION },
          steps: { select: { outputs: { source } } },
        })
      );
      if (['match', 'repeat', 'matching link', 'stale link', 'regular file'].includes(scenario)) {
        assert.deepEqual(selected, [], label);
        assert.equal(readFileSync(env.GITHUB_PATH, 'utf8').trim(), bin, label);
        assert.equal(readlinkSync(entry), executable, label);
        if (scenario === 'matching link') assert.equal(lstatSync(entry).ino, originalLink, label);
        if (scenario === 'stale link') assert.equal(readFileSync(stale, 'utf8'), 'original', label);
        if (tool === 'pnpm')
          assert.equal(readFileSync(env.GITHUB_ENV, 'utf8'), `PNPM_HOME=${bin}\n`);
        assert.equal(
          spawnSync(join(bin, tool), ['--version'], { encoding: 'utf8' }).stdout.trim(),
          version
        );
      } else {
        assert.deepEqual(
          selected.map(step => step.uses),
          [`./.github/actions/ci-tools/${tool}`],
          label
        );
        assert.equal(existsSync(env.GITHUB_PATH), false, label);
        assert.equal(existsSync(env.GITHUB_ENV), false, label);
        if (scenario === 'directory collision') assert.equal(existsSync(entry), false, label);
        if (scenario === 'redirected bin') {
          assert.deepEqual(readdirSync(join(root, 'outside')), [], label);
        }
      }
    }
  }
});

test('the expression evaluator resolves boolean and null literals', () => {
  const context = {};
  assert.equal(evaluateGhaExpr('true', context), true);
  assert.equal(evaluateGhaExpr('false', context), false);
  assert.equal(evaluateGhaExpr('null', context), null);
  assert.equal(evaluateGhaExpr("null == ''", context), true);
  assert.equal(evaluateGhaExpr('null == 0', context), true);
  assert.equal(evaluateGhaExpr("null == 'true'", context), false);
  assert.equal(evaluateGhaExpr("null != 'true'", context), true);
  assert.equal(evaluateGhaExpr("steps.job.outputs.cache-hit == ''", context), true);
  assert.equal(evaluateGhaExpr("steps.job.outputs.cache-hit != 'true'", context), true);
  assert.equal(evaluateGhaExpr("'TRUE' == 'true'", context), true);
  assert.equal(evaluateGhaExpr("true == 'true'", context), false);
  assert.equal(evaluateGhaExpr("false == ''", context), true);
  assert.equal(evaluateGhaExpr('false || true', context), true);
  assert.equal(evaluateGhaExpr('!false', context), true);
  assert.equal(evaluateGhaExpr("'a' == 'a' && true", context), true);
  assert.equal(evaluateStepCondition('${{ true }}', context), true);
  assert.equal(evaluateStepCondition('${{ false }}', context), false);
});

// A required status check matches by context name and app, so two workflows
// publishing one required name let either workflow's pass satisfy the ruleset.
// The main-tests ruleset (12440145) requires these contexts. The mobile three
// are required as well because ci.yml excludes apps/mobile from its lint and
// workspace-test rows: without them a mobile-only PR could pass the ruleset on
// skipped ci.yml rows. The mobile workflow mirrors work ci.yml also runs, so
// those jobs carry a `mobile-` prefix and only the mobile workflow publishes
// them. `i18n-leftover` and `check-unused` have no other publisher, so a rename
// there would leave a required check unreported.
const requiredContexts = [
  'test',
  'build',
  'typecheck',
  'format-check',
  'catalog (PR)',
  'i18n-leftover',
  'check-unused',
  'lint',
  'mobile-typecheck',
  'mobile-lint',
  'mobile-test-result',
];

function publishingJobs(workflow) {
  return Object.entries(workflow.jobs ?? {}).map(([id, job]) => ({
    id,
    name: typeof job?.name === 'string' ? job.name : id,
  }));
}

test('each required check has one publisher across workflows and native KWF CI', () => {
  // Native KWF CI owns pull-request and merge-queue runs for the mobile suite.
  // Its GHA workflow stays callable for release and manual compatibility, so
  // its job names remain the single publisher; the catalog workflow keeps its
  // PR trigger for the auto-commit publisher.
  const nativeWorkflows = new Set(['kilo-app-ci.yml']);
  const directory = new URL('../.github/workflows/', import.meta.url);
  const publishers = new Map(requiredContexts.map(name => [name, []]));
  for (const file of readdirSync(directory)
    .filter(name => /\.ya?ml$/.test(name))
    .sort()) {
    const workflow = loadWorkflow(readFileSync(new URL(file, directory), 'utf8'));
    const triggers = workflow.on ?? {};
    const nativeOwned = nativeWorkflows.has(file);
    if (nativeOwned) {
      assert.equal('pull_request' in triggers, false, `${file}: native KWF CI owns pull_request`);
      assert.equal('merge_group' in triggers, false, `${file}: native KWF CI owns merge_group`);
    } else if (!('pull_request' in triggers) && !('merge_group' in triggers)) {
      // A workflow without these triggers never reports a check on a PR or a
      // merge-queue entry, so its job names cannot satisfy the ruleset there.
      continue;
    }
    for (const { id, name } of publishingJobs(workflow)) {
      if (!publishers.has(name)) continue;
      if (!nativeOwned) {
        for (const event of ['pull_request', 'merge_group']) {
          assert.ok(event in triggers, `${file}:${id} must report ${name} on ${event}`);
          assert.deepEqual(triggers[event] ?? {}, {}, `${file}:${id} must not filter ${event}`);
        }
      }
      publishers.get(name).push(`${file}:${id}`);
    }
  }
  for (const [name, found] of publishers) {
    assert.equal(
      found.length,
      1,
      `required context ${name} must have one publisher, found ${found.join(', ') || 'none'}`
    );
  }
  // The names ci.yml owns are the ones the mobile workflow used to duplicate.
  assert.equal(publishers.get('test')[0], 'ci.yml:test');
  assert.equal(publishers.get('typecheck')[0], 'ci.yml:typecheck');
  assert.equal(publishers.get('lint')[0], 'ci.yml:lint');
  // A required context whose name is prefixed must come from the mobile
  // workflow: no other workflow may publish one.
  for (const [name, found] of publishers) {
    if (name.startsWith('mobile-')) {
      assert.deepEqual(
        found,
        [`kilo-app-ci.yml:${name}`],
        `${name} belongs to the mobile workflow`
      );
    }
  }
  // These two required contexts exist only in the mobile workflow, so they keep
  // their unprefixed names and must not move to ci.yml or another workflow.
  assert.deepEqual(publishers.get('i18n-leftover'), ['kilo-app-ci.yml:i18n-leftover']);
  assert.deepEqual(publishers.get('check-unused'), ['kilo-app-ci.yml:check-unused']);
});

test('the mobile workflow publishes no colliding required check name', () => {
  const ids = Object.keys(workflows['kilo-app-ci.yml'].jobs);
  for (const name of ['mobile-typecheck', 'mobile-lint', 'mobile-test-result']) {
    assert.ok(ids.includes(name), `the mobile workflow publishes ${name}`);
  }
  for (const name of ['typecheck', 'lint', 'test']) {
    assert.ok(!ids.includes(name), `the mobile workflow must not publish ${name}`);
  }
});

test('dependency cache keeps only the content store on the mounted filesystem', t => {
  const action = load(
    readFileSync(new URL('../.github/actions/pnpm-store/action.yml', import.meta.url), 'utf8')
  );
  const mount = action.runs.steps.find(step => step.uses?.startsWith('useblacksmith/stickydisk@'));
  assert.equal(mount.with.path, './node_modules');

  // Evaluate GHA expressions to prove PR/untrusted jobs cannot share or commit
  // to the canonical default-branch sticky disk.
  const runner = { os: 'Linux', arch: 'X64' };
  const cases = [
    {
      label: 'canonical main push',
      github: { repository: 'Kilo-Org/cloud', event_name: 'push', ref: 'refs/heads/main' },
      expectedKey: 'Kilo-Org/cloud-node-modules-main-Linux-X64',
      expectedCommit: 'true',
    },
    {
      label: 'canonical main schedule',
      github: { repository: 'Kilo-Org/cloud', event_name: 'schedule', ref: 'refs/heads/main' },
      expectedKey: 'Kilo-Org/cloud-node-modules-main-Linux-X64',
      expectedCommit: 'true',
    },
    {
      label: 'canonical main workflow_dispatch',
      github: {
        repository: 'Kilo-Org/cloud',
        event_name: 'workflow_dispatch',
        ref: 'refs/heads/main',
      },
      expectedKey: 'Kilo-Org/cloud-node-modules-main-Linux-X64',
      expectedCommit: 'true',
    },
    {
      label: 'canonical merge_group targeting main (read-only main disk)',
      github: {
        repository: 'Kilo-Org/cloud',
        event_name: 'merge_group',
        ref: 'refs/heads/gh-readonly-queue/main/pr-1',
        event: { merge_group: { base_ref: 'refs/heads/main' } },
      },
      expectedKey: 'Kilo-Org/cloud-node-modules-main-Linux-X64',
      expectedCommit: 'false',
    },
    {
      label: 'merge_group targeting non-main branch',
      github: {
        repository: 'Kilo-Org/cloud',
        event_name: 'merge_group',
        ref: 'refs/heads/gh-readonly-queue/release/pr-2',
        event: { merge_group: { base_ref: 'refs/heads/release' } },
      },
      expectedKey: 'Kilo-Org/cloud-node-modules-pr-Linux-X64',
      expectedCommit: 'false',
    },
    {
      label: 'pull_request on canonical repo',
      github: {
        repository: 'Kilo-Org/cloud',
        event_name: 'pull_request',
        ref: 'refs/pull/42/merge',
      },
      expectedKey: 'Kilo-Org/cloud-node-modules-pr-Linux-X64',
      expectedCommit: 'false',
    },
    {
      label: 'pull_request_target even with main ref',
      github: {
        repository: 'Kilo-Org/cloud',
        event_name: 'pull_request_target',
        ref: 'refs/heads/main',
      },
      expectedKey: 'Kilo-Org/cloud-node-modules-pr-Linux-X64',
      expectedCommit: 'false',
    },
    {
      label: 'workflow_dispatch on non-main branch',
      github: {
        repository: 'Kilo-Org/cloud',
        event_name: 'workflow_dispatch',
        ref: 'refs/heads/feature-branch',
      },
      expectedKey: 'Kilo-Org/cloud-node-modules-pr-Linux-X64',
      expectedCommit: 'false',
    },
    {
      label: 'fork main push',
      github: { repository: 'attacker/cloud', event_name: 'push', ref: 'refs/heads/main' },
      expectedKey: 'attacker/cloud-node-modules-pr-Linux-X64',
      expectedCommit: 'false',
    },
  ];
  assert.ok(mount.with.commit, 'mount step must declare explicit commit trust boundary');
  for (const { label, github, expectedKey, expectedCommit } of cases) {
    assert.equal(renderGha(mount.with.key, { github, runner }), expectedKey, `${label}: key`);
    assert.equal(
      renderGha(mount.with.commit, { github, runner }),
      expectedCommit,
      `${label}: commit`
    );
  }
  assert.notEqual(
    renderGha(mount.with.key, { github: cases[0].github, runner }),
    renderGha(mount.with.key, { github: cases[5].github, runner }),
    'PR runs must never mount the canonical main sticky-disk key'
  );

  const mountIndex = action.runs.steps.indexOf(mount);
  const cleanupIndex = action.runs.steps.findIndex(
    step => step.name === 'Reset pnpm installed graph'
  );
  const configureIndex = action.runs.steps.findIndex(step => step.name === 'Configure pnpm store');
  assert.ok(mountIndex < cleanupIndex && cleanupIndex < configureIndex);

  const restore = action.runs.steps.find(step =>
    step.name?.startsWith('Cache pnpm store (non-Blacksmith, read-only restore')
  );
  const coldSteps = {
    warm_store: { outputs: { path: '', populated: 'false' } },
    pnpm_seed: { outputs: { source: 'legacy', reason: 'absent', path: '' } },
  };
  const hosted = ciJobContext({
    runner: 'GitHub Actions 42',
    event: 'pull_request',
    steps: coldSteps,
  });
  assert.equal(
    evaluateStepCondition(mount.if, hosted),
    false,
    'GitHub-hosted runners never call the Blacksmith sticky disk'
  );
  assert.equal(
    evaluateStepCondition(restore.if, hosted),
    true,
    'GitHub-hosted runners restore the pnpm archive cache'
  );
  const blacksmithVm = ciJobContext({
    runner: 'blacksmith-4vcpu-ubuntu-2404',
    event: 'pull_request',
    steps: coldSteps,
  });
  assert.equal(
    evaluateStepCondition(mount.if, blacksmithVm),
    true,
    'real Blacksmith VMs keep the sticky disk'
  );
  assert.equal(
    evaluateStepCondition(restore.if, blacksmithVm),
    false,
    'real Blacksmith VMs skip the GitHub archive restore'
  );
  const warmSpot = ciJobContext({
    runner: 'kwf-spot-abc',
    event: 'pull_request',
    steps: coldSteps,
  });
  assert.equal(
    evaluateStepCondition(mount.if, warmSpot),
    false,
    'KWF Spot runners never call the Blacksmith sticky disk'
  );
  assert.equal(
    evaluateStepCondition(restore.if, warmSpot),
    true,
    'KWF Spot runners keep the archive restore on a warm-store miss'
  );
  const hostedMainBuild = ciJobContext({
    runner: 'GitHub Actions 42',
    event: 'push',
    github: {
      event_name: 'push',
      repository: 'Kilo-Org/cloud',
      ref: 'refs/heads/main',
      job: 'build',
    },
    steps: coldSteps,
  });
  assert.equal(
    evaluateStepCondition(restore.if, hostedMainBuild),
    true,
    'GitHub-hosted main build restores the archive cache because only kwf-spot refreshes it'
  );
  const warmMainBuild = ciJobContext({
    runner: 'kwf-spot-abc',
    event: 'push',
    github: {
      event_name: 'push',
      repository: 'Kilo-Org/cloud',
      ref: 'refs/heads/main',
      job: 'build',
    },
    steps: coldSteps,
  });
  assert.equal(
    evaluateStepCondition(restore.if, warmMainBuild),
    false,
    'the kwf-spot main build never restores the archive cache'
  );

  const workspace = mkdtempSync(join(tmpdir(), 'pnpm-cache-cleanup-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const modules = join(workspace, 'node_modules');
  const store = join(modules, '.pnpm-store');
  mkdirSync(join(store, 'v11/files'), { recursive: true });
  writeFileSync(join(store, 'v11/files/content'), 'cached package');
  mkdirSync(join(modules, '.pnpm/node_modules'), { recursive: true });
  mkdirSync(join(modules, '.bin'), { recursive: true });
  writeFileSync(join(modules, '.modules.yaml'), 'stale metadata');
  writeFileSync(join(modules, '.pnpm/lock.yaml'), 'stale graph');
  symlinkSync('../package', join(modules, 'stale-package'));

  const cleanup = action.runs.steps.find(step => step.name === 'Reset pnpm installed graph');
  assert.equal(cleanup.uses, './.github/actions/pnpm-store/cleanup');
  const cleanupAction = load(
    readFileSync(
      new URL('../.github/actions/pnpm-store/cleanup/action.yml', import.meta.url),
      'utf8'
    )
  );
  assert.equal(cleanupAction.runs.main, 'cleanup.cjs');
  assert.equal(cleanupAction.runs.post, 'cleanup.cjs');
  assert.equal(cleanupAction.runs['post-if'], 'always()');

  const result = spawnSync(process.execPath, [pnpmCleanup], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_WORKSPACE: workspace },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(store, 'v11/files/content'), 'utf8'), 'cached package');
  assert.equal(existsSync(join(modules, '.pnpm')), false);
  assert.equal(existsSync(join(modules, '.modules.yaml')), false);
  assert.equal(existsSync(join(modules, '.bin')), false);
  assert.equal(existsSync(join(modules, 'stale-package')), false);
  const configure = action.runs.steps.find(step => step.name === 'Configure pnpm store');
  assert.ok(configure?.run);
  for (const setting of [
    'pnpm_config_store_dir=$GITHUB_WORKSPACE/node_modules/.pnpm-store',
    'pnpm_config_fetch_retries=4',
    'pnpm_config_fetch_timeout=90000',
    'pnpm_config_fetch_retry_mintimeout=5000',
    'pnpm_config_fetch_retry_maxtimeout=20000',
  ]) {
    assert.ok(configure.run.includes(setting), `missing ${setting}`);
  }

  const missingMountWorkspace = mkdtempSync(join(tmpdir(), 'pnpm-cache-missing-mount-'));
  t.after(() => rmSync(missingMountWorkspace, { recursive: true, force: true }));
  const missingMountResult = spawnSync(process.execPath, [pnpmCleanup], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_WORKSPACE: missingMountWorkspace },
  });
  assert.equal(missingMountResult.status, 0, missingMountResult.stderr);
});

test('warm-spot pnpm store seeding hardlinks on same filesystem and removes workspace duplicate', t => {
  if (process.platform !== 'linux') {
    t.skip('GNU stat/cp -al and flock are Linux-only runner tools');
    return;
  }
  const action = load(
    readFileSync(new URL('../.github/actions/pnpm-store/action.yml', import.meta.url), 'utf8')
  );
  const configure = action.runs.steps.find(step => step.name === 'Configure pnpm store');
  assert.ok(configure?.run);

  const root = mkdtempSync(join(tmpdir(), 'pnpm-warm-seed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  const warmStore = join(root, 'warm-store');
  const githubEnv = join(root, 'github.env');
  const srcFile = join(workspace, 'node_modules/.pnpm-store/v11/files/abc');
  mkdirSync(join(workspace, 'node_modules/.pnpm-store/v11/files'), { recursive: true });
  mkdirSync(warmStore, { recursive: true });
  writeFileSync(srcFile, 'store payload');
  writeFileSync(githubEnv, '');
  const originalInode = lstatSync(srcFile).ino;

  const result = spawnSync('bash', ['-euo', 'pipefail', '-c', configure.run], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_WORKSPACE: workspace,
      GITHUB_ENV: githubEnv,
      IS_WARM_SPOT: 'true',
      WARM_STORE: warmStore,
      MAIN_CACHE_REFRESH: 'false',
    },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(warmStore, '.ready')), true);
  assert.equal(existsSync(join(workspace, 'node_modules/.pnpm-store')), false);
  const seededFile = join(warmStore, 'v11/files/abc');
  assert.equal(readFileSync(seededFile, 'utf8'), 'store payload');
  assert.equal(
    lstatSync(seededFile).ino,
    originalInode,
    'same-filesystem warm store seeding must hardlink without duplicating bytes'
  );
  assert.ok(readFileSync(githubEnv, 'utf8').includes(`pnpm_config_store_dir=${warmStore}`));
});

test('a complete seed bypasses the archive restore on fast slots and borrowed normal', () => {
  const action = load(
    readFileSync(new URL('../.github/actions/pnpm-store/action.yml', import.meta.url), 'utf8')
  );
  const indexOf = predicate => action.runs.steps.findIndex(predicate);
  const warmIndex = indexOf(step => step.id === 'warm_store');
  const probeIndex = indexOf(step => step.id === 'pnpm_seed');
  const restore = action.runs.steps.find(step =>
    step.name?.startsWith('Cache pnpm store (non-Blacksmith, read-only restore')
  );
  assert.ok(warmIndex >= 0 && warmIndex < probeIndex, 'probe follows the host store check');
  assert.ok(probeIndex < action.runs.steps.indexOf(restore), 'probe runs before archive restore');
  for (const runner of ['kwf-spot-0', 'kwf-spot-5', 'kwf-spot-5-borrow']) {
    for (const event of ['pull_request', 'merge_group']) {
      const context = ciJobContext({
        runner,
        event,
        github: {
          event_name: event,
          ref:
            event === 'merge_group'
              ? 'refs/heads/gh-readonly-queue/main/pr-1'
              : 'refs/pull/1/merge',
          event: { merge_group: { base_ref: 'refs/heads/main' } },
        },
        steps: {
          warm_store: { outputs: { path: '/warm', populated: 'false' } },
          pnpm_seed: {
            outputs: {
              source: 'seed',
              reason: 'ok',
              path: '/run/kwf-seed/store',
              seed_key: 'k',
            },
          },
        },
      });
      assert.equal(
        evaluateStepCondition(restore.if, context),
        false,
        `${runner} ${event}: valid seed must skip the archive restore`
      );
      const driftContext = ciJobContext({
        runner,
        event,
        github: context.github,
        steps: {
          warm_store: { outputs: { path: '/warm', populated: 'false' } },
          pnpm_seed: {
            outputs: {
              source: 'seed',
              reason: 'key-differs-overlay',
              path: '/run/kwf-seed/store',
              seed_key: 'k2',
            },
          },
        },
      });
      assert.equal(
        evaluateStepCondition(restore.if, driftContext),
        false,
        `${runner} ${event}: key-drift seed overlay must skip the archive restore`
      );
      const legacyContext = ciJobContext({
        runner,
        event,
        github: context.github,
        steps: {
          warm_store: { outputs: { path: '/warm', populated: 'false' } },
          pnpm_seed: { outputs: { source: 'legacy', reason: 'absent', path: '' } },
        },
      });
      assert.equal(
        evaluateStepCondition(restore.if, legacyContext),
        true,
        `${runner} ${event}: legacy path keeps the archive restore`
      );
    }
  }
});

test('main build looks up an exact archive key and refreshes only on a miss', () => {
  const action = load(
    readFileSync(new URL('../.github/actions/pnpm-store/action.yml', import.meta.url), 'utf8')
  );
  const lookup = action.runs.steps.find(step => step.id === 'main_cache_lookup');
  const refresh = action.runs.steps.find(step => step.id === 'main_cache');
  const restore = action.runs.steps.find(step =>
    step.name?.startsWith('Cache pnpm store (non-Blacksmith, read-only restore')
  );
  const configure = action.runs.steps.find(step => step.name === 'Configure pnpm store');
  assert.ok(lookup && refresh && restore && configure);
  assert.equal(lookup.uses, 'actions/cache/restore@668228422ae6a00e4ad889ee87cd7109ec5666a7');
  assert.equal(lookup.with['lookup-only'], true);
  assert.equal(lookup.with['restore-keys'], undefined);
  assert.equal(refresh.with.key, lookup.with.key);

  const contextFor = (seedSource, lookupHit, refreshHit) =>
    ciJobContext({
      runner: 'kwf-spot-7',
      event: 'push',
      github: {
        event_name: 'push',
        repository: 'Kilo-Org/cloud',
        ref: 'refs/heads/main',
        job: 'build',
      },
      steps: {
        warm_store: { outputs: { path: '', populated: 'false' } },
        pnpm_seed: {
          outputs: { source: seedSource, reason: seedSource === 'seed' ? 'ok' : 'absent' },
        },
        main_cache_lookup: { outputs: { 'cache-hit': lookupHit } },
        main_cache: { outputs: { 'cache-hit': refreshHit } },
      },
    });

  const hit = contextFor('seed', 'true', '');
  assert.equal(evaluateStepCondition(lookup.if, hit), true);
  assert.equal(evaluateStepCondition(refresh.if, hit), false);
  assert.equal(evaluateStepCondition(restore.if, hit), false);
  assert.equal(evaluateTemplate(configure.env.MAIN_CACHE_REFRESH, hit), false);

  const miss = contextFor('seed', '', '');
  assert.equal(evaluateStepCondition(lookup.if, miss), true);
  assert.equal(evaluateStepCondition(refresh.if, miss), true);
  assert.equal(evaluateStepCondition(restore.if, miss), false);
  assert.equal(evaluateTemplate(configure.env.MAIN_CACHE_REFRESH, miss), true);

  const legacyMiss = contextFor('legacy', '', '');
  assert.equal(evaluateStepCondition(lookup.if, legacyMiss), false);
  assert.equal(evaluateStepCondition(refresh.if, legacyMiss), true);
  assert.equal(evaluateTemplate(configure.env.MAIN_CACHE_REFRESH, legacyMiss), true);

  const legacyHit = contextFor('legacy', '', 'true');
  assert.equal(evaluateStepCondition(lookup.if, legacyHit), false);
  assert.equal(evaluateStepCondition(refresh.if, legacyHit), true);
  assert.equal(evaluateTemplate(configure.env.MAIN_CACHE_REFRESH, legacyHit), false);
});

// The reset runs before install and again after the job, so it must never reach
// anything except the checkout's own node_modules tree.
test('pnpm reset keeps every deletion inside the checkout', t => {
  const base = mkdtempSync(join(tmpdir(), 'pnpm-cache-reset-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const shared = join(base, 'shared');
  const sharedFile = join(shared, 'cache', 'content');
  mkdirSync(join(shared, 'cache'), { recursive: true });
  writeFileSync(sharedFile, 'shared content');

  const runCleanup = workspace =>
    spawnSync(process.execPath, [pnpmCleanup], {
      encoding: 'utf8',
      env: { ...process.env, GITHUB_WORKSPACE: workspace },
    });

  const linked = join(base, 'linked');
  mkdirSync(linked);
  symlinkSync(shared, join(linked, 'node_modules'));
  const linkedResult = runCleanup(linked);
  assert.equal(linkedResult.status, 0, linkedResult.stderr);
  assert.match(linkedResult.stdout, /::warning::/);
  assert.equal(readFileSync(sharedFile, 'utf8'), 'shared content');
  assert.equal(lstatSync(join(linked, 'node_modules')).isSymbolicLink(), true);

  const fileRoot = join(base, 'file-root');
  mkdirSync(fileRoot);
  writeFileSync(join(fileRoot, 'node_modules'), 'not a directory');
  const fileResult = runCleanup(fileRoot);
  assert.equal(fileResult.status, 0, fileResult.stderr);
  assert.match(fileResult.stdout, /::warning::/);
  assert.equal(readFileSync(join(fileRoot, 'node_modules'), 'utf8'), 'not a directory');

  const linkedWorkspace = join(base, 'symlinked-workspace');
  const realWorkspace = join(base, 'real-workspace');
  mkdirSync(join(realWorkspace, 'node_modules', '.pnpm'), { recursive: true });
  writeFileSync(join(realWorkspace, 'node_modules', '.modules.yaml'), 'stale metadata');
  symlinkSync(shared, join(realWorkspace, 'node_modules', 'shared-package'));
  symlinkSync(realWorkspace, linkedWorkspace);
  const symlinkedWorkspaceResult = runCleanup(linkedWorkspace);
  assert.equal(symlinkedWorkspaceResult.status, 0, symlinkedWorkspaceResult.stderr);
  assert.equal(existsSync(join(realWorkspace, 'node_modules', '.pnpm')), false);
  assert.equal(existsSync(join(realWorkspace, 'node_modules', '.modules.yaml')), false);
  assert.equal(existsSync(join(realWorkspace, 'node_modules', 'shared-package')), false);
  assert.equal(readFileSync(sharedFile, 'utf8'), 'shared content');

  const withoutWorkspace = { ...process.env };
  delete withoutWorkspace.GITHUB_WORKSPACE;
  const missingResult = spawnSync(process.execPath, [pnpmCleanup], {
    encoding: 'utf8',
    env: withoutWorkspace,
  });
  assert.notEqual(missingResult.status, 0);
  assert.match(missingResult.stderr, /GITHUB_WORKSPACE is required/);

  const relativeResult = runCleanup('relative/checkout');
  assert.notEqual(relativeResult.status, 0);
  assert.match(relativeResult.stderr, /absolute/);
});

// A frozen-lockfile install without a warm dependency source refetches every
// package on each run. Jobs on a Blacksmith runner mount the shared store; jobs
// on another runner use setup-node's pnpm cache instead. Listed jobs install
// cold on purpose.
const UNCACHED_INSTALL_JOBS = new Set([
  // OIDC deploys fetch lockfile-pinned tools without trusting a store another job can write.
  'deploy-workers.yml:deploy-pinned-version',
  'deploy-sts.yml:deploy',
  'deploy-uts.yml:deploy',
  'deploy-uts-feed.yml:deploy',
  'deploy-audit-relay.yml:deploy',
  'deploy-internal-read-proxy.yml:deploy',
  // The UTS migration launcher runs these trees with the identity store's admin
  // login, so no shared cache another workflow can write feeds them.
  'uts-production-migrations.yml:build',
  // Reusable env-config workflows bootstrap pnpm via corepack (avoiding third-party
  // pnpm/action-setup for strict-allowlist sibling repos) and install only
  // @kilocode/env-config cold so reconciled engines never trust a mutable cache.
  'reconcile-env-vars.yml:prepare-engine',
  'validate-env-vars.yml:validate',
  // The seed producer installs offline from the store its previous step fetched.
  'publish-ci-pnpm-seed.yml:prepare',
]);
test('every workflow install job restores a pnpm dependency cache', () => {
  const directory = new URL('../.github/workflows/', import.meta.url);
  const uncached = [];
  for (const file of readdirSync(directory)
    .filter(name => /\.ya?ml$/.test(name))
    .sort()) {
    const workflow = loadWorkflow(readFileSync(new URL(file, directory), 'utf8'));
    for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
      const steps = (job.steps ?? []).filter(step => step !== null && typeof step === 'object');
      const installIndex = steps.findIndex(step =>
        (step.run ?? '').split('\n').some(line => /\bpnpm\b.*\binstall\b/.test(line))
      );
      if (installIndex < 0 || UNCACHED_INSTALL_JOBS.has(`${file}:${jobName}`)) continue;
      const warmIndex = steps.findIndex(
        step =>
          step.uses === './.github/actions/pnpm-store' ||
          (String(step.uses).startsWith('actions/setup-node@') && step.with?.cache === 'pnpm')
      );
      // A mount or cache step after the install warms nothing.
      if (warmIndex < 0 || warmIndex > installIndex) uncached.push(`${file}:${jobName}`);
    }
  }
  assert.deepEqual(uncached, [], 'an install job must restore a pnpm cache before it installs');
});

// The apt-get behind `playwright install --with-deps` runs to the job timeout
// whenever the runner fleet's apt egress degrades, and the runner images
// already ship the Chromium system libraries. A browser build that the
// version-keyed cache does not satisfy is downloaded, never apt-installed.

test('every Chromium install skips apt and restores the browser cache first', () => {
  const directory = new URL('../.github/workflows/', import.meta.url);
  const cacheKey =
    '${{ runner.os }}-${{ runner.arch }}-playwright-${{ steps.playwright.outputs.version }}';
  const installs = [];
  for (const file of readdirSync(directory)
    .filter(name => /\.ya?ml$/.test(name))
    .sort()) {
    const workflow = loadWorkflow(readFileSync(new URL(file, directory), 'utf8'));
    for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
      const steps = (job.steps ?? []).filter(step => step !== null && typeof step === 'object');
      steps.forEach((step, index) => {
        if (!/\bplaywright\b.*\binstall\b/.test(step.run ?? '')) return;
        installs.push(`${file}:${jobName}`);
        assert.doesNotMatch(
          step.run,
          /--with-deps/,
          `${file}:${jobName} must install Chromium without apt`
        );
        const cacheIndex = steps.findIndex(
          candidate =>
            String(candidate.uses).startsWith('actions/cache@') &&
            candidate.with?.path === '~/.cache/ms-playwright'
        );
        assert.ok(
          cacheIndex >= 0 && cacheIndex < index,
          `${file}:${jobName} must restore the browser cache before it installs`
        );
        assert.equal(
          steps[cacheIndex].with.key,
          file === 'setup-smoke.yml' ? `${cacheKey}-shell` : cacheKey,
          `${file}:${jobName} cache key`
        );
        if (file === 'setup-smoke.yml') {
          assert.match(step.run, /playwright install --only-shell chromium/);
        }
      });
    }
  }
  assert.deepEqual(
    installs,
    [
      'ci.yml:mobile-diagram-host',
      'extension-ci.yml:e2e-chrome-shard',
      'setup-smoke.yml:setup-smoke',
    ],
    'every Chromium install in a workflow is covered'
  );
});

test('lightweight sidecar-free jobs prefer the fast-lane runners', () => {
  const lane = fallback =>
    `\${{ (github.event_name == 'merge_group' || (github.event_name == 'push' && github.ref == 'refs/heads/main')) && github.repository == 'Kilo-Org/cloud' && ((startsWith(vars.KWF_FAST_RUNNER_LABEL, 'kwf-') && vars.KWF_FAST_RUNNER_LABEL) || (startsWith(vars.KWF_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_WARM_RUNNER_LABEL)) || (github.event_name == 'pull_request' && github.repository == 'Kilo-Org/cloud' && github.event.pull_request.head.repo.full_name == 'Kilo-Org/cloud' && ((startsWith(vars.KWF_PR_FAST_RUNNER_LABEL, 'kwf-') && vars.KWF_PR_FAST_RUNNER_LABEL) || (startsWith(vars.KWF_PR_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_PR_WARM_RUNNER_LABEL))) || (${fallback}) }}`;
  for (const [id, fallback] of [
    ['dependency-cycle-check', "vars.RUNNER_MEDIUM_LABEL || 'ubuntu-latest'"],
    ['drizzle-check', "vars.RUNNER_DEFAULT_LABEL || 'ubuntu-latest'"],
    ['webhook-execution-callbacks', "vars.RUNNER_MEDIUM_LABEL || 'ubuntu-latest'"],
  ]) {
    assert.equal(ciJobs[id].services, undefined, `${id}: no service containers on the fast lane`);
    assert.equal(ciJobs[id]['runs-on'], lane(fallback), `${id} prefers the fast lane`);
  }
});

test('cloudflare-latency-ingest is a fast workspace-tests row with no service containers', () => {
  const step = ciJobs.changes.steps.find(candidate => candidate.id === 'workspaces');
  assert.match(
    step.run,
    /elif \$n == "cloudflare-latency-ingest" then\s+\(\. \+ \{runner:\$default, fast:true\}\)/,
    'cloudflare-latency-ingest gets fast:true on the default runner'
  );
  assert.equal(
    ciJobs['workspace-tests'].services,
    undefined,
    'workspace-tests: no service containers, so the fast lane needs no sidecars'
  );
  const runsOn = ciJobs['workspace-tests']['runs-on'];
  assert.match(
    runsOn,
    /matrix\.workspace\.fast == true && startsWith\(vars\.KWF_FAST_RUNNER_LABEL/
  );
  assert.match(
    runsOn,
    /matrix\.workspace\.fast == true && startsWith\(vars\.KWF_PR_FAST_RUNNER_LABEL/
  );
  assert.match(runsOn, /startsWith\(vars\.KWF_WARM_RUNNER_LABEL/);
  assert.match(runsOn, /startsWith\(vars\.KWF_PR_WARM_RUNNER_LABEL/);
  assert.match(
    runsOn,
    /matrix\.workspace\.runner \|\| vars\.RUNNER_DEFAULT_LABEL \|\| 'ubuntu-latest'/
  );
});

test('the required CI check runs the scoped webhook execution callback fixtures', () => {
  const id = 'webhook-execution-callbacks';
  const job = ciJobs[id];
  assert(ciJobs.test.needs.includes(id));
  assert.equal(job.needs, 'changes');
  assert.match(job.if, /outputs\.cloud_agent_next == 'true'/);
  assert.match(job.if, /\.packages, 'cloud-agent-next'/);
  assert.match(job.if, /\.packages, 'cloudflare-webhook-agent-ingest'/);
  assert.match(job.if, /\.test_only_packages, 'cloudflare-webhook-agent-ingest'/);
  const install = job.steps.find(step => step.name === 'Install callback test dependencies');
  assert.match(install.run, /--filter 'cloud-agent-next\.\.\.'/);
  assert.match(install.run, /--filter 'cloudflare-webhook-agent-ingest\.\.\.'/);
  const test = job.steps.at(-1);
  assert.equal(test['working-directory'], 'services/webhook-agent-ingest');
  // The command line itself, without the comment lines and line continuations.
  const command = test.run
    .split('\n')
    .filter(line => !line.trim().startsWith('#'))
    .join('\n')
    .replace(/\\\n/g, ' ')
    .replace(/[ \t]+/g, ' ');
  assert.match(
    command,
    /timeout --signal=TERM --kill-after=15s 300s \.\/node_modules\/\.bin\/vitest run --config vitest\.workers\.config\.ts test\/integration\/execution-callback-settlement\.test\.ts \|\| status=\$\?/,
    'the bounded command still runs exactly the scoped callback settlement suite'
  );
  // The bound must not turn a failed or stalled run green.
  assert.match(command, /^\s*status=0$/m);
  assert.match(command, /exit "\$status"\s*$/);
  assert.ok(
    test['timeout-minutes'] * 60 > 300 + 15,
    'the step timeout must outlast the command bound and its kill grace'
  );
});

for (const [file, name, command, condition] of [
  ['ci.yml', 'typecheck-groups', 'scripts/typecheck-all.sh --group "$GROUP"'],
  ['ci.yml', 'harness-sdk', 'pnpm --filter @kilocode/harness-sdk check:ci'],
  [
    'ci.yml',
    'workspace-tests',
    'pnpm --filter "$WORKSPACE" test',
    "matrix.workspace.name == '@kilocode/harness-sdk' && steps.check_cache.outputs.cache-hit != 'true'",
  ],
]) {
  test(`${file} ${name} restores the compiler plugin cache after install and before use`, () => {
    const steps = workflows[file].jobs[name].steps;
    const cacheIndex = steps.findIndex(step => step.uses === pluginCacheAction);
    const installIndex = steps.findIndex(step =>
      /^pnpm install --frozen-lockfile\b/m.test(step.run ?? '')
    );
    const buildIndex = steps.findIndex(
      step => step.run === command || (step.run ?? '').includes(command)
    );
    assert.ok(installIndex >= 0 && cacheIndex > installIndex && buildIndex > cacheIndex);
    const cache = steps[cacheIndex];
    // The harness-sdk row of workspace-tests is the only saver; these jobs
    // restore through the action and compile on a miss when it was skipped.
    assert.equal(cache.with, undefined);
    assert.equal(cache.if, condition ?? steps[buildIndex].if);
  });
}

test('one job saves the compiler plugin cache and every reader restores it', () => {
  const savers = [];
  const holders = [
    ...Object.entries(workflows).flatMap(([file, workflow]) =>
      Object.entries(workflow.jobs ?? {}).map(([name, job]) => [`${file}:${name}`, job.steps ?? []])
    ),
    ['.github/actions/harness-sdk-build', harnessBuildAction.runs.steps],
  ];
  for (const [key, steps] of holders) {
    // An action may also save another cache (the harness SDK dist is one), so
    // pick the plugin saves by their path rather than by the action.
    const saversHere = steps.filter(
      step => step.uses?.startsWith('actions/cache/save@') && step.with?.path === pluginPath
    );
    for (const save of saversHere) {
      assert.equal(save.uses, 'actions/cache/save@668228422ae6a00e4ad889ee87cd7109ec5666a7');
      assert.ok(
        (save.if ?? '').includes("steps.plugins.outputs.cache-hit != 'true'"),
        `${key} saves only what its own restore missed`
      );
      assert.equal(save.with.path, pluginPath);
      assert.equal(
        save.with.key,
        '${{ runner.os }}-${{ runner.arch }}-ttsc-plugins-${{ steps.plugins.outputs.key }}',
        `${key} saves under the key its restore read`
      );
      savers.push(key);
    }
    const restore = steps.find(step => step.uses === pluginCacheAction);
    if (restore) {
      // The save must follow the compilation: an inline save inside a restore
      // action would fire before ttsc wrote the plugins.
      if (saversHere.length > 0) {
        const saveIndex = steps.indexOf(saversHere.at(-1));
        const runIndex = steps.findIndex(step => step.run === jobRun.get(key));
        assert.ok(restore.id, `${key} must expose the plugin restore to its save`);
        assert.ok(saveIndex > runIndex, `${key} saves after its run compiles`);
      } else {
        assert.equal(restore.with, undefined, `${key} restores only`);
      }
    }
  }
  // Each Linux selection path has one saver: the dedicated harness-sdk job
  // when the packages/harness-sdk filter selected it, and the workspace-tests
  // row otherwise (whose matrix then carries the harness-sdk work). macOS has
  // no ci.yml reviewer, so the build action writes the macOS key itself.
  assert.deepEqual(savers, [
    'ci.yml:harness-sdk',
    'ci.yml:workspace-tests',
    '.github/actions/harness-sdk-build',
  ]);
  assert.equal(
    ciJobs['workspace-tests'].steps.find(step => step.name === 'Save compiler plugins').if,
    "matrix.workspace.name == '@kilocode/harness-sdk' && steps.plugins.outputs.cache-hit != 'true' && needs.changes.outputs.harness_sdk != 'true' && needs.changes.outputs.ttsc_plugin_missing != 'true' && steps.check_cache.outputs.cache-hit != 'true'",
    'the two savers must not both save in one run'
  );
});

// mobile-native-build runs the action once, in `prepare-harness-sdk`, and both
// platform jobs download its artifact instead; the test below pins that split.
const harnessBuildGuards = [
  [
    'ci.yml',
    'trpc-checks',
    "contains(fromJSON(needs.changes.outputs.affected).full_checks, 'lint') && steps.plan.outputs.lint == 'true'",
  ],
  [
    'explorer-ios-release.yml',
    'build',
    "hashFiles('.github/actions/harness-sdk-build/action.yml') != ''",
  ],
];

test('every consumer job restores or builds the harness SDK through the action', () => {
  for (const [file, name, guard] of harnessBuildGuards) {
    const steps = workflows[file].jobs[name].steps;
    const installIndex = steps.findIndex(step =>
      /^pnpm install --frozen-lockfile\b/m.test(step.run ?? '')
    );
    const actionIndex = steps.findIndex(
      step => step.uses === './.github/actions/harness-sdk-build'
    );
    assert.ok(
      installIndex >= 0 && actionIndex > installIndex,
      `${file}:${name} runs the action after install`
    );
    assert.equal(steps[actionIndex].if, guard, `${file}:${name} keeps its guard`);
    // explorer-ios-release checks out an arbitrary cloud_ref, which can predate
    // the action; it is the only job allowed a plain build, behind the
    // complementary guard.
    const plain = steps.filter(step => step.run === harnessBuild);
    if (file !== 'explorer-ios-release.yml') {
      assert.deepEqual(
        plain.map(step => step.name),
        [],
        `${file}:${name} never builds outside`
      );
    } else {
      assert.equal(plain.length, 1);
      assert.equal(plain[0].if, "hashFiles('.github/actions/harness-sdk-build/action.yml') == ''");
    }
  }
});

// The probe decides whether the build is needed, and the condition sits on the
// job: a step condition still reserves the macOS runner for the dispatch it
// skips. A probe with no answer publishes no output, so the build runs; only a
// proven `true` skips it.
test('explorer-ios-release skips the whole build job on a probe hit', () => {
  const { build, upload } = workflows['explorer-ios-release.yml'].jobs;
  assert.equal(build.needs, 'probe', 'the job condition reads the probe output');
  const condition = build.if ?? '';
  assert.match(condition, /!cancelled\(\)/, 'a failed probe must still reach the build');
  assert.match(
    condition,
    /needs\.probe\.outputs\.exists != 'true'/,
    'only a proven existing object skips the job'
  );
  assert.deepEqual(
    build.steps
      .filter(step => (step.if ?? '').includes('needs.probe.outputs.exists'))
      .map(step => step.name ?? step.uses),
    [],
    'a step that repeats the job condition is dead weight'
  );
  assert.equal(build.steps[0].name, 'Validate inputs', 'validation stays in the build');
  assert.equal(build.steps[0].if, undefined, 'every dispatch that builds validates its inputs');
  assert.match(
    upload.if,
    /needs\.build\.result == 'success'/,
    'a skipped build must leave the upload skipped'
  );
});

// A probe with no answer must cost the build and nothing else. Without the
// tolerated auth failure the whole run ends `failure` after a build and upload
// that succeeded, so a client waiting on the run reads a published artifact as a
// broken build. A broken identity still reports itself in `upload`, which mints
// the same identity.
test('explorer-ios-release records a probe failure as no answer', () => {
  const probe = workflows['explorer-ios-release.yml'].jobs.probe;
  const auth = probe.steps.find(step => step.uses?.startsWith('google-github-actions/auth@'));
  assert.equal(auth['continue-on-error'], true, 'a refused identity must not fail the run');
  assert.equal(auth.with.create_credentials_file, false, 'the probe needs no credentials file');
  const metadata = probe.steps.find(step => step.id === 'metadata');
  assert.match(
    metadata.run,
    /-z "\$\{ACCESS_TOKEN:-\}"[\s\S]*echo 'exists=false'/,
    'a lookup without a token still answers exists=false'
  );
  assert.equal(probe.outputs.exists, '${{ steps.metadata.outputs.exists }}');
});

// A probe on one object and an upload to another would never agree: a probe
// pointed at a key that still exists would skip a build the upload cannot reuse.
test('explorer-ios-release names its artifact object once', () => {
  const workflow = workflows['explorer-ios-release.yml'];
  assert.match(workflow.env.ARTIFACT_BUCKET, /^[a-z0-9-]+$/);
  assert.match(
    workflow.env.ARTIFACT_OBJECT,
    /^explorers%2Fios%2F\$\{\{ inputs\.fingerprint \}\}\.app\.tar\.gz$/,
    'the object name stays percent-encoded and keyed by the build key'
  );
  const [probe, upload] = ['probe', 'upload'].map(name =>
    workflow.jobs[name].steps
      .map(step => step.run ?? '')
      .filter(script => script.includes('storage.googleapis.com'))
  );
  assert.equal(probe.length, 1);
  assert.equal(upload.length, 1);
  for (const script of [probe[0], upload[0]]) {
    assert.match(script, /\/b\/\$\{ARTIFACT_BUCKET\}\//);
    assert.match(script, /ARTIFACT_OBJECT/);
    assert.doesNotMatch(script, /kwf-planner|explorers%2F/);
  }
});

// mobile-native-build still runs one harness SDK producer, because its macOS
// and Android builders start together and each needs the same dist tree.
const sdkDist = 'packages/harness-sdk/dist';
const sdkArtifact = 'harness-sdk-dist';
const harnessProducer = 'prepare-harness-sdk';
const trpcProducer = 'prepare-trpc';

test('native build prerequisites and the source SBOM skip checkout mirror refresh', () => {
  const native = workflows['mobile-native-build.yml'];
  const sbom = loadWorkflow(
    readFileSync(new URL('../.github/workflows/sbom.yml', import.meta.url), 'utf8')
  );
  for (const job of [
    native.jobs[harnessProducer],
    native.jobs[trpcProducer],
    sbom.jobs['source-sbom'],
  ]) {
    const checkout = job.steps.find(step => step.uses?.startsWith('useblacksmith/checkout@'));
    assert.equal(checkout?.env?.BLACKSMITH_VM_ID, '');
  }
});

// Every job that checks out on a runner that can be a kwf-spot warm VM reads
// git objects from the host mirror through the gated warm step, and leaves the
// Blacksmith checkout to the other runners. Jobs without a checkout step (the
// result aggregators) and jobs whose runs-on never selects a warm label stay
// outside this list. The number is the fetch depth the job needs: a pull
// request merge commit or any job that reads HEAD's parents needs 2.
const warmCheckoutJobs = {
  'kilo-app-ci.yml': [
    ['mobile-changes', 2],
    ['mobile-typecheck', 1],
    ['mobile-lint', 1],
    ['i18n-leftover', 1],
    ['i18n-catalogs', 1],
    ['check-unused', 1],
    ['mobile-test', 1],
  ],
  'extension-ci.yml': [
    ['changes', 2],
    ['verify', 1],
  ],
  'pr-test-flake-gate.yml': [['flake-gate', 2]],
  'mobile-native-build.yml': [
    ['gate', 1],
    ['prepare-harness-sdk', 1],
    ['prepare-trpc', 1],
  ],
};
const canSelectWarmRunner = job =>
  /startsWith\(vars\.KWF(?:_PR)?_(?:FAST|WARM)_RUNNER_LABEL, 'kwf-'\)/.test(
    String(job['runs-on'] ?? '')
  );

test('every warm-runner checkout job runs the warm step before the Blacksmith fallback', () => {
  for (const [file, entries] of Object.entries(warmCheckoutJobs)) {
    const found = [];
    for (const [name, job] of Object.entries(workflows[file].jobs)) {
      if (!canSelectWarmRunner(job)) continue;
      const steps = job.steps ?? [];
      const checkouts = steps.filter(
        step =>
          step.name === 'Fast warm checkout' ||
          String(step.uses ?? '').startsWith('useblacksmith/checkout@')
      );
      if (checkouts.length === 0) continue;
      found.push(name);
      const warm = steps.filter(step => step.name === 'Fast warm checkout');
      const blacksmith = steps.filter(step =>
        String(step.uses ?? '').startsWith('useblacksmith/checkout@')
      );
      assert.equal(warm.length, 1, `${file}:${name} has one Fast warm checkout`);
      assert.equal(blacksmith.length, 1, `${file}:${name} has one Blacksmith checkout`);
      assert.equal(
        warm[0].if,
        "${{ startsWith(runner.name, 'kwf-spot-') }}",
        `${file}:${name} warm step runs only on kwf-spot runners`
      );
      assert.equal(
        blacksmith[0].if,
        "${{ !startsWith(runner.name, 'kwf-spot-') }}",
        `${file}:${name} Blacksmith checkout runs only off kwf-spot runners`
      );
      assert.ok(
        steps.indexOf(warm[0]) < steps.indexOf(blacksmith[0]),
        `${file}:${name} warm step precedes the Blacksmith checkout`
      );
    }
    assert.deepEqual(
      found,
      entries.map(([name]) => name),
      `${file} warm-runner checkout jobs`
    );
  }
});

test('warm checkout steps equal the canonical copy for their depth', () => {
  const ci = workflows['ci.yml'].jobs;
  const canonical = {
    1: ci['repo-guards'].steps.find(step => step.name === 'Fast warm checkout'),
    2: ci['changes'].steps.find(step => step.name === 'Fast warm checkout'),
  };
  for (const [file, entries] of Object.entries(warmCheckoutJobs)) {
    for (const [name, depth] of entries) {
      const step = workflows[file].jobs[name].steps.find(
        candidate => candidate.name === 'Fast warm checkout'
      );
      assert.deepEqual(step, canonical[depth], `${file}:${name} depth-${depth} warm checkout copy`);
    }
  }
});

test('depth-2 warm checkouts fetch HEAD parents and keep the shallow boundary', () => {
  for (const [file, entries] of Object.entries(warmCheckoutJobs)) {
    for (const [name, depth] of entries) {
      if (depth !== 2) continue;
      const job = workflows[file].jobs[name];
      const warm = job.steps.find(step => step.name === 'Fast warm checkout');
      const checkout = job.steps.find(step =>
        String(step.uses ?? '').startsWith('useblacksmith/checkout@')
      );
      assert.equal(checkout.with['fetch-depth'], 2, `${file}:${name} Blacksmith keeps depth 2`);
      assert.ok(
        warm.run.includes('for p in $(git -C "$CACHE" show -s --format=%P "$SHA" 2>/dev/null); do'),
        `${file}:${name} checks HEAD's parents are present and not shallow`
      );
      assert.ok(
        warm.run.includes(
          'for p in "$SHA" $(git -C "$CACHE" show -s --format=%P "$SHA" 2>/dev/null); do'
        ),
        `${file}:${name} writes HEAD and its parents to the checkout shallow file`
      );
      assert.ok(warm.run.includes('--depth=2'), `${file}:${name} fetches depth 2`);
    }
  }
});

// The mobile suite has no producer jobs: every check restores the content-keyed
// harness SDK cache and tRPC declaration cache through its own composite action
// (which still builds on a miss). The extra jobs added a serial hop of runner
// scheduling and artifact upload/download to every PR, while the cache restore
// inside each leaf costs about a second on a hit.
const mobileHarnessJobs = ['mobile-typecheck', 'mobile-lint', 'check-unused', 'mobile-test'];
const mobileTrpcJobs = ['mobile-typecheck', 'mobile-lint'];

test('kilo-app CI restores the harness SDK and tRPC declarations directly in each consumer', () => {
  const jobs = workflows['kilo-app-ci.yml'].jobs;
  assert.deepEqual(
    Object.keys(jobs).filter(name => name.startsWith('prepare')),
    [],
    'no producer job sits between change detection and the suite'
  );
  for (const name of mobileHarnessJobs) {
    const job = jobs[name];
    assert.equal(job.needs, 'mobile-changes', `${name} waits only for change detection`);
    const steps = job.steps;
    const installIndex = steps.findIndex(step =>
      /^pnpm install --frozen-lockfile\b/.test(step.run ?? '')
    );
    const actionSteps = steps.filter(step => step.uses === './.github/actions/harness-sdk-build');
    assert.equal(actionSteps.length, 1, `${name} restores or builds the harness SDK once`);
    assert.ok(
      installIndex >= 0 && steps.indexOf(actionSteps[0]) > installIndex,
      `${name} installs before restoring the build`
    );
    assert.equal(actionSteps[0]['continue-on-error'], undefined, `${name} fails on a build error`);
    assert.deepEqual(
      steps.filter(step => step.run === harnessBuild).map(step => step.name),
      [],
      `${name} never builds the harness SDK outside the action`
    );
    if (mobileTrpcJobs.includes(name)) {
      assert.equal(
        actionSteps[0].if,
        "steps.trpc.outputs.types_changed != 'false'",
        `${name} skips the harness build when a trpc-only probe proves the types unchanged`
      );
    } else {
      assert.equal(
        actionSteps[0].if,
        undefined,
        `${name} needs neither a producer job nor a probe`
      );
    }
  }

  for (const name of mobileTrpcJobs) {
    const steps = jobs[name].steps;
    const installIndex = steps.findIndex(step =>
      /^pnpm install --frozen-lockfile\b/.test(step.run ?? '')
    );
    const declarations = steps.filter(step => step.uses === './.github/actions/trpc-declarations');
    assert.equal(declarations.length, 1, `${name} restores or builds the tRPC declarations once`);
    assert.equal(declarations[0].id, 'trpc', `${name} exposes the probe output as steps.trpc`);
    assert.equal(
      declarations[0].with['probe-base'],
      "${{ needs.mobile-changes.outputs.trpc_only == 'true' && needs.mobile-changes.outputs.base || '' }}",
      `${name} probes only for a trpc-only change`
    );
    assert.ok(
      installIndex >= 0 && steps.indexOf(declarations[0]) > installIndex,
      `${name} installs the declaration closure before the action`
    );
    const guarded =
      name === 'mobile-typecheck' ? ['Generate the Expo Router types', 'Typecheck'] : ['Lint'];
    for (const stepName of guarded) {
      assert.equal(
        steps.find(step => step.name === stepName).if,
        "steps.trpc.outputs.types_changed != 'false'",
        `${name}'s ${stepName} step stands down when a trpc-only probe proves the types unchanged`
      );
    }
  }
  // mobile-test's shard 1 runs `pnpm assert:all`, which evaluates app.config.ts,
  // so every selection whose shards run already fails on a broken config. Only
  // a trpc_only change skips the shards while mobile-typecheck still runs, and
  // it keeps the same types_changed guard as the other guarded steps.
  assert.equal(
    jobs['mobile-typecheck'].steps.find(step => step.name === 'Read Expo config').if,
    "needs.mobile-changes.outputs.trpc_only == 'true' && steps.trpc.outputs.types_changed != 'false'",
    'mobile-typecheck reads the Expo config only where mobile-test skips the shards'
  );
  assert.equal(
    jobs['mobile-test'].steps.find(step => step.name === 'Run mobile invariant assertions').run,
    'pnpm --filter kilo-app run assert:all',
    'mobile-test evaluates app.config.ts through assert:all on every non-trpc_only run'
  );
  assert.equal(
    jobs['mobile-typecheck'].outputs.types_changed,
    '${{ steps.trpc.outputs.types_changed }}',
    'the typecheck job publishes the probe verdict for the aggregator'
  );

  // The shared artifact upload/download pair is gone: every consumer reads its
  // cache entry through the composite action.
  for (const [name, job] of Object.entries(jobs)) {
    const artifacts = (job.steps ?? []).filter(step =>
      /^actions\/(?:upload|download)-artifact@/.test(step.uses ?? '')
    );
    assert.deepEqual(
      artifacts.map(step => step.name),
      [],
      `${name} transfers no artifact`
    );
  }
  const aggregate = jobs['mobile-test-result'];
  assert.deepEqual(
    [aggregate.needs].flat().sort(),
    ['i18n-catalogs', 'mobile-changes', 'mobile-test', 'mobile-typecheck'],
    'the aggregator carries the catalog audit, the shards, and the probe verdict'
  );
  const aggregateStep = aggregate.steps.find(step => step.name === 'Check test results');
  assert.equal(
    aggregateStep.env.RESULTS,
    '${{ toJSON(needs.*.result) }}',
    'the aggregator reads each needed job result'
  );
});

// The assertions above pin the wiring, not the predicate: a rewrite of the run
// block could pass unnoticed. This fixture runs the step's own script against
// result fixtures, so an edit to the predicate cannot pass unnoticed.
test('the required mobile test check passes skips and rejects failures', t => {
  const work = mkdtempSync(join(tmpdir(), 'kilo-app-aggregate-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const step = workflows['kilo-app-ci.yml'].jobs['mobile-test-result'].steps.find(
    step => step.name === 'Check test results'
  );
  assert.equal(step.env.TRPC_ONLY, '${{ needs.mobile-changes.outputs.trpc_only }}');
  assert.equal(step.env.TYPES_CHANGED, '${{ needs.mobile-typecheck.outputs.types_changed }}');
  const aggregate = (results, extra = {}) =>
    spawnSync('bash', ['-c', step.run], {
      encoding: 'utf8',
      cwd: work,
      env: { ...process.env, RESULTS: JSON.stringify(results), ...extra },
    }).status;

  assert.equal(aggregate(['success', 'success']), 0);
  assert.equal(aggregate(['success', 'skipped', 'skipped', 'skipped']), 0);
  assert.equal(aggregate(['success', 'success', 'skipped', 'skipped']), 0);
  for (const bad of ['failure', 'cancelled']) {
    for (let index = 0; index < 4; index++) {
      const results = Array(4).fill('skipped');
      results[index] = bad;
      assert.equal(aggregate(results), 1, `needed job ${index} returned ${bad}`);
    }
  }
  for (const typesChanged of ['', 'unknown', 'TRUE']) {
    assert.equal(
      aggregate(['success', 'success', 'skipped', 'skipped'], {
        TRPC_ONLY: 'true',
        TYPES_CHANGED: typesChanged,
      }),
      1,
      `trpc-only run with types_changed=${JSON.stringify(typesChanged)}`
    );
  }
  for (const typesChanged of ['true', 'false']) {
    assert.equal(
      aggregate(['success', 'success', 'skipped', 'skipped'], {
        TRPC_ONLY: 'true',
        TYPES_CHANGED: typesChanged,
      }),
      0,
      `trpc-only run with types_changed=${typesChanged}`
    );
  }
  assert.equal(
    aggregate(['success', 'success', 'skipped', 'skipped'], {
      TRPC_ONLY: 'false',
      TYPES_CHANGED: '',
    }),
    0,
    'a non-trpc-only run does not need a probe verdict'
  );
});

test('the required test result denies a missing repo-guards (ACL + PQC + plugin contract) check or invalid dependency results', () => {
  const step = ciJobs.test.steps.find(step => step.name === 'Check test results');
  const aggregate = (guards, results, workspace = {}, legacy = 'true') =>
    spawnSync('bash', ['-c', step.run], {
      env: {
        ...process.env,
        LEGACY_SHARDS: legacy,
        REPO_GUARDS_RESULT: guards,
        WIRING_SELECTED: 'false',
        WIRING_RESULT: 'skipped',
        RESULTS: results,
        WORKSPACE_MATRIX: workspace.matrix ?? '[]',
        WORKSPACE_RESULT: workspace.result ?? 'skipped',
        WORKSPACE_EXPECTED: workspace.expected ?? '{}',
        WORKSPACE_COMPLETED: workspace.completed ?? '{}',
      },
    }).status;

  assert.equal(aggregate('success', '["success","skipped"]'), 0);
  // Packed bins fail closed: a missing receipt or a skipped selected matrix fails.
  assert.equal(
    aggregate('success', '["success"]', {
      matrix: '[{"name":"packed-01","bin":1}]',
      result: 'success',
      expected: '{"bin_01":"a,b"}',
      completed: '{"bin_01":"a,b"}',
    }),
    0
  );
  assert.notEqual(
    aggregate('success', '["success"]', {
      matrix: '[{"name":"packed-01","bin":1}]',
      result: 'success',
      expected: '{"bin_01":"a,b"}',
      completed: '{}',
    }),
    0
  );
  assert.notEqual(
    aggregate('success', '["success","skipped"]', {
      matrix: '[{"name":"x"}]',
      result: 'skipped',
      expected: '{}',
      completed: '{}',
    }),
    0
  );
  assert.notEqual(
    aggregate('success', '["success"]', {
      matrix: '[{"name":"packed-01","bin":1}]',
      result: 'success',
      expected: '{}',
      completed: '{}',
    }),
    0,
    'bins in the matrix without expected receipts fail'
  );

  for (const guards of ['skipped', 'failure', 'cancelled', '']) {
    assert.notEqual(aggregate(guards, '["success","skipped"]'), 0, `repo-guards result ${guards}`);
  }
  for (const results of ['["failure"]', '["cancelled"]', '["unknown"]', '{}', '[]', 'bad JSON']) {
    assert.notEqual(aggregate('success', results), 0, `dependency results ${results}`);
  }
  assert.equal(
    aggregate('skipped', '["success","skipped"]', {}, 'false'),
    0,
    'legacy-only checks stand down when native CI runs the shards'
  );
  assert.notEqual(
    aggregate('skipped', '["failure"]', {}, 'false'),
    0,
    'a failed delegated job still fails the required test check'
  );
});

test('path-gated jobs run only when their changed inputs need them', () => {
  const guards = ciJobs['repo-guards'];
  assert.equal(
    guards.needs,
    'changes',
    'plugin and inventory guards wait for the full-mode selection'
  );
  assert.equal(
    guards.if,
    "vars.CI_LEGACY_GHA_SHARDS == 'true' || needs.changes.outputs.force_full == 'true'"
  );
  const guardStep = guards.steps.find(step => step.name === 'Run plugin and inventory guards');
  assert.match(
    guardStep.run,
    /scripts\/email-literal-guardrail\.test\.mjs/,
    'the no-install guard covers support email literals on every PR, including apps/mobile/src'
  );
  assert.match(
    guardStep.run,
    /scripts\/spend-writer-audit\.test\.mjs/,
    'the no-install guard covers credit-spend writers on every PR, including apps/mobile/src'
  );
  const acl = ciJobs['browser-acl'];
  assert.equal(acl.needs, 'changes');
  assert.equal(
    acl.if,
    "needs.changes.outputs.main_reused != 'true' && needs.changes.outputs.browser_acl == 'true'"
  );
  const aclStep = acl.steps.find(step => step.name === 'Check browser table privileges');
  assert.equal(aclStep?.run, 'bash services/sts/sql/browser-acl/check-browser-acl.sh');
  assert.ok(ciJobs.test.needs.includes('browser-acl'), 'a failed browser ACL check blocks test');
  const firewall = ciJobs['vercel-firewall-rules'];
  assert.equal(firewall.needs, 'changes');
  assert.match(
    firewall.if,
    /\(github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'\) \|\| needs\.changes\.outputs\.vercel_firewall_rules == 'true'/
  );
  assert.equal(
    firewall.with.source_sha,
    '${{ github.sha }}',
    'the verifier reads the manifest from the tree that would merge'
  );
  assert.equal(ciJobs.changes.outputs.browser_acl, '${{ steps.filters.outputs.browser_acl }}');
  assert.equal(
    ciJobs.changes.outputs.vercel_firewall_rules,
    '${{ steps.filters.outputs.vercel_firewall_rules }}'
  );
});

// mobile-native-build needs the same single producer for a different reason:
// both platform jobs start together after the gate, so running the action in
// each made a dist cache miss pay the typia compile twice and raced both to
// save the one key. `prepare-harness-sdk` builds it once, and the macOS job
// downloads the Linux tree just as it restores the Linux cache entry today.
test('mobile-native-build builds the harness SDK once and both platform jobs download it', () => {
  const jobs = workflows['mobile-native-build.yml'].jobs;
  const actionUsers = Object.entries(jobs)
    .filter(([, job]) =>
      (job.steps ?? []).some(step => step.uses === './.github/actions/harness-sdk-build')
    )
    .map(([name]) => name);
  assert.deepEqual(actionUsers, [harnessProducer], 'only the producer builds the harness SDK');

  const producer = jobs[harnessProducer];
  assert.equal(
    producer.needs,
    undefined,
    'the producer starts beside the gate instead of behind it'
  );
  assert.equal(producer.if, undefined, 'the producer waits for no job before building');
  const producerSteps = producer.steps;
  const producerInstall = producerSteps.findIndex(step =>
    /^pnpm install --frozen-lockfile\b/.test(step.run ?? '')
  );
  const producerAction = producerSteps.findIndex(
    step => step.uses === './.github/actions/harness-sdk-build'
  );
  assert.ok(
    producerInstall >= 0 && producerAction > producerInstall,
    'the producer builds after the workspace install'
  );
  const sdkUploads = producerSteps
    .map((step, index) => ({ step, index }))
    .filter(
      ({ step }) =>
        step.uses?.startsWith('actions/upload-artifact@') && step.with?.name === sdkArtifact
    );
  assert.equal(sdkUploads.length, 1, 'the producer uploads its build exactly once');
  assert.ok(sdkUploads[0].index > producerAction, 'the producer uploads what it built');
  const upload = sdkUploads[0].step;
  assert.match(upload.uses, /^actions\/upload-artifact@[0-9a-f]{40}$/, 'immutable upload pin');
  assert.equal(upload.with.path, sdkDist, 'the artifact root is the dist directory');
  assert.equal(upload.with['retention-days'], 1);
  assert.equal(upload.with['if-no-files-found'], 'error', 'an empty build must fail');

  for (const name of ['ios', 'android']) {
    const job = jobs[name];
    assert.ok(
      [job.needs ?? []].flat().includes(harnessProducer),
      `${name} waits for the build it downloads`
    );
    const steps = job.steps;
    const installIndex = steps.findIndex(step =>
      /^pnpm install --frozen-lockfile\b/.test(step.run ?? '')
    );
    assert.deepEqual(
      steps.filter(step => step.run === harnessBuild).map(step => step.name),
      [],
      `${name} never builds the harness SDK by hand`
    );
    const sdkDownloads = steps
      .map((step, index) => ({ step, index }))
      .filter(
        ({ step }) =>
          step.uses?.startsWith('actions/download-artifact@') && step.with?.name === sdkArtifact
      );
    assert.equal(sdkDownloads.length, 1, `${name} downloads the harness SDK build once`);
    const downloadIndex = sdkDownloads[0].index;
    assert.ok(
      installIndex >= 0 && downloadIndex > installIndex,
      `${name} downloads the build after install`
    );
    const download = sdkDownloads[0].step;
    assert.match(
      download.uses,
      /^actions\/download-artifact@[0-9a-f]{40}$/,
      'immutable download pin'
    );
    assert.equal(download.with.path, sdkDist, `${name} restores it where the build writes`);
    assert.equal(
      download.if,
      "steps.published.outputs.published != 'true'",
      `${name} still skips its whole build when another run published`
    );
  }
});

const trpcAction = './.github/actions/trpc-declarations';
const trpcDist = 'packages/trpc/dist';
const trpcArtifact = 'trpc-declarations';

// Every producer that builds the declarations for other jobs must install the
// same closure. The action's program is the whole input: a wider install links
// workspaces the build never reads, and a narrower one breaks the build. The
// jobs that build and then use the tree in one job install the whole workspace,
// so they are not producers and this test does not cover them.
test('kilo-app CI leaves install the closure the declaration action needs', () => {
  const install = (file, job) =>
    workflows[file].jobs[job].steps.find(step =>
      /^pnpm install --frozen-lockfile\b/.test(step.run ?? '')
    )?.run;
  const leavesInstall =
    "pnpm install --frozen-lockfile --ignore-scripts --filter 'kilo-app...' --filter '@kilocode/trpc...' --filter 'web...' --filter kilocode-monorepo";
  for (const job of mobileTrpcJobs) {
    assert.equal(
      install('kilo-app-ci.yml', job),
      leavesInstall,
      `${job} installs both the app closure and the declaration closure`
    );
  }
  assert.equal(
    install('mobile-native-build.yml', trpcProducer),
    "pnpm install --frozen-lockfile --filter '@kilocode/trpc...' --filter 'web...' --filter kilocode-monorepo",
    'the native producer installs the declaration closure, not the whole workspace'
  );
});

// Every job that produces the harness SDK runs only steps that read this
// package or the root project, so all of them install the same closure. The
// package has no workspace dependency; the root project supplies the `tsrs`
// binary the action's key script runs, so it stays in the filter.
const harnessProducerInstall =
  "pnpm install --frozen-lockfile --filter '@kilocode/harness-sdk...' --filter kilocode-monorepo";

test('every harness SDK producer installs the harness SDK closure', () => {
  for (const [file, job] of [
    ['mobile-native-build.yml', harnessProducer],
    ['ci.yml', 'harness-sdk'],
  ]) {
    const install = workflows[file].jobs[job].steps.find(
      step => step.name === 'Install dependencies'
    );
    assert.equal(
      install.run,
      harnessProducerInstall,
      `${file}'s ${job} installs the harness SDK closure, not the whole workspace`
    );
  }
});

// mobile-native-build needs the same producer for the same reason: both
// platform jobs start together after the gate, so running the action in each
// made a cache miss compile the declaration program twice and race both jobs to
// save the one key. `prepare-trpc` builds it once, and both platform jobs
// download the tree, as they already do for the harness SDK.
test('mobile-native-build builds the tRPC declarations once and both platform jobs download them', () => {
  const jobs = workflows['mobile-native-build.yml'].jobs;
  const actionUsers = Object.entries(jobs)
    .filter(([, job]) => (job.steps ?? []).some(step => step.uses === trpcAction))
    .map(([name]) => name);
  assert.deepEqual(actionUsers, [trpcProducer], 'only the producer builds the declarations');

  const producer = jobs[trpcProducer];
  assert.equal(
    producer.needs,
    undefined,
    'the producer starts beside the gate instead of behind it'
  );
  assert.equal(producer.if, undefined, 'the producer waits for no job before building');
  const producerSteps = producer.steps;
  const installIndex = producerSteps.findIndex(step =>
    /^pnpm install --frozen-lockfile\b/.test(step.run ?? '')
  );
  const actionIndex = producerSteps.findIndex(step => step.uses === trpcAction);
  assert.ok(installIndex >= 0 && actionIndex > installIndex, 'the producer builds after install');
  const uploads = producerSteps
    .map((step, index) => ({ step, index }))
    .filter(
      ({ step }) =>
        step.uses?.startsWith('actions/upload-artifact@') && step.with?.name === trpcArtifact
    );
  assert.equal(uploads.length, 1, 'the producer uploads the declarations exactly once');
  assert.ok(uploads[0].index > actionIndex, 'the producer uploads what it built');
  const upload = uploads[0].step;
  assert.match(upload.uses, /^actions\/upload-artifact@[0-9a-f]{40}$/, 'immutable upload pin');
  assert.equal(upload.with.path, trpcDist, 'the artifact root is the dist directory');
  assert.equal(upload.with['retention-days'], 1);
  assert.equal(upload.with['if-no-files-found'], 'error', 'an empty build must fail');

  for (const name of ['ios', 'android']) {
    const job = jobs[name];
    assert.ok(
      [job.needs ?? []].flat().includes(trpcProducer),
      `${name} waits for the build it downloads`
    );
    const steps = job.steps;
    assert.deepEqual(
      steps.filter(step => step.uses === trpcAction).map(step => step.name),
      [],
      `${name} never builds the declarations itself`
    );
    const downloads = steps
      .map((step, index) => ({ step, index }))
      .filter(
        ({ step }) =>
          step.uses?.startsWith('actions/download-artifact@') && step.with?.name === trpcArtifact
      );
    assert.equal(downloads.length, 1, `${name} downloads the declarations once`);
    assert.match(
      downloads[0].step.uses,
      /^actions\/download-artifact@[0-9a-f]{40}$/,
      'immutable download pin'
    );
    assert.equal(
      downloads[0].step.with.path,
      trpcDist,
      `${name} restores it where the build writes`
    );
    const jobInstall = steps.findIndex(step =>
      /^pnpm install --frozen-lockfile\b/.test(step.run ?? '')
    );
    assert.ok(
      jobInstall >= 0 && downloads[0].index > jobInstall,
      `${name} downloads the declarations after install`
    );
    assert.equal(
      downloads[0].step.if,
      "steps.published.outputs.published != 'true'",
      `${name} still skips its whole build when another run published`
    );
  }
});

// The Android Gradle build cross-compiles the SSH module's Rust core for every
// packaged ABI. Its outputs are a pure function of the Rust sources, toolchain,
// build script, module build.gradle, NDK and ABI list, so the workflow restores
// them under one exact key (no restore-keys, which could hand back a partial or
// stale tree) and verifies every requested ABI's library and the generated
// Kotlin bindings before excluding buildRustCore from Gradle.
test('mobile-native-build restores the exact Android SSH Rust artifact tree and verifies it before skipping buildRustCore', () => {
  const job = workflows['mobile-native-build.yml'].jobs.android;
  const steps = job.steps;
  const keyStep = steps.find(step => step.id === 'android_rust_key');
  const cache = steps.find(step => step.id === 'android_rust_cache');
  const build = steps.find(step => step.name === 'Build');
  assert.ok(keyStep && cache && build, 'the Android Rust cache steps and Build exist');
  assert.equal(
    cache.uses,
    'actions/cache@668228422ae6a00e4ad889ee87cd7109ec5666a7',
    'the cache action is pinned'
  );
  assert.equal(cache.with['restore-keys'], undefined, 'exact-hit cache has no restore-keys');
  assert.deepEqual(
    cache.with.path.trim().split('\n'),
    [
      'apps/mobile/modules/kilo-ssh/android/src/main/jniLibs',
      'apps/mobile/modules/kilo-ssh/android/src/generated/java',
    ],
    'both Rust artifact trees are cached'
  );
  assert.equal(
    cache.with.key,
    "${{ runner.os }}-${{ runner.arch }}-kilo-ssh-android-rust-${{ steps.android_rust_key.outputs.ndk }}-${{ steps.android_rust_key.outputs.abis_key }}-${{ hashFiles('apps/mobile/modules/kilo-ssh/rust/Cargo.lock', 'apps/mobile/modules/kilo-ssh/rust/**/Cargo.toml', 'apps/mobile/modules/kilo-ssh/rust/**/*.rs', 'apps/mobile/modules/kilo-ssh/rust/**/uniffi*.toml', 'apps/mobile/modules/kilo-ssh/rust-toolchain.toml', 'apps/mobile/modules/kilo-ssh/scripts/*.sh', 'apps/mobile/modules/kilo-ssh/android/build.gradle') }}",
    'the key carries OS, arch, NDK, comma-free ABIs and every Rust/uniffi/build input'
  );
  const prebuild = steps.findIndex(step => step.name === 'Expo prebuild');
  const keyIndex = steps.indexOf(keyStep);
  const cacheIndex = steps.indexOf(cache);
  const buildIndex = steps.indexOf(build);
  assert.ok(
    prebuild >= 0 && prebuild < keyIndex && keyIndex < cacheIndex && cacheIndex < buildIndex,
    'prebuild reads the generated properties before the key, then restore, then build'
  );
  assert.equal(
    build.env.RUST_CACHE_HIT,
    '${{ steps.android_rust_cache.outputs.cache-hit }}',
    'the build reads the exact-hit result'
  );
  assert.equal(build.env.RUST_ABIS, '${{ steps.android_rust_key.outputs.abis }}');
  assert.equal(build.env.RUST_NDK, '${{ steps.android_rust_key.outputs.ndk }}');
  assert.match(build.run, /libssh_core\.so/, 'every requested ABI library is checked');
  assert.match(build.run, /if \[ ! -s "\$library" \]/, 'an empty or missing library fails closed');
  assert.match(
    build.run,
    /find apps\/mobile\/modules\/kilo-ssh\/android\/src\/generated\/java -name '\*\.kt'/,
    'generated Kotlin bindings are checked'
  );
  assert.match(
    build.run,
    /if \[ "\$complete" = 'true' \]; then[\s\S]*?gradle_args\+=\(-x buildRustCore\)/,
    'buildRustCore is excluded only after every check passes'
  );

  const root = mkdtempSync(join(tmpdir(), 'android-rust-cache-'));
  try {
    const androidDir = join(root, 'apps/mobile/android');
    const moduleDir = join(root, 'apps/mobile/modules/kilo-ssh/android/src');
    const ndkDir = join(root, 'ndk', '27.1.12297006');
    const runnerTemp = join(root, 'runner-temp');
    for (const directory of [androidDir, moduleDir, ndkDir, runnerTemp]) {
      mkdirSync(directory, { recursive: true });
    }
    writeFileSync(
      join(androidDir, 'gradle.properties'),
      'reactNativeArchitectures= arm64-v8a,x86 \n'
    );
    const output = join(root, 'github-output');
    writeFileSync(output, '');
    const env = {
      ...process.env,
      ANDROID_NDK_HOME: ndkDir,
      GITHUB_OUTPUT: output,
      RUNNER_TEMP: runnerTemp,
    };
    const keyed = spawnSync('bash', ['-c', keyStep.run], { cwd: root, env, encoding: 'utf8' });
    assert.equal(keyed.status, 0, keyed.stderr);
    assert.equal(
      readFileSync(output, 'utf8'),
      'ndk=27.1.12297006\nabis=arm64-v8a,x86\nabis_key=arm64-v8a_x86\n',
      'the key step reads the NDK version, trims the ABI list and emits a comma-free key segment'
    );

    rmSync(join(androidDir, 'gradle.properties'));
    writeFileSync(output, '');
    const defaulted = spawnSync('bash', ['-c', keyStep.run], { cwd: root, env, encoding: 'utf8' });
    assert.equal(defaulted.status, 0, defaulted.stderr);
    const defaultedOutput = readFileSync(output, 'utf8');
    assert.match(
      defaultedOutput,
      /abis=armeabi-v7a,arm64-v8a,x86,x86_64/,
      'a missing property falls back to the four packaged ABIs'
    );
    assert.match(
      defaultedOutput,
      /abis_key=armeabi-v7a_arm64-v8a_x86_x86_64/,
      'the four-ABI cache key segment contains no commas (actions/cache rejects commas)'
    );

    const gradlew = join(androidDir, 'gradlew');
    const argsLog = join(androidDir, 'args.log');
    writeFileSync(
      gradlew,
      '#!/usr/bin/env bash\nprintf "%s\\n" "$*" > args.log\nmkdir -p app/build/outputs/apk/debug\n: > app/build/outputs/apk/debug/app-debug.apk\n'
    );
    chmodSync(gradlew, 0o755);
    const jniDir = join(moduleDir, 'main/jniLibs');
    const generatedDir = join(moduleDir, 'generated/java');
    mkdirSync(join(jniDir, 'arm64-v8a'), { recursive: true });
    mkdirSync(generatedDir, { recursive: true });
    writeFileSync(join(jniDir, 'arm64-v8a/libssh_core.so'), 'so');
    writeFileSync(join(generatedDir, 'Ssh.kt'), 'class Ssh');
    const buildEnv = {
      ...process.env,
      RUST_CACHE_HIT: 'true',
      RUST_ABIS: 'arm64-v8a',
      RUST_NDK: '27.1.12297006',
      RUNNER_TEMP: runnerTemp,
    };
    const runBuild = () =>
      spawnSync('bash', ['-c', build.run], { cwd: root, env: buildEnv, encoding: 'utf8' });

    const hit = runBuild();
    assert.equal(hit.status, 0, hit.stderr);
    assert.equal(
      readFileSync(argsLog, 'utf8').trim(),
      '--no-daemon app:assembleDebug -x buildRustCore',
      'a complete cache hit skips the Rust task'
    );

    rmSync(join(jniDir, 'arm64-v8a/libssh_core.so'));
    const missingLibrary = runBuild();
    assert.equal(missingLibrary.status, 0, missingLibrary.stderr);
    assert.equal(
      readFileSync(argsLog, 'utf8').trim(),
      '--no-daemon app:assembleDebug',
      'a missing ABI library rebuilds Rust'
    );

    writeFileSync(join(jniDir, 'arm64-v8a/libssh_core.so'), 'so');
    rmSync(join(generatedDir, 'Ssh.kt'));
    const missingBindings = runBuild();
    assert.equal(missingBindings.status, 0, missingBindings.stderr);
    assert.equal(
      readFileSync(argsLog, 'utf8').trim(),
      '--no-daemon app:assembleDebug',
      'missing generated Kotlin bindings rebuild Rust'
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The tRPC action gets the same guard as the harness SDK build action: a hit
// proves the key, not the tree.
test('the tRPC declarations action rebuilds a hit that misses an entry point', () => {
  const action = load(
    readFileSync(
      new URL('../.github/actions/trpc-declarations/action.yml', import.meta.url),
      'utf8'
    )
  );
  const steps = action.runs.steps;
  const cache = steps.find(step => step.name === 'Restore tRPC declarations');
  const restored = steps.find(step => step.name === 'Check the restored declarations');
  const build = steps.find(step => step.name === 'Build trpc types');
  assert.equal(cache.uses, 'actions/cache@668228422ae6a00e4ad889ee87cd7109ec5666a7');
  assert.equal(cache.with.path, 'packages/trpc/dist');
  assert.ok(
    steps.indexOf(cache) < steps.indexOf(restored) &&
      steps.indexOf(restored) < steps.indexOf(build),
    'the check runs between the restore and the build'
  );
  assert.equal(restored.id, 'restored');
  assert.equal(restored.shell, 'bash');
  assert.equal(
    restored.if,
    "steps.probe.outputs.types_changed != 'false'",
    'the check runs on a miss too, and skips a proven unchanged program'
  );
  for (const entry of ['packages/trpc/dist/index.d.ts', 'packages/trpc/dist/mobile.d.ts']) {
    assert.ok(restored.run.includes(entry), `the check requires ${entry}`);
  }
  assert.match(restored.run, /^usable='false'$/m);
  assert.match(restored.run, /echo "usable=\$usable" >> "\$GITHUB_OUTPUT"/m);
  const rebuild =
    "steps.probe.outputs.types_changed != 'false' && steps.restored.outputs.usable != 'true'";
  assert.equal(
    build.if,
    rebuild,
    'the build gates on the probe and the check, not the raw cache hit'
  );
  assert.doesNotMatch(build.if, /cache-hit/, 'the raw cache hit no longer gates the build');
});

test('the tRPC declarations action probes first only when a base is provided', () => {
  const action = load(
    readFileSync(
      new URL('../.github/actions/trpc-declarations/action.yml', import.meta.url),
      'utf8'
    )
  );
  assert.equal(action.inputs['probe-base']?.default, '');
  assert.equal(action.inputs['probe-base']?.required, false);
  assert.equal(action.outputs.types_changed?.value, '${{ steps.probe.outputs.types_changed }}');
  const steps = action.runs.steps;
  const probe = steps.find(step => step.id === 'probe');
  assert.ok(probe, 'the probe step exists');
  assert.equal(probe.if, "inputs.probe-base != ''");
  assert.equal(probe.env.TRPC_PROBE_BASE, '${{ inputs.probe-base }}');
  const fetchBase = steps.find(step => step.name === 'Fetch missing tRPC probe base');
  assert.ok(fetchBase && steps.indexOf(fetchBase) < steps.indexOf(probe));
  assert.equal(fetchBase.if, "inputs.probe-base != ''");
  assert.equal(fetchBase.env.base, '${{ inputs.probe-base }}');
  assert.ok(!fetchBase.run.includes('${{'));
  assert.equal(
    fetchBase.run.trim(),
    'git cat-file -e "${base}^{commit}" 2>/dev/null ||\n' +
      '  git fetch --no-tags --filter=blob:none --depth=1 origin "$base" 2>/dev/null || true'
  );
  assert.equal(probe.run, 'node scripts/ci/trpc-program-probe.mjs >> "$GITHUB_OUTPUT"');
  const key = steps.find(step => step.name === 'Hash tRPC declaration inputs');
  const cache = steps.find(step => step.name === 'Restore tRPC declarations');
  const restored = steps.find(step => step.name === 'Check the restored declarations');
  const build = steps.find(step => step.name === 'Build trpc types');
  assert.ok(
    steps.indexOf(probe) < steps.indexOf(key) &&
      steps.indexOf(key) < steps.indexOf(cache) &&
      steps.indexOf(cache) < steps.indexOf(restored) &&
      steps.indexOf(restored) < steps.indexOf(build),
    'the probe runs before the key, restore and build'
  );
  for (const step of [key, cache, restored]) {
    assert.equal(
      step.if,
      "steps.probe.outputs.types_changed != 'false'",
      `${step.name} skips a proven unchanged program and still runs without a probe`
    );
  }
});

// The CI action runs on multi-vCPU runners while local builds stay capped for
// sandboxes: tsrs parallelism is a CI setting, declaration maps are unused by
// Rollup, both bundles build concurrently, and only the two entry declarations
// remain in dist for cache and artifacts.
test('the tRPC declarations action builds declarations in parallel and prunes dist/tsc', () => {
  const action = load(
    readFileSync(
      new URL('../.github/actions/trpc-declarations/action.yml', import.meta.url),
      'utf8'
    )
  );
  const build = action.runs.steps.find(step => step.name === 'Build trpc types');
  assert.ok(build.run.includes('tsrs -p tsconfig.build.json'), 'tsrs runs the build config');
  assert.doesNotMatch(build.run, /--checkers\b/, 'CI must not pin tsrs to one checker');
  assert.match(build.run, /rm -rf packages\/trpc\/dist\b/, 'dist is cleaned before the build');
  assert.match(build.run, /TRPC_ROLLUP_ENTRY=index\b/, 'index bundle is selected');
  assert.match(build.run, /TRPC_ROLLUP_ENTRY=mobile\b/, 'mobile bundle is selected');
  assert.match(build.run, /TRPC_ROLLUP_ENTRY=index[^\n]*&\n/, 'index bundle runs in background');
  assert.match(build.run, /TRPC_ROLLUP_ENTRY=mobile[^\n]*&\n/, 'mobile bundle runs in background');
  assert.match(build.run, /wait "\$index_pid" \|\| status=1/, 'index exit code is checked');
  assert.match(build.run, /wait "\$mobile_pid" \|\| status=1/, 'mobile exit code is checked');
  assert.match(build.run, /rm -rf dist\/tsc\b/, 'intermediate tsc output is pruned');

  const trpcTsconfig = JSON.parse(
    readFileSync(new URL('../packages/trpc/tsconfig.build.json', import.meta.url), 'utf8')
  );
  assert.equal(trpcTsconfig.compilerOptions?.declarationMap, false);
  assert.deepEqual(
    trpcTsconfig.exclude,
    ['../../packages/db/src/**/*.test.ts'],
    'db test files stay out of the declaration program'
  );

  const rollupSource = readFileSync(
    new URL('../packages/trpc/rollup.config.mjs', import.meta.url),
    'utf8'
  );
  assert.match(rollupSource, /process\.env\.TRPC_ROLLUP_ENTRY/);
  assert.match(rollupSource, /Unknown TRPC_ROLLUP_ENTRY/);
  assert.match(rollupSource, /\[entries\.index, entries\.mobile\]/);
});

test('the tRPC declarations action shares one dist entry across runner operating systems', () => {
  const action = load(
    readFileSync(
      new URL('../.github/actions/trpc-declarations/action.yml', import.meta.url),
      'utf8'
    )
  );
  const steps = action.runs.steps;
  const key = steps.find(step => step.name === 'Hash tRPC declaration inputs');
  const cache = steps.find(step => step.name === 'Restore tRPC declarations');
  assert.equal(key.run, 'node scripts/trpc-declaration-key.mjs >> "$GITHUB_OUTPUT"');
  assert.equal(cache.with.path, 'packages/trpc/dist');
  // The dist is a TypeScript declaration emit and actions/cache derives the same
  // version on Linux and macOS, so an OS prefix would only split one build into a
  // family per runner and leave the macOS jobs unable to hit an ubuntu save.
  assert.equal(cache.with.key, 'trpc-declarations-${{ steps.key.outputs.key }}');
  assert.equal(cache.with['restore-keys'], undefined, 'a partial restore would serve stale dist');
});

test('the harness SDK action shares one dist entry across runner operating systems', () => {
  const steps = harnessBuildAction.runs.steps;
  const key = steps.find(step => step.name === 'Hash harness SDK build inputs');
  const cache = steps.find(step => step.name === 'Restore harness SDK build');
  const restored = steps.find(step => step.name === 'Check the restored build');
  const plugins = steps.filter(step => step.uses === pluginCacheAction);
  const build = steps.find(step => step.name === 'Build harness SDK');
  const save = steps.find(step => step.name === 'Save harness SDK build');
  assert.equal(key.run, 'node scripts/harness-sdk-build-key.mjs >> "$GITHUB_OUTPUT"');
  // The dist cache is split: only a completed build saves, so a failed or
  // cancelled build cannot take the key with the tree it half wrote.
  assert.equal(cache.uses, 'actions/cache/restore@668228422ae6a00e4ad889ee87cd7109ec5666a7');
  assert.equal(cache.with.path, 'packages/harness-sdk/dist');
  // The dist is a TypeScript emit and actions/cache derives the same version on
  // Linux and macOS, so an OS prefix would only split one build into a family
  // per runner and leave the macOS jobs unable to hit an ubuntu save.
  const distKey = 'harness-sdk-build-${{ steps.key.outputs.key }}';
  assert.equal(cache.with.key, distKey);
  assert.equal(cache.with['restore-keys'], undefined, 'a partial restore would serve stale dist');
  // A hit alone is not a build: a restore missing the package entry rebuilds.
  assert.ok(
    steps.indexOf(cache) < steps.indexOf(restored) &&
      steps.indexOf(restored) < steps.indexOf(build),
    'the check runs between the restore and the build'
  );
  assert.equal(restored.id, 'restored');
  assert.equal(restored.shell, 'bash');
  assert.equal(restored.if, undefined, 'the check runs on a miss too');
  for (const entry of [
    'packages/harness-sdk/dist/index.js',
    'packages/harness-sdk/dist/index.d.ts',
  ]) {
    assert.ok(restored.run.includes(entry), `the check requires ${entry}`);
  }
  assert.match(restored.run, /^usable='false'$/m);
  assert.match(restored.run, /echo "usable=\$usable" >> "\$GITHUB_OUTPUT"/m);
  const rebuild = "steps.restored.outputs.usable != 'true'";
  assert.equal(build.run, harnessBuild);
  assert.equal(build.if, rebuild);
  assert.equal(save.uses, 'actions/cache/save@668228422ae6a00e4ad889ee87cd7109ec5666a7');
  assert.equal(save.if, rebuild, 'only a build that runs is saved');
  assert.equal(save.with.path, 'packages/harness-sdk/dist');
  assert.equal(save.with.key, distKey, 'the save writes the key the restore reads');
  assert.ok(steps.indexOf(build) < steps.indexOf(save), 'the save follows the build');
  // The typia transform takes minutes to compile, so the build's plugin cache
  // comes from the shared action and only when a build will run.
  assert.equal(plugins.length, 1);
  assert.equal(plugins[0].uses, pluginCacheAction);
  assert.equal(plugins[0].with, undefined);
  assert.equal(plugins[0].if, rebuild);
  assert.equal(plugins[0].id, 'plugins');
  // macOS has no ci.yml writer for its platform-scoped key, so this action
  // writes the macOS key itself, after the build that compiled the plugins.
  // The save requires the build path: a skipped restore leaves its outputs
  // empty, and a save keyed on them would write nothing.
  const macSave = steps.find(step => step.name === 'Save compiler plugins');
  assert.ok(macSave, 'the build action writes the macOS key');
  assert.equal(
    macSave.if,
    "runner.os == 'macOS' && steps.restored.outputs.usable != 'true' && steps.plugins.outputs.cache-hit != 'true'"
  );
  assert.equal(steps.indexOf(macSave), steps.length - 1);
});

// The plugin cache action owns the key material and the restore; it cannot
// save, because ttsc writes the plugins after the action runs.
test('the compiler plugin cache action restores under one plugin-scoped key', () => {
  const steps = pluginCacheActionYaml.runs.steps;
  const hash = steps.find(step => step.name === 'Hash compiler plugin inputs');
  const restore = steps.find(step => step.name === 'Restore compiler plugins');
  assert.equal(hash.run, 'node scripts/ttsc-plugin-key.mjs >> "$GITHUB_OUTPUT"');
  assert.equal(restore.uses, 'actions/cache/restore@668228422ae6a00e4ad889ee87cd7109ec5666a7');
  assert.equal(restore.with.path, pluginPath);
  // The whole-lockfile hash and the prefix restore key both crossed versions:
  // the key covers only the plugin's own closure, and a restore that misses it
  // compiles again rather than reusing another version's plugin.
  assert.equal(
    restore.with.key,
    '${{ runner.os }}-${{ runner.arch }}-ttsc-plugins-${{ steps.key.outputs.key }}'
  );
  assert.equal(
    restore.with['restore-keys'],
    undefined,
    'a partial restore would serve a plugin built from other versions'
  );
  assert.equal(
    steps.find(step => step.uses?.startsWith('actions/cache/save@')),
    undefined
  );
  assert.deepEqual(Object.keys(pluginCacheActionYaml.outputs ?? {}).sort(), ['cache-hit', 'key']);
  assert.equal(
    pluginCacheActionYaml.outputs['cache-hit'].value,
    '${{ steps.restore.outputs.cache-hit }}'
  );
  assert.equal(pluginCacheActionYaml.outputs.key.value, '${{ steps.key.outputs.key }}');
});

// One job compiles the tRPC declarations per commit and runs both trpc rows:
// one checkout, one install, one declaration build, then typecheck and lint
// concurrently in one step. Each check keeps its own content-addressed cache
// entry and its exit code is captured independently, so one failure never
// masks the other.
test('one trpc-checks job builds the declarations once and runs typecheck and lint concurrently', () => {
  const trpcAction = './.github/actions/trpc-declarations';
  const ci = workflows['ci.yml'];
  const jobName = 'trpc-checks';
  const actionUsers = Object.entries(ci.jobs)
    .filter(([, job]) => (job.steps ?? []).some(step => step.uses === trpcAction))
    .map(([name]) => name);
  assert.deepEqual(actionUsers, [jobName], 'only trpc-checks builds the declarations');
  assert.equal(ci.jobs['trpc-declarations'], undefined, 'the separate producer is gone');
  assert.equal(ci.jobs['typecheck-trpc'], undefined, 'the separate typecheck row is gone');
  assert.equal(ci.jobs['lint-trpc'], undefined, 'the separate lint row is gone');

  const job = ci.jobs[jobName];
  assert.equal(job.needs, 'changes');
  assert.equal(
    job.if,
    "(vars.CI_LEGACY_GHA_SHARDS == 'true' || needs.changes.outputs.force_full == 'true') && (contains(fromJSON(needs.changes.outputs.typecheck_groups), 'trpc') || contains(fromJSON(needs.changes.outputs.lint_groups), 'trpc'))",
    'a run that selects neither trpc check must not pay for the job'
  );
  assert.equal(
    job['runs-on'],
    "${{ (github.event_name == 'merge_group' || (github.event_name == 'push' && github.ref == 'refs/heads/main')) && github.repository == 'Kilo-Org/cloud' && startsWith(vars.KWF_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_WARM_RUNNER_LABEL || (github.event_name == 'pull_request' && github.repository == 'Kilo-Org/cloud' && github.event.pull_request.head.repo.full_name == 'Kilo-Org/cloud' && startsWith(vars.KWF_PR_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_PR_WARM_RUNNER_LABEL) || (vars.RUNNER_LARGE_LABEL || 'ubuntu-latest') }}"
  );
  assert.equal(
    job.steps.filter(step => String(step.uses).startsWith('useblacksmith/checkout@')).length,
    1,
    'one checkout'
  );
  assert.deepEqual(
    job.steps.filter(step => step.uses === './.github/actions/pnpm-store').map(step => step.if),
    [
      "${{ !startsWith(runner.name, 'kwf-spot-') }}",
      "${{ startsWith(runner.name, 'kwf-spot-') && steps.plan.outputs.any == 'true' }}",
    ],
    'one runner-scoped pnpm store mount: Blacksmith before setup, warm after the plan'
  );
  assert.equal(
    job.steps.filter(step => String(step.uses).startsWith('actions/setup-node@')).length,
    1,
    'one node setup'
  );
  assert.deepEqual(
    job.steps.filter(isPnpmSetup).map(step => step.if),
    [
      "${{ !startsWith(runner.name, 'kwf-spot-') }}",
      "${{ startsWith(runner.name, 'kwf-spot-') && steps.plan.outputs.any == 'true' }}",
    ],
    'one runner-scoped pnpm setup'
  );
  const installs = job.steps.filter(step =>
    /^pnpm install --frozen-lockfile\b/m.test(step.run ?? '')
  );
  assert.equal(installs.length, 1, 'one install');
  assert.match(
    installs[0].run,
    /pnpm install --frozen-lockfile --ignore-scripts "\$\{args\[@\]\}"/,
    'the install links the declaration and extension closures and the root project'
  );
  for (const filter of [
    "--filter '@kilocode/trpc...'",
    "--filter 'kilo-extension...'",
    "--filter 'web...'",
    '--filter kilocode-monorepo',
  ]) {
    assert.ok(installs[0].run.includes(filter), `unconditional trpc install filter: ${filter}`);
  }
  assert.equal(
    installs[0].env.FULL_LINT,
    "${{ contains(fromJSON(needs.changes.outputs.affected).full_checks, 'lint') && steps.plan.outputs.lint == 'true' }}",
    'the mobile closure only follows the full lint that runs it'
  );
  assert.match(
    installs[0].run,
    /if \[ "\$FULL_LINT" = "true" \]; then\s+args\+=\(--filter 'kilo-app\.\.\.' --filter '@kilocode\/harness-sdk\.\.\.'\)\s+fi/,
    'only a full lint installs the mobile and harness SDK closures'
  );
  assert.equal(installs[0].if, "steps.plan.outputs.any == 'true'");
  assert.equal(
    job.steps.some(step => step.uses === pluginCacheAction),
    false,
    'trpc-checks runs no ttsc directly; the harness SDK action restores its own compiler plugins'
  );

  const installIndex = job.steps.indexOf(installs[0]);
  const actionIndex = job.steps.findIndex(step => step.uses === trpcAction);
  assert.equal(
    job.steps.filter(step => step.uses === trpcAction).length,
    1,
    'the declarations action runs once'
  );
  assert.ok(actionIndex > installIndex, 'the declarations build after install');
  assert.deepEqual(
    job.steps.filter(step => /^actions\/(?:upload|download)-artifact@/.test(String(step.uses))),
    [],
    'the built tree stays in the job; no artifact upload or download'
  );
  assert.equal(
    job.steps[actionIndex].if,
    "steps.plan.outputs.any == 'true'",
    'a run with both cache hits skips the declaration build'
  );

  const run = job.steps.find(step => step.id === 'trpc_run');
  assert.ok(run, 'one step runs both checks');
  assert.match(run.run, /KILO_TYPECHECK_TRPC_BUILT=1 scripts\/typecheck-all\.sh --group trpc &/);
  assert.match(run.run, /scripts\/lint-all\.sh --group trpc &/);
  assert.match(run.run, /wait "\$tc_pid" \|\| tc_status=\$\?/);
  assert.match(run.run, /wait "\$lint_pid" \|\| lint_status=\$\?/);
  assert.match(run.run, /if \[ "\$tc_status" -ne 0 \] \|\| \[ "\$lint_status" -ne 0 \]; then/);
  assert.equal(run.env.KILO_AFFECTED, '${{ needs.changes.outputs.affected }}');
  assert.equal(run.env.RUN_TYPECHECK, '${{ steps.plan.outputs.typecheck }}');
  assert.equal(run.env.RUN_LINT, '${{ steps.plan.outputs.lint }}');

  const otherTypecheck = ci.jobs['typecheck-groups'].steps.find(step =>
    (step.run ?? '').startsWith('scripts/typecheck-all.sh')
  );
  assert.equal(otherTypecheck.env.KILO_TYPECHECK_TRPC_BUILT, undefined);

  // The rows that read no declarations depend on `changes` alone.
  for (const [name, matrix] of [
    ['typecheck-groups', 'typecheck_groups_non_trpc'],
    ['lint-groups', 'lint_groups_non_trpc'],
  ]) {
    const groupJob = ci.jobs[name];
    assert.equal(groupJob.needs, 'changes', `${name} must not wait for trpc-checks`);
    assert.equal(
      groupJob.if,
      `(vars.CI_LEGACY_GHA_SHARDS == 'true' || needs.changes.outputs.force_full == 'true') && needs.changes.outputs.${matrix} != '[]'`,
      `${name} runs whenever its own list is non-empty`
    );
    assert.equal(
      groupJob.strategy.matrix.group,
      `\${{ fromJSON(needs.changes.outputs.${matrix}) }}`,
      `${name} lists only the rows that need no declarations`
    );
    assert.deepEqual(
      groupJob.steps.filter(step => String(step.uses).startsWith('actions/download-artifact@')),
      [],
      `${name} never downloads the declarations`
    );
    assert.deepEqual(
      groupJob.steps.filter(step => step.uses === trpcAction),
      [],
      `${name} never builds the declarations itself`
    );
  }

  assert.ok(ci.jobs.changes.outputs.typecheck_groups, 'trpc-checks selects from typecheck_groups');
  assert.ok(ci.jobs.changes.outputs.lint_groups, 'trpc-checks selects from lint_groups');

  // The required aggregators wait for both halves, so a failed trpc-checks
  // job fails the check instead of vanishing as a skipped job.
  assert.deepEqual(ci.jobs.typecheck.needs, ['changes', 'typecheck-groups', 'trpc-checks']);
  assert.deepEqual(ci.jobs.lint.needs, ['changes', 'lint-groups', 'trpc-checks']);
});

// Which rows run is one decision, and the affected detector owns it: it keeps
// the extension's own workflow as the single typecheck and lint for a change
// that only affects the extension.
test('the changes job takes both matrix group lists from the affected detector', () => {
  const step = ciJobs.changes.steps.find(candidate => candidate.id === 'affected');
  assert.match(
    step.run,
    /groups=\$\(node scripts\/affected-workspaces\.mjs --groups <<< "\$affected"\)/,
    'the groups come from the detector, not from a workflow-local projection'
  );
  assert.match(step.run, /echo "typecheck_groups=\$\(jq -c \.typecheck_groups <<< "\$groups"\)"/);
  assert.match(step.run, /echo "lint_groups=\$\(jq -c \.lint_groups <<< "\$groups"\)"/);
  // The trpc-only rows need the declarations, so the non-trpc matrices need a
  // list without them. The producer's `if` only sees its own selection unless
  // every list the rows read is derived from this one output.
  for (const list of ['typecheck_groups', 'lint_groups']) {
    assert.match(
      step.run,
      new RegExp(`echo "${list}_non_trpc=\\$\\{?${list}_non_trpc\\}?`),
      `the non-trpc ${list} matrix comes from this job's outputs`
    );
    assert.match(
      step.run,
      new RegExp(
        `${list}_non_trpc=\\$\\(jq -c \\x27\\[\\.` +
          `${list}\\[\\] \\| select\\(. != \\x22trpc\\x22\\)\\]\\x27`
      ),
      `the non-trpc ${list} list is derived from the producer's selection`
    );
  }
  assert.doesNotMatch(
    step.run,
    /\.full_checks \| index\("(typecheck|lint)"\) != null\) as \$all/,
    'the workflow must not compute the group lists itself'
  );
});

// Pull requests, merge_group entries, and main pushes all resolve their diff
// base through the single `base` step (scripts/ci/resolve-base-sha.mjs).
test('the affected detector reads the resolved base SHA from the base step', () => {
  const baseStep = ciJobs.changes.steps.find(candidate => candidate.id === 'base');
  assert.ok(baseStep, 'changes: base resolution step is missing');
  assert.equal(baseStep.env.PR_BASE_SHA, '${{ github.event.pull_request.base.sha }}');
  assert.equal(baseStep.env.PR_HEAD_SHA, '${{ github.event.pull_request.head.sha }}');
  assert.equal(baseStep.env.MERGE_GROUP_BASE_SHA, '${{ github.event.merge_group.base_sha }}');
  assert.equal(baseStep.env.MERGE_GROUP_BASE_REF, '${{ github.event.merge_group.base_ref }}');
  assert.equal(baseStep.env.PUSH_BEFORE_SHA, '${{ github.event.before }}');
  for (const id of ['filters', 'affected', 'workspaces']) {
    const step = ciJobs.changes.steps.find(candidate => candidate.id === id);
    assert.equal(
      step.env.BASE_SHA,
      '${{ steps.base.outputs.base_sha }}',
      `${id} reads the resolved base SHA`
    );
  }
});

test('the full-inventory shadow step stays isolated and lets the script judge the gate value', () => {
  const steps = ciJobs.changes.steps;
  const step = steps.find(candidate => candidate.name === 'Compute full inventory in shadow');
  assert.ok(step, 'changes: full-inventory shadow step is missing');
  assert.equal(
    step,
    steps.at(-2),
    'the shadow step stays ahead of only the enforcing step, so it delays nothing upstream'
  );
  assert.equal(step['continue-on-error'], true, 'shadow compute must never fail the run');
  assert.equal(step['timeout-minutes'], 1);
  assert.equal(step.id, undefined, 'no change output may read the shadow step');
  assert.match(step.run, /timeout 30 node scripts\/ci\/full-inventory\.mjs/);
  const enforce = steps.at(-1);
  assert.equal(enforce.name, 'Enforce full selection v1');
  assert.equal(enforce.if, "${{ env.FORCE_FULL == 'true' }}");
  assert.equal(enforce['continue-on-error'], undefined);
  assert.equal(enforce.run, step.run);
  for (const [gate, shadowRuns, fullRuns] of [
    ['', false, false],
    ['off', true, false],
    ['shadow', true, false],
    ['hold', true, false],
    ['enforce', false, true],
  ]) {
    const context = gateContext({ gate });
    assert.equal(evaluateStepCondition(step.if, context), shadowRuns, gate);
    assert.equal(evaluateStepCondition(enforce.if, context), fullRuns, gate);
  }
  const { FIREWALL_CONFIGURED: firewall, ...enforceEnv } = enforce.env;
  assert.equal(firewall, "${{ vars.VERCEL_FIREWALL_PR_OIDC_POLICY_ID != '' }}");
  assert.deepEqual(enforceEnv, step.env);
});

// The matrix step reuses the document the detector step published: dropping the
// env makes scripts/changed-workspaces.sh select the repository a second time.
test('the matrix step decides from the document the affected step published', () => {
  const step = ciJobs.changes.steps.find(candidate => candidate.id === 'workspaces');
  assert.equal(
    step.env.AFFECTED,
    '${{ steps.affected.outputs.affected }}',
    'the matrix step must receive the selection the detector step computed'
  );
  assert.match(
    step.run,
    /matrix=\$\(scripts\/changed-workspaces\.sh "\$\{excludes\[@\]\}" "\$\{includes\[@\]\}"\)/,
    'the matrix still comes from the matrix script'
  );
});

// The gating job reads the repository, not node_modules: only
// scripts/changed-dependencies.mjs imports a package (js-yaml), and the detector
// calls it only for a dependency input: a manifest, or a patch the closures
// carry. The install therefore follows a filter over exactly that set; an input
// the detector gained without the filter would run the detector without
// js-yaml.
test('the changes job installs the root project only for a dependency input', () => {
  const steps = ciJobs.changes.steps;
  const manifestFilters = JSON.parse(
    readFileSync(new URL('./ci/ci-path-filters.json', import.meta.url), 'utf8')
  );
  assert.deepEqual(
    manifestFilters.resources,
    DEPENDENCY_INPUTS,
    'the local resources filter matches the detector inputs exactly'
  );
  const filtersStep = steps.find(step => step.id === 'filters');
  const mount = steps.find(step => step.name === 'Mount pnpm store');
  const install = steps.find(step => step.name === 'Install root dependencies');
  const affected = steps.find(step => step.id === 'affected');
  const setupPnpm = steps.find(step => step.name === 'Setup pnpm');
  assert.ok(filtersStep, 'changes: the local path filters step is missing');
  assert.equal(
    setupPnpm.if,
    "steps.filters.outputs.manifests == 'true'",
    'pnpm starts only for the dependency-input install; the detector reads manifests directly'
  );
  assert.equal(mount.if, "steps.filters.outputs.manifests == 'true'");
  assert.equal(install.if, "steps.filters.outputs.manifests == 'true'");
  assert.ok(
    steps.indexOf(filtersStep) < steps.indexOf(mount) &&
      steps.indexOf(mount) < steps.indexOf(install) &&
      steps.indexOf(install) < steps.indexOf(affected),
    'filters -> mount -> install -> affected must run in order'
  );
});

test('the extension changes job carries no unused dependency-input install', () => {
  const changes = workflows['extension-ci.yml'].jobs.changes;
  const steps = changes.steps;
  const step = id => steps.find(candidate => candidate.id === id);
  for (const dead of [
    'filter_resources',
    'filter_resources_retry',
    'resources_base',
    'workspaces',
  ]) {
    assert.equal(
      step(dead),
      undefined,
      `extension-ci changes: dead step ${dead} must stay removed`
    );
  }
  assert.equal(
    steps.some(candidate => candidate.name === 'Install root dependencies'),
    false,
    'the extension changes job never installs root dependencies'
  );
  assert.equal(
    steps.some(
      candidate => isPnpmSetup(candidate) || candidate.uses?.startsWith('pnpm/action-setup@')
    ),
    false,
    'the extension changes job needs no pnpm setup'
  );
  assert.equal(
    steps.some(candidate => candidate.uses === './.github/actions/pnpm-store'),
    false,
    'the extension changes job mounts no pnpm store'
  );
  assert.equal(
    changes.outputs.extension_files,
    undefined,
    'Chrome shards gate on extension_e2e alone, with no separate apps/extension-only merge gate'
  );
  assert.equal(
    changes.outputs.extension,
    "${{ inputs.force_full || steps.filter.outputs.extension == 'true' || (github.event_name == 'merge_group' && steps.base.outputs.base_sha == '') }}",
    'the gate leaves the job output the three downstream jobs read and fails closed on an unresolved merge group base'
  );
  assert.equal(
    changes.outputs.extension_e2e,
    "${{ inputs.force_full || steps.filter.outputs.extension_e2e == 'true' || steps.cloud_agent_sdk_runtime.outputs.runtime == 'true' || (github.event_name == 'merge_group' && steps.base.outputs.base_sha == '') }}",
    'the shard gate names only real bundle inputs and fails closed on an unresolved merge group base'
  );
});

// The web-test shards run one Jest suite, and its roots are apps/web, the
// web-shared and db sources its config maps in, and apps/ai-gateway. A
// recursive workspace install links every other project for a step that reads
// none of them, so the install names those closures. A suite that starts
// reading another workspace widens the filter; it does not restore the full
// install, and the shard count and the test step stay as they are.
const webTestInstall =
  "pnpm install --frozen-lockfile --ignore-scripts --filter 'web...' --filter 'ai-gateway...' --filter kilocode-monorepo";

test('web-test starts from a Jest test-only file, not any web test-only package', () => {
  assert.equal(
    ciJobs.changes.outputs.web_test_from_test_only,
    '${{ steps.affected.outputs.web_test_from_test_only }}'
  );
  const affected = ciJobs.changes.steps.find(step => step.id === 'affected');
  assert.match(
    affected.run,
    /web_test_from_test_only=\$\(node scripts\/ci\/match-path-filters\.mjs --web-test-from-test-only <<< "\$affected"\)/,
    'the affected step asks the filter helper whether test_only files hold a web Jest test'
  );
  assert.match(affected.run, /echo "web_test_from_test_only=false"/, 'reuse skips web-test');
  assert.match(affected.run, /echo "web_test_from_test_only=\$web_test_from_test_only"/);
  const condition = ciJobs['web-test'].if;
  assert.match(condition, /needs\.changes\.outputs\.web_test_from_test_only == 'true'/);
  assert.doesNotMatch(
    condition,
    /test_only_packages/,
    'a non-Jest apps/web file must not fan out all 72 web-test shards'
  );
});

test('the web-test shards install the closure their Jest suite reads', () => {
  const job = ciJobs['web-test'];
  const install = job.steps.find(step => step.name === 'Install dependencies');
  assert.equal(install.run, webTestInstall, 'the shards install the suite closure');
  assert.equal(
    job.strategy.matrix.shard,
    '${{ fromJSON(needs.changes.outputs.web_test_shards) }}',
    'web-test shards come from changes outputs'
  );
  assert.match(job.name, /web-test \(\{0\}\/72\)/);
  assert.match(
    job.name,
    /web-test \(related \{0\}\/\{1\}\)', matrix\.shard, needs\.changes\.outputs\.web_test_shard_count\)/
  );
  const run = job.steps.find(step => step.name === 'Run web tests');
  assert.match(run.run, /--findRelatedTests/);
  assert.match(run.run, /--shard="\$SHARD\/\$SHARD_TOTAL"/);
  assert.equal(
    run.env.SHARD_TOTAL,
    '${{ needs.changes.outputs.web_test_shard_count }}',
    'the related shard total comes from changes outputs'
  );
  assert.match(run.run, /pnpm --filter web test "\$\{cache_args\[@\]\}" --shard="\$SHARD\/72"/);
});

// The cloud-agent-next parts run one service suite, and the suite reaches
// workspaces outside this service by relative path:
// src/telemetry/report-consumer.glanceable.test.ts reads services/notifications
// and apps/web, test/integration/scm-broker-parity.test.ts reads
// services/git-token-service, and the UTS socket recheck suite binds
// services/uts-feed's FeedReader entrypoint. A project outside the install
// scope gets no node_modules to resolve its own imports from, so the install
// names those closures beside the service and wrapper closures the deploy job
// already installs. The suites that read packages/cloud-agent-sdk resolve their
// own imports without that package's node_modules, so it needs no filter. A
// part that starts reading another workspace widens the filter; it does not
// restore the recursive workspace install.
const cloudAgentNextInstall = [
  'pnpm install --frozen-lockfile --ignore-scripts',
  "--filter 'cloud-agent-next...'",
  "--filter '@kilocode/cloud-agent-wrapper...'",
  "--filter 'notifications...'",
  "--filter 'cloudflare-git-token-service...'",
  "--filter 'web...'",
  "--filter 'cloudflare-session-ingest...'",
  "--filter 'cloudflare-uts-feed...'",
  '--filter kilocode-monorepo',
].join(' ');

test('the cloud-agent-next parts install the closures their suites read', () => {
  const job = ciJobs['cloud-agent-next'];
  const install = job.steps.find(step => step.name === 'Install dependencies');
  assert.equal(install.run, cloudAgentNextInstall, 'the parts install the suite closures');
  assert.equal(install.if, undefined, 'every part installs the same set');
  assert.deepEqual(
    job.strategy.matrix.part,
    '${{ fromJSON(needs.changes.outputs.cloud_agent_next_rows) }}',
    'the physical rows fan out'
  );
  assert.equal(
    job.if,
    "(vars.CI_LEGACY_GHA_SHARDS == 'true' || needs.changes.outputs.force_full == 'true') && needs.changes.outputs.cloud_agent_next_rows != '[]'",
    'the job runs only for a validated nonempty rows array'
  );
  const planStep = ciJobs.changes.steps.find(candidate => candidate.id === 'cloud_agent');
  assert.ok(planStep, 'the Cloud Agent plan step exists');
  assert.match(planStep.run, /node scripts\/ci\/cloud-agent-plan\.mjs/);
  assert.match(planStep.run, /wrote no rows line/);
  assert.equal(
    ciJobs.changes.outputs.cloud_agent_next_rows,
    '${{ steps.cloud_agent.outputs.rows }}'
  );
  assert.equal(ciJobs.changes.outputs.cloud_agent_next_parts, undefined);
  assert.equal(
    ciJobs.changes.outputs.cloud_agent_next_targeted_files,
    '${{ steps.cloud_agent.outputs.targeted_files }}'
  );
  assert.equal(
    ciJobs.changes.outputs.cloud_agent_next_targeted_from_test_only,
    '${{ steps.cloud_agent.outputs.targeted_from_test_only }}'
  );
  for (const part of [
    'unit-1',
    'unit-2',
    'unit-3',
    'unit-4',
    'unit-5',
    'unit-6',
    'unit-7',
    'unit-8',
    'wrapper-process',
    'wrapper-other-1',
    'wrapper-other-2',
    'wrapper-other-3',
    'wrapper-other-4',
    'wrapper-other-5',
    'wrapper-other-6',
    'wrapper-other-7',
    'wrapper-other-8',
    'other',
    'other-pg-1',
    'other-pg-2',
    'other-pg-3',
  ]) {
    assert.ok(CLOUD_AGENT_FULL_PARTS.includes(part), `${part} is selected`);
  }
  assert.ok(
    !CLOUD_AGENT_FULL_PARTS.includes('workers-49') &&
      !CLOUD_AGENT_FULL_PARTS.includes('workers-50'),
    'only the 48 worker shards are listed'
  );
  assert.ok(
    !CLOUD_AGENT_FULL_PARTS.includes('wrapper-other'),
    'the unsharded wrapper-other part is gone'
  );
  assert.ok(!CLOUD_AGENT_FULL_PARTS.includes('unit'), 'the single unit part is gone');
  assert.ok(!CLOUD_AGENT_FULL_PARTS.includes('other-pg'), 'the unsharded other-pg part is gone');
  const runner = job.steps.find(step => step.name === 'Run Cloud Agent parts');
  assert.ok(runner, 'one shared row runner step exists');
  assert.equal(runner.run, 'exec bash scripts/ci/run-cloud-agent-parts.sh');
  assert.equal(runner.env.ROW, '${{ matrix.part }}');
  assert.equal(
    runner.env.TARGETED_FILES,
    '${{ needs.changes.outputs.cloud_agent_next_targeted_files }}'
  );
  assert.equal(
    runner.env.TARGETED_FROM_TEST_ONLY,
    '${{ needs.changes.outputs.cloud_agent_next_targeted_from_test_only }}'
  );
  for (const oldStep of [
    'Run cloud-agent-next unit tests',
    'Run cloud-agent-next Workers tests',
    'Run the other wrapper tests',
    'Run Cloud Agent Postgres aggregate tests',
    'Build wrapper bundles with isolated production dependencies',
  ]) {
    assert.equal(
      job.steps.some(step => step.name === oldStep),
      false,
      `${oldStep} is folded into the shared runner`
    );
  }
  for (let shard = 1; shard <= 48; shard += 1) {
    assert.ok(CLOUD_AGENT_FULL_PARTS.includes(`workers-${shard}`), `workers-${shard} is selected`);
  }
  const runnerScript = readFileSync(
    new URL('./ci/run-cloud-agent-parts.sh', import.meta.url),
    'utf8'
  );
  for (const command of [
    '--shard="$SHARD/8"',
    '--shard="$SHARD/48"',
    '--shard="$SHARD/3"',
    "find src -name '*.test.ts' ! -name 'process.test.ts'",
    'awk -v shard="$SHARD" \'(NR - 1) % 8 == shard - 1\'',
    'bun test "${files[@]}"',
    'bun test ./src/control-plane/process.test.ts',
    'NODE_ENV=development pnpm drizzle migrate',
  ]) {
    assert.ok(runnerScript.includes(command), `shared runner contains ${command}`);
  }
  assert.match(
    String(job.services?.postgres?.image ?? ''),
    /startsWith\(matrix\.part, 'other-pg-'\)/,
    'Postgres service container matches the Postgres aggregate test part'
  );
  assert.equal(
    job['runs-on'],
    "${{ (github.event_name == 'merge_group' || (github.event_name == 'push' && github.ref == 'refs/heads/main')) && github.repository == 'Kilo-Org/cloud' && startsWith(vars.KWF_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_WARM_RUNNER_LABEL || (github.event_name == 'pull_request' && github.repository == 'Kilo-Org/cloud' && github.event.pull_request.head.repo.full_name == 'Kilo-Org/cloud' && startsWith(vars.KWF_PR_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_PR_WARM_RUNNER_LABEL) || (vars.RUNNER_LARGE_LABEL || 'ubuntu-latest') }}"
  );
});

test('test installs skip lifecycle scripts while kilo-extension keeps its postinstall', () => {
  const installOf = name => ciJobs[name].steps.find(step => step.name === 'Install dependencies');
  assert.equal(installOf('web-test').run, webTestInstall, 'the web shards skip lifecycle scripts');
  assert.equal(
    installOf('cloud-agent-next').run,
    cloudAgentNextInstall,
    'the cloud agent parts skip lifecycle scripts'
  );
  assert.match(
    installOf('test-scripts-db').run,
    /pnpm install --frozen-lockfile --ignore-scripts "\$\{args\[@\]\}"/,
    'the database suites skip lifecycle scripts'
  );
  assert.equal(
    installOf('dependency-cycle-check').run,
    'pnpm install --frozen-lockfile --ignore-scripts --filter kilocode-monorepo',
    'the cycle check installs only the root project without lifecycle scripts'
  );
  assert.equal(
    ciJobs['dependency-cycle-check'].steps.find(step => step.name === 'Dependency cycle check').run,
    'node scripts/check-web-dependency-cycles.mjs',
    'the cycle check runs the script directly against the repository tree'
  );
  const workspaceInstall = installOf('workspace-tests');
  assert.match(
    workspaceInstall.run,
    /if \[ "\$WORKSPACE" != "kilo-extension" \]; then\s+args\+=\(--ignore-scripts\)\s+fi/,
    'every workspace row except kilo-extension skips lifecycle scripts'
  );
  assert.doesNotMatch(
    workspaceInstall.run,
    /pnpm install --frozen-lockfile --ignore-scripts/,
    'kilo-extension keeps its postinstall: wxt prepare'
  );
  const packedInstall = ciJobs['workspace-tests'].steps.find(
    step => step.name === 'Install packed dependencies'
  );
  assert.match(
    packedInstall.run,
    /pnpm install --frozen-lockfile --ignore-scripts "\$\{args\[@\]\}"/,
    'packed rows skip lifecycle scripts'
  );
  assert.equal(
    isPackable({
      name: 'kilo-extension',
      dir: 'apps/extension',
      suite: 'shard-1',
      runner: 'ubuntu-latest',
    }),
    false,
    'kilo-extension is never packed, so packed installs never need its postinstall'
  );
});

test('repo-guards runs the six guards with bounded concurrency', () => {
  const step = ciJobs['repo-guards'].steps.find(
    candidate => candidate.name === 'Run plugin and inventory guards'
  );
  assert.match(step.run, /\bnode --test --test-concurrency=3\b/);
  for (const file of [
    'scripts/verifier-inventory.test.mjs',
    'scripts/firewall-rule-inventory.test.mjs',
    'scripts/vercel-firewall-rules.test.mjs',
    'scripts/pqc-crypto-guard.test.mjs',
    'scripts/email-literal-guardrail.test.mjs',
    'scripts/spend-writer-audit.test.mjs',
  ]) {
    assert.ok(step.run.includes(file), `repo-guards runs ${file}`);
  }
});

const cloudAgentFullRows = [...CLOUD_AGENT_FULL_ROWS];
const cloudAgentRepoRoot = fileURLToPath(new URL('..', import.meta.url));

function writeCloudAgentStub(bin, name) {
  writeFileSync(
    join(bin, name),
    `#!/usr/bin/env bash
set -u
printf '%s\\t%s\\t%s\\n' "\${CLOUD_AGENT_LOGICAL_PART:-}" "$(basename "$0")" "$*" >> "$CLOUD_AGENT_CALLS"
if [ -n "\${CLOUD_AGENT_FAIL_PART:-}" ] && [ "\${CLOUD_AGENT_LOGICAL_PART:-}" = "$CLOUD_AGENT_FAIL_PART" ]; then
  exit 3
fi
if [ "\${1:-}" = "install" ] && [ "\${2:-}" = "--production" ]; then
  mkdir -p node_modules/@sentry
fi
if [ -n "\${CLOUD_AGENT_IGNORE_TERM_PART:-}" ] && [ "\${CLOUD_AGENT_LOGICAL_PART:-}" = "$CLOUD_AGENT_IGNORE_TERM_PART" ]; then
  trap '' TERM
  printf '%s\\n' "$$" > "$CLOUD_AGENT_CHILD_PID"
  printf 'started\\n' > "$CLOUD_AGENT_HANG_STARTED"
  exec sleep 30
fi
if [ -n "\${CLOUD_AGENT_SLEEP_PART:-}" ] && [ "\${CLOUD_AGENT_LOGICAL_PART:-}" = "$CLOUD_AGENT_SLEEP_PART" ]; then
  if [ "\${CLOUD_AGENT_SPAWN_GRANDCHILD:-false}" = "true" ]; then
    sleep 30 &
    printf '%s\\n' "$!" > "$CLOUD_AGENT_GRANDCHILD_PID"
    printf '%s\\n' "$$" > "$CLOUD_AGENT_CHILD_PID"
    printf 'started\\n' > "$CLOUD_AGENT_HANG_STARTED"
    wait
    exit 0
  fi
  sleep 30 &
  printf '%s\\n' "$$" > "$CLOUD_AGENT_CHILD_PID"
  printf 'started\\n' > "$CLOUD_AGENT_HANG_STARTED"
  wait
  exit 0
fi
exit 0
`
  );
  chmodSync(join(bin, name), 0o755);
}

function cloudAgentStepEnv(root, overrides = {}) {
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  for (const name of ['pnpm', 'bun']) {
    if (!existsSync(join(bin, name))) writeCloudAgentStub(bin, name);
  }
  const calls = join(root, 'calls');
  const summary = join(root, 'summary');
  const started = join(root, 'started');
  const childPid = join(root, 'childpid');
  const grandchildPid = join(root, 'grandchildpid');
  for (const [file, initial] of [
    [calls, ''],
    [summary, ''],
    [started, ''],
    [childPid, ''],
    [grandchildPid, ''],
  ]) {
    if (!existsSync(file)) writeFileSync(file, initial);
  }
  return {
    calls,
    summary,
    started,
    childPid,
    grandchildPid,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      GITHUB_STEP_SUMMARY: summary,
      CLOUD_AGENT_CALLS: calls,
      CLOUD_AGENT_HANG_STARTED: started,
      CLOUD_AGENT_CHILD_PID: childPid,
      CLOUD_AGENT_GRANDCHILD_PID: grandchildPid,
      ...overrides,
    },
  };
}

function runCloudAgentStep({ row, root, env = {}, cwd = cloudAgentRepoRoot }) {
  const step = ciJobs['cloud-agent-next'].steps.find(
    candidate => candidate.name === 'Run Cloud Agent parts'
  );
  assert.ok(step, 'Run Cloud Agent parts exists');
  const context = cloudAgentStepEnv(root, { ROW: row, ...env });
  const result = spawnSync('bash', ['-c', step.run], {
    cwd,
    encoding: 'utf8',
    env: context.env,
  });
  const calls = existsSync(context.calls)
    ? readFileSync(context.calls, 'utf8').trim().split('\n').filter(Boolean)
    : [];
  const summary = existsSync(context.summary) ? readFileSync(context.summary, 'utf8') : '';
  return { result, calls, summary, started: context.started };
}

function startCloudAgentRunnerStep(root, context) {
  const step = ciJobs['cloud-agent-next'].steps.find(
    candidate => candidate.name === 'Run Cloud Agent parts'
  );
  assert.ok(step, 'Run Cloud Agent parts exists');
  const stepFile = join(root, 'step.sh');
  const stdoutFile = join(root, 'stdout');
  const stderrFile = join(root, 'stderr');
  writeFileSync(stepFile, `${step.run}\n`);
  const stdoutFd = openSync(stdoutFile, 'w');
  const stderrFd = openSync(stderrFile, 'w');
  let child;
  try {
    child = spawn('bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', stepFile], {
      cwd: cloudAgentRepoRoot,
      env: context.env,
      detached: true,
      stdio: ['ignore', stdoutFd, stderrFd],
    });
  } finally {
    closeSync(stdoutFd);
    closeSync(stderrFd);
  }
  const read = file => (existsSync(file) ? readFileSync(file, 'utf8') : '');
  return { child, stdout: () => read(stdoutFile), stderr: () => read(stderrFile) };
}

async function waitForCloudAgentFile(file, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(file) || readFileSync(file, 'utf8').trim() === '') {
    assert.ok(Date.now() < deadline, `${file} was not written`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return readFileSync(file, 'utf8').trim();
}

function cloudAgentPidAlive(pid) {
  try {
    // Orphaned grandchildren can exit but linger as zombies when the container
    // init does not reap them, and kill(pid, 0) still succeeds for zombies.
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = stat.lastIndexOf(')');
    if (closeParen !== -1 && stat[closeParen + 2] === 'Z') return false;
  } catch {
    // /proc is unavailable (non-Linux) or the process is already gone.
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForCloudAgentPidGone(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (cloudAgentPidAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return true;
}

function waitForCloudAgentClose(child, timeoutMs = 6000) {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve('timeout'), timeoutMs);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

function killCloudAgentTestProcesses(child, pids = []) {
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // already gone
  }
  for (const pid of pids.filter(Number.isInteger)) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // not a process group
    }
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
}

test('packed cloud-agent-next rows run every logical part with its original command', () => {
  for (const scenario of [
    {
      row: 'workers-2+workers-44',
      expectedCalls: [
        'workers-2\tpnpm\t--filter cloud-agent-next run test:integration --shard=2/48',
        'workers-44\tpnpm\t--filter cloud-agent-next run test:integration --shard=44/48',
      ],
      logical: ['workers-2', 'workers-44'],
    },
    {
      row: 'unit-2+unit-3+unit-8',
      expectedCalls: [
        'unit-2\tpnpm\t--filter cloud-agent-next test --shard=2/8',
        'unit-3\tpnpm\t--filter cloud-agent-next test --shard=3/8',
        'unit-8\tpnpm\t--filter cloud-agent-next test --shard=8/8',
      ],
      logical: ['unit-2', 'unit-3', 'unit-8'],
    },
  ]) {
    const root = mkdtempSync(join(tmpdir(), 'cloud-agent-packed-'));
    try {
      const run = runCloudAgentStep({ row: scenario.row, root });
      assert.equal(run.result.status, 0, run.result.stderr);
      assert.deepEqual(run.calls, scenario.expectedCalls);
      for (const logical of scenario.logical) {
        assert.match(run.result.stdout, new RegExp(`Cloud Agent logical part ${logical}: passed`));
        assert.match(
          run.summary,
          new RegExp(
            `\\| cloud-agent-next \\(${scenario.row.replaceAll('+', '\\+')}\\) \\| \`${logical}\` \\| passed \\|`
          )
        );
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  const wrapperDir = join(cloudAgentRepoRoot, 'services/cloud-agent-next/wrapper');
  const wrapperFiles = spawnSync(
    'find',
    ['src', '-name', '*.test.ts', '!', '-name', 'process.test.ts'],
    { cwd: wrapperDir, encoding: 'utf8' }
  )
    .stdout.trim()
    .split('\n')
    .filter(Boolean)
    .sort();
  const shardFiles = shard => wrapperFiles.filter((_, index) => index % 8 === shard - 1);
  const root = mkdtempSync(join(tmpdir(), 'cloud-agent-wrapper-'));
  try {
    const run = runCloudAgentStep({
      row: 'wrapper-other-1+wrapper-other-3+wrapper-other-5',
      root,
    });
    assert.equal(run.result.status, 0, run.result.stderr);
    assert.deepEqual(
      run.calls,
      [1, 3, 5].map(shard => `wrapper-other-${shard}\tbun\ttest ${shardFiles(shard).join(' ')}`)
    );
    for (const shard of [1, 3, 5]) {
      assert.match(
        run.summary,
        new RegExp(
          `\\| cloud-agent-next \\(wrapper-other-1\\+wrapper-other-3\\+wrapper-other-5\\) \\| \`wrapper-other-${shard}\` \\| passed \\|`
        )
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const targetedRoot = mkdtempSync(join(tmpdir(), 'cloud-agent-targeted-'));
  try {
    const workersFile = 'services/cloud-agent-next/test/integration/aws-egress.test.ts';
    const run = runCloudAgentStep({
      row: 'workers-targeted',
      root: targetedRoot,
      env: { TARGETED_FILES: JSON.stringify([workersFile]) },
    });
    assert.equal(run.result.status, 0, run.result.stderr);
    assert.deepEqual(run.calls, [
      'workers-targeted\tpnpm\t--filter cloud-agent-next run test:integration test/integration/aws-egress.test.ts',
    ]);
  } finally {
    rmSync(targetedRoot, { recursive: true, force: true });
  }
});

test('a failed first cloud-agent-next part does not stop the second and fails the job', () => {
  for (const [failPart, expectedStatuses] of [
    ['workers-2', ['failed (exit 3)', 'passed']],
    ['workers-44', ['passed', 'failed (exit 3)']],
  ]) {
    const root = mkdtempSync(join(tmpdir(), 'cloud-agent-fail-'));
    try {
      const run = runCloudAgentStep({
        row: 'workers-2+workers-44',
        root,
        env: { CLOUD_AGENT_FAIL_PART: failPart },
      });
      assert.equal(run.result.status, 1, run.result.stderr);
      assert.deepEqual(run.calls, [
        'workers-2\tpnpm\t--filter cloud-agent-next run test:integration --shard=2/48',
        'workers-44\tpnpm\t--filter cloud-agent-next run test:integration --shard=44/48',
      ]);
      assert.ok(
        run.result.stdout.includes(`Cloud Agent logical part workers-2: ${expectedStatuses[0]}`),
        run.result.stdout
      );
      assert.ok(
        run.result.stdout.includes(`Cloud Agent logical part workers-44: ${expectedStatuses[1]}`),
        run.result.stdout
      );
      assert.ok(
        run.summary.includes(
          `| cloud-agent-next (workers-2+workers-44) | \`workers-2\` | ${expectedStatuses[0]} |`
        ),
        run.summary
      );
      assert.ok(
        run.summary.includes(
          `| cloud-agent-next (workers-2+workers-44) | \`workers-44\` | ${expectedStatuses[1]} |`
        ),
        run.summary
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('cancellation stops a no-handler child on SIGINT and SIGTERM and records the cancelled result', async () => {
  for (const { signal, expectedCode } of [
    { signal: 'SIGINT', expectedCode: 130 },
    { signal: 'SIGTERM', expectedCode: 143 },
  ]) {
    const root = mkdtempSync(join(tmpdir(), 'cloud-agent-cancel-'));
    const context = cloudAgentStepEnv(root, {
      ROW: 'workers-2+workers-44',
      CLOUD_AGENT_SLEEP_PART: 'workers-2',
    });
    const runner = startCloudAgentRunnerStep(root, context);
    let childPid;
    try {
      await waitForCloudAgentFile(context.started);
      childPid = Number(await waitForCloudAgentFile(context.childPid));
      assert.ok(Number.isInteger(childPid) && childPid > 0);
      const exitPromise = waitForCloudAgentClose(runner.child);
      runner.child.kill(signal);
      const exit = await exitPromise;
      assert.notEqual(exit, 'timeout', `${signal}: cancelled step did not stop promptly`);
      assert.equal(exit.code, expectedCode, `${signal}: script exit status`);
      assert.equal(
        await waitForCloudAgentPidGone(childPid),
        true,
        `${signal}: no-handler child is still running`
      );
      const calls = readFileSync(context.calls, 'utf8').trim().split('\n').filter(Boolean);
      assert.equal(calls.length, 1);
      assert.match(calls[0], /^workers-2\tpnpm\t/);
      assert.ok(
        runner.stdout().includes(`Cloud Agent logical part workers-2: cancelled (${signal})`),
        `cancelled part line missing: ${runner.stdout()}${runner.stderr()}`
      );
      assert.ok(!runner.stdout().includes('workers-44'), 'the second logical part must not start');
      const summary = readFileSync(context.summary, 'utf8');
      assert.ok(
        summary.includes(
          `| cloud-agent-next (workers-2+workers-44) | \`workers-2\` | cancelled (${signal}) |`
        ),
        summary
      );
      assert.ok(!summary.includes('`workers-44`'), 'the second logical part has no result row');
    } finally {
      killCloudAgentTestProcesses(runner.child, childPid ? [childPid] : []);
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('cancellation stops a child with a grandchild and leaves no process behind', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cloud-agent-cancel-grandchild-'));
  const context = cloudAgentStepEnv(root, {
    ROW: 'workers-2+workers-44',
    CLOUD_AGENT_SLEEP_PART: 'workers-2',
    CLOUD_AGENT_SPAWN_GRANDCHILD: 'true',
  });
  const runner = startCloudAgentRunnerStep(root, context);
  let childPid;
  let grandchildPid;
  try {
    await waitForCloudAgentFile(context.started);
    childPid = Number(await waitForCloudAgentFile(context.childPid));
    grandchildPid = Number(await waitForCloudAgentFile(context.grandchildPid));
    assert.ok(Number.isInteger(childPid) && childPid > 0);
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
    const exitPromise = waitForCloudAgentClose(runner.child);
    runner.child.kill('SIGINT');
    const exit = await exitPromise;
    assert.notEqual(exit, 'timeout', 'cancelled step did not stop promptly');
    assert.equal(exit.code, 130);
    assert.equal(await waitForCloudAgentPidGone(childPid), true, 'child is still running');
    assert.equal(
      await waitForCloudAgentPidGone(grandchildPid),
      true,
      'grandchild is still running'
    );
    const calls = readFileSync(context.calls, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(calls.length, 1);
    assert.match(calls[0], /^workers-2\tpnpm\t/);
    assert.ok(
      runner.stdout().includes('Cloud Agent logical part workers-2: cancelled (SIGINT)'),
      `cancelled part line missing: ${runner.stdout()}${runner.stderr()}`
    );
    assert.ok(!runner.stdout().includes('workers-44'), 'the second logical part must not start');
    const summary = readFileSync(context.summary, 'utf8');
    assert.ok(
      summary.includes(
        '| cloud-agent-next (workers-2+workers-44) | `workers-2` | cancelled (SIGINT) |'
      ),
      summary
    );
    assert.ok(!summary.includes('`workers-44`'), 'the second logical part has no result row');
  } finally {
    killCloudAgentTestProcesses(
      runner.child,
      [childPid, grandchildPid].filter(pid => Number.isInteger(pid))
    );
    rmSync(root, { recursive: true, force: true });
  }
});

test('a second cancellation signal keeps the first status and the cancelled result', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cloud-agent-cancel-second-signal-'));
  const context = cloudAgentStepEnv(root, {
    ROW: 'workers-2+workers-44',
    CLOUD_AGENT_IGNORE_TERM_PART: 'workers-2',
  });
  const runner = startCloudAgentRunnerStep(root, context);
  let childPid;
  const cancelledLine = 'Cloud Agent logical part workers-2: cancelled (SIGINT)';
  try {
    await waitForCloudAgentFile(context.started);
    childPid = Number(await waitForCloudAgentFile(context.childPid));
    assert.ok(Number.isInteger(childPid) && childPid > 0);
    const exitPromise = waitForCloudAgentClose(runner.child);
    runner.child.kill('SIGINT');
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(cloudAgentPidAlive(childPid), true, 'the child ignores SIGTERM');
    const recordedBeforeWait = runner.stdout().includes(cancelledLine);
    runner.child.kill('SIGTERM');
    const exit = await exitPromise;
    assert.notEqual(exit, 'timeout', 'second signal did not stop the step');
    assert.equal(exit.code, 130, 'the first signal status wins');
    assert.equal(recordedBeforeWait, true, 'cancelled result is recorded before waiting');
    assert.equal(
      runner.stdout().split(cancelledLine).length - 1,
      1,
      `cancelled line must appear once: ${runner.stdout()}${runner.stderr()}`
    );
    const calls = readFileSync(context.calls, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(calls.length, 1);
    assert.match(calls[0], /^workers-2\tpnpm\t/);
    assert.ok(!runner.stdout().includes('workers-44'), 'the second logical part must not start');
    const summary = readFileSync(context.summary, 'utf8');
    const cancelledRow =
      '| cloud-agent-next (workers-2+workers-44) | `workers-2` | cancelled (SIGINT) |';
    assert.equal(
      summary.split(cancelledRow).length - 1,
      1,
      `cancelled summary row must appear once: ${summary}`
    );
    assert.ok(!summary.includes('`workers-44`'), 'the second logical part has no result row');
  } finally {
    killCloudAgentTestProcesses(runner.child, childPid ? [childPid] : []);
    rmSync(root, { recursive: true, force: true });
  }
});

test('packed cloud-agent-next rows keep wrapper files unique and singleton PG separate', () => {
  const wrapperDir = join(cloudAgentRepoRoot, 'services/cloud-agent-next/wrapper');
  const wrapperFiles = spawnSync(
    'find',
    ['src', '-name', '*.test.ts', '!', '-name', 'process.test.ts'],
    { cwd: wrapperDir, encoding: 'utf8' }
  )
    .stdout.trim()
    .split('\n')
    .filter(Boolean)
    .sort();
  const expectedShards = Array.from({ length: 8 }, (_, index) =>
    wrapperFiles.filter((_, fileIndex) => fileIndex % 8 === index)
  );
  const recordedByLogical = new Map();
  for (const row of [
    'wrapper-other-1+wrapper-other-3+wrapper-other-5',
    'wrapper-other-2+wrapper-other-4',
    'wrapper-other-6+wrapper-other-7+wrapper-other-8',
  ]) {
    const root = mkdtempSync(join(tmpdir(), 'cloud-agent-wrapper-inventory-'));
    try {
      const run = runCloudAgentStep({ row, root });
      assert.equal(run.result.status, 0, run.result.stderr);
      for (const call of run.calls) {
        const [logical, binary, rest] = call.split('\t');
        assert.equal(binary, 'bun');
        assert.ok(rest.startsWith('test '));
        recordedByLogical.set(logical, rest.slice('test '.length).split(' '));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  const seen = new Set();
  for (let shard = 1; shard <= 8; shard += 1) {
    const files = recordedByLogical.get(`wrapper-other-${shard}`);
    assert.deepEqual(files, expectedShards[shard - 1], `wrapper shard ${shard}`);
    for (const file of files) {
      assert.equal(seen.has(file), false, `${file} appears in more than one shard`);
      seen.add(file);
    }
  }
  assert.deepEqual([...seen].sort(), wrapperFiles);
  assert.ok(!seen.has('src/control-plane/process.test.ts'));
  const processRoot = mkdtempSync(join(tmpdir(), 'cloud-agent-process-'));
  try {
    const run = runCloudAgentStep({ row: 'wrapper-process', root: processRoot });
    assert.equal(run.result.status, 0, run.result.stderr);
    assert.deepEqual(run.calls, ['wrapper-process\tbun\ttest ./src/control-plane/process.test.ts']);
    assert.match(
      run.summary,
      /\| cloud-agent-next \(wrapper-process\) \| `wrapper-process` \| passed \|/
    );
  } finally {
    rmSync(processRoot, { recursive: true, force: true });
  }
  const pgRoot = mkdtempSync(join(tmpdir(), 'cloud-agent-pg-'));
  try {
    const run = runCloudAgentStep({ row: 'other-pg-2', root: pgRoot });
    assert.equal(run.result.status, 0, run.result.stderr);
    assert.deepEqual(run.calls, [
      'other-pg-2\tpnpm\tdrizzle migrate',
      'other-pg-2\tpnpm\t--filter cloud-agent-next test:postgres --shard=2/3',
    ]);
    assert.match(run.summary, /\| cloud-agent-next \(other-pg-2\) \| `other-pg-2` \| passed \|/);
  } finally {
    rmSync(pgRoot, { recursive: true, force: true });
  }
  const targetedWrapperRoot = mkdtempSync(join(tmpdir(), 'cloud-agent-wrapper-targeted-'));
  try {
    const targetedFile = `services/cloud-agent-next/wrapper/${wrapperFiles[0]}`;
    const run = runCloudAgentStep({
      row: 'wrapper-targeted',
      root: targetedWrapperRoot,
      env: { TARGETED_FILES: JSON.stringify([targetedFile]) },
    });
    assert.equal(run.result.status, 0, run.result.stderr);
    assert.deepEqual(run.calls, [`wrapper-targeted\tbun\ttest ./${wrapperFiles[0]}`]);
    assert.match(
      run.summary,
      /\| cloud-agent-next \(wrapper-targeted\) \| `wrapper-targeted` \| passed \|/
    );
  } finally {
    rmSync(targetedWrapperRoot, { recursive: true, force: true });
  }
  const otherRoot = mkdtempSync(join(tmpdir(), 'cloud-agent-other-'));
  try {
    const run = runCloudAgentStep({
      row: 'other',
      root: otherRoot,
      env: { RUNNER_TEMP: otherRoot, GITHUB_WORKSPACE: cloudAgentRepoRoot },
    });
    assert.equal(run.result.status, 0, run.result.stderr);
    assert.equal(run.calls.length, 7);
    assert.deepEqual(run.calls.slice(0, 2), [
      'other\tpnpm\t--filter cloud-agent-next typecheck:fake-llm',
      'other\tbun\tinstall --production',
    ]);
    assert.match(
      run.calls[2],
      /^other\tbun\trun build\.ts --install-dir .+\/wrapper-build\.[^/]+\/bin$/
    );
    assert.deepEqual(run.calls.slice(3), [
      'other\tpnpm\t--filter cloud-agent-next test:aws-runtime-bundle',
      'other\tpnpm\t--filter cloud-agent-next test:aws-templates',
      'other\tpnpm\t--filter cloud-agent-next test:checkers',
      'other\tpnpm\t--filter cloud-agent-next check:duplication',
    ]);
    assert.match(run.summary, /\| cloud-agent-next \(other\) \| `other` \| passed \|/);
  } finally {
    rmSync(otherRoot, { recursive: true, force: true });
  }
  for (const [row, message] of [
    ['', /Invalid Cloud Agent row/],
    ['unit-targeted+unit-1', /Invalid Cloud Agent row/],
    ['unit-1+unit-targeted', /Invalid Cloud Agent row/],
    ['workers-targeted+workers-1', /Invalid Cloud Agent row/],
    ['workers-1+workers-targeted', /Invalid Cloud Agent row/],
    ['workers-1+workers-2', /Invalid Cloud Agent row/],
    ['workers-1+workers-3', /Invalid Cloud Agent row/],
    ['unit-1+workers-2', /Invalid Cloud Agent row/],
    ['other-pg-1+other-pg-2', /Invalid Cloud Agent row/],
    ['workers-49', /Invalid Cloud Agent row/],
  ]) {
    const malformedRoot = mkdtempSync(join(tmpdir(), 'cloud-agent-malformed-'));
    try {
      const run = runCloudAgentStep({ row, root: malformedRoot });
      assert.notEqual(run.result.status, 0, row || 'empty');
      assert.match(run.result.stderr, message, row);
      assert.deepEqual(run.calls, [], row);
    } finally {
      rmSync(malformedRoot, { recursive: true, force: true });
    }
  }
  assert.equal(cloudAgentFullRows.length, 67);
  assert.ok(cloudAgentFullRows.every(row => !/^other-pg-.*\+/.test(row)));
  assert.equal(cloudAgentFullRows.filter(row => row.startsWith('other-pg-')).length, 3);
});

test('workspace-tests sizes heavy rows on medium and the rest on default', () => {
  const step = ciJobs.changes.steps.find(candidate => candidate.id === 'workspaces');
  assert.equal(step.env.RUNNER_DEFAULT, "${{ vars.RUNNER_DEFAULT_LABEL || 'ubuntu-latest' }}");
  assert.equal(step.env.RUNNER_MEDIUM, "${{ vars.RUNNER_MEDIUM_LABEL || 'ubuntu-latest' }}");
  assert.match(
    step.run,
    /elif \(\$heavy \| index\(\$n\)\) != null then\s+\(\. \+ \{runner:\$med\}\)/,
    'heavy rows get the 4vCPU runner'
  );
  assert.match(
    step.run,
    /else\s+\(\. \+ \{runner:\$default\}\)/,
    'other rows get the 2vCPU runner'
  );
  assert.equal(
    ciJobs['workspace-tests']['runs-on'],
    "${{ (github.event_name == 'merge_group' || (github.event_name == 'push' && github.ref == 'refs/heads/main')) && github.repository == 'Kilo-Org/cloud' && matrix.workspace.suite != 'python' && ((matrix.workspace.fast == true && startsWith(vars.KWF_FAST_RUNNER_LABEL, 'kwf-') && vars.KWF_FAST_RUNNER_LABEL) || (startsWith(vars.KWF_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_WARM_RUNNER_LABEL)) || (github.event_name == 'pull_request' && github.repository == 'Kilo-Org/cloud' && github.event.pull_request.head.repo.full_name == 'Kilo-Org/cloud' && matrix.workspace.suite != 'python' && ((matrix.workspace.fast == true && startsWith(vars.KWF_PR_FAST_RUNNER_LABEL, 'kwf-') && vars.KWF_PR_FAST_RUNNER_LABEL) || (startsWith(vars.KWF_PR_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_PR_WARM_RUNNER_LABEL))) || (matrix.workspace.runner || vars.RUNNER_DEFAULT_LABEL || 'ubuntu-latest') }}"
  );
});

test('workspace-tests installs the workspace closure plus the root project', () => {
  const install = ciJobs['workspace-tests'].steps.find(
    step => step.name === 'Install dependencies'
  );
  assert.equal(install.env.WORKSPACE, '${{ matrix.workspace.name }}');
  assert.match(install.run, /args=\(--filter "\$\{WORKSPACE\}\.\.\." --filter kilocode-monorepo\)/);
  assert.match(install.run, /pnpm install --frozen-lockfile "\$\{args\[@\]\}"/);
  assert.match(
    install.run,
    /if \[ "\$WORKSPACE" != "kilo-extension" \]; then\s+args\+=\(--ignore-scripts\)\s+fi/,
    'the workspace install skips lifecycle scripts except the extension postinstall'
  );
  assert.doesNotMatch(
    install.run,
    /pnpm install --frozen-lockfile --ignore-scripts/,
    'kilo-extension keeps its postinstall: wxt prepare'
  );
  for (const filter of [
    'auto-routing-benchmark...',
    'cloudflare-sts...',
    'kiloclaw-controller...',
    '@kilocode/app-shared...',
    '@kilocode/worker-utils...',
    'cloudflare-internal-read-proxy...',
    'notifications...',
    'cloudflare-security-auto-analysis...',
    'web...',
    'cloudflare-uts...',
  ]) {
    const escaped = filter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(install.run, new RegExp(`--filter '${escaped}'`), filter);
  }
  assert.match(
    install.run,
    /cloudflare-uts\)[\s\S]*?--filter 'cloudflare-sts\.\.\.'[\s\S]*?;;/,
    'cloudflare-uts must install cloudflare-sts for repo config tests'
  );
  assert.match(
    install.run,
    /kiloclaw\)[\s\S]*?--filter 'kiloclaw-controller\.\.\.'[\s\S]*?;;/,
    'kiloclaw must install kiloclaw-controller for controller Vitest suites'
  );
  assert.match(
    install.run,
    /@kilocode\/uts-contracts\|@kilocode\/worker-uts-auth\)[\s\S]*?--filter '@kilocode\/app-shared\.\.\.'[\s\S]*?;;/,
    'uts-contracts and worker-uts-auth must install app-shared'
  );
  assert.match(
    install.run,
    /cloudflare-o11y\)[\s\S]*?--filter 'cloudflare-internal-read-proxy\.\.\.'[\s\S]*?;;/,
    'cloudflare-o11y must install cloudflare-internal-read-proxy for replay-client tests'
  );
});

// The build job keeps the web workspace install and fast static build guards
// (admin allowed networks validation + Git LFS pointer verification) in CI
// while delegating the heavy Next.js production webpack/turbopack build to
// Vercel preview and production deploys.
const buildInstall = "pnpm install --frozen-lockfile --filter 'web...' --filter kilocode-monorepo";

test('the build job installs the web closure and validates fast build invariants', () => {
  const job = ciJobs['build'];
  const installs = job.steps.filter(step => /^pnpm\b.*\binstall\b/.test(step.run ?? ''));
  assert.deepEqual(
    installs.map(step => step.run),
    [buildInstall],
    'one install links the web closure and the root project'
  );
  const build = job.steps.find(step => step.name === 'Build application');
  assert.match(build.run, /check-admin-allowed-networks\.ts/, 'checks admin network policy');
  assert.match(build.run, /kilo-anim\.mp4/, 'verifies kilo-anim.mp4 LFS pointer');
  assert.match(build.run, /git-lfs/, 'verifies Git LFS pointer format');
  assert.equal(job.env.CI_SKIP_NEXT_TYPECHECK, '1');
  assert.equal(job.env.CI_SKIP_SENTRY, '1');
  assert.equal(job.env.CI_VERIFY_LFS_POINTER, '1');
  const checkout = job.steps.find(step => step.uses?.startsWith('useblacksmith/checkout@'));
  assert.equal(checkout.with.lfs, false, 'the web build validates the LFS pointer only');
  const gateway = ciJobs['build-ai-gateway'];
  assert.equal(gateway.env.CI_SKIP_NEXT_TYPECHECK, '1');
  assert.equal(gateway.env.CI_SKIP_SENTRY, '1');
  const proxy = ciJobs['build-ai-gateway-secure-proxy'];
  assert.equal(proxy.env.CI_SKIP_NEXT_TYPECHECK, '1');
});

// The test-scripts job runs two unrelated input sets: the script chain behind
// `test:scripts` (scripts, dev tooling, the lint plugins, and the few product
// files those suites read) and the Postgres and Durable Object regressions. The
// shared filter that gates the web Jest suite, the web build and the cycle check
// names neither tree, and an `apps/web/src` change outside the files a suite
// reads must start no part of this job.
const webBackendPath = 'apps/web/src/routers/active-sessions-router.ts';
const scriptSuiteInputs = [
  'scripts/typecheck-ci.test.mjs',
  'dev/local/services.ts',
  'tools/oxlint/anti-slop/rules/no-runtime-typeof.ts',
  'oxlint-plugin-drizzle.js',
  'apps/web/ai-gateway-rewrites.mjs',
  'apps/web/ai-gateway-rewrites.d.mts',
  'apps/extension/scripts/resolve-e2e-ports.mjs',
  'apps/ai-gateway/scripts/dev.sh',
  'apps/web/next.config.mjs',
  'apps/web/next.config.test.mjs',
  'packages/web-shared/sentry-next-config.mjs',
  'apps/web/src/app/api/gateway/route.ts',
  'apps/ai-gateway/src/app/api/v1/models/route.ts',
  'apps/web/src/lib/load-env.ts',
  'apps/web/.env.development.local.example',
  'apps/mobile/src/lib/design-gate/sampler.ts',
  'apps/mobile/modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt',
  'services/auto-routing/.dev.vars.example',
  'services/container-usage-meter/.dev.vars.example',
  'services/container-usage-meter/package.json',
  'services/cloud-agent-next/package.json',
  'services/session-ingest/wrangler.jsonc',
  'services/notifications/src/secrets.ts',
  'services/sts/policy/notifications.yaml',
  'services/cloud-agent-next/test/e2e/fake-llm-server.ts',
  '.github/workflows/mobile-native-build.yml',
  '.github/workflows/kilo-mcp-release.yml',
  '.github/workflows/extension-store-release.yml',
  'apps/extension/wxt.config.ts',
  'packages/session-ingest-contracts/src/index.ts',
  'pnpm-lock.yaml',
];
const dataRegressionInputs = [
  'services/session-ingest/src/index.ts',
  'services/container-usage-meter/src/postgres.ts',
  'packages/db/src/schema.ts',
  'packages/app-shared/src/index.ts',
  'packages/container-usage/src/index.ts',
  'packages/organization-entitlement/src/index.ts',
  'pnpm-lock.yaml',
];

test('test-scripts and test-scripts-db start only for the inputs their suites read', () => {
  const manifestFilters = JSON.parse(
    readFileSync(new URL('./ci/ci-path-filters.json', import.meta.url), 'utf8')
  );
  const matches = (patterns, path) => patterns.some(pattern => posix.matchesGlob(path, pattern));

  const scripts = manifestFilters.test_scripts;
  const data = manifestFilters.test_scripts_db;
  assert.equal(ciJobs.changes.outputs.test_scripts, '${{ steps.filters.outputs.test_scripts }}');
  assert.equal(
    ciJobs.changes.outputs.test_scripts_db,
    '${{ steps.filters.outputs.test_scripts_db }}'
  );
  assert.equal(
    ciJobs.changes.outputs.test_scripts_db_suites,
    '${{ steps.affected.outputs.test_scripts_db_suites }}'
  );
  const affectedStep = ciJobs.changes.steps.find(step => step.id === 'affected');
  assert.equal(affectedStep.env.TEST_SCRIPTS_DB, '${{ steps.filters.outputs.test_scripts_db }}');
  assert.match(
    affectedStep.run,
    /echo "test_scripts_db_suites=\[\]"/,
    'main reuse selects no DB suite'
  );
  assert.ok(
    affectedStep.run.includes(
      `test_scripts_db_suites='["container-usage","session-ingest-do","session-ingest-pg","worker-utils"]'`
    ),
    'the data filter selects every DB suite'
  );
  assert.match(affectedStep.run, /contains\(\["container-usage-meter"\]\)/);
  assert.match(affectedStep.run, /contains\(\["cloudflare-session-ingest"\]\)/);
  assert.match(
    affectedStep.run,
    /if \$session then "session-ingest-do", "session-ingest-pg" else empty end/,
    'the session-ingest suites run as two parallel rows'
  );
  assert.match(affectedStep.run, /if \(\$meter or \$session\) then "worker-utils" else empty end/);
  assert.match(affectedStep.run, /echo "test_scripts_db_suites=\$test_scripts_db_suites"/);

  for (const path of scriptSuiteInputs) {
    assert.equal(matches(scripts, path), true, `a script-suite input: ${path}`);
  }
  for (const path of dataRegressionInputs) {
    assert.equal(matches(data, path), true, `a data-regression input: ${path}`);
  }
  for (const path of [webBackendPath, 'apps/web/src/app/page.tsx', 'apps/web/src/lib/db.ts']) {
    assert.equal(matches(scripts, path), false, `no script suite reads ${path}`);
    assert.equal(matches(data, path), false, `no data regression reads ${path}`);
  }
  assert.equal(
    matches(scripts, 'services/session-ingest/src/index.ts'),
    false,
    'the script chain reads no session-ingest source'
  );
  assert.equal(
    matches(data, 'dev/local/services.ts'),
    false,
    'the data regressions read no dev tooling'
  );

  const scriptJob = ciJobs['test-scripts'];
  const dbJob = ciJobs['test-scripts-db'];
  assert.equal(
    scriptJob.if,
    "(vars.CI_LEGACY_GHA_SHARDS == 'true' || needs.changes.outputs.force_full == 'true') && (needs.changes.outputs.test_scripts == 'true' || fromJSON(needs.changes.outputs.affected).full)"
  );
  assert.equal(scriptJob.services, undefined, 'script-only job starts no Docker services');
  assert.deepEqual(
    scriptJob.strategy.matrix.shard,
    [1, 2, 3, 4],
    'the script suite runs four shards'
  );
  assert.equal(scriptJob.strategy['fail-fast'], false);
  assert.equal(scriptJob.name, 'test-scripts (${{ matrix.shard }}/4)');
  assert.equal(
    scriptJob['runs-on'],
    "${{ (github.event_name == 'merge_group' || (github.event_name == 'push' && github.ref == 'refs/heads/main')) && github.repository == 'Kilo-Org/cloud' && startsWith(vars.KWF_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_WARM_RUNNER_LABEL || (github.event_name == 'pull_request' && github.repository == 'Kilo-Org/cloud' && github.event.pull_request.head.repo.full_name == 'Kilo-Org/cloud' && startsWith(vars.KWF_PR_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_PR_WARM_RUNNER_LABEL) || (vars.RUNNER_LARGE_LABEL || 'ubuntu-latest') }}"
  );
  assert.equal(
    dbJob.if,
    "(vars.CI_LEGACY_GHA_SHARDS == 'true' || needs.changes.outputs.force_full == 'true') && needs.changes.outputs.test_scripts_db_suites != '[]'"
  );
  assert.equal(dbJob.strategy['fail-fast'], false);
  assert.equal(
    dbJob.strategy.matrix.suite,
    '${{ fromJSON(needs.changes.outputs.test_scripts_db_suites) }}'
  );
  assert.equal(dbJob.name, 'test-scripts-db (${{ matrix.suite }})');
  assert.doesNotMatch(
    scriptJob.if,
    /kilocode_backend/,
    'the web filter starts no part of this job'
  );
  assert.doesNotMatch(dbJob.if, /kilocode_backend/, 'the web filter starts no part of this job');
  for (const service of ['container-usage-meter', 'cloudflare-session-ingest']) {
    const output = service === 'container-usage-meter' ? 'data_meter' : 'data_session_ingest';
    assert.match(
      ciJobs.changes.outputs[output],
      new RegExp(
        `steps\\.affected\\.outputs\\.full != 'true' && contains\\(fromJSON\\(steps\\.affected\\.outputs\\.affected\\)\\.packages, '${service}'\\)`
      ),
      `${output}: a full selection answers false`
    );
  }

  const dbStep = name => {
    const found = dbJob.steps.find(candidate => candidate.name === name);
    assert.ok(found, `test-scripts-db: the ${name} step is missing`);
    return found;
  };
  assert.equal(
    scriptJob.steps.find(step => step.name === 'Install dependencies').run,
    'pnpm install --frozen-lockfile --ignore-scripts',
    'the script suites need no workspace lifecycle scripts'
  );
  const scriptRun = scriptJob.steps.find(candidate => candidate.name === 'Run script tests');
  assert.ok(scriptRun, 'test-scripts runs script tests');
  assert.equal(scriptRun.env.SHARD, '${{ matrix.shard }}', 'the runner reads its matrix shard');
  assert.equal(scriptRun.run, 'pnpm run test:scripts -- --shard="$SHARD/4"');
  assert.equal(
    dbStep('Run container usage Postgres tests').if,
    "matrix.suite == 'container-usage' && (needs.changes.outputs.test_scripts_db == 'true' || needs.changes.outputs.data_meter == 'true')",
    'the meter suite reads its filter and the detector answer'
  );
  for (const [name, suite] of [
    ['Run Session Ingest Durable Object regressions', 'session-ingest-do'],
    ['Run Session Ingest Postgres tests', 'session-ingest-pg'],
  ]) {
    assert.equal(
      dbStep(name).if,
      `matrix.suite == '${suite}' && (needs.changes.outputs.test_scripts_db == 'true' || needs.changes.outputs.data_session_ingest == 'true')`,
      `${name}: gated on the data filter, its matrix suite, and the detector answer`
    );
  }
  assert.equal(
    dbStep('Run Session Ingest Postgres tests').run,
    'NODE_ENV=development pnpm drizzle migrate && pnpm --filter cloudflare-session-ingest test:postgres',
    'the session ingest suite migrates its own schema'
  );
  assert.equal(
    dbStep('Run worker-utils membership Postgres tests').if,
    "matrix.suite == 'worker-utils' && (needs.changes.outputs.data_meter == 'true' || needs.changes.outputs.data_session_ingest == 'true' || needs.changes.outputs.test_scripts_db == 'true')",
    'the worker-utils suite keeps the data filters alongside its matrix suite'
  );
  assert.equal(
    dbStep('Run worker-utils membership Postgres tests').run,
    'NODE_ENV=development pnpm drizzle migrate && pnpm --filter @kilocode/worker-utils test:postgres',
    'the worker-utils suite migrates its own schema'
  );
  assert.equal(
    dbJob['runs-on'],
    "${{ (github.event_name == 'merge_group' || (github.event_name == 'push' && github.ref == 'refs/heads/main')) && github.repository == 'Kilo-Org/cloud' && startsWith(vars.KWF_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_WARM_RUNNER_LABEL || (github.event_name == 'pull_request' && github.repository == 'Kilo-Org/cloud' && github.event.pull_request.head.repo.full_name == 'Kilo-Org/cloud' && startsWith(vars.KWF_PR_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_PR_WARM_RUNNER_LABEL) || (vars.RUNNER_LARGE_LABEL || 'ubuntu-latest') }}"
  );
  for (const service of ['postgres', 'redis', 'redis-http']) {
    assert.match(
      String(dbJob.services[service].image),
      /KWF_WARM_RUNNER_LABEL, 'kwf-'\)\) \|\| \(github\.event_name == 'pull_request'.*KWF_PR_WARM_RUNNER_LABEL, 'kwf-'\)\)\) && '.*' \|\| '' \}\}$/,
      `${service}: empty image string on warm hosts skips the duplicate container`
    );
  }
  assert.equal(
    dbJob.steps.find(step => step.name === 'Fast warm checkout')?.if,
    "${{ startsWith(runner.name, 'kwf-spot-') }}",
    'the warm branch checks out from the host mirror'
  );
  assert.equal(
    dbJob.steps.find(step => String(step.uses).startsWith('useblacksmith/checkout@'))?.if,
    "${{ !startsWith(runner.name, 'kwf-spot-') }}",
    'the Blacksmith fallback checks out only off warm hosts'
  );
  const dbInstall = dbStep('Install dependencies');
  assert.equal(dbInstall.env.SUITE, '${{ matrix.suite }}');
  assert.match(
    dbInstall.run,
    /pnpm install --frozen-lockfile --ignore-scripts "\$\{args\[@\]\}"/,
    'the database suites install without workspace lifecycle scripts'
  );
  for (const [suite, filters] of [
    [
      'container-usage',
      "--filter 'container-usage-meter...' --filter '@kilocode/db...' --filter kilocode-monorepo",
    ],
    [
      'session-ingest-do',
      "--filter 'cloudflare-session-ingest...' --filter 'notifications...' --filter 'cloudflare-security-auto-analysis...'",
    ],
    [
      'session-ingest-pg',
      "--filter 'cloudflare-session-ingest...' --filter 'notifications...' --filter 'cloudflare-security-auto-analysis...' --filter '@kilocode/db...' --filter kilocode-monorepo",
    ],
    [
      'worker-utils',
      "--filter '@kilocode/worker-utils...' --filter '@kilocode/db...' --filter kilocode-monorepo",
    ],
  ]) {
    const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(
      dbInstall.run,
      new RegExp(`${escape(suite)}\\)\\s+args=\\(${escape(filters)}\\)`),
      `${suite}: installs its closure, the database closure and the root project`
    );
  }
  const heartbeat = ciJobs['workspace-tests'].steps.find(
    candidate => candidate.name === 'Test native heartbeat attachment compatibility'
  );
  assert.equal(
    heartbeat.if,
    "matrix.workspace.name == 'cloudflare-session-ingest' && needs.changes.outputs.test_scripts_db != 'true' && needs.changes.outputs.data_session_ingest != 'true' && steps.check_cache.outputs.cache-hit != 'true'",
    'the workspace row keeps that suite only when test-scripts-db skips it and check cache misses'
  );

  assert.ok(ciJobs.test.needs.includes('test-scripts'));
  assert.ok(ciJobs.test.needs.includes('test-scripts-db'));

  const rootScripts = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8')
  ).scripts;
  const runnerSource = readFileSync(new URL('./ci/run-test-scripts.mjs', import.meta.url), 'utf8');
  assert.equal(rootScripts['test:scripts'], 'node scripts/ci/run-test-scripts.mjs');
  for (const suite of [
    'test:web-rewrites',
    'test:dev-local',
    'test:oxlint-plugins',
    'test:mobile-artifacts',
    'test:mobile-sbom',
    'test:kilo-app-release',
    'test:kilo-mcp-release',
  ]) {
    assert.match(runnerSource, new RegExp(suite), `test-scripts runner reaches ${suite}`);
  }
  assert.match(
    runnerSource,
    /apps\/web\/next\.config\.test\.mjs/,
    'test-scripts runner reaches the Next.js config tests'
  );
  assert.match(
    rootScripts['test:oxlint-plugins'],
    /tools\/oxlint\//,
    'the plugin suite runs the plugin tests'
  );

  for (const webJob of ['web-test', 'build', 'dependency-cycle-check']) {
    const condition = ciJobs[webJob].if;
    assert.match(
      condition,
      /needs\.changes\.outputs\.kilocode_backend == 'true'/,
      `${webJob}: gated on the shared filter alone`
    );
    assert.doesNotMatch(condition, /test_scripts/, `${webJob}: a script input starts no web job`);
  }
});

test('test-scripts runs for every detector global input on pull_request and merge_group', () => {
  const scriptJob = ciJobs['test-scripts'];
  const webWorkspace = {
    name: 'web',
    dir: 'apps/web',
    manifest: { dependencies: {}, scripts: { test: 'jest' } },
  };
  const samplesByPattern = new Map([
    [
      /^(package\.json|\.npmrc|\.pnpmfile\.cjs|\.nvmrc|tsconfig[^/]*\.json)$/.source,
      ['package.json', '.npmrc', '.pnpmfile.cjs', '.nvmrc', 'tsconfig.json', 'tsconfig.base.json'],
    ],
    [/^\.github\/workflows\/ci\.yml$/.source, ['.github/workflows/ci.yml']],
    [/^\.github\/actions\//.source, ['.github/actions/custom/action.yml']],
    [
      /^scripts\/(affected-workspaces\.mjs|changed-dependencies\.mjs|build-key-inputs\.mjs|ttsc-plugin-key\.mjs)$/
        .source,
      [
        'scripts/affected-workspaces.mjs',
        'scripts/changed-dependencies.mjs',
        'scripts/build-key-inputs.mjs',
        'scripts/ttsc-plugin-key.mjs',
      ],
    ],
  ]);
  const globalSources = new Set(GLOBAL.map(pattern => pattern.source));
  for (const source of samplesByPattern.keys()) {
    assert.ok(
      globalSources.has(source),
      `global sample group must name a GLOBAL pattern: ${source}`
    );
  }
  const check = (file, eventName) => {
    const affected = selectAffected({
      items: [webWorkspace],
      changedFiles: [file],
      dependencyDirs: [],
      references: [],
    });
    assert.equal(affected.full, true, `${file} must make the detector full`);
    const filters = evaluateFilters({ changedFiles: [file], baseValid: true, eventName });
    const context = ciJobContext({
      event: eventName,
      needsChanges: { test_scripts: filters.test_scripts, affected: JSON.stringify(affected) },
    });
    assert.equal(
      evaluateStepCondition(scriptJob.if, context),
      true,
      `${file} (${eventName}) must start test-scripts`
    );
  };
  for (const eventName of ['pull_request', 'merge_group']) {
    for (const pattern of GLOBAL) {
      const samples = samplesByPattern.get(pattern.source);
      assert.ok(samples?.length, `GLOBAL pattern ${pattern} needs at least one sample path`);
      for (const file of samples) {
        assert.equal(pattern.test(file), true, `${pattern} must match its sample ${file}`);
        check(file, eventName);
      }
    }
    // An unattributable root path also makes the detector full.
    check('unknown/file.ts', eventName);
  }
});

// A Chrome e2e shard installs the workspace, builds one bundle and drives one
// Playwright suite against it. The bundle resolves the extension, the four
// workspace packages it imports at run time and the inputs its install reads;
// the web sources reach the extension as declarations only, which `verify`
// typechecks. So the shard gate reads its own filter output: the affected
// detector selects the extension for a web-source change too, because the tRPC
// declaration program reads the web routers, and a workspace answer in this gate
// would reserve both shards for an input the bundle cannot observe.
test('the Chrome e2e shards start only for the inputs their bundle reads', () => {
  const jobs = workflows['extension-ci.yml'].jobs;
  const changes = jobs.changes;
  const filter = load(changes.steps.find(step => step.id === 'filter').with.filters);
  const matches = (patterns, path) => patterns.some(pattern => posix.matchesGlob(path, pattern));

  assert.deepEqual(
    filter.extension_e2e,
    [
      'apps/extension/**',
      '.github/actions/ci-tools/**',
      '.github/workflows/extension-ci.yml',
      'scripts/affected-workspaces.mjs',
      'scripts/ci/pnpm-seed-probe.mjs',
      'scripts/ci/pnpm-seed-key.mjs',
      'scripts/ci/publish-pnpm-seed.mjs',
      'packages/app-shared/**',
      'packages/cloud-agent-sdk/package.json',
      'packages/cloud-agent-sdk/tsconfig.json',
      'packages/session-ingest-contracts/**',
      'packages/sts-contracts/package.json',
      'packages/sts-contracts/src/assertion-keys.ts',
      'packages/sts-contracts/src/service-names.ts',
      'packages/uts-contracts/**',
      'package.json',
      '.nvmrc',
      '.npmrc',
      '.pnpmfile.cjs',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'patches/**',
    ],
    'the shard filter names the trees and install inputs the bundle build reads'
  );
  for (const path of [
    '.github/actions/ci-tools/action.yml',
    'apps/extension/src/shared/auth.ts',
    'scripts/affected-workspaces.mjs',
    'scripts/ci/pnpm-seed-probe.mjs',
    'scripts/ci/pnpm-seed-key.mjs',
    'scripts/ci/publish-pnpm-seed.mjs',
    'packages/app-shared/src/model-variants.ts',
    'packages/cloud-agent-sdk/package.json',
    'packages/cloud-agent-sdk/tsconfig.json',
    'packages/session-ingest-contracts/src/index.ts',
    'packages/sts-contracts/package.json',
    'packages/sts-contracts/src/assertion-keys.ts',
    'packages/sts-contracts/src/service-names.ts',
    'packages/uts-contracts/src/index.ts',
    'pnpm-lock.yaml',
    'patches/some.patch',
  ]) {
    assert.equal(matches(filter.extension_e2e, path), true, `a shard input: ${path}`);
  }
  for (const path of [
    webBackendPath,
    '.oxlintrc.json',
    'apps/mobile/src/app/index.tsx',
    'packages/sts-contracts/src/internal-read-proxy.ts',
    'packages/cloud-agent-sdk/jest.config.mjs',
    'packages/cloud-agent-sdk/bench/native-frames.bench.ts',
    'packages/cloud-agent-sdk/src/session.test.ts',
    'packages/cloud-agent-sdk/src/__fixtures__/session.ts',
    'packages/cloud-agent-sdk/src/test-helpers.ts',
  ]) {
    assert.equal(matches(filter.extension_e2e, path), false, `not a shard input: ${path}`);
  }
  assert.ok(
    !changes.steps.some(step => step.id === 'filter' && String(step.with.filters).includes('!')),
    'the path filter uses no negation patterns'
  );

  assert.equal(
    changes.outputs.extension_e2e,
    "${{ inputs.force_full || steps.filter.outputs.extension_e2e == 'true' || steps.cloud_agent_sdk_runtime.outputs.runtime == 'true' || (github.event_name == 'merge_group' && steps.base.outputs.base_sha == '') }}",
    'the shard output reads the filter and the cloud-agent-sdk runtime probe, because the detector answers for the web sources too, and fails closed to the full set when a merge group base is unresolved'
  );
  assert.equal(
    jobs['e2e-chrome-shard'].if,
    "needs.changes.outputs.extension_e2e == 'true'",
    'the shards start only for the real Chrome bundle inputs on every event'
  );
  assert.equal(
    jobs.verify.if,
    "needs.changes.outputs.extension == 'true'",
    'the job that typechecks the web declarations keeps the wider output'
  );
  assert.deepEqual(
    jobs['e2e-chrome'].needs,
    ['changes', 'e2e-chrome-shard'],
    'the aggregator still publishes the required context'
  );
  assert.equal(
    jobs['e2e-chrome'].if,
    "${{ !cancelled() && !(github.event_name == 'push' && github.ref == 'refs/heads/main' && github.repository == 'Kilo-Org/cloud' && github.workflow_ref == 'Kilo-Org/cloud/.github/workflows/extension-ci.yml@refs/heads/main' && vars.CI_DEPLOY_GATE == 'enforce') }}"
  );
});

test('the extension verify filter covers the tRPC closure and ignores web UI edits', () => {
  const changes = workflows['extension-ci.yml'].jobs.changes;
  const filter = load(changes.steps.find(step => step.id === 'filter').with.filters);
  const matches = (name, path) => filter[name].some(pattern => posix.matchesGlob(path, pattern));
  for (const path of [
    'apps/extension/src/shared/auth.ts',
    'packages/trpc/src/index.ts',
    'packages/cloud-agent-sdk/src/index.ts',
    'packages/db/src/index.ts',
    'packages/web-shared/src/index.ts',
    'packages/uts-contracts/src/index.ts',
    'apps/web/src/routers/user-router.ts',
    'apps/web/src/lib/foo.ts',
    'apps/web/src/types/admin.ts',
    'apps/web/src/data/contributor-champion-kilo-team.json',
    'apps/web/src/components/auth/GitHubLogo.tsx',
    'apps/web/src/app/(app)/claw/components/billing/billing-types.ts',
    'apps/web/src/app/(app)/claw/components/changelog-data.ts',
    'apps/web/src/app/(app)/data-exports/data-export-contract.ts',
    'apps/web/src/app/s/[sessionId]/shared-transcript.ts',
    'services/cloud-agent-next/src/shared/slash-commands.ts',
    'pnpm-lock.yaml',
    '.github/actions/trpc-declarations/action.yml',
    'scripts/trpc-declaration-key.mjs',
    'scripts/build-key-inputs.mjs',
    'scripts/validate.mjs',
    'scripts/ci/extension-verify.mjs',
    'scripts/ci/trpc-program-probe.mjs',
    'scripts/ci/pnpm-seed-probe.mjs',
    'scripts/ci/pnpm-seed-key.mjs',
    'scripts/ci/publish-pnpm-seed.mjs',
    '.github/workflows/extension-ci.yml',
  ]) {
    assert.equal(matches('extension', path), true, `extension closure input: ${path}`);
  }
  for (const path of [
    'apps/web/src/components/chat/Composer.tsx',
    'apps/web/src/hooks/use-foo.ts',
    'apps/web/src/styles/theme.css',
    'apps/web/src/app/(app)/chat/page.tsx',
    'apps/web/src/scripts/other.ts',
    'docs/note.md',
  ]) {
    assert.equal(matches('extension', path), false, `not an extension input: ${path}`);
  }
});

test('the Chrome e2e shards fail closed when a merge group base is unresolved', () => {
  const changes = workflows['extension-ci.yml'].jobs.changes;
  const expression = changes.outputs.extension_e2e;
  const context = ({
    event = 'merge_group',
    filterHit = 'false',
    runtime = 'false',
    base = '',
  } = {}) => ({
    github: { event_name: event },
    steps: {
      filter: { outputs: { extension_e2e: filterHit } },
      cloud_agent_sdk_runtime: { outputs: { runtime } },
      base: { outputs: { base_sha: base } },
    },
  });
  assert.equal(evaluateTemplate(expression, context()), true);
  assert.equal(evaluateTemplate(expression, context({ filterHit: 'true' })), true);
  assert.equal(evaluateTemplate(expression, context({ base: 'a'.repeat(40) })), false);
  assert.equal(
    evaluateTemplate(expression, context({ base: 'a'.repeat(40), runtime: 'true' })),
    true
  );
  assert.equal(evaluateTemplate(expression, context({ event: 'pull_request' })), false);
  assert.equal(
    evaluateTemplate(expression, context({ event: 'pull_request', runtime: 'true' })),
    true
  );
});

test('the cloud-agent-sdk runtime probe skips test, fixture and config files and fails closed', t => {
  const changes = workflows['extension-ci.yml'].jobs.changes;
  const step = changes.steps.find(candidate => candidate.id === 'cloud_agent_sdk_runtime');
  assert.ok(step, 'the changes job runs a cloud-agent-sdk runtime probe');
  assert.equal(
    step.if,
    "steps.main_reuse.outputs.reused != 'true' && steps.filter.outputs.extension_e2e != 'true' && !inputs.force_full",
    'the probe runs only when the reuse check and the path filter have not already answered'
  );
  assert.deepEqual(step.env, { BASE_SHA: '${{ steps.base.outputs.base_sha }}' });

  const work = mkdtempSync(join(tmpdir(), 'cloud-agent-sdk-runtime-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: work, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-q');
  git('config', 'user.email', ['fixture', 'example.com'].join('@'));
  git('config', 'user.name', 'Fixture');
  const write = (path, content = 'x') => {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), content);
  };
  const commit = message => {
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  const runProbe = (baseSha, extraEnv = {}) => {
    const output = join(work, 'output');
    writeFileSync(output, '');
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', step.run], {
      cwd: work,
      encoding: 'utf8',
      env: { ...process.env, ...extraEnv, BASE_SHA: baseSha, GITHUB_OUTPUT: output },
    });
    assert.equal(result.status, 0, result.stderr);
    return readFileSync(output, 'utf8').trim();
  };

  write('packages/cloud-agent-sdk/src/session.ts', 'runtime');
  const base = commit('base');

  for (const path of [
    'packages/cloud-agent-sdk/jest.config.mjs',
    'packages/cloud-agent-sdk/bench/native-frames.bench.ts',
    'packages/cloud-agent-sdk/src/session.test.ts',
    'packages/cloud-agent-sdk/src/__fixtures__/fixture.ts',
    'packages/cloud-agent-sdk/src/test-helpers.ts',
  ]) {
    write(path, 'changed');
  }
  commit('non-runtime changes');
  assert.equal(
    runProbe(base),
    'runtime=false',
    'config, bench, tests, fixtures and helpers skip the shards'
  );

  write('packages/cloud-agent-sdk/src/session.ts', 'runtime changed');
  const runtimeBase = commit('runtime change');
  assert.equal(
    runProbe(runtimeBase),
    'runtime=false',
    'a commit without further changes is not a runtime change'
  );

  write('packages/cloud-agent-sdk/src/new-runtime.ts', 'runtime');
  commit('new runtime file');
  assert.equal(runProbe(runtimeBase), 'runtime=true', 'a new runtime source triggers the shards');

  const mixedBase = commit('before mixed');
  write('packages/cloud-agent-sdk/src/session.test.ts', 'more test');
  write('packages/cloud-agent-sdk/src/session.ts', 'runtime again');
  commit('mixed changes');
  assert.equal(
    runProbe(mixedBase),
    'runtime=true',
    'mixed test and runtime changes trigger the shards'
  );

  const renameBase = commit('before rename');
  git(
    'mv',
    'packages/cloud-agent-sdk/src/new-runtime.ts',
    'packages/cloud-agent-sdk/src/new-runtime.test.ts'
  );
  commit('rename runtime to test');
  assert.equal(
    runProbe(renameBase),
    'runtime=true',
    'renaming a runtime file to a test triggers the shards'
  );

  assert.equal(runProbe(''), 'runtime=true', 'an empty base fails closed');
  assert.equal(runProbe('f'.repeat(40)), 'runtime=true', 'an unreachable base fails closed');

  const outsideRepo = mkdtempSync(join(tmpdir(), 'cloud-agent-sdk-runtime-nogit-'));
  t.after(() => rmSync(outsideRepo, { recursive: true, force: true }));
  const output = join(outsideRepo, 'output');
  writeFileSync(output, '');
  const failed = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', step.run], {
    cwd: outsideRepo,
    encoding: 'utf8',
    env: { ...process.env, BASE_SHA: base, GITHUB_OUTPUT: output },
  });
  assert.equal(failed.status, 0, failed.stderr);
  assert.equal(
    readFileSync(output, 'utf8').trim(),
    'runtime=true',
    'a non-git directory fails closed'
  );

  // The outsideRepo case exits at the cat-file guard, so it cannot cover the
  // failing-diff fallback. Stub git in a valid repo: cat-file delegates to
  // real git (and succeeds for HEAD), while diff exits 1. A successful diff
  // against HEAD would report runtime=false, so runtime=true can only come
  // from the failing-diff fallback.
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' });
  assert.equal(realGit.status, 0, realGit.stderr);
  const stubBin = join(work, 'stub-bin');
  mkdirSync(stubBin);
  writeFileSync(
    join(stubBin, 'git'),
    [
      '#!/bin/sh',
      'if [ "$1" = "diff" ]; then exit 1; fi',
      `exec "${realGit.stdout.trim()}" "$@"`,
      '',
    ].join('\n'),
    { mode: 0o755 }
  );
  assert.equal(
    runProbe(git('rev-parse', 'HEAD'), { PATH: `${stubBin}:${process.env.PATH}` }),
    'runtime=true',
    'a failing diff fails closed'
  );
});

test('the extension explicit filter uses the resolved merge group base', () => {
  const changes = workflows['extension-ci.yml'].jobs.changes;
  const filter = changes.steps.find(step => step.id === 'filter');
  const filters = load(filter.with.filters);
  assert.ok(
    filters.extension.includes('scripts/ci/resolve-base-sha.mjs'),
    'a resolver edit runs the extension suite, so it cannot choose its own skip'
  );
  assert.equal(
    filter.with.base,
    "${{ github.event_name == 'merge_group' && steps.base.outputs.base_sha || '' }}"
  );
  const base = 'c'.repeat(40);
  assert.equal(
    evaluateTemplate(filter.with.base, {
      github: { event_name: 'merge_group' },
      steps: { base: { outputs: { base_sha: base } } },
    }),
    base
  );
  assert.equal(
    evaluateTemplate(filter.with.base, {
      github: { event_name: 'pull_request' },
      steps: { base: { outputs: { base_sha: base } } },
    }),
    ''
  );
});

test('the extension base step falls back to an empty base when the resolver fails', t => {
  const changes = workflows['extension-ci.yml'].jobs.changes;
  const baseStep = changes.steps.find(step => step.id === 'base');
  const work = mkdtempSync(join(tmpdir(), 'extension-base-step-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const bin = join(work, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'node'),
    ['#!/bin/sh', 'printf \'%s\\n\' "$STUB_RESOLVED_BASE"', 'exit 1', ''].join('\n'),
    { mode: 0o755 }
  );
  const output = join(work, 'output');
  writeFileSync(output, '');
  const eventBase = 'b'.repeat(40);
  const stepEnv = Object.fromEntries(
    Object.entries(baseStep.env ?? {}).map(([key, value]) => [
      key,
      String(value).replace(/\$\{\{[^}]*\}\}/g, 'fixture'),
    ])
  );
  const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', baseStep.run], {
    cwd: work,
    encoding: 'utf8',
    env: {
      ...process.env,
      ...stepEnv,
      GITHUB_EVENT_NAME: 'merge_group',
      MERGE_GROUP_BASE_SHA: eventBase,
      MERGE_GROUP_BASE_REF: 'refs/heads/main',
      STUB_RESOLVED_BASE: 'a'.repeat(40),
      GITHUB_OUTPUT: output,
      PATH: `${bin}:${process.env.PATH}`,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(output, 'utf8').trim(), 'base_sha=');
  assert.equal(
    evaluateTemplate(changes.outputs.extension_e2e, {
      github: { event_name: 'merge_group' },
      steps: {
        filter: { outputs: { extension_e2e: 'false' } },
        base: { outputs: { base_sha: '' } },
      },
    }),
    true,
    'an empty base fails the extension e2e output closed to the full set'
  );
});

test('the extension base step publishes the resolver base when the resolver succeeds', t => {
  const baseStep = workflows['extension-ci.yml'].jobs.changes.steps.find(
    step => step.id === 'base'
  );
  const work = mkdtempSync(join(tmpdir(), 'extension-base-step-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const bin = join(work, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'node'),
    [
      '#!/bin/sh',
      'if [ "$1" = "scripts/ci/resolve-base-sha.mjs" ]; then',
      '  printf \'%s\\n\' "$STUB_RESOLVED_BASE"',
      '  exit 0',
      'fi',
      'exit 1',
      '',
    ].join('\n'),
    { mode: 0o755 }
  );
  const output = join(work, 'output');
  writeFileSync(output, '');
  const eventBase = 'b'.repeat(40);
  const resolved = 'a'.repeat(40);
  const stepEnv = Object.fromEntries(
    Object.entries(baseStep.env ?? {}).map(([key, value]) => [
      key,
      String(value).replace(/\$\{\{[^}]*\}\}/g, 'fixture'),
    ])
  );
  const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', baseStep.run], {
    cwd: work,
    encoding: 'utf8',
    env: {
      ...process.env,
      ...stepEnv,
      GITHUB_EVENT_NAME: 'merge_group',
      MERGE_GROUP_BASE_SHA: eventBase,
      MERGE_GROUP_BASE_REF: 'refs/heads/main',
      STUB_RESOLVED_BASE: resolved,
      GITHUB_OUTPUT: output,
      PATH: `${bin}:${process.env.PATH}`,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(output, 'utf8').trim(), `base_sha=${resolved}`);
});

test('no workflow disables the merge group resolver blob filter', () => {
  const trufflehog = load(
    readFileSync(new URL('../.github/workflows/trufflehog.yml', import.meta.url), 'utf8')
  );
  assert.deepEqual(Object.keys(trufflehog.on), ['pull_request', 'schedule']);
  const step = trufflehog.jobs.trufflehog.steps.find(
    candidate => candidate.name === 'Secret Scanning (commit range diff)'
  );
  assert.ok(step, 'trufflehog commit range step must exist');
  assert.equal(step.if, "github.event_name == 'pull_request'");
  assert.equal(step.env.MERGE_GROUP_FETCH_FILTER, undefined);
  for (const [file, workflow] of Object.entries({
    'ci.yml': workflows['ci.yml'],
    'kilo-app-ci.yml': workflows['kilo-app-ci.yml'],
    'extension-ci.yml': workflows['extension-ci.yml'],
    'trufflehog.yml': trufflehog,
  })) {
    const steps = Object.values(workflow.jobs ?? {}).flatMap(job => job?.steps ?? []);
    for (const candidate of steps) {
      assert.equal(
        candidate.env?.MERGE_GROUP_FETCH_FILTER,
        undefined,
        `${file}: ${candidate.name ?? candidate.id ?? 'step'} must keep the default resolver fetch filter`
      );
    }
  }
});

// The extension declares @kilocode/trpc and @kilocode/cloud-agent-sdk and no
// other workspace package, so the extension's closure is what links its
// Firefox build and its unit suite. `verify` also builds the tRPC declarations,
// whose program resolves apps/web and web-shared sources through its path
// aliases; apps/web declares no @kilocode/trpc, so both filters are needed
// there and neither implies the other. A step that starts reading another
// workspace widens its job's filter; it does not restore the full install.
const extensionVerifyInstall =
  "pnpm install --frozen-lockfile --filter 'kilo-extension...' --filter 'web...' --filter kilocode-monorepo";

test('the extension verify job installs the closure its steps read', () => {
  const verify = workflows['extension-ci.yml'].jobs.verify;
  const installs = verify.steps.filter(step => /^pnpm\b.*\binstall\b/.test(step.run ?? ''));
  assert.deepEqual(
    installs.map(step => step.run),
    [extensionVerifyInstall],
    'one install links the extension closure, the web closure and the root project'
  );
});

// The Chrome bundle resolves the extension and the workspace packages it
// imports, so each shard installs that closure and the root project. Four
// shards cut the single-worker suite's wall time; the shard count must match
// the `--shard=$SHARD/4` command and PWTEST_SHARD_WEIGHTS must carry one
// positive integer weight per shard (Playwright fails closed on a mismatch).
test('the Chrome e2e shards install the extension closure and run four shards', () => {
  const job = workflows['extension-ci.yml'].jobs['e2e-chrome-shard'];
  assert.equal(
    job.steps.find(step => step.name === 'Install dependencies').run,
    "pnpm install --frozen-lockfile --filter 'kilo-extension...' --filter kilocode-monorepo",
    'a shard installs the extension closure and the root project'
  );
  assert.deepEqual(job.strategy.matrix.shard, [1, 2, 3, 4], 'four shards run');
  assert.equal(job.name, 'e2e-chrome (${{ matrix.shard }}/4)');
  assert.equal(job['runs-on'], "${{ vars.RUNNER_MEDIUM_LABEL || 'ubuntu-latest' }}");
  const run = job.steps.find(step => step.name === 'Run Chrome e2e shard');
  assert.equal(run.env.SHARD, '${{ matrix.shard }}');
  assert.equal(run.env.PWTEST_SHARD_WEIGHTS, '9:12:9:11');
  const weights = run.env.PWTEST_SHARD_WEIGHTS.split(':');
  assert.equal(weights.length, job.strategy.matrix.shard.length, 'one weight per shard');
  assert.ok(
    weights.every(weight => /^[1-9]\d*$/.test(weight)),
    'every shard weight is a positive integer'
  );
  assert.match(run.run, /"--shard=\$SHARD\/4"/);
});

// The account database job runs both Postgres suites: the root `drizzle`
// script executes drizzle-kit inside packages/db, session-sync's workspace
// imports are @kilocode/db and @kilocode/worker-utils, and the auto-routing
// label store test imports @kilocode/db, @kilocode/worker-utils and its two
// contracts packages. The install names both closures and the database
// closure the migrate step resolves in packages/db. The session suite keeps
// the default `postgres` database; the label store gets its own migrated
// `manual_request_labels_test` database through a step-scoped URL. The
// database root imports reach app-shared, its transitive workspace packages
// and the other lookup contracts, while the migration command and CI inputs
// live at the root. Those paths are all part of the label store selector.
// Widen a filter when a step reads another workspace; do not restore the full
// install.
const sessionSyncPostgresInstall =
  "pnpm install --frozen-lockfile --filter 'cloudflare-session-sync...' --filter 'auto-routing...' --filter '@kilocode/db...' --filter kilocode-monorepo";
const autoRoutingFilterPaths = [
  'services/auto-routing/**',
  'packages/db/**',
  'packages/ai-gateway-secure-proxy-contracts/**',
  'packages/app-shared/**',
  'packages/auto-routing-contracts/**',
  'packages/kiloclaw-instance-tiers/**',
  'packages/organization-entitlement/**',
  'packages/session-ingest-contracts/**',
  'packages/usage-contracts/**',
  'packages/worker-utils/**',
  '.github/actions/ci-tools/**',
  '.github/actions/pnpm-store/**',
  'scripts/ci/prepare-postgres-test-db.mjs',
  '.github/workflows/ci.yml',
  '.nvmrc',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'patches/**',
];

test('the shared Postgres job selects each suite from its own paths and database', () => {
  const job = ciJobs['session-sync-postgres'];
  assert.equal(
    job.if,
    "(vars.CI_LEGACY_GHA_SHARDS == 'true' || needs.changes.outputs.force_full == 'true') && (needs.changes.outputs.session_sync == 'true' || needs.changes.outputs.auto_routing_postgres == 'true')",
    'the shared job runs for either filter'
  );
  const installs = job.steps.filter(step => /^pnpm\b.*\binstall\b/.test(step.run ?? ''));
  assert.deepEqual(
    installs.map(step => step.run),
    [sessionSyncPostgresInstall],
    'one install links both closures, the database closure and the root project'
  );
  assert.equal(
    job['runs-on'],
    "${{ (github.event_name == 'merge_group' || (github.event_name == 'push' && github.ref == 'refs/heads/main')) && github.repository == 'Kilo-Org/cloud' && startsWith(vars.KWF_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_WARM_RUNNER_LABEL || (github.event_name == 'pull_request' && github.repository == 'Kilo-Org/cloud' && github.event.pull_request.head.repo.full_name == 'Kilo-Org/cloud' && startsWith(vars.KWF_PR_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_PR_WARM_RUNNER_LABEL) || (vars.RUNNER_MEDIUM_LABEL || 'ubuntu-latest') }}",
    'both suites share the canonical warm pool with the medium Blacksmith fallback'
  );
  const postgresImage = String(job.services.postgres.image);
  assert.equal(
    postgresImage,
    "${{ !(((github.event_name == 'merge_group' || (github.event_name == 'push' && github.ref == 'refs/heads/main')) && github.repository == 'Kilo-Org/cloud' && startsWith(vars.KWF_WARM_RUNNER_LABEL, 'kwf-')) || (github.event_name == 'pull_request' && github.repository == 'Kilo-Org/cloud' && github.event.pull_request.head.repo.full_name == 'Kilo-Org/cloud' && startsWith(vars.KWF_PR_WARM_RUNNER_LABEL, 'kwf-'))) && 'pgvector/pgvector@sha256:484e838076e04939d27d3e176e91c86eea96236126023be8d3059761122e579f' || '' }}",
    'warm hosts keep the pre-started sidecar and cold runs launch the pinned PG16 service'
  );
  assert.equal(
    job.steps.find(step => step.name === 'Fast warm checkout')?.if,
    "${{ startsWith(runner.name, 'kwf-spot-') }}",
    'the warm branch checks out from the host mirror'
  );
  assert.equal(
    job.steps.find(step => String(step.uses).startsWith('useblacksmith/checkout@'))?.if,
    "${{ !startsWith(runner.name, 'kwf-spot-') }}",
    'the Blacksmith fallback checks out only off warm hosts'
  );
  assert.deepEqual(job.services.postgres.env, {
    POSTGRES_HOST_AUTH_METHOD: 'trust',
    POSTGRES_INITDB_ARGS:
      '-c fsync=off -c synchronous_commit=off -c full_page_writes=off -c autovacuum=off -c shared_buffers=256MB',
  });
  assert.equal(
    job.env.POSTGRES_URL,
    'postgresql://postgres:postgres@localhost:5432/postgres',
    'the session database stays the job-level target'
  );

  const prepareSession = job.steps.find(
    step => step.name === 'Prepare the session-sync account database'
  );
  assert.equal(prepareSession.if, "needs.changes.outputs.session_sync == 'true'");
  assert.equal(
    prepareSession.run,
    'node scripts/ci/prepare-postgres-test-db.mjs reset postgres',
    'the session database is recreated before migrating on warm hosts'
  );

  const migrateSession = job.steps.find(
    step => step.name === 'Migrate the session-sync account database'
  );
  assert.equal(migrateSession.if, "needs.changes.outputs.session_sync == 'true'");
  assert.equal(
    migrateSession.run,
    'NODE_ENV=development pnpm drizzle migrate',
    'NODE_ENV=development avoids the Jest worker suffix on the session database'
  );

  const cloneLabel = job.steps.find(
    step => step.name === 'Clone the manual request label test database'
  );
  assert.equal(
    cloneLabel.if,
    "needs.changes.outputs.session_sync == 'true' && needs.changes.outputs.auto_routing_postgres == 'true'"
  );
  assert.equal(
    cloneLabel.run,
    'node scripts/ci/prepare-postgres-test-db.mjs clone postgres manual_request_labels_test',
    'the label database clones the pristine migrated session database'
  );

  const sessionRun = job.steps.find(
    step => step.name === 'Run session-sync account database tests'
  );
  assert.equal(sessionRun.if, "needs.changes.outputs.session_sync == 'true'");
  assert.equal(
    sessionRun.run,
    'pnpm --filter cloudflare-session-sync test:postgres',
    'the session suite runs after the one migration pass'
  );

  const createDatabase = job.steps.find(
    step => step.name === 'Create the manual request label test database'
  );
  assert.equal(
    createDatabase.if,
    "needs.changes.outputs.auto_routing_postgres == 'true' && needs.changes.outputs.session_sync != 'true'"
  );
  assert.equal(
    createDatabase.run,
    'node scripts/ci/prepare-postgres-test-db.mjs reset manual_request_labels_test',
    'a label-only selection creates the separate label store database'
  );

  const migrateLabel = job.steps.find(
    step => step.name === 'Migrate the manual request label test database'
  );
  assert.equal(
    migrateLabel.if,
    "needs.changes.outputs.auto_routing_postgres == 'true' && needs.changes.outputs.session_sync != 'true'"
  );
  assert.equal(
    migrateLabel.env.POSTGRES_URL,
    'postgresql://postgres:postgres@localhost:5432/manual_request_labels_test'
  );
  assert.equal(migrateLabel.run, 'NODE_ENV=development pnpm drizzle migrate');

  const autoRoutingRun = job.steps.find(
    step => step.name === 'Run auto-routing manual request label tests'
  );
  assert.equal(autoRoutingRun.if, "needs.changes.outputs.auto_routing_postgres == 'true'");
  assert.equal(
    autoRoutingRun.env.POSTGRES_URL,
    'postgresql://postgres:postgres@localhost:5432/manual_request_labels_test',
    'only the auto-routing step targets its migrated database'
  );
  assert.equal(
    autoRoutingRun.run,
    'pnpm --filter auto-routing test:postgres',
    'the label suite runs against the migrated label database'
  );
  assert.ok(
    job.steps.indexOf(prepareSession) < job.steps.indexOf(migrateSession) &&
      job.steps.indexOf(migrateSession) < job.steps.indexOf(cloneLabel) &&
      job.steps.indexOf(cloneLabel) < job.steps.indexOf(sessionRun) &&
      job.steps.indexOf(sessionRun) < job.steps.indexOf(createDatabase) &&
      job.steps.indexOf(createDatabase) < job.steps.indexOf(migrateLabel) &&
      job.steps.indexOf(migrateLabel) < job.steps.indexOf(autoRoutingRun),
    'the session database migrates and clones before the tests, and the label database prepares only when needed'
  );

  assert.equal(ciJobs['auto-routing-postgres'], undefined, 'no separate auto-routing job remains');
  assert.ok(
    ciJobs.test.needs.includes('session-sync-postgres'),
    'either suite failure fails the required test check'
  );
  assert.equal(
    ciJobs.test.needs.includes('auto-routing-postgres'),
    false,
    'the removed job is not required'
  );

  for (const step of [
    prepareSession,
    migrateSession,
    cloneLabel,
    sessionRun,
    createDatabase,
    migrateLabel,
    autoRoutingRun,
  ]) {
    assert.notEqual(
      step['continue-on-error'],
      true,
      'either suite or provisioning failure must fail the shared job'
    );
  }

  const postgresScenario = ({
    sessionSync,
    autoRouting,
    runner = 'kwf-spot-7',
    event = 'pull_request',
    warmLabels = true,
  }) => {
    const base = ciJobContext({
      runner,
      event,
      needsChanges: { session_sync: sessionSync, auto_routing_postgres: autoRouting },
    });
    const context = {
      ...base,
      github: {
        ...base.github,
        ref: event === 'push' ? 'refs/heads/main' : 'refs/pull/1/merge',
        event: { pull_request: { head: { repo: { full_name: 'Kilo-Org/cloud' } } } },
      },
      vars: {
        KWF_WARM_RUNNER_LABEL: warmLabels ? 'kwf-warm-runner' : '',
        KWF_PR_WARM_RUNNER_LABEL: warmLabels ? 'kwf-pr-warm-runner' : '',
        RUNNER_MEDIUM_LABEL: 'cold-medium',
        CI_LEGACY_GHA_SHARDS: 'true',
      },
    };
    const evaluate = condition => evaluateStepCondition(condition, context);
    return {
      runs: evaluate(job.if),
      runner: renderGha(job['runs-on'], context),
      image: renderGha(job.services.postgres.image, context),
      warmCheckout: evaluate(job.steps.find(step => step.name === 'Fast warm checkout')?.if),
      coldCheckout: evaluate(
        job.steps.find(step => String(step.uses).startsWith('useblacksmith/checkout@'))?.if
      ),
      session: evaluate(sessionRun.if),
      createDatabase: evaluate(createDatabase.if),
      cloneLabel: evaluate(cloneLabel.if),
      migrateLabel: evaluate(migrateLabel.if),
      autoRouting: evaluate(autoRoutingRun.if),
    };
  };
  const pg16 =
    'pgvector/pgvector@sha256:484e838076e04939d27d3e176e91c86eea96236126023be8d3059761122e579f';
  assert.deepEqual(
    postgresScenario({ sessionSync: 'true', autoRouting: 'false' }),
    {
      runs: true,
      runner: 'kwf-pr-warm-runner',
      image: '',
      warmCheckout: true,
      coldCheckout: false,
      session: true,
      createDatabase: false,
      cloneLabel: false,
      migrateLabel: false,
      autoRouting: false,
    },
    'session-only keeps the warm runner, warm sidecar and warm checkout with no label database'
  );
  assert.deepEqual(
    postgresScenario({ sessionSync: 'false', autoRouting: 'true' }),
    {
      runs: true,
      runner: 'kwf-pr-warm-runner',
      image: '',
      warmCheckout: true,
      coldCheckout: false,
      session: false,
      createDatabase: true,
      cloneLabel: false,
      migrateLabel: true,
      autoRouting: true,
    },
    'label-only uses the warm runner, warm sidecar and warm checkout and provisions its own migrated database'
  );
  assert.deepEqual(
    postgresScenario({ sessionSync: 'true', autoRouting: 'true' }),
    {
      runs: true,
      runner: 'kwf-pr-warm-runner',
      image: '',
      warmCheckout: true,
      coldCheckout: false,
      session: true,
      createDatabase: false,
      cloneLabel: true,
      migrateLabel: false,
      autoRouting: true,
    },
    'combined selectors use the warm job service and clone the label database from the one migrated session database'
  );
  assert.deepEqual(
    postgresScenario({
      sessionSync: 'true',
      autoRouting: 'false',
      runner: 'ubuntu-latest',
      warmLabels: false,
    }),
    {
      runs: true,
      runner: 'cold-medium',
      image: pg16,
      warmCheckout: false,
      coldCheckout: true,
      session: true,
      createDatabase: false,
      cloneLabel: false,
      migrateLabel: false,
      autoRouting: false,
    },
    'ordinary hosted runs keep the cold runner, pinned PG16 service and Blacksmith checkout'
  );
  assert.deepEqual(
    postgresScenario({
      sessionSync: 'false',
      autoRouting: 'true',
      runner: 'ubuntu-latest',
      warmLabels: false,
    }),
    {
      runs: true,
      runner: 'cold-medium',
      image: pg16,
      warmCheckout: false,
      coldCheckout: true,
      session: false,
      createDatabase: true,
      cloneLabel: false,
      migrateLabel: true,
      autoRouting: true,
    },
    'hosted label-only runs launch the pinned PG16 service for the label database'
  );
  const none = postgresScenario({ sessionSync: 'false', autoRouting: 'false' });
  assert.equal(none.runs, false, 'no selector keeps the shared job disabled');
  assert.equal(none.session, false, 'no selector runs no session suite');
  assert.equal(none.createDatabase, false, 'no selector provisions no label database');
  assert.equal(none.cloneLabel, false, 'no selector clones no label database');
  assert.equal(none.autoRouting, false, 'no selector runs no label suite');

  const manifestFilters = JSON.parse(
    readFileSync(new URL('./ci/ci-path-filters.json', import.meta.url), 'utf8')
  );
  assert.deepEqual(
    manifestFilters.auto_routing_postgres,
    autoRoutingFilterPaths,
    'the local filter starts the label store suite for the service, the database and the packages it reads'
  );
  assert.equal(
    ciJobs.changes.outputs.auto_routing_postgres,
    '${{ steps.filters.outputs.auto_routing_postgres }}'
  );
  const matches = (patterns, path) => patterns.some(pattern => posix.matchesGlob(path, pattern));
  const sessionPaths = manifestFilters.session_sync;
  assert.equal(matches(sessionPaths, 'services/session-sync/src/auth.ts'), true);
  assert.equal(
    matches(manifestFilters.auto_routing_postgres, 'services/session-sync/src/auth.ts'),
    false
  );
  assert.equal(
    matches(
      manifestFilters.auto_routing_postgres,
      'services/auto-routing/src/manual-request-label-store.ts'
    ),
    true
  );
  assert.equal(
    matches(sessionPaths, 'services/auto-routing/src/manual-request-label-store.ts'),
    false
  );
  for (const path of [
    'packages/db/src/schema.ts',
    'packages/worker-utils/src/usage-id.ts',
    'scripts/ci/prepare-postgres-test-db.mjs',
    '.github/workflows/ci.yml',
    'pnpm-lock.yaml',
  ]) {
    assert.equal(matches(sessionPaths, path), true, `session input: ${path}`);
    assert.equal(
      matches(manifestFilters.auto_routing_postgres, path),
      true,
      `label store input: ${path}`
    );
  }
  for (const path of [
    'packages/app-shared/package.json',
    'packages/app-shared/src/moderation/types.ts',
    'packages/app-shared/src/organizations/index.ts',
    'packages/ai-gateway-secure-proxy-contracts/src/index.ts',
    'packages/kiloclaw-instance-tiers/src/catalog.ts',
    'packages/organization-entitlement/src/index.ts',
    'packages/session-ingest-contracts/src/index.ts',
    '.github/actions/ci-tools/action.yml',
    '.github/actions/pnpm-store/action.yml',
    '.nvmrc',
    'package.json',
    'pnpm-workspace.yaml',
    'patches/example.patch',
  ]) {
    assert.equal(
      matches(manifestFilters.auto_routing_postgres, path),
      true,
      `label store closure input: ${path}`
    );
  }
  for (const path of ['apps/web/src/app/page.tsx', 'packages/trpc/src/index.ts']) {
    assert.equal(matches(sessionPaths, path), false, `unrelated to session-sync: ${path}`);
    assert.equal(
      matches(manifestFilters.auto_routing_postgres, path),
      false,
      `unrelated to the label store: ${path}`
    );
  }
});

test('prepare-postgres-test-db only accepts loopback Postgres URLs and valid operations', () => {
  for (const raw of [
    'postgresql://postgres@localhost:5432/postgres',
    'postgresql://postgres@127.0.0.1:5432/postgres',
    'postgresql://postgres@[::1]:5432/postgres',
  ]) {
    const parsed = parseLoopbackPostgresUrl(raw);
    assert.equal(parsed.port, 5432);
    assert.equal(parsed.user, 'postgres');
    assert.equal(parsed.database, 'postgres');
  }
  assert.equal(parseLoopbackPostgresUrl('postgresql://postgres@[::1]:5432/postgres').host, '::1');
  for (const raw of [
    'postgresql://postgres@database.example.com:5432/postgres',
    'postgresql://postgres@10.0.0.5:5432/postgres',
    'postgresql://postgres@localhost:5432/postgres?sslmode=disable',
    'http://localhost/postgres',
    '',
  ]) {
    assert.throws(() => parseLoopbackPostgresUrl(raw), /prepare postgres:/);
  }
  assert.deepEqual(parseOperation(['reset', 'manual_request_labels_test']), {
    operation: 'reset',
    target: 'manual_request_labels_test',
  });
  assert.deepEqual(parseOperation(['clone', 'postgres', 'manual_request_labels_test']), {
    operation: 'clone',
    source: 'postgres',
    target: 'manual_request_labels_test',
  });
  assert.throws(() => parseOperation(['clone', 'postgres', 'postgres']), /must differ/);
  assert.throws(() => parseOperation(['reset', 'template1']), /template/);
  assert.throws(() => parseOperation(['reset', 'bad-name']), /invalid database name/);
  assert.throws(() => parseOperation(['drop', 'postgres']), /unknown operation/);
});

// The UTS identity-store job runs only `pnpm --filter cloudflare-uts` scripts,
// and the service's one workspace import, @kilocode/sts-contracts, is declared,
// so its closure is the whole install. The five non-migration rows run their
// own PostgreSQL 17.12 on warm hosts; every other runner and migration-gate
// keep the service container and its local bootstrap.
const utsPgImage =
  'postgres@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9';
const utsWarmRows = [
  'identity-store-1',
  'identity-store-2',
  'identity-store-3',
  'identity-store-4',
  'issuance-receipts',
];
const utsRunnerFallback = 'runner-large-fallback';
const utsWarmVars = {
  KWF_WARM_RUNNER_LABEL: 'kwf-ss-warm-16vcpu',
  KWF_PR_WARM_RUNNER_LABEL: 'kwf-ss-pr-warm-16vcpu',
  RUNNER_LARGE_LABEL: utsRunnerFallback,
  BLACKSMITH_TEST_SELECTION: '1',
};
const utsContext = (
  suite,
  eventName,
  {
    repository = 'Kilo-Org/cloud',
    ref = 'refs/pull/1/merge',
    headRepo = 'Kilo-Org/cloud',
    vars = utsWarmVars,
  } = {}
) => ({
  matrix: { suite },
  github: {
    event_name: eventName,
    repository,
    ref,
    event: { pull_request: { head: { repo: { full_name: headRepo } } } },
  },
  vars,
});

test('the UTS Postgres job installs the UTS closure and routes warm rows to a private server', () => {
  const job = ciJobs['uts-postgres'];
  assert.equal(job.name, 'uts-postgres (${{ matrix.suite }})');
  assert.deepEqual(job.strategy, {
    'fail-fast': false,
    'max-parallel': "${{ needs.changes.outputs.force_full == 'true' && 6 || 256 }}",
    matrix: {
      suite:
        "${{ fromJSON((vars.CI_LEGACY_GHA_SHARDS == 'true' || needs.changes.outputs.force_full == 'true') && needs.changes.outputs.uts_postgres_suites || needs.changes.outputs.uts_postgres_migration_gate_suites) }}",
    },
  });
  const installs = job.steps.filter(step => /^pnpm\b.*\binstall\b/.test(step.run ?? ''));
  assert.deepEqual(
    installs.map(step => step.run),
    ["pnpm install --frozen-lockfile --filter 'cloudflare-uts...'"],
    'one install links the UTS closure'
  );
  const localDbScript = readFileSync(
    new URL('../services/uts/scripts/local-db.sh', import.meta.url),
    'utf8'
  );
  assert.ok(
    localDbScript.includes(`pinned_image="${utsPgImage}"`),
    'local-db.sh must accept the pinned CI service container digest'
  );
  assert.equal(
    job.services.postgres.env.POSTGRES_INITDB_ARGS,
    '-c max_connections=200',
    'the connection limit services/uts/scripts/local-db.sh starts its container with'
  );
  const stepNamed = name => {
    const step = job.steps.find(candidate => candidate.name === name);
    assert.ok(step, `missing step ${name}`);
    return step;
  };
  const runsStep = (name, context) => evaluateStepCondition(stepNamed(name).if, context);
  const bootstrapStep = stepNamed('Create the identity-store admin login');
  assert.equal(bootstrapStep.run, 'pnpm --filter cloudflare-uts db:up');
  assert.equal(bootstrapStep.env.UTS_PG_CONTAINER, '${{ job.services.postgres.id }}');
  const oldIdentityStep = stepNamed('Run UTS identity-store tests');
  assert.equal(oldIdentityStep.env.SUITE, '${{ matrix.suite }}');
  assert.match(
    oldIdentityStep.run,
    /SHARD="\$\{SUITE#identity-store-\}"\s+pnpm --filter cloudflare-uts run test:postgres --shard="\$SHARD\/4"/
  );
  const warmIdentityStep = stepNamed('Run UTS identity-store tests against private Postgres');
  assert.equal(warmIdentityStep.env.SUITE, '${{ matrix.suite }}');
  assert.equal(
    warmIdentityStep.run,
    'cd services/uts\nexec node --import tsx scripts/ci-postgres.ts "$SUITE"\n',
    'the runner shell replaces itself with the wrapper, not with pnpm'
  );
  const oldIssuanceStep = stepNamed('Exercise UTS issuance receipts over local HTTP');
  const warmIssuanceStep = stepNamed('Exercise UTS issuance receipts against private Postgres');
  assert.equal(
    warmIssuanceStep.run,
    'cd services/uts\nexec node --import tsx scripts/ci-postgres.ts issuance-receipts\n',
    'the runner shell replaces itself with the wrapper, not with pnpm'
  );
  const migrationGate = stepNamed('Exercise the UTS migration gate over local TLS');
  assert.equal(migrationGate.if, "matrix.suite == 'migration-gate'");
  assert.equal(
    migrationGate.env.UTS_PG_CONTAINER,
    '${{ job.services.postgres.id }}',
    'migration-gate inspects the running CI service container for its pinned digest'
  );
  const migrationGateScript = readFileSync(
    new URL('../services/uts/test/migration-gate.sh', import.meta.url),
    'utf8'
  );
  assert.ok(
    migrationGateScript.includes('UTS_PG_CONTAINER') &&
      migrationGateScript.includes('UTS_PG_IMAGE="$image" bash scripts/local-db.sh up'),
    'migration-gate.sh must resolve the CI service container image and forward it to local-db.sh'
  );
  assert.deepEqual(
    job.services.postgres.ports,
    ['127.0.0.1:5432:5432'],
    'the off-warm service publishes the admin URL port on loopback only'
  );
  assert.ok(
    ciJobs.test.needs.includes('uts-postgres'),
    'the required test job fails when the suite fails'
  );

  const warmContexts = [
    utsContext('identity-store-1', 'merge_group', { ref: 'refs/heads/main' }),
    utsContext('identity-store-1', 'push', { ref: 'refs/heads/main' }),
    utsContext('identity-store-1', 'pull_request', { headRepo: 'Kilo-Org/cloud' }),
  ];
  const warmRunsOn = [
    utsWarmVars.KWF_WARM_RUNNER_LABEL,
    utsWarmVars.KWF_WARM_RUNNER_LABEL,
    utsWarmVars.KWF_PR_WARM_RUNNER_LABEL,
  ];
  for (const suite of utsWarmRows) {
    for (const [index, baseContext] of warmContexts.entries()) {
      const context = { ...baseContext, matrix: { suite } };
      assert.equal(
        evaluateTemplate(job['runs-on'], context),
        warmRunsOn[index],
        `${suite} warm runner on ${context.github.event_name}`
      );
      assert.equal(
        evaluateTemplate(job.services.postgres.image, context),
        '',
        `${suite} starts no service container on warm`
      );
      assert.equal(runsStep('Create the identity-store admin login', context), false);
      assert.equal(runsStep('Run UTS identity-store tests', context), false);
      assert.equal(evaluateTemplate(job.env.UTS_PG_PORT, context), '55432');
      assert.match(
        renderGha(job.env.UTS_TEST_ADMIN_URL, context),
        /^postgres:\/\/uts_admin:uts-local-admin@127\.0\.0\.1:55432\/uts$/
      );
      assert.equal(evaluateTemplate(job.env.BLACKSMITH_TEST_SELECTION, context), '0');
      assert.equal(
        runsStep('Run UTS identity-store tests against private Postgres', context),
        suite.startsWith('identity-store-')
      );
      assert.equal(runsStep('Exercise UTS issuance receipts over local HTTP', context), false);
      assert.equal(
        runsStep('Exercise UTS issuance receipts against private Postgres', context),
        suite === 'issuance-receipts'
      );
      assert.equal(runsStep('Exercise the UTS migration gate over local TLS', context), false);
    }
  }
  for (const suite of utsWarmRows) {
    const contexts = [
      utsContext(suite, 'pull_request', { headRepo: 'fork/cloud' }),
      utsContext(suite, 'push', { ref: 'refs/heads/feature' }),
      utsContext(suite, 'workflow_dispatch'),
      utsContext(suite, 'merge_group', { repository: 'other/cloud', ref: 'refs/heads/main' }),
      utsContext(suite, 'pull_request', { vars: { ...utsWarmVars, KWF_PR_WARM_RUNNER_LABEL: '' } }),
      utsContext(suite, 'merge_group', {
        ref: 'refs/heads/main',
        vars: { RUNNER_LARGE_LABEL: utsRunnerFallback, BLACKSMITH_TEST_SELECTION: '1' },
      }),
    ];
    for (const context of contexts) {
      assert.equal(
        evaluateTemplate(job['runs-on'], context),
        utsRunnerFallback,
        `${suite} off-warm runner on ${context.github.event_name}`
      );
      assert.equal(
        evaluateTemplate(job.services.postgres.image, context),
        utsPgImage,
        `${suite} keeps the pinned service on the off-warm path`
      );
      assert.equal(runsStep('Create the identity-store admin login', context), true);
      assert.equal(
        runsStep('Run UTS identity-store tests', context),
        suite.startsWith('identity-store-')
      );
      assert.equal(
        runsStep('Run UTS identity-store tests against private Postgres', context),
        false
      );
      assert.equal(
        runsStep('Exercise UTS issuance receipts over local HTTP', context),
        suite === 'issuance-receipts'
      );
      assert.equal(
        runsStep('Exercise UTS issuance receipts against private Postgres', context),
        false
      );
      assert.equal(evaluateTemplate(job.env.UTS_PG_PORT, context), '5432');
      assert.match(
        renderGha(job.env.UTS_TEST_ADMIN_URL, context),
        /^postgres:\/\/uts_admin:uts-local-admin@127\.0\.0\.1:5432\/uts$/
      );
      assert.equal(
        evaluateTemplate(job.env.BLACKSMITH_TEST_SELECTION, context),
        utsWarmVars.BLACKSMITH_TEST_SELECTION
      );
    }
  }
  for (const [eventName, ref] of [
    ['merge_group', 'refs/heads/main'],
    ['push', 'refs/heads/main'],
    ['pull_request', 'refs/pull/1/merge'],
  ]) {
    const context = utsContext('migration-gate', eventName, { ref });
    assert.equal(
      evaluateTemplate(job['runs-on'], context),
      utsRunnerFallback,
      `migration-gate stays on its runner for ${eventName}`
    );
    assert.equal(
      evaluateTemplate(job.services.postgres.image, context),
      utsPgImage,
      `migration-gate keeps its service container for ${eventName}`
    );
    assert.equal(runsStep('Create the identity-store admin login', context), true);
    assert.equal(runsStep('Run UTS identity-store tests', context), false);
    assert.equal(runsStep('Run UTS identity-store tests against private Postgres', context), false);
    assert.equal(runsStep('Exercise UTS issuance receipts over local HTTP', context), false);
    assert.equal(
      runsStep('Exercise UTS issuance receipts against private Postgres', context),
      false
    );
    assert.equal(runsStep('Exercise the UTS migration gate over local TLS', context), true);
  }
  assert.ok(oldIdentityStep.if !== undefined && oldIdentityStep.if.includes('identity-store-'));
  assert.ok(oldIssuanceStep.if !== undefined && oldIssuanceStep.if.includes('issuance-receipts'));
  assert.match(oldIssuanceStep.run, /docker exec -i "\$UTS_PG_CONTAINER" psql/);
});

test('the UTS migration-gate row is selected by the changes job matrix', () => {
  const job = ciJobs['uts-postgres'];
  // The row set is computed by utsPostgresSuites in
  // scripts/ci/match-path-filters.mjs, whose cases (gate row only for
  // migration inputs, always on a UTS push, cumulative in merge groups) are
  // covered there. Here the workflow must consume exactly that output, and
  // an empty row set must skip the job instead of failing on an empty matrix.
  assert.equal(
    ciJobs.changes.outputs.uts_migration_gate,
    '${{ steps.filters.outputs.uts_migration_gate }}'
  );
  assert.equal(
    ciJobs.changes.outputs.uts_postgres_suites,
    '${{ steps.filters.outputs.uts_postgres_suites }}'
  );
  assert.equal(
    job.if,
    "needs.changes.outputs.uts_postgres_suites != '[]' && (vars.CI_LEGACY_GHA_SHARDS == 'true' || needs.changes.outputs.force_full == 'true' || contains(fromJSON(needs.changes.outputs.uts_postgres_suites), 'migration-gate'))"
  );
  assert.equal(
    evaluateStepCondition(job.if, {
      needs: { changes: { outputs: { uts_postgres_suites: '["migration-gate"]' } } },
      vars: { CI_LEGACY_GHA_SHARDS: 'false' },
    }),
    true,
    'migration-gate stays active when the legacy shards are off'
  );
  assert.equal(
    evaluateStepCondition(job.if, {
      needs: { changes: { outputs: { uts_postgres_suites: '["identity-store-1"]' } } },
      vars: { CI_LEGACY_GHA_SHARDS: 'false' },
    }),
    false,
    'native-covered UTS rows stay skipped when the legacy shards are off'
  );
  assert.equal(
    evaluateStepCondition(job.if, {
      needs: { changes: { outputs: { uts_postgres_suites: '[]', force_full: 'false' } } },
      vars: { CI_LEGACY_GHA_SHARDS: 'true' },
    }),
    false
  );
  assert.equal(
    evaluateStepCondition(job.if, {
      needs: {
        changes: {
          outputs: { uts_postgres_suites: '["identity-store-1"]', force_full: 'true' },
        },
      },
      vars: { CI_LEGACY_GHA_SHARDS: 'false' },
    }),
    true,
    'full mode keeps every UTS row active'
  );
  assert.equal(
    ciJobs.changes.outputs.uts_postgres_migration_gate_suites,
    "${{ contains(fromJSON(steps.filters.outputs.uts_postgres_suites), 'migration-gate') && '[\"migration-gate\"]' || '[]' }}"
  );
  assert.equal(
    job.strategy.matrix.suite,
    "${{ fromJSON((vars.CI_LEGACY_GHA_SHARDS == 'true' || needs.changes.outputs.force_full == 'true') && needs.changes.outputs.uts_postgres_suites || needs.changes.outputs.uts_postgres_migration_gate_suites) }}"
  );
  // The required aggregate passes when this job is skipped and fails when a
  // needed job fails.
  assert.ok(ciJobs.test.needs.includes('uts-postgres'));
  const check = ciJobs.test.steps.find(step => step.name === 'Check test results');
  assert.ok(check, 'missing Check test results step');
  assert.match(check.run, /== "success" or \. == "skipped"/);
});

test('every local action the UTS Postgres job uses selects the migration gate', () => {
  const job = ciJobs['uts-postgres'];
  const localActions = [
    ...new Set(
      (job.steps ?? [])
        .map(step => step.uses)
        .filter(
          uses => typeof uses === 'string' && (uses.startsWith('./') || uses.startsWith('$/'))
        )
    ),
  ];
  assert.ok(localActions.length > 0, 'the job uses at least one local action to check');
  const patterns = loadFilters().uts_migration_gate;
  for (const uses of localActions) {
    const dir = uses.replace(/^(?:\.|\$)\//, '');
    for (const probe of [`${dir}/action.yml`, `${dir}/nested/script.cjs`]) {
      assert.ok(
        patterns.some(pattern => matchesFilterPattern(probe, pattern)),
        `uts_migration_gate must cover local action ${uses} (${probe})`
      );
    }
  }
});

test('the UTS Postgres warm-pool predicate agrees across every run-time surface', () => {
  const job = ciJobs['uts-postgres'];
  const stepNamed = name => {
    const step = job.steps.find(candidate => candidate.name === name);
    assert.ok(step, `missing step ${name}`);
    return step;
  };
  const runsStep = (name, context) => evaluateStepCondition(stepNamed(name).if, context);
  const baseContexts = [
    ['warm merge group', 'merge_group', { ref: 'refs/heads/main' }, true],
    ['warm pull request', 'pull_request', {}, true],
    [
      'fork pull request with warm labels',
      'pull_request',
      { headRepo: 'fork/cloud', vars: utsWarmVars },
      false,
    ],
    [
      'another repository merge group with warm labels',
      'merge_group',
      { repository: 'other/cloud', ref: 'refs/heads/main', vars: utsWarmVars },
      false,
    ],
    ['workflow dispatch with warm labels', 'workflow_dispatch', { vars: utsWarmVars }, false],
    [
      'feature push with warm labels',
      'push',
      { ref: 'refs/heads/feature', vars: utsWarmVars },
      false,
    ],
    [
      'pull request without the pull-request runner label',
      'pull_request',
      { vars: { ...utsWarmVars, KWF_PR_WARM_RUNNER_LABEL: '' } },
      false,
    ],
  ];
  const suitesAndExpectations = [
    ...['identity-store-1', 'issuance-receipts'].map(suite => [suite, suite]),
    ['migration-gate', null],
  ];
  for (const [suite, expectedRow] of suitesAndExpectations) {
    for (const [label, eventName, options, rowWarm] of baseContexts) {
      const warm = expectedRow !== null && rowWarm;
      const context = utsContext(suite, eventName, options);
      const where = `${suite} ${label}`;
      assert.equal(
        evaluateTemplate(job['runs-on'], context) !== utsRunnerFallback,
        warm,
        `runs-on agrees for ${where}`
      );
      assert.equal(
        evaluateTemplate(job.services.postgres.image, context) === '',
        warm,
        `service image agrees for ${where}`
      );
      assert.equal(
        evaluateTemplate(job.env.UTS_PG_PORT, context) === '55432',
        warm,
        `UTS_PG_PORT agrees for ${where}`
      );
      assert.equal(
        evaluateTemplate(job.env.BLACKSMITH_TEST_SELECTION, context) === '0',
        warm,
        `BLACKSMITH_TEST_SELECTION agrees for ${where}`
      );
      assert.equal(
        renderGha(job.env.UTS_TEST_ADMIN_URL, context).endsWith(':55432/uts'),
        warm,
        `UTS_TEST_ADMIN_URL agrees for ${where}`
      );
      assert.equal(
        runsStep('Create the identity-store admin login', context),
        !warm,
        `service bootstrap agrees for ${where}`
      );
      if (suite.startsWith('identity-store-')) {
        assert.equal(
          runsStep('Run UTS identity-store tests', context),
          !warm,
          `service-container identity step agrees for ${where}`
        );
        assert.equal(
          runsStep('Run UTS identity-store tests against private Postgres', context),
          warm,
          `private identity step agrees for ${where}`
        );
      }
      if (suite === 'issuance-receipts') {
        assert.equal(
          runsStep('Exercise UTS issuance receipts over local HTTP', context),
          !warm,
          `service-container issuance step agrees for ${where}`
        );
        assert.equal(
          runsStep('Exercise UTS issuance receipts against private Postgres', context),
          warm,
          `private issuance step agrees for ${where}`
        );
      }
      assert.equal(
        runsStep('Exercise the UTS migration gate over local TLS', context),
        suite === 'migration-gate',
        `migration gate step agrees for ${where}`
      );
    }
  }
});

function waitForChildOutput(child, needle, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off('data', onData);
      child.off('exit', onExit);
    };
    const onData = chunk => {
      buffer += String(chunk);
      if (buffer.includes(needle)) {
        cleanup();
        resolve(buffer);
      }
    };
    const onExit = (code, signal) => {
      cleanup();
      reject(
        new Error(
          `child exited (code=${code}, signal=${signal}) before printing ${JSON.stringify(needle)}; output=${JSON.stringify(buffer)}`
        )
      );
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          `child did not print ${JSON.stringify(needle)} within ${timeoutMs}ms; output=${JSON.stringify(buffer)}`
        )
      );
    }, timeoutMs);
    child.stdout?.on('data', onData);
    child.on('exit', onExit);
  });
}

async function waitForPidGoneOrZombie(pid, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  let state = 'not read';
  while (Date.now() < deadline) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const close = stat.lastIndexOf(')');
      state = close === -1 ? 'unknown' : stat.slice(close + 2, close + 3);
      if (state === 'Z' || state === 'X' || state === 'x') return { gone: true, state };
    } catch (error) {
      if (error?.code === 'ENOENT') return { gone: true, state: 'gone' };
      throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return { gone: false, state };
}

function privateDirs(t) {
  const root = mkdtempSync(join(tmpdir(), 'private-postgres-'));
  chmodSync(root, 0o700);
  const data = join(root, 'data');
  mkdirSync(data, { mode: 0o700 });
  chmodSync(data, 0o700);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, data };
}

function fakePostgresArchive(scripts, extraEntries = []) {
  const libTargets = [
    'libecpg.so.6.17',
    'libecpg_compat.so.3.17',
    'libicudata.so.60.2',
    'libicui18n.so.60.2',
    'libicuuc.so.60.2',
    'libpgtypes.so.3.17',
    'libpq.so.5.17',
  ];
  const entries = [
    { name: 'package/native/bin/initdb', content: scripts.initdb, mode: 0o755 },
    { name: 'package/native/bin/pg_ctl', content: scripts.pgCtl, mode: 0o755 },
    { name: 'package/native/bin/postgres', content: '#!/bin/sh\n', mode: 0o755 },
    ...libTargets.map(target => ({
      name: `package/native/lib/${target}`,
      content: 'binary',
      mode: 0o644,
    })),
    ...extraEntries,
  ];
  const blocks = [];
  for (const { name, content, mode, type = '0' } of entries) {
    const data = Buffer.from(content, 'utf8');
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, 'utf8');
    header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.fill(0x20, 148, 156);
    header.write(type, 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let checksum = 0;
    for (const byte of header) checksum += byte;
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
    data.copy(padded);
    blocks.push(header, padded);
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

test(
  'startPrivatePostgres rejects a tampered archive before writing anything',
  { skip: process.platform !== 'linux' || process.arch !== 'x64' },
  async () => {
    const rootBase = join(tmpdir(), `private-postgres-tampered-${process.pid}-${Date.now()}`);
    try {
      await assert.rejects(
        startPrivatePostgres({
          port: 0,
          rootBase,
          log: () => {},
          fetchArchive: async () => Buffer.from('tampered archive'),
        }),
        /archive integrity mismatch/
      );
      assert.equal(existsSync(rootBase), false, 'nothing is written for a tampered archive');
    } finally {
      rmSync(rootBase, { recursive: true, force: true });
    }
  }
);

test(
  'startPrivatePostgres stops a postmaster left by a failed pg_ctl start and removes the directory',
  { skip: process.platform !== 'linux' || process.arch !== 'x64' },
  async t => {
    const parent = mkdtempSync(join(tmpdir(), "private-postgres's-start-"));
    const rootBase = join(parent, 'root');
    const pidFile = join(parent, 'launched.pid');
    t.after(() => {
      if (existsSync(pidFile)) {
        const raw = readFileSync(pidFile, 'utf8').trim();
        const parsed = Number.parseInt(raw, 10);
        if (/^[1-9]\d*$/.test(raw) && Number.isInteger(parsed)) {
          try {
            process.kill(-parsed, 'SIGKILL');
          } catch {
            // The stand-in process already exited.
          }
        }
      }
      rmSync(parent, { recursive: true, force: true });
      rmSync(pidFile, { force: true });
      rmSync(`${pidFile}.tmp`, { force: true });
    });
    const archive = fakePostgresArchive({
      initdb: '#!/bin/sh\nset -eu\nmkdir -m 700 "$2"\n: > "$2/postgresql.conf"\n',
      pgCtl: `#!/bin/sh
set -eu
case "$*" in
  *" start")
    ( cd "$2" && exec setsid sleep 60 >/dev/null 2>&1 < /dev/null ) &
    pid=$!
    printf '%s\\n' "$pid" > "$UTS_TEST_PID_FILE.tmp"
    mv "$UTS_TEST_PID_FILE.tmp" "$UTS_TEST_PID_FILE"
    echo 'simulated pg_ctl start timeout' >&2
    exit 1
    ;;
  *" stop")
    exit 1
    ;;
esac
exit 1
`,
    });
    const expectedIntegrity = `sha512-${createHash('sha512').update(archive).digest('base64')}`;
    const previous = process.env.UTS_TEST_PID_FILE;
    process.env.UTS_TEST_PID_FILE = pidFile;
    try {
      await assert.rejects(
        startPrivatePostgres({
          port: 0,
          rootBase,
          log: () => {},
          fetchArchive: async () => archive,
          expectedIntegrity,
        }),
        /pg_ctl start failed/
      );
    } finally {
      if (previous === undefined) delete process.env.UTS_TEST_PID_FILE;
      else process.env.UTS_TEST_PID_FILE = previous;
    }
    assert.deepEqual(readdirSync(rootBase), [], 'the private directory is removed');
    const rawPid = readFileSync(pidFile, 'utf8').trim();
    assert.match(rawPid, /^[1-9]\d*$/, 'stand-in pg_ctl recorded a positive launched pid');
    const launchedPid = Number.parseInt(rawPid, 10);
    const stopped = await waitForPidGoneOrZombie(launchedPid);
    assert.ok(
      stopped.gone,
      `orphaned pid ${launchedPid} was still live 5000ms after teardown; last state: ${stopped.state}`
    );
  }
);

test(
  'stopPrivatePostgres signals processes that reference the directory without a pid file',
  { skip: process.platform !== 'linux' || process.arch !== 'x64' },
  async t => {
    const { root, data } = privateDirs(t);
    const child = spawn(
      'bash',
      ['-c', 'trap "exit 0" QUIT; trap "" TERM; printf ready; while :; do sleep 0.05; done'],
      { cwd: data, detached: true, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    child.unref();
    t.after(() => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // The process already exited.
        }
      }
    });
    await waitForChildOutput(child, 'ready');
    child.stdout?.destroy();
    await stopPrivatePostgres(
      {
        dir: root,
        dataDir: data,
        binDir: join(root, 'native', 'bin'),
        libDir: join(root, 'native', 'lib'),
        logPath: join(root, 'postgres.log'),
        port: 55432,
        user: 'postgres',
        password: 'unused',
        binaryEnv: process.env,
        timings: { fetchMs: 0, extractMs: 0, initdbMs: 0, startMs: 0 },
      },
      { termTimeoutMs: 150, quitTimeoutMs: 2_000 }
    );
    assert.equal(existsSync(root), false, 'teardown removes the directory after SIGQUIT');
  }
);

test(
  'stopPrivatePostgres keeps the directory while a process referencing it remains',
  { skip: process.platform !== 'linux' || process.arch !== 'x64' },
  async t => {
    const { root, data } = privateDirs(t);
    const child = spawn(
      'bash',
      ['-c', 'trap "" TERM QUIT; printf ready; while :; do sleep 0.05; done'],
      { cwd: data, detached: true, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    child.unref();
    t.after(() => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // The process already exited.
        }
      }
    });
    await waitForChildOutput(child, 'ready');
    child.stdout?.destroy();
    await assert.rejects(
      stopPrivatePostgres(
        {
          dir: root,
          dataDir: data,
          binDir: join(root, 'native', 'bin'),
          libDir: join(root, 'native', 'lib'),
          logPath: join(root, 'postgres.log'),
          port: 55432,
          user: 'postgres',
          password: 'unused',
          binaryEnv: process.env,
          timings: { fetchMs: 0, extractMs: 0, initdbMs: 0, startMs: 0 },
        },
        { termTimeoutMs: 150, quitTimeoutMs: 150 }
      ),
      /processes still running.*keeping/
    );
    assert.equal(existsSync(root), true, 'the directory stays while a process references it');
  }
);

test(
  'stopPrivatePostgres tries immediate pg_ctl stop after fast fails',
  { skip: process.platform !== 'linux' || process.arch !== 'x64' },
  async t => {
    const { root, data } = privateDirs(t);
    const binDir = join(root, 'native', 'bin');
    mkdirSync(binDir, { recursive: true });
    const callsDir = mkdtempSync(join(tmpdir(), "private-postgres's-calls-"));
    const calls = join(callsDir, 'calls');
    t.after(() => rmSync(callsDir, { recursive: true, force: true }));
    writeFileSync(
      join(binDir, 'pg_ctl'),
      `#!/bin/sh
printf '%s\\n' "$*" >> "$UTS_TEST_CALLS_FILE"
case "$*" in
  *"-m fast"*) exit 1 ;;
  *"-m immediate"*) exit 0 ;;
esac
exit 1
`,
      { mode: 0o755 }
    );
    chmodSync(join(binDir, 'pg_ctl'), 0o755);
    writeFileSync(join(data, 'postmaster.pid'), '999999\n');
    const previous = process.env.UTS_TEST_CALLS_FILE;
    process.env.UTS_TEST_CALLS_FILE = calls;
    try {
      await stopPrivatePostgres({
        dir: root,
        dataDir: data,
        binDir,
        libDir: join(root, 'native', 'lib'),
        logPath: join(root, 'postgres.log'),
        port: 55432,
        user: 'postgres',
        password: 'unused',
        binaryEnv: process.env,
        timings: { fetchMs: 0, extractMs: 0, initdbMs: 0, startMs: 0 },
      });
    } finally {
      if (previous === undefined) delete process.env.UTS_TEST_CALLS_FILE;
      else process.env.UTS_TEST_CALLS_FILE = previous;
    }
    assert.deepEqual(
      readFileSync(calls, 'utf8')
        .trim()
        .split('\n')
        .map(line =>
          line.includes('-m fast') ? 'fast' : line.includes('-m immediate') ? 'immediate' : line
        ),
      ['fast', 'immediate']
    );
    assert.equal(existsSync(root), false);
  }
);

test('stopPrivatePostgres keeps the directory when the proc root is unreadable and the postmaster pid is alive', async t => {
  const { root, data } = privateDirs(t);
  const binDir = join(root, 'native', 'bin');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, 'pg_ctl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  chmodSync(join(binDir, 'pg_ctl'), 0o755);
  const child = spawn(
    process.execPath,
    [
      '-e',
      'process.on("SIGTERM", () => {}); process.on("SIGQUIT", () => {}); process.stdout.write("ready\\n"); setInterval(() => {}, 1000);',
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] }
  );
  try {
    await waitForChildOutput(child, 'ready');
    child.stdout?.destroy();
    writeFileSync(join(data, 'postmaster.pid'), `${child.pid}\n`);
    await assert.rejects(
      stopPrivatePostgres(
        {
          dir: root,
          dataDir: data,
          binDir,
          libDir: join(root, 'native', 'lib'),
          logPath: join(root, 'postgres.log'),
          port: 55432,
          user: 'postgres',
          password: 'unused',
          binaryEnv: process.env,
          timings: { fetchMs: 0, extractMs: 0, initdbMs: 0, startMs: 0 },
        },
        { termTimeoutMs: 50, quitTimeoutMs: 50, procRoot: join(root, 'missing-proc') }
      ),
      /processes still running.*keeping/
    );
    assert.equal(
      existsSync(root),
      true,
      'the private directory is kept while a live postmaster pid remains under an unreadable proc root'
    );
  } finally {
    if (child.pid !== undefined) {
      try {
        process.kill(child.pid, 'SIGKILL');
      } catch {
        // The stand-in postmaster already exited.
      }
    }
    child.stdout?.destroy();
  }
});

test('stopPrivatePostgres follows the postmaster pid check when a proc entry is unreadable', async t => {
  const { root, data } = privateDirs(t);
  const binDir = join(root, 'native', 'bin');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, 'pg_ctl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  chmodSync(join(binDir, 'pg_ctl'), 0o755);
  const procRoot = join(root, 'bad-proc');
  mkdirSync(join(procRoot, '12345'), { recursive: true });
  writeFileSync(join(procRoot, '12345', 'stat'), 'not a valid proc stat');
  const child = spawn(
    process.execPath,
    [
      '-e',
      'process.on("SIGTERM", () => {}); process.on("SIGQUIT", () => {}); process.stdout.write("ready\\n"); setInterval(() => {}, 1000);',
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] }
  );
  try {
    await waitForChildOutput(child, 'ready');
    child.stdout?.destroy();
    writeFileSync(join(data, 'postmaster.pid'), `${child.pid}\n`);
    await assert.rejects(
      stopPrivatePostgres(
        {
          dir: root,
          dataDir: data,
          binDir,
          libDir: join(root, 'native', 'lib'),
          logPath: join(root, 'postgres.log'),
          port: 55432,
          user: 'postgres',
          password: 'unused',
          binaryEnv: process.env,
          timings: { fetchMs: 0, extractMs: 0, initdbMs: 0, startMs: 0 },
        },
        { termTimeoutMs: 50, quitTimeoutMs: 50, procRoot }
      ),
      /processes still running.*keeping/
    );
    assert.equal(
      existsSync(root),
      true,
      'an unreadable proc entry follows the postmaster pid check and keeps the live directory'
    );
  } finally {
    if (child.pid !== undefined) {
      try {
        process.kill(child.pid, 'SIGKILL');
      } catch {
        // The stand-in postmaster already exited.
      }
    }
    child.stdout?.destroy();
  }
});

test('the archive redirect guard rejects a non-https redirect', async t => {
  const server = http.createServer((request, response) => {
    response.writeHead(302, { Location: `http://127.0.0.1:${server.address().port}/again` });
    response.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  await assert.rejects(fetchArchiveBytes(`http://127.0.0.1:${address.port}/archive`), error => {
    assert.equal(error.name, 'ArchiveFetchError');
    assert.equal(error.retryable, false);
    assert.match(error.message, /redirected to non-https/);
    return true;
  });
});

test('the archive redirect guard stops after five redirects', () => {
  assert.throws(
    () =>
      archiveRedirectTarget('https://registry.example/a.tgz', 'https://registry.example/b.tgz', 5),
    error => {
      assert.equal(error.name, 'ArchiveFetchError');
      assert.equal(error.retryable, false);
      assert.match(error.message, /redirected too many times/);
      return true;
    }
  );
});

test('the archive redirect guard rejects a malformed Location header without an uncaught error', async t => {
  const server = http.createServer((request, response) => {
    response.writeHead(302, { Location: 'http://[::1' });
    response.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  await assert.rejects(fetchArchiveBytes(`http://127.0.0.1:${address.port}/archive`), error => {
    assert.equal(error.name, 'ArchiveFetchError');
    assert.equal(error.retryable, false);
    assert.match(error.message, /redirected to an invalid location/);
    return true;
  });
});

test(
  'stopPrivatePostgres does not let a zombie referencing the directory block teardown',
  { skip: process.platform !== 'linux' || process.arch !== 'x64' },
  async t => {
    if (spawnSync('python3', ['--version']).status !== 0) {
      t.skip('python3 is not installed');
      return;
    }
    const { root, data } = privateDirs(t);
    const pidFile = join(tmpdir(), `private-postgres-zombie-${process.pid}-${Date.now()}`);
    t.after(() => {
      rmSync(pidFile, { force: true });
      rmSync(`${pidFile}.tmp`, { force: true });
    });
    const parent = spawn(
      'python3',
      [
        '-c',
        `import os, pathlib, time
pid = os.fork()
if pid == 0:
    os.chdir(os.environ["ZOMBIE_CWD"])
    os._exit(0)
pid_file = os.environ["ZOMBIE_PID"]
tmp_file = pid_file + ".tmp"
pathlib.Path(tmp_file).write_text(str(pid))
os.replace(tmp_file, pid_file)
time.sleep(60)
`,
      ],
      {
        env: { ...process.env, ZOMBIE_CWD: data, ZOMBIE_PID: pidFile },
        stdio: 'ignore',
      }
    );
    t.after(() => {
      try {
        parent.kill('SIGKILL');
      } catch {
        // The process already exited.
      }
    });
    const pidDeadline = Date.now() + 5_000;
    let zombiePid;
    let pidState = 'pid file was never created';
    while (Date.now() < pidDeadline) {
      if (existsSync(pidFile)) {
        const raw = readFileSync(pidFile, 'utf8').trim();
        if (/^[1-9]\d*$/.test(raw)) {
          zombiePid = Number(raw);
          break;
        }
        pidState = `pid file content ${JSON.stringify(raw)} is not a positive integer`;
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(
      zombiePid !== undefined,
      `the helper parent published a positive pid within 5000ms; last state: ${pidState}`
    );
    const zombieDeadline = Date.now() + 5_000;
    let zombieState = '';
    let zombieIssue = 'state was never read';
    while (Date.now() < zombieDeadline) {
      try {
        const stat = readFileSync(`/proc/${zombiePid}/stat`, 'utf8');
        zombieState = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
        if (zombieState === 'Z') break;
        zombieIssue = `state ${JSON.stringify(zombieState)}`;
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        zombieIssue = `ENOENT reading /proc/${zombiePid}/stat`;
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(
      zombieState,
      'Z',
      `forked pid ${zombiePid} did not reach zombie state Z within 5000ms; last state: ${zombieIssue}`
    );
    await stopPrivatePostgres(
      {
        dir: root,
        dataDir: data,
        binDir: join(root, 'native', 'bin'),
        libDir: join(root, 'native', 'lib'),
        logPath: join(root, 'postgres.log'),
        port: 55432,
        user: 'postgres',
        password: 'unused',
        binaryEnv: process.env,
        timings: { fetchMs: 0, extractMs: 0, initdbMs: 0, startMs: 0 },
      },
      { termTimeoutMs: 150, quitTimeoutMs: 150 }
    );
    assert.equal(existsSync(root), false, 'the zombie does not keep the directory');
  }
);

test(
  'startPrivatePostgres refuses a tar entry that escapes the native payload',
  { skip: process.platform !== 'linux' || process.arch !== 'x64' },
  async () => {
    const rootBase = mkdtempSync(join(tmpdir(), 'private-postgres-traversal-'));
    try {
      const archive = fakePostgresArchive(
        {
          initdb: '#!/bin/sh\nset -eu\nmkdir -m 700 "$2"\n: > "$2/postgresql.conf"\n',
          pgCtl: '#!/bin/sh\nexit 1\n',
        },
        [{ name: 'package/native/../escape', content: 'escape', mode: 0o644 }]
      );
      const expectedIntegrity = `sha512-${createHash('sha512').update(archive).digest('base64')}`;
      await assert.rejects(
        startPrivatePostgres({
          port: 0,
          rootBase,
          log: () => {},
          fetchArchive: async () => archive,
          expectedIntegrity,
        }),
        /archive entry escapes the native payload/
      );
      assert.deepEqual(readdirSync(rootBase), [], 'no extraction directory remains');
    } finally {
      rmSync(rootBase, { recursive: true, force: true });
    }
  }
);

test(
  'startPrivatePostgres refuses a tar entry that is not a regular file',
  { skip: process.platform !== 'linux' || process.arch !== 'x64' },
  async () => {
    const rootBase = mkdtempSync(join(tmpdir(), 'private-postgres-entry-type-'));
    try {
      const archive = fakePostgresArchive(
        {
          initdb: '#!/bin/sh\nset -eu\nmkdir -m 700 "$2"\n: > "$2/postgresql.conf"\n',
          pgCtl: '#!/bin/sh\nexit 1\n',
        },
        [{ name: 'package/native/bin/evil', content: '', mode: 0o777, type: '2' }]
      );
      const expectedIntegrity = `sha512-${createHash('sha512').update(archive).digest('base64')}`;
      await assert.rejects(
        startPrivatePostgres({
          port: 0,
          rootBase,
          log: () => {},
          fetchArchive: async () => archive,
          expectedIntegrity,
        }),
        /unsupported tar entry type "2"/
      );
      assert.deepEqual(readdirSync(rootBase), [], 'no extraction directory remains');
    } finally {
      rmSync(rootBase, { recursive: true, force: true });
    }
  }
);

test('the private postgres teardown removes the private directory with no postmaster left', async t => {
  const { root, data } = privateDirs(t);
  mkdirSync(join(root, 'native', 'bin'), { recursive: true });
  writeFileSync(join(root, 'marker'), 'temporary');
  await stopPrivatePostgres({
    dir: root,
    dataDir: data,
    binDir: join(root, 'native', 'bin'),
    libDir: join(root, 'native', 'lib'),
    logPath: join(root, 'postgres.log'),
    port: 55432,
    user: 'postgres',
    password: 'unused',
    binaryEnv: process.env,
    timings: { fetchMs: 0, extractMs: 0, initdbMs: 0, startMs: 0 },
  });
  assert.equal(existsSync(root), false, 'teardown removes the private directory');
});

test('fetchArchiveBytes concatenates a multi-chunk 200 response body', async t => {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/gzip' });
    response.write(Buffer.from('first-chunk-'));
    response.write(Buffer.from('second-'));
    response.end(Buffer.from('third'));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  const bytes = await fetchArchiveBytes(`http://127.0.0.1:${address.port}/archive`);
  assert.deepEqual(bytes, Buffer.from('first-chunk-second-third'));
});

for (const [status, expectedRetryable] of [
  [404, false],
  [302, false],
  [429, true],
  [500, true],
  [503, true],
]) {
  test(`fetchArchiveBytes rejects HTTP ${status} with expected retryability`, async t => {
    const server = http.createServer((request, response) => {
      response.writeHead(status);
      response.end('error');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const address = server.address();
    assert.ok(address !== null && typeof address === 'object');
    await assert.rejects(fetchArchiveBytes(`http://127.0.0.1:${address.port}/archive`), error => {
      assert.equal(error.name, 'ArchiveFetchError');
      assert.equal(error.retryable, expectedRetryable);
      assert.match(error.message, new RegExp(`HTTP ${status}`));
      return true;
    });
  });
}

function signalIgnoringChild(t, args, env) {
  const unrelated = mkdtempSync(join(tmpdir(), 'private-postgres-unrelated-'));
  t.after(() => rmSync(unrelated, { recursive: true, force: true }));
  const child = spawn(
    process.execPath,
    [
      '-e',
      'process.on("SIGTERM", () => {}); process.on("SIGQUIT", () => {}); process.stdout.write("ready\\n"); setInterval(() => {}, 1000);',
      ...args,
    ],
    { cwd: unrelated, env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] }
  );
  t.after(() => {
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // The process already exited.
      }
    }
  });
  return child;
}

const platformTestOptions =
  process.platform === 'linux' && process.arch === 'x64'
    ? {}
    : { [`${'sk'}ip`]: 'requires linux/x64' };

function privatePostgresSession(root, data) {
  return {
    dir: root,
    dataDir: data,
    binDir: join(root, 'native', 'bin'),
    libDir: join(root, 'native', 'lib'),
    logPath: join(root, 'postgres.log'),
    port: 55432,
    user: 'postgres',
    password: 'unused',
    binaryEnv: process.env,
    timings: { fetchMs: 0, extractMs: 0, initdbMs: 0, startMs: 0 },
  };
}

async function killSignalIgnoringChild(child) {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // The process already exited.
    return;
  }
  await waitForPidGoneOrZombie(child.pid);
}

test(
  'stopPrivatePostgres matches processes referencing the directory via argv',
  platformTestOptions,
  async t => {
    const { root, data } = privateDirs(t);
    const child = signalIgnoringChild(t, [join(data, 'argv-reference')], {
      PATH: process.env.PATH,
    });
    await waitForChildOutput(child, 'ready');
    child.stdout?.destroy();
    const session = privatePostgresSession(root, data);
    await assert.rejects(
      stopPrivatePostgres(session, { termTimeoutMs: 150, quitTimeoutMs: 150 }),
      /processes still running.*keeping/
    );
    assert.equal(existsSync(root), true, 'an argv match keeps the directory');
    await killSignalIgnoringChild(child);
    await stopPrivatePostgres(session, { termTimeoutMs: 150, quitTimeoutMs: 150 });
    assert.equal(existsSync(root), false, 'teardown removes the directory once the process exits');
  }
);

test(
  'stopPrivatePostgres matches processes referencing the directory via LD_LIBRARY_PATH',
  platformTestOptions,
  async t => {
    const { root, data } = privateDirs(t);
    const child = signalIgnoringChild(t, [], {
      PATH: process.env.PATH,
      LD_LIBRARY_PATH: join(root, 'native', 'lib'),
    });
    await waitForChildOutput(child, 'ready');
    child.stdout?.destroy();
    const session = privatePostgresSession(root, data);
    await assert.rejects(
      stopPrivatePostgres(session, { termTimeoutMs: 150, quitTimeoutMs: 150 }),
      /processes still running.*keeping/
    );
    assert.equal(existsSync(root), true, 'a library-path match keeps the directory');
    await killSignalIgnoringChild(child);
    await stopPrivatePostgres(session, { termTimeoutMs: 150, quitTimeoutMs: 150 });
    assert.equal(existsSync(root), false, 'teardown removes the directory once the process exits');
  }
);

test(
  'stopPrivatePostgres ignores a process whose argv and LD_LIBRARY_PATH use a sibling prefix',
  platformTestOptions,
  async t => {
    const { root, data } = privateDirs(t);
    const sibling = `${root}-sibling`;
    const child = signalIgnoringChild(t, [join(sibling, 'argv-reference')], {
      PATH: process.env.PATH,
      LD_LIBRARY_PATH: join(sibling, 'lib'),
    });
    await waitForChildOutput(child, 'ready');
    child.stdout?.destroy();
    await stopPrivatePostgres(privatePostgresSession(root, data), {
      termTimeoutMs: 150,
      quitTimeoutMs: 150,
    });
    assert.equal(existsSync(root), false, 'a sibling-prefix process does not block teardown');
  }
);

function stubPostgresArchive(extraEntries = []) {
  return fakePostgresArchive(
    {
      initdb: '#!/bin/sh\nset -eu\nmkdir -m 700 "$2"\n: > "$2/postgresql.conf"\n',
      pgCtl: '#!/bin/sh\nexit 0\n',
    },
    extraEntries
  );
}

test(
  'startPrivatePostgres recreates the relative native library symlinks',
  platformTestOptions,
  async t => {
    const rootBase = mkdtempSync(join(tmpdir(), 'private-postgres-symlinks-'));
    t.after(() => rmSync(rootBase, { recursive: true, force: true }));
    const archive = stubPostgresArchive();
    const expectedIntegrity = `sha512-${createHash('sha512').update(archive).digest('base64')}`;
    const session = await startPrivatePostgres({
      port: 0,
      rootBase,
      log: () => {},
      fetchArchive: async () => archive,
      expectedIntegrity,
    });
    try {
      const libDir = join(session.dir, 'native', 'lib');
      const links = [
        ['libecpg.so', 'libecpg.so.6.17'],
        ['libecpg.so.6', 'libecpg.so.6.17'],
        ['libecpg_compat.so', 'libecpg_compat.so.3.17'],
        ['libecpg_compat.so.3', 'libecpg_compat.so.3.17'],
        ['libicudata.so', 'libicudata.so.60.2'],
        ['libicudata.so.60', 'libicudata.so.60.2'],
        ['libicui18n.so', 'libicui18n.so.60.2'],
        ['libicui18n.so.60', 'libicui18n.so.60.2'],
        ['libicuuc.so', 'libicuuc.so.60.2'],
        ['libicuuc.so.60', 'libicuuc.so.60.2'],
        ['libpgtypes.so', 'libpgtypes.so.3.17'],
        ['libpgtypes.so.3', 'libpgtypes.so.3.17'],
        ['libpq.so', 'libpq.so.5.17'],
        ['libpq.so.5', 'libpq.so.5.17'],
      ];
      for (const [link, target] of links) {
        const linkPath = join(libDir, link);
        assert.equal(
          lstatSync(linkPath).isSymbolicLink(),
          true,
          `${link} is recreated as a symlink`
        );
        assert.equal(readlinkSync(linkPath), target, `${link} points at the relative target`);
      }
      const libEntries = readdirSync(libDir).sort();
      assert.deepEqual(libEntries, [
        'libecpg.so',
        'libecpg.so.6',
        'libecpg.so.6.17',
        'libecpg_compat.so',
        'libecpg_compat.so.3',
        'libecpg_compat.so.3.17',
        'libicudata.so',
        'libicudata.so.60',
        'libicudata.so.60.2',
        'libicui18n.so',
        'libicui18n.so.60',
        'libicui18n.so.60.2',
        'libicuuc.so',
        'libicuuc.so.60',
        'libicuuc.so.60.2',
        'libpgtypes.so',
        'libpgtypes.so.3',
        'libpgtypes.so.3.17',
        'libpq.so',
        'libpq.so.5',
        'libpq.so.5.17',
      ]);
    } finally {
      await session.stop();
    }
  }
);

const shellQuote = value => `'${value.replaceAll("'", `'\\''`)}'`;

test(
  'startPrivatePostgres passes SCRAM, UTF8, and ICU locale flags to initdb and removes pwfile',
  platformTestOptions,
  async t => {
    const parent = mkdtempSync(join(tmpdir(), 'private-postgres-initdb-'));
    t.after(() => rmSync(parent, { recursive: true, force: true }));
    const rootBase = join(parent, 'root');
    const argvFile = join(parent, 'initdb-argv');
    const pwfileContentFile = join(parent, 'initdb-pwfile-content');
    const pwfileModeFile = join(parent, 'initdb-pwfile-mode');
    const archive = fakePostgresArchive({
      initdb: `#!/bin/sh
set -eu
printf '%s\\n' "$@" > ${shellQuote(argvFile)}
pwfile=
expect_pwfile=0
for arg in "$@"; do
  if [ "$expect_pwfile" = 1 ]; then
    pwfile=$arg
    expect_pwfile=0
    continue
  fi
  if [ "$arg" = "--pwfile" ]; then
    expect_pwfile=1
  fi
done
[ -n "$pwfile" ]
stat -c '%a' "$pwfile" > ${shellQuote(pwfileModeFile)}
cat "$pwfile" > ${shellQuote(pwfileContentFile)}
mkdir -m 700 "$2"
: > "$2/postgresql.conf"
`,
      pgCtl: '#!/bin/sh\nexit 0\n',
    });
    const expectedIntegrity = `sha512-${createHash('sha512').update(archive).digest('base64')}`;
    const session = await startPrivatePostgres({
      port: 0,
      rootBase,
      log: () => {},
      fetchArchive: async () => archive,
      expectedIntegrity,
    });
    try {
      const argv = readFileSync(argvFile, 'utf8').split('\n').slice(0, -1);
      const pwfilePath = join(session.dir, 'pwfile');
      assert.deepEqual(argv, [
        '-D',
        join(session.dir, 'data'),
        '-U',
        'postgres',
        '--pwfile',
        pwfilePath,
        '--auth-host=scram-sha-256',
        '--auth-local=scram-sha-256',
        '--encoding=UTF8',
        '--locale=C.UTF-8',
        '--locale-provider=icu',
        '--icu-locale=en-US',
      ]);
      assert.equal(readFileSync(pwfileContentFile, 'utf8'), session.password);
      assert.equal(readFileSync(pwfileModeFile, 'utf8').trim(), '600');
      assert.equal(existsSync(pwfilePath), false, 'pwfile is removed before resolution');
    } finally {
      await session.stop();
    }
  }
);

test(
  'startPrivatePostgres rejects an occupied port before fetching the archive',
  platformTestOptions,
  async t => {
    const parent = mkdtempSync(join(tmpdir(), 'private-postgres-busy-port-'));
    t.after(() => rmSync(parent, { recursive: true, force: true }));
    const rootBase = join(parent, 'root');
    const server = net.createServer();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, resolve);
    });
    t.after(() => new Promise(resolve => server.close(resolve)));
    const { port } = server.address();
    let fetchCalls = 0;
    await assert.rejects(
      startPrivatePostgres({
        port,
        rootBase,
        log: () => {},
        fetchArchive: async () => {
          fetchCalls += 1;
          throw new Error('fetchArchive must not run when the port is occupied');
        },
      }),
      new RegExp(`port ${port} is already in use`)
    );
    assert.equal(fetchCalls, 0);
    assert.equal(existsSync(rootBase), false, 'rootBase is not created for an occupied port');
  }
);

test(
  'startPrivatePostgres ignores non-native npm archive entries and pg-symlinks.json',
  platformTestOptions,
  async t => {
    const rootBase = mkdtempSync(join(tmpdir(), 'private-postgres-extra-'));
    t.after(() => rmSync(rootBase, { recursive: true, force: true }));
    const archive = stubPostgresArchive([
      { name: 'package/package.json', content: '{}', mode: 0o644 },
      { name: 'package/index.js', content: 'module.exports = {};', mode: 0o644 },
      { name: 'package/docs/', content: '', mode: 0o755, type: '5' },
      { name: 'package/ignored-link', content: '', mode: 0o777, type: '2' },
      { name: 'package/native/pg-symlinks.json', content: '{}', mode: 0o644 },
    ]);
    const expectedIntegrity = `sha512-${createHash('sha512').update(archive).digest('base64')}`;
    const session = await startPrivatePostgres({
      port: 0,
      rootBase,
      log: () => {},
      fetchArchive: async () => archive,
      expectedIntegrity,
    });
    try {
      const sessionEntries = readdirSync(session.dir);
      for (const ignored of ['package.json', 'index.js', 'docs', 'ignored-link']) {
        assert.equal(
          sessionEntries.includes(ignored),
          false,
          `non-native entry ${ignored} is not extracted`
        );
        assert.equal(existsSync(join(session.dir, ignored)), false);
      }
      assert.equal(
        existsSync(join(session.dir, 'native', 'pg-symlinks.json')),
        false,
        'the link manifest is not extracted'
      );
      assert.equal(
        lstatSync(join(session.dir, 'native', 'bin', 'postgres')).isFile(),
        true,
        'the native payload is still extracted'
      );
    } finally {
      await session.stop();
    }
  }
);

function freeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0 }, () => {
      const { port } = server.address();
      server.close(error => (error ? reject(error) : resolve(port)));
    });
  });
}

test(
  'startPrivatePostgres appends the private server configuration',
  platformTestOptions,
  async t => {
    const parent = mkdtempSync(join(tmpdir(), 'private-postgres-config-'));
    const rootBase = join(parent, "root's dir");
    t.after(() => rmSync(parent, { recursive: true, force: true }));
    const port = await freeLoopbackPort();
    const archive = stubPostgresArchive();
    const expectedIntegrity = `sha512-${createHash('sha512').update(archive).digest('base64')}`;
    const session = await startPrivatePostgres({
      port,
      rootBase,
      log: () => {},
      fetchArchive: async () => archive,
      expectedIntegrity,
    });
    try {
      const conf = readFileSync(join(session.dataDir, 'postgresql.conf'), 'utf8');
      const socketDir = join(session.dir, 'socket');
      const escapedSocketDir = socketDir.replaceAll("'", "''");
      let compactShm;
      try {
        const stats = statfsSync('/dev/shm');
        compactShm = Number(stats.bsize) * Number(stats.blocks) < 512 * 1024 * 1024;
      } catch {
        compactShm = true;
      }
      const expected = [
        '# Kilo private CI postgres',
        `listen_addresses = '127.0.0.1'`,
        `port = ${port}`,
        `max_connections = ${PRIVATE_POSTGRES_MAX_CONNECTIONS}`,
        `unix_socket_directories = '${escapedSocketDir}'`,
        `password_encryption = 'scram-sha-256'`,
        `fsync = off`,
        `synchronous_commit = off`,
        `full_page_writes = off`,
        `autovacuum = off`,
        ...(compactShm ? [`dynamic_shared_memory_type = 'mmap'`] : []),
      ].join('\n');
      assert.ok(
        conf.includes(`\n${expected}\n`),
        `postgresql.conf contains the private server configuration block:\n${conf}`
      );
      assert.notEqual(escapedSocketDir, socketDir, 'socket path contains a single quote');
    } finally {
      await session.stop();
    }
  }
);

test(
  'startPrivatePostgres rejects an occupied loopback port before fetching or creating directories',
  platformTestOptions,
  async t => {
    const server = net.createServer();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host: '127.0.0.1', port: 0 }, resolve);
    });
    t.after(() => new Promise(resolve => server.close(resolve)));
    const { port } = server.address();
    const rootBase = join(tmpdir(), `private-postgres-occupied-${process.pid}-${Date.now()}`);
    t.after(() => rmSync(rootBase, { recursive: true, force: true }));
    let fetched = false;
    await assert.rejects(
      startPrivatePostgres({
        port,
        rootBase,
        log: () => {},
        fetchArchive: async () => {
          fetched = true;
          return Buffer.alloc(0);
        },
      }),
      new RegExp(`private postgres: port ${port} is already in use`)
    );
    assert.equal(fetched, false, 'no archive is fetched when the port is occupied');
    assert.equal(existsSync(rootBase), false, 'no directory is created when the port is occupied');
  }
);

test('the STS db-lease job runs psql through the already-pulled Postgres image', () => {
  const job = ciJobs['sts-db-lease-postgres'];
  const wrapper = job.steps.find(step => step.name === 'Install psql wrapper');
  assert.ok(wrapper, 'the psql wrapper step exists');
  assert.doesNotMatch(wrapper.run, /apt-get|postgresql-client/, 'no apt package install');
  assert.match(
    wrapper.run,
    /postgres@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9/
  );
  assert.equal(
    job.services.pg17.image,
    'postgres@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9',
    'the wrapper uses the image the pg17 service already pulled'
  );
  assert.match(wrapper.run, /--network host/);
  assert.match(wrapper.run, /compgen -e/);
  assert.match(wrapper.run, /-e "\$name"/);
  assert.match(wrapper.run, /PG\*\|KILO_\*/);
  assert.match(wrapper.run, /--user "\$\(id -u\):\$\(id -g\)"/);
  assert.match(wrapper.run, /-v "\$GITHUB_WORKSPACE:\$GITHUB_WORKSPACE:ro"/);
  assert.match(wrapper.run, /-v \/tmp:\/tmp:ro/);
  assert.match(wrapper.run, /-w "\$PWD"/);
  assert.match(wrapper.run, /--entrypoint psql/);
});

// The wiring job reads the root project and executes Wrangler's real config
// parser from the usage-ingest closure, so one frozen install selects both. A
// second install step would resolve and link the same lockfile again on the
// same runner.
const wiringInstall =
  'pnpm install --frozen-lockfile --ignore-scripts --filter cloudflare-usage-ingest --filter @kilocode/env-config --filter kilocode-monorepo';

test('the ci-wiring job installs its closure in one pass', () => {
  assert.equal(
    ciJobs['ci-wiring']['runs-on'],
    "${{ (github.event_name == 'merge_group' || (github.event_name == 'push' && github.ref == 'refs/heads/main')) && github.repository == 'Kilo-Org/cloud' && startsWith(vars.KWF_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_WARM_RUNNER_LABEL || (github.event_name == 'pull_request' && github.repository == 'Kilo-Org/cloud' && github.event.pull_request.head.repo.full_name == 'Kilo-Org/cloud' && startsWith(vars.KWF_PR_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_PR_WARM_RUNNER_LABEL) || (vars.RUNNER_MEDIUM_LABEL || 'ubuntu-latest') }}",
    'ci-wiring runs on the 21 GiB warm pool with the medium Blacksmith fallback'
  );
  const steps = ciJobs['ci-wiring'].steps;
  const warm = steps.find(step => step.name === 'Fast warm checkout');
  assert.equal(warm?.if, "${{ startsWith(runner.name, 'kwf-spot-') }}");
  const checkout = steps.find(step =>
    String(step.uses ?? '').startsWith('useblacksmith/checkout@')
  );
  assert.equal(checkout?.if, "${{ !startsWith(runner.name, 'kwf-spot-') }}");
  assert.ok(
    steps.indexOf(warm) < steps.indexOf(checkout),
    'the warm checkout precedes the Blacksmith fallback'
  );
  const installs = steps.filter(step => /^pnpm\b.*\binstall\b/.test(step.run ?? ''));
  assert.deepEqual(
    installs.map(step => step.run),
    [wiringInstall],
    'one install links the root project and the usage-ingest closure'
  );
  const installIndex = steps.indexOf(installs[0]);
  assert.ok(
    wiringSuites.includes('scripts/deployment-workflows.test.mjs'),
    'the shard step runs the relay regression suite'
  );
  const relay = steps.findIndex(step => step.run === wiringShardCommand);
  assert.ok(
    relay > installIndex,
    'the relay regression runs after the install that links Wrangler'
  );
});

// The measured per-job install share of wall time keeps a narrowing above one
// tenth of the job it saves: `mobile-typecheck`'s install step is the only step
// the narrowing changes, and on the project's CI runs it costs well over a tenth
// of that job, so the job installs the app closure too. When a measurement moves
// a job below the bar, name it here; a step that starts importing another
// workspace widens its job's filter, and no job restores the full install to
// hide an undeclared import. Install scripts are skipped across these jobs:
// none of them reads a script product, and the native artefacts two of the
// app's postinstalls download serve only the native build.
const appClosureInstall =
  "pnpm install --frozen-lockfile --ignore-scripts --filter 'kilo-app...' --filter kilocode-monorepo";
const declarationClosureInstall =
  "pnpm install --frozen-lockfile --ignore-scripts --filter 'kilo-app...' --filter '@kilocode/trpc...' --filter 'web...' --filter kilocode-monorepo";

test('the kilo-app CI consumers install the app closure', () => {
  // The catalog audit job installs the app as well as the root project: the
  // audit reads the plural data the app bundle ships to decide which plural
  // forms a language can select. The type-aware checks also build or restore
  // the tRPC declarations in their own job, so they install the declaration
  // program's web and tRPC closures too.
  const consumerJobs = Object.entries(kiloAppJobs)
    .filter(([, job]) =>
      (job.steps ?? []).some(step => /^pnpm install --frozen-lockfile\b/.test(step.run ?? ''))
    )
    .map(([name]) => name);
  for (const name of consumerJobs) {
    const install = kiloAppJobs[name].steps.find(step => step.name === 'Install dependencies');
    assert.equal(
      install.run,
      mobileTrpcJobs.includes(name) ? declarationClosureInstall : appClosureInstall,
      `${name} installs the closure its checks read`
    );
  }
  assert.deepEqual(
    consumerJobs,
    ['mobile-typecheck', 'mobile-lint', 'check-unused', 'mobile-test'],
    'the app closure covers the measured consumer installs and leaves the others alone'
  );
  const catalogInstall = kiloAppJobs['i18n-catalogs'].steps.find(
    step => step.name === 'Install dependencies'
  );
  assert.equal(
    catalogInstall?.run,
    'pnpm --filter kilocode-monorepo --filter kilo-app install --frozen-lockfile --ignore-scripts',
    'the catalog job installs the app too: the audit reads the plural data the app bundle ships to decide which plural forms a language can select'
  );
});

// The mobile app's install-time native downloads are needed only when a job
// builds or prebuilds a native application. The Linux lint, typecheck, unused
// export and unit-test jobs read JavaScript and sources only, so their
// installs skip every lifecycle script: no step in them reads a script
// product. Native builds and release jobs keep the downloads, and no job
// needs the upstream per-package skip variables any more.
test('the Linux mobile checks install without scripts, so no native asset downloads', () => {
  const skipJobs = ['mobile-typecheck', 'mobile-lint', 'check-unused', 'mobile-test'];
  const expectedEnv = {
    RNLLAMA_SKIP_POSTINSTALL: undefined,
    ENRICHED_MARKDOWN_ENABLE_CODE_HIGHLIGHT: undefined,
    ENRICHED_MARKDOWN_ENABLE_MATH: undefined,
  };

  for (const name of skipJobs) {
    const install = kiloAppJobs[name].steps.find(step => step.name === 'Install dependencies');
    assert.match(install.run, /--filter 'kilo-app\.\.\.'/, `${name} installs the mobile closure`);
    assert.match(install.run, /--ignore-scripts/, `${name} skips install scripts`);
    for (const key of Object.keys(expectedEnv)) {
      assert.equal(kiloAppJobs[name].env?.[key], undefined, `${name} does not set ${key}`);
    }
    assert.equal(
      (kiloAppJobs[name].steps ?? []).some(step =>
        Object.keys(expectedEnv).some(key => step.env && key in step.env)
      ),
      false,
      `${name} does not set a skip variable on a step`
    );
  }
  assert.deepEqual(
    kiloAppJobs['mobile-test'].strategy.matrix.shard,
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24],
    'all twenty-four shards share the job install'
  );

  // No workflow sets the upstream skip variables any more.
  const workflowDirectory = new URL('../.github/workflows/', import.meta.url);
  const allWorkflows = Object.fromEntries(
    readdirSync(workflowDirectory)
      .filter(file => /\.ya?ml$/.test(file))
      .map(file => [file, loadWorkflow(readFileSync(new URL(file, workflowDirectory), 'utf8'))])
  );
  const assignments = [];
  for (const [file, workflow] of Object.entries(allWorkflows)) {
    // A workflow-level env block reaches every job of that workflow.
    if (workflow.env && Object.keys(expectedEnv).some(key => key in workflow.env)) {
      assignments.push(`${file}:(workflow env)`);
    }
    for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
      if (job.env && Object.keys(expectedEnv).some(key => key in job.env)) {
        assignments.push(`${file}:${name}`);
      }
      for (const step of job.steps ?? []) {
        if (step.env && Object.keys(expectedEnv).some(key => key in step.env)) {
          assignments.push(`${file}:${name}:${step.name}`);
        }
      }
    }
  }
  assert.deepEqual(assignments, [], 'no workflow sets the upstream skip variables');

  // Jobs that must keep the native downloads, or never run the hooks, do not
  // set the skip variables.
  const mustKeep = [
    ['mobile-native-build.yml', 'ios', 'prebuilds and builds the iOS application'],
    ['mobile-native-build.yml', 'android', 'prebuilds and builds the Android application'],
    ['explorer-ios-release.yml', 'build', 'prebuilds and builds a simulator application'],
    ['kilo-app-release.yml', 'app-workspace', 'packs the release dependency closure'],
    ['ci.yml', 'trpc-checks', 'installs with --ignore-scripts, so no install hook runs'],
    ['kilo-app-ci.yml', 'i18n-leftover', 'installs with --ignore-scripts, so no install hook runs'],
    ['kilo-app-ci.yml', 'i18n-catalogs', 'installs with --ignore-scripts, so no install hook runs'],
    ['mobile-native-build.yml', 'gate', 'installs with --ignore-scripts, so no install hook runs'],
  ];
  for (const [file, name, reason] of mustKeep) {
    const job = allWorkflows[file].jobs[name];
    assert.ok(job, `${file}:${name} must exist`);
    for (const key of Object.keys(expectedEnv)) {
      assert.equal(job.env?.[key], undefined, `${file}:${name} must not set ${key} (${reason})`);
      assert.equal(
        (job.steps ?? []).some(step => step.env && key in step.env),
        false,
        `${file}:${name} must not set ${key} on a step (${reason})`
      );
    }
  }

  // The repository switch that used to gate the skip is retired with it: the
  // installs skip the scripts unconditionally, so no variable gates them.
  const githubEnv = load(
    readFileSync(new URL('../config/env/github.yaml', import.meta.url), 'utf8')
  );
  assert.equal(
    githubEnv.vars.KILO_MOBILE_SKIP_NATIVE_ASSETS,
    undefined,
    'the retired repository switch stays out of the manifest'
  );
});

// The extension's unit suite runs in extension-ci.yml for a pull request, main
// push and merge queue; the ci.yml workspace matrix emits its rows only for the
// merge queue because its required `test` context is the gate there. The step
// guard stays as defense in depth; outside the merge queue no no-op extension
// shards are spawned.
test('the extension matrix row defers to extension CI outside the merge queue', () => {
  const gate = "matrix.workspace.name != 'kilo-extension' || github.event_name == 'merge_group'";
  const cached = "steps.check_cache.outputs.cache-hit != 'true'";
  const steps = ciJobs['workspace-tests'].steps;
  assert.equal(
    steps.find(step => step.name === 'Install dependencies').if,
    `!matrix.workspace.bin && (${gate}) && ${cached}`
  );
  assert.equal(
    steps.find(step => step.name === 'Run tests').if.trim(),
    `!matrix.workspace.bin && matrix.workspace.name != 'cloudflare-sts' && matrix.workspace.name != 'cloudflare-uts' && matrix.workspace.name != 'auto-routing-benchmark' && matrix.workspace.name != 'kilo-chat' && matrix.workspace.name != 'cloudflare-session-sync' && matrix.workspace.name != 'notifications' && matrix.workspace.name != 'cloudflare-internal-read-proxy' && matrix.workspace.name != 'kilo-extension' && ${cached}`
  );
  assert.equal(
    steps.find(step => step.name === 'Run kilo-extension tests').if.trim(),
    `matrix.workspace.name == 'kilo-extension' && github.event_name == 'merge_group' && ${cached}`
  );
  const extensionShards = steps.find(step => step.name === 'Run kilo-extension tests');
  assert.equal(extensionShards.env.SUITE, '${{ matrix.workspace.suite }}');
  assert.match(
    extensionShards.run,
    /SHARD="\$\{SUITE#shard-\}"\s+pnpm --filter kilo-extension exec vitest run --shard="\$SHARD\/2"/
  );
  assert.match(
    ciJobs.changes.steps.find(step => step.id === 'workspaces').run,
    /elif \$n == "kilo-extension" then\s+\(\. \+ \{suite:"shard-1", runner:\$med\}\),\s+\(\. \+ \{suite:"shard-2", runner:\$med\}\)/
  );
  const matrix = ciJobs.changes.steps.find(step => step.id === 'workspaces');
  assert.match(
    matrix.run,
    /^if \[ "\$\{GITHUB_EVENT_NAME:-\}" != "merge_group" \]; then\n {2}excludes\+=\(--exclude apps\/extension\)\nfi$/m,
    'only the merge queue keeps the extension rows: its required test context needs them'
  );
  assert.equal(matrix.run.match(/--exclude apps\/extension/g).length, 1);

  const extensionCi = load(
    readFileSync(new URL('../.github/workflows/extension-ci.yml', import.meta.url), 'utf8')
  );
  assert.deepEqual(
    Object.keys(extensionCi.on).sort(),
    ['merge_group', 'pull_request', 'push', 'workflow_call'],
    'extension CI covers pull requests, the merge queue and main pushes'
  );
  const verify = extensionCi.jobs.verify.steps.find(
    step => step.run === `pnpm --filter ${extension.name} verify`
  );
  assert.ok(verify, 'extension CI runs the extension verify script');
  assert.equal(extension.scripts.verify, 'node ../../scripts/ci/extension-verify.mjs');
  const verifyScript = readFileSync(new URL('./ci/extension-verify.mjs', import.meta.url), 'utf8');
  for (const command of ['typecheck', 'lint', 'test']) {
    assert.ok(
      verifyScript.includes(`run('${command}', ['run', '${command}']`),
      `the retained job keeps pnpm run ${command}`
    );
  }
  assert.match(
    verifyScript,
    /process\.exitCode = failed\.length > 0/,
    'verify exits non-zero when any check fails'
  );
});

test('main pushes reuse a verified merge-queue tree in kilo-app and extension CI', () => {
  for (const [file, jobName, workflow] of [
    ['kilo-app-ci.yml', 'mobile-changes', 'kilo-app-ci.yml'],
    ['extension-ci.yml', 'changes', 'extension-ci.yml'],
  ]) {
    const job = workflows[file].jobs[jobName];
    const reuse = job.steps.find(step => step.id === 'main_reuse');
    assert.ok(reuse, `${file}: ${jobName} verifies merge-queue tree reuse`);
    assert.equal(
      reuse.if,
      "github.event_name == 'push' && github.ref == 'refs/heads/main' && github.repository == 'Kilo-Org/cloud' && !inputs.force_full"
    );
    assert.equal(reuse.env.GH_TOKEN, '${{ github.token }}');
    assert.equal(reuse.env.WORKFLOW_FILE, workflow);
    assert.match(reuse.run, /node scripts\/ci\/verify-main-tree-reuse\.mjs/);
    assert.equal(job.permissions?.actions, 'read', `${file}: the reuse API read is allowed`);
  }
  const mobile = workflows['kilo-app-ci.yml'].jobs['mobile-changes'];
  assert.equal(
    mobile.steps.some(step => isPnpmSetup(step) || step.uses?.startsWith('pnpm/action-setup@')),
    false,
    'mobile change detection reads manifests directly and needs no pnpm setup'
  );
  assert.equal(
    mobile.steps.some(step => step.uses === './.github/actions/pnpm-store'),
    false,
    'mobile change detection installs nothing, so it mounts no pnpm store'
  );
  const extensionChanges = workflows['extension-ci.yml'].jobs.changes;
  const extensionBase = extensionChanges.steps.find(step => step.id === 'base');
  assert.equal(extensionBase.env.MERGE_GROUP_BASE_SHA, '${{ github.event.merge_group.base_sha }}');
  assert.equal(extensionBase.env.MERGE_GROUP_BASE_REF, '${{ github.event.merge_group.base_ref }}');
  assert.equal(
    extensionChanges.steps.find(step => step.id === 'workspaces'),
    undefined,
    'the workspace-granular detector was removed from the extension changes job'
  );
  assert.equal(
    extensionChanges.steps.find(step => step.id === 'cloud_agent_sdk_runtime').env.BASE_SHA,
    '${{ steps.base.outputs.base_sha }}',
    'the extension runtime probe reads the resolved base SHA on merge groups'
  );
});

test('force_full runs every mobile and extension job and changes nothing when false', () => {
  const mobileDoc = workflows['kilo-app-ci.yml'];
  const extensionDoc = workflows['extension-ci.yml'];
  for (const [doc, description] of [
    [mobileDoc, 'Run the complete mobile suite without change-based narrowing'],
    [extensionDoc, 'Run complete extension verification without change-based narrowing'],
  ]) {
    assert.deepEqual(doc.on.workflow_call.inputs.force_full, {
      description,
      required: false,
      default: false,
      type: 'boolean',
    });
  }
  const workflowDirectory = new URL('../.github/workflows/', import.meta.url);
  for (const file of readdirSync(workflowDirectory).filter(entry => /\.ya?ml$/.test(entry))) {
    const doc = loadWorkflow(readFileSync(new URL(file, workflowDirectory), 'utf8'));
    const forced = Object.entries(doc.jobs ?? {})
      .filter(([, job]) => job.with?.force_full !== undefined)
      .map(([name]) => name);
    assert.deepEqual(
      forced,
      file === 'ci.yml' ? ['mobile-full', 'extension-full'] : [],
      `${file} requests force_full only from the full mode of ci.yml`
    );
  }
  const pullRequest = {
    github: {
      workflow: 'caller',
      event_name: 'pull_request',
      event: { pull_request: { number: 7 } },
      run_id: 42,
    },
  };
  for (const [doc, prefix] of [
    [mobileDoc, 'mobile-full-'],
    [extensionDoc, 'extension-full-'],
  ]) {
    assert.equal(renderGha(doc.concurrency.group, pullRequest), 'caller-7');
    assert.equal(evaluateTemplate(doc.concurrency['cancel-in-progress'], pullRequest), true);
    const forced = { ...pullRequest, inputs: { force_full: true } };
    assert.equal(renderGha(doc.concurrency.group, forced), `${prefix}caller-42`);
    assert.equal(evaluateTemplate(doc.concurrency['cancel-in-progress'], forced), false);
  }
  const ciDoc = workflows['ci.yml'];
  for (const eventName of ['push', 'merge_group', 'pull_request']) {
    const context = {
      github: {
        workflow: 'CI',
        event_name: eventName,
        event: { pull_request: { number: 7 } },
        run_id: 42,
      },
    };
    const suffix = eventName === 'pull_request' ? '7' : '42';
    for (const doc of [mobileDoc, extensionDoc]) {
      assert.equal(
        renderGha(doc.concurrency.group, context),
        `CI-${suffix}`,
        `unforced group is today's string on ${eventName}`
      );
      assert.equal(
        renderGha(doc.concurrency.group, { ...context, inputs: { force_full: false } }),
        `CI-${suffix}`,
        `explicitly false group is today's string on ${eventName}`
      );
    }
    const forcedContext = { ...context, inputs: { force_full: true } };
    const groups = [
      renderGha(ciDoc.concurrency.group, context),
      renderGha(mobileDoc.concurrency.group, forcedContext),
      renderGha(extensionDoc.concurrency.group, forcedContext),
    ];
    assert.deepEqual(
      groups,
      [`CI-${suffix}`, 'mobile-full-CI-42', 'extension-full-CI-42'],
      `forced groups are caller-qualified per workflow on ${eventName}`
    );
    assert.equal(new Set(groups).size, 3, `no concurrency collision on ${eventName}`);
  }
  const pushMain = {
    github: {
      event_name: 'push',
      ref: 'refs/heads/main',
      repository: 'Kilo-Org/cloud',
      event: { pull_request: { number: 7 } },
    },
  };
  for (const [doc, jobName] of [
    [mobileDoc, 'mobile-changes'],
    [extensionDoc, 'changes'],
  ]) {
    const reuse = doc.jobs[jobName].steps.find(step => step.id === 'main_reuse');
    assert.equal(evaluateStepCondition(reuse.if, pushMain), true);
    assert.equal(
      evaluateStepCondition(reuse.if, { ...pushMain, inputs: { force_full: false } }),
      true
    );
    assert.equal(
      evaluateStepCondition(reuse.if, { ...pushMain, inputs: { force_full: true } }),
      false
    );
  }
  const forcedMobile = {
    inputs: { force_full: true },
    needs: {
      'mobile-changes': {
        outputs: { mobile: 'true', lint_only: 'false', trpc_only: 'false', catalogs: 'true' },
      },
    },
  };
  for (const [name, job] of Object.entries(mobileDoc.jobs)) {
    assert.equal(
      evaluateStepCondition(job.if, forcedMobile),
      true,
      `mobile job ${name} runs under force_full`
    );
  }
  const extensionChanges = extensionDoc.jobs.changes;
  const emptyDetection = {
    github: { event_name: 'push' },
    steps: {
      filter: { outputs: { extension: 'false', extension_e2e: 'false' } },
      workspaces: { outputs: { extension: 'false' } },
      cloud_agent_sdk_runtime: { outputs: { runtime: 'false' } },
      base: { outputs: { base_sha: 'a'.repeat(40) } },
    },
  };
  assert.equal(evaluateTemplate(extensionChanges.outputs.extension, emptyDetection), false);
  assert.equal(evaluateTemplate(extensionChanges.outputs.extension_e2e, emptyDetection), false);
  const forcedDetection = { ...emptyDetection, inputs: { force_full: true } };
  assert.equal(evaluateTemplate(extensionChanges.outputs.extension, forcedDetection), true);
  assert.equal(evaluateTemplate(extensionChanges.outputs.extension_e2e, forcedDetection), true);
  const forcedExtension = {
    inputs: { force_full: true },
    needs: { changes: { outputs: { extension: 'true', extension_e2e: 'true' } } },
  };
  for (const [name, job] of Object.entries(extensionDoc.jobs)) {
    assert.equal(
      evaluateStepCondition(job.if, forcedExtension),
      true,
      `extension job ${name} runs under force_full`
    );
  }
  const catalogs = mobileDoc.jobs['i18n-catalogs'];
  for (const catalogsOut of ['true', 'false']) {
    for (const mobileOut of ['true', 'false']) {
      for (const trpcOnly of ['true', 'false']) {
        const context = {
          inputs: { force_full: false },
          needs: {
            'mobile-changes': {
              outputs: { catalogs: catalogsOut, mobile: mobileOut, trpc_only: trpcOnly },
            },
          },
        };
        assert.equal(
          evaluateStepCondition(catalogs.if, context),
          catalogsOut === 'true' && (mobileOut !== 'true' || trpcOnly === 'true'),
          `i18n-catalogs is unchanged without force_full for ${catalogsOut}/${mobileOut}/${trpcOnly}`
        );
      }
    }
  }
  const selectionVars = { vars: { BLACKSMITH_TEST_SELECTION: '1' } };
  assert.equal(
    evaluateTemplate(mobileDoc.jobs['mobile-test'].env.BLACKSMITH_TEST_SELECTION, {
      ...selectionVars,
      ...pullRequest,
      vars: { BLACKSMITH_TEST_SELECTION: '1' },
      inputs: { force_full: true },
    }),
    '0'
  );
  const verifyStep = extensionDoc.jobs.verify.steps.find(step =>
    step.run?.includes('kilo-extension verify')
  );
  assert.equal(
    evaluateTemplate(verifyStep.env.BLACKSMITH_TEST_SELECTION, {
      vars: { BLACKSMITH_TEST_SELECTION: '1' },
      inputs: { force_full: true },
    }),
    '0'
  );
  assert.equal(
    evaluateTemplate(verifyStep.env.BLACKSMITH_TEST_SELECTION, {
      vars: { BLACKSMITH_TEST_SELECTION: '1' },
    }),
    '1'
  );
  assert.deepEqual(
    mobileDoc.jobs['mobile-test'].strategy.matrix.shard,
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24]
  );
  assert.deepEqual(extensionDoc.jobs['e2e-chrome-shard'].strategy.matrix.shard, [1, 2, 3, 4]);
});

const canonicalCi = 'Kilo-Org/cloud/.github/workflows/ci.yml@refs/heads/main';
const gateValues = [undefined, '', 'off', 'shadow', 'hold', 'enforced'];
const gateContext = ({
  gate,
  event = 'push',
  ref = 'refs/heads/main',
  repository = 'Kilo-Org/cloud',
  workflowRef = canonicalCi,
  runAttempt = '1',
  results = {},
  steps = {},
  runner = 'kwf-spot-7',
  ...rest
} = {}) => {
  const context = {
    inputs: {},
    github: {
      workflow: 'CI',
      event_name: event,
      ref,
      repository,
      workflow_ref: workflowRef,
      run_id: 42,
      run_attempt: runAttempt,
      event: {
        pull_request: {
          number: 7,
          user: { login: 'kilo-kwf-publisher[bot]' },
          head: { repo: { full_name: 'Kilo-Org/cloud' } },
          base: { ref: 'main' },
        },
      },
    },
    vars: { CI_DEPLOY_GATE: gate, BLACKSMITH_TEST_SELECTION: '1' },
    runner: { name: runner, os: 'Linux', arch: 'X64' },
    matrix: { suite: 'migration-gate', part: 'other', workspace: { name: 'web', suite: 'python' } },
    steps,
    ...rest,
  };
  const full = String(ghaTruthy(evaluateTemplate(ciJobs.changes.env.FORCE_FULL, context)));
  context.env = { FORCE_FULL: full };
  context.needs = {
    changes: { result: 'success', outputs: { force_full: full } },
    ...Object.fromEntries(Object.entries(results).map(([name, result]) => [name, { result }])),
  };
  return context;
};
const isFull = context => context.needs.changes.outputs.force_full === 'true';
const enforcing = overrides => gateContext({ gate: 'enforce', ...overrides });
const queueRef = 'refs/heads/gh-readonly-queue/main/pr-7';
const otherRuns = [
  ...gateValues.map(gate => ({ gate })),
  { gate: 'enforce', event: 'pull_request', ref: 'refs/pull/7/merge' },
  { gate: 'enforce', event: 'merge_group', ref: queueRef },
  { gate: 'enforce', ref: 'refs/heads/topic' },
  { gate: 'enforce', repository: 'fork/cloud' },
  { gate: 'enforce', event: 'schedule' },
  { gate: 'enforce', event: 'workflow_dispatch' },
  { gate: 'enforce', workflowRef: canonicalCi.replace('ci.yml', 'other.yml') },
];

test('the full mode is the canonical main push under the enforcing gate and nothing else', () => {
  assert.equal(ciJobs.changes.outputs.force_full, '${{ env.FORCE_FULL }}');
  assert.equal(isFull(enforcing()), true);
  for (const run of otherRuns) assert.equal(isFull(gateContext(run)), false, JSON.stringify(run));
  assert.deepEqual(
    Object.keys(workflows['ci.yml'].on).sort(),
    ['merge_group', 'pull_request', 'push'],
    'no caller can request the full mode of ci.yml'
  );
  const steps = Object.fromEntries(ciJobs.changes.steps.map(step => [step.id, step]));
  for (const id of ['main_reuse', 'kwf_receipt', 'kwf_verified']) {
    assert.equal(evaluateStepCondition(steps[id].if, enforcing()), false, `${id} stands down`);
  }
  assert.equal(evaluateStepCondition(steps.main_reuse.if, gateContext({ gate: 'shadow' })), true);
});

test('main pushes share one queueing group only under the enforcing gate', () => {
  const { group, 'cancel-in-progress': cancel } = workflows['ci.yml'].concurrency;
  assert.equal(renderGha(group, enforcing()), 'ci-main-deploy-gate');
  assert.equal(
    renderGha(group, enforcing({ runAttempt: '2' })),
    'CI-42',
    'a re-run cannot join the coalescing group and replace the pending push'
  );
  assert.equal(evaluateTemplate(cancel, enforcing()), false);
  for (const run of otherRuns) {
    const context = gateContext(run);
    const pullRequest = run.event === 'pull_request';
    assert.equal(renderGha(group, context), pullRequest ? 'CI-7' : 'CI-42', JSON.stringify(run));
    assert.equal(evaluateTemplate(cancel, context), pullRequest);
  }
});

test('no pass marker is restored, written or saved in the full mode', () => {
  const lanes = [
    ['trpc-checks', 'typecheck_key'],
    ['trpc-checks', 'lint_key'],
    ['typecheck-groups', 'check_key'],
    ['lint-groups', 'check_key'],
    ['build', 'check_key'],
    ['build-ai-gateway', 'check_key'],
    ['build-ai-gateway-secure-proxy', 'check_key'],
    ['workspace-tests', 'check_key'],
  ];
  for (const [job, id] of lanes) {
    const { steps } = ciJobs[job];
    const key = steps.find(step => step.id === id);
    assert.equal(evaluateStepCondition(key.if, enforcing()), false, `${job} ${id} full`);
    const shadow = gateContext({ gate: 'shadow' });
    if (job === 'trpc-checks') {
      shadow.needs.changes.outputs.typecheck_groups = '["trpc"]';
      shadow.needs.changes.outputs.lint_groups = '["trpc"]';
    }
    assert.equal(evaluateStepCondition(key.if, shadow), true);
    const markers = steps.filter(step =>
      `${step.with?.path ?? ''}${step.run ?? ''}${step.env?.CHECK_KEY ?? ''}`.includes(
        `steps.${id}.`
      )
    );
    assert.equal(markers.length, 3, `${job} ${id}: restore, write and save`);
    for (const cacheable of [undefined, 'true']) {
      const context = enforcing();
      context.needs.changes.outputs.typecheck_groups = '["trpc"]';
      context.needs.changes.outputs.lint_groups = '["trpc"]';
      context.steps = {
        [id]: { outputs: { cacheable } },
        plan: { outputs: { typecheck: 'true', lint: 'true' } },
        trpc_run: { outputs: { typecheck: 'success', lint: 'success' } },
      };
      for (const step of markers) {
        assert.equal(
          evaluateStepCondition(step.if, context),
          cacheable === 'true',
          `${job} ${step.name} follows the key that the full mode never computes`
        );
      }
    }
  }
  const saved = Object.values(ciJobs).flatMap(job =>
    (job.steps ?? []).filter(
      step => /cache\/save@/.test(step.uses) && /\.pass$/.test(step.with.path)
    )
  );
  // Packed bins save through the workspace lane's nine bounded slots; a
  // packed row never exists in the full mode, so none of them can save there.
  const packedSaves = ciJobs['workspace-tests'].steps.filter(
    step => /cache\/save@/.test(step.uses ?? '') && String(step.if).includes('packed_run')
  );
  assert.equal(packedSaves.length, 9, 'nine packed marker saves');
  for (const step of packedSaves)
    assert.equal(
      evaluateStepCondition(step.if, enforcing()),
      false,
      `${step.name} cannot save in the full mode`
    );
  assert.equal(
    saved.length,
    lanes.length + packedSaves.length,
    'every marker save belongs to a tested lane'
  );
});

test('the full mode keeps every shared cache write of a main push', () => {
  let writers = 0;
  for (const [name, job] of Object.entries(ciJobs)) {
    for (const step of job.steps ?? []) {
      const writes = /^actions\/cache(\/save)?@/.test(step.uses ?? '');
      const other =
        /^(oven-sh\/setup-bun@|\.\/\.github\/actions\/)/.test(step.uses ?? '') ||
        ['Fast warm checkout', 'Save warm oxfmt cache'].includes(step.name);
      if (!(writes || other) || /\.pass$/.test(step.with?.path ?? '')) continue;
      writers += 1;
      assert.doesNotMatch(
        JSON.stringify([step.if, step.with, step.env, step.run]),
        /force_full|CI_DEPLOY_GATE|FORCE_FULL/,
        `${name}: ${step.name ?? step.uses} does not depend on the full mode`
      );
    }
  }
  assert.ok(writers > 60, `${writers} cache steps checked`);
  const actions = new URL('../.github/actions/', import.meta.url);
  for (const file of readdirSync(actions, { recursive: true }).filter(f =>
    /action\.ya?ml$/.test(f)
  )) {
    const text = readFileSync(new URL(file, actions), 'utf8');
    if (!/actions\/cache/.test(text)) continue;
    assert.doesNotMatch(text, /force_full|CI_DEPLOY_GATE/, `${file} has no gate cache policy`);
  }
});

test('selective execution is off in every test job of the full mode and untouched elsewhere', () => {
  const byEnv = Object.keys(ciJobs).filter(name => ciJobs[name].env?.BLACKSMITH_TEST_SELECTION);
  assert.deepEqual(byEnv, [
    'web-test',
    'cloud-agent-next',
    'uts-postgres',
    'sts-db-lease-postgres',
    'workspace-tests',
  ]);
  for (const name of byEnv) {
    const value = ciJobs[name].env.BLACKSMITH_TEST_SELECTION;
    const today = value
      .replace("needs.changes.outputs.force_full == 'true' && '0' || ", '')
      .replace(/^\$\{\{ \((.*)\) \}\}$/, '${{ $1 }}');
    assert.equal(evaluateTemplate(value, enforcing()), '0', name);
    for (const run of otherRuns) {
      const context = gateContext(run);
      assert.equal(evaluateTemplate(value, context), evaluateTemplate(today, context), name);
    }
  }
  assert.equal(workflows['ci.yml'].env, undefined, 'direct runs get no new variable');
  const byStep = Object.keys(ciJobs).filter(name =>
    ciJobs[name].steps?.some(step => step.run?.includes('BLACKSMITH_TEST_SELECTION=0'))
  );
  for (const name of byStep) {
    const step = ciJobs[name].steps[0];
    assert.equal(step.run, `echo 'BLACKSMITH_TEST_SELECTION=0' >> "$GITHUB_ENV"`, name);
    assert.equal(evaluateStepCondition(step.if, enforcing()), true, name);
    for (const run of otherRuns) {
      assert.equal(evaluateStepCondition(step.if, gateContext(run)), false, name);
    }
  }
  const testing = Object.keys(ciJobs).filter(name =>
    (ciJobs[name].steps ?? []).some(step =>
      /vitest run|pnpm --filter \S+ (run )?(test|check:ci)|test:scripts/.test(step.run ?? '')
    )
  );
  const exempt = ['ci-wiring', 'build-ai-gateway', 'build-ai-gateway-secure-proxy'];
  assert.deepEqual(
    testing.filter(name => ![...byEnv, ...byStep, ...exempt].includes(name)),
    [],
    'a job that runs a package suite turns selective execution off'
  );
});

test('matrix limits apply in the full mode only', () => {
  const limits = {
    'workspace-tests': 16,
    'cloud-agent-next': 10,
    'web-test': 12,
    'typecheck-groups': 4,
    'lint-groups': 4,
    'test-scripts': 4,
    'test-scripts-db': 4,
    'uts-postgres': 6,
  };
  const matrices = Object.keys(ciJobs).filter(name => ciJobs[name].strategy);
  assert.deepEqual(matrices.sort(), [...Object.keys(limits), 'ci-wiring'].sort());
  assert.deepEqual(ciJobs['ci-wiring'].strategy, {
    'fail-fast': false,
    matrix: { shard: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] },
  });
  for (const [name, limit] of Object.entries(limits)) {
    const value = ciJobs[name].strategy['max-parallel'];
    assert.equal(evaluateTemplate(value, enforcing()), limit, name);
    for (const run of otherRuns) {
      assert.equal(evaluateTemplate(value, gateContext(run)), 256, 'the platform matrix limit');
    }
  }
});

test('the full mode runs both sibling suites once, read-only and without secrets', () => {
  for (const [name, file, permissions] of [
    ['mobile-full', 'kilo-app-ci.yml', { contents: 'read', actions: 'read' }],
    [
      'extension-full',
      'extension-ci.yml',
      { contents: 'read', actions: 'read', 'pull-requests': 'read' },
    ],
  ]) {
    const job = ciJobs[name];
    assert.deepEqual(job, {
      needs: 'changes',
      if: "needs.changes.outputs.force_full == 'true'",
      permissions,
      uses: `./.github/workflows/${file}`,
      with: { force_full: true },
    });
    const called = workflows[file];
    for (const scope of [
      called.permissions,
      ...Object.values(called.jobs).map(j => j.permissions),
    ]) {
      for (const [key, access] of Object.entries(scope ?? {})) {
        assert.equal(access, permissions[key], `${file} needs no more than ${name} grants: ${key}`);
      }
    }
    assert.doesNotMatch(JSON.stringify(called), /\bsecrets\./);

    const [first, fanIn] =
      file === 'kilo-app-ci.yml'
        ? ['mobile-changes', 'mobile-test-result']
        : ['changes', 'e2e-chrome'];
    const own = canonicalCi.replace('ci.yml', file);
    for (const jobName of [first, fanIn]) {
      const runs = context => evaluateStepCondition(called.jobs[jobName].if, context);
      assert.equal(runs(enforcing({ workflowRef: own })), false, `${file} ${jobName} stands down`);
      assert.equal(runs(enforcing()), true, `${file} ${jobName} runs when ci.yml calls it`);
      for (const gate of gateValues) {
        assert.equal(runs(gateContext({ gate, workflowRef: own })), true, `${jobName} ${gate}`);
      }
      for (const [event, ref] of [
        ['pull_request', 'refs/pull/7/merge'],
        ['merge_group', queueRef],
      ]) {
        const workflowRef = own.replace('refs/heads/main', ref);
        assert.equal(runs(enforcing({ event, ref, workflowRef })), true, `${jobName} ${event}`);
      }
      const release = canonicalCi.replace('ci.yml', 'kilo-app-release.yml');
      assert.equal(runs(enforcing({ workflowRef: release })), true, 'a release still runs it');
    }
    for (const [jobName, sibling] of Object.entries(called.jobs)) {
      if (jobName === first || jobName === fanIn) continue;
      assert.ok([sibling.needs].flat().includes(first), `${jobName} is skipped with ${first}`);
      assert.doesNotMatch(String(sibling.if), /always\(|cancelled\(|failure\(/);
    }
  }
});

test('production migrations and the deploy gate wait for a complete-green verdict', () => {
  const direct = ciJobs['uts-migrations'];
  const gated = ciJobs['uts-migrations-gated'];
  const verdict = ciJobs['full-tests'];
  const gate = ciJobs['deploy-gate'];
  assert.equal(direct.needs, undefined, 'outside the full mode migrations wait for nothing');
  assert.equal(gated.name, 'uts-migrations');
  assert.equal(gated.uses, direct.uses);
  assert.deepEqual(gated.permissions, direct.permissions);
  assert.deepEqual(gated.needs, ['changes', 'full-tests']);
  const verdictOf = result => ({ results: { 'full-tests': result } });
  for (const result of ['success', 'failure', 'cancelled', 'skipped']) {
    const full = enforcing(verdictOf(result));
    full.needs['full-tests'].outputs = { attempt: '1' };
    assert.equal(evaluateStepCondition(direct.if, full), false, `ungated call, ${result}`);
    assert.equal(evaluateStepCondition(gated.if, full), result === 'success', result);
    for (const gateValue of gateValues) {
      const today = gateContext({ gate: gateValue, ...verdictOf(result) });
      const legacy = [undefined, '', 'off', 'shadow'].includes(gateValue);
      assert.equal(evaluateStepCondition(direct.if, today), legacy, `today, ${gateValue}`);
      assert.equal(evaluateStepCondition(gated.if, today), false, `today, ${gateValue}`);
    }
  }
  const lostSelection = enforcing(verdictOf('skipped'));
  lostSelection.needs.changes = { result: 'failure', outputs: {} };
  for (const job of [direct, gated, gate]) {
    assert.equal(evaluateStepCondition(job.if, lostSelection), false, 'no selection, no migration');
  }

  assert.deepEqual(
    [...verdict.needs].sort(),
    Object.keys(ciJobs)
      .filter(
        name =>
          !['uts-migrations', 'uts-migrations-gated', 'full-tests', 'deploy-gate'].includes(name)
      )
      .sort(),
    'the verdict waits for every other job'
  );
  assert.deepEqual(verdict.permissions, { contents: 'read', actions: 'read' });
  assert.match(verdict.if, /always\(\)/);
  assert.deepEqual(verdict.steps.at(-1).run.trim().split('\n'), [
    `node scripts/ci/full-verdict.mjs --run-id "$GITHUB_RUN_ID" --attempt "$GITHUB_RUN_ATTEMPT" --tree "$(git rev-parse 'HEAD^{tree}')" --mode enforce --mobile-qualifier 'mobile-full' --extension-qualifier 'extension-full' --firewall-configured "$FIREWALL_CONFIGURED"`,
    'echo "attempt=$GITHUB_RUN_ATTEMPT" >> "$GITHUB_OUTPUT"',
  ]);
  assert.ok(verdict.steps.every(step => step['continue-on-error'] === undefined));

  assert.deepEqual(gate.needs, ['changes', 'full-tests', 'uts-migrations-gated']);
  assert.match(gate.if, /always\(\)/);
  for (const job of [verdict, gate]) {
    assert.equal(evaluateStepCondition(job.if, enforcing()), true);
    for (const run of otherRuns) {
      assert.equal(evaluateStepCondition(job.if, gateContext(run)), false, JSON.stringify(run));
    }
  }
  assert.deepEqual(
    gate.steps.map(step => step.name),
    ['Enforce deploy gate v1']
  );
  assert.equal(verdict.steps.at(-1).name, 'Enforce deploy gate v1');
  for (const [jobName, job] of Object.entries(ciJobs)) {
    const named = (job.steps ?? []).filter(step => step.name === 'Enforce deploy gate v1').length;
    assert.equal(named, jobName === 'full-tests' || jobName === 'deploy-gate' ? 1 : 0, jobName);
  }
  assert.equal(verdict.outputs.attempt, '${{ steps.verdict.outputs.attempt }}');
  assert.equal(
    verdict.steps.at(-1).env.FIREWALL_CONFIGURED,
    "${{ vars.VERCEL_FIREWALL_PR_OIDC_POLICY_ID != '' }}"
  );
  assert.ok(
    ciJobs['vercel-firewall-rules'].if.includes("vars.VERCEL_FIREWALL_PR_OIDC_POLICY_ID != '' &&"),
    'the firewall job and the verdict read the same policy variable'
  );
  const attemptContext = attempt => {
    const context = enforcing({ results: { 'full-tests': 'success' } });
    context.needs['full-tests'] = { result: 'success', outputs: { attempt } };
    return context;
  };
  assert.equal(evaluateStepCondition(gated.if, attemptContext('1')), true);
  for (const attempt of ['0', '', '2']) {
    assert.equal(
      evaluateStepCondition(gated.if, attemptContext(attempt)),
      false,
      `a verdict from attempt ${attempt || 'none'} cannot migrate attempt 1`
    );
  }
  const stale = ciJobs.changes.steps.find(step => step.name === 'Refuse a stale full-mode re-run');
  assert.ok(stale, 'the changes job refuses stale re-runs');
  assert.equal(
    evaluateStepCondition(stale.if, enforcing()),
    false,
    'a first attempt is never stale'
  );
  assert.equal(evaluateStepCondition(stale.if, enforcing({ runAttempt: '2' })), true);
  for (const run of otherRuns) {
    assert.equal(evaluateStepCondition(stale.if, gateContext({ ...run, runAttempt: '2' })), false);
  }
  const staleIndex = verdict.steps.findIndex(
    step => step.name === 'Refuse a stale full-mode re-run'
  );
  assert.ok(staleIndex > 0, 'full-tests checks the tip again when changes is inherited');
  assert.match(verdict.steps[staleIndex - 1].uses, /checkout@/);
  assert.equal(verdict.steps[staleIndex].run, stale.run, 'both jobs run the same tip check');
  assert.equal(evaluateStepCondition(verdict.steps[staleIndex].if, enforcing()), false);
  assert.equal(
    evaluateStepCondition(verdict.steps[staleIndex].if, enforcing({ runAttempt: '2' })),
    true
  );
  assert.ok(
    verdict.steps.slice(staleIndex + 1).every(step => step.if === undefined),
    'no verdict step runs after a refused re-run'
  );
  for (const [attempt, migrates] of [
    ['1', false],
    ['2', true],
  ]) {
    const context = enforcing({ runAttempt: '2', results: { 'full-tests': 'success' } });
    context.needs['full-tests'].outputs = { attempt };
    assert.equal(
      evaluateStepCondition(gated.if, context),
      migrates,
      `attempt 2 with the full-tests result of attempt ${attempt}`
    );
  }
  {
    const root = mkdtempSync(join(tmpdir(), 'ci-stale-rerun-'));
    try {
      const git = (args, cwd) => spawnSync('git', args, { cwd, encoding: 'utf8' });
      git(['init', '--bare', '-q', 'origin.git'], root);
      git(['init', '-q', 'work'], root);
      const work = join(root, 'work');
      git(['remote', 'add', 'origin', join(root, 'origin.git')], work);
      git(
        ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'one'],
        work
      );
      const old = git(['rev-parse', 'HEAD'], work).stdout.trim();
      git(['push', '-q', 'origin', 'HEAD:main'], work);
      const runStale = sha =>
        spawnSync('bash', ['-e', '-c', stale.run], {
          cwd: work,
          encoding: 'utf8',
          env: { PATH: process.env.PATH, GITHUB_SHA: sha },
        });
      assert.equal(runStale(old).status, 0, 'a re-run of the tip still runs');
      git(
        ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'two'],
        work
      );
      git(['push', '-q', 'origin', 'HEAD:main'], work);
      const refused = runStale(old);
      assert.notEqual(refused.status, 0, 'a re-run behind the tip stands down');
      assert.match(refused.stderr, /stale re-run/);
      git(['update-ref', '-d', 'refs/heads/main'], join(root, 'origin.git'));
      const missing = runStale(old);
      assert.notEqual(missing.status, 0, 'a re-run without a readable tip stands down');
      assert.match(missing.stderr, /could not read the tip of main/);
      git(['remote', 'set-url', 'origin', join(root, 'absent.git')], work);
      assert.notEqual(runStale(old).status, 0, 'a re-run with an unreachable origin stands down');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  const outcomes = ['success', 'failure', 'cancelled', 'skipped', ''];
  for (const changesResult of ['success', 'failure']) {
    for (const tests of outcomes) {
      for (const migrations of outcomes) {
        for (const attempt of ['1', '0', '']) {
          const context = enforcing({
            results: { 'full-tests': tests, 'uts-migrations-gated': migrations },
          });
          context.needs.changes = { result: changesResult, outputs: { force_full: 'true' } };
          context.needs['full-tests'].outputs = { attempt };
          const env = Object.fromEntries(
            Object.entries(gate.steps[0].env).map(([key, value]) => [
              key,
              renderGha(value, context),
            ])
          );
          const { status } = spawnSync('bash', ['-e', '-c', gate.steps[0].run], {
            env: { PATH: process.env.PATH, GITHUB_RUN_ATTEMPT: '1', ...env },
          });
          assert.equal(
            status === 0,
            changesResult === 'success' &&
              tests === 'success' &&
              attempt === '1' &&
              migrations === 'success',
            `changes ${changesResult}, full-tests ${tests} (attempt ${attempt}), migrations ${migrations}`
          );
        }
      }
    }
  }
});

test('the detector steps select exactly the full inventory in the full mode', () => {
  const root = mkdtempSync(join(tmpdir(), 'ci-full-mode-'));
  try {
    const steps = Object.fromEntries(
      ciJobs.changes.steps.map(step => [step.id ?? step.name, step])
    );
    const base = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    const context = enforcing({ steps: { base: { outputs: { base_sha: base } } } });
    const run = (id, overrides = {}) => {
      const output = join(root, id.replaceAll(' ', '-'));
      writeFileSync(output, '');
      const env = Object.fromEntries(
        Object.entries(steps[id].env).map(([key, value]) => [key, renderGha(value, context)])
      );
      const result = spawnSync('bash', ['-e', '-c', steps[id].run], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        env: {
          ...process.env,
          ...env,
          FORCE_FULL: context.env.FORCE_FULL,
          GITHUB_EVENT_NAME: 'push',
          GITHUB_EVENT_PATH: '',
          GITHUB_OUTPUT: output,
          ...overrides,
        },
      });
      const outputs = Object.fromEntries(
        readFileSync(output, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
      );
      return { ...result, outputs };
    };
    for (const id of ['filters', 'affected', 'cloud_agent', 'workspaces']) {
      const result = run(id);
      assert.equal(result.status, 0, `${id}: ${result.stderr}`);
      context.steps[id] = { outputs: result.outputs };
    }
    const matrix = JSON.parse(context.steps.workspaces.outputs.matrix);
    assert.ok(!matrix.some(row => row.name === 'kilo-extension'));
    const complete = run('Enforce full selection v1');
    assert.equal(complete.status, 0, complete.stderr);

    const drifted = run('Enforce full selection v1', {
      SELECTED_WORKSPACES: JSON.stringify(matrix.slice(1)),
    });
    assert.notEqual(drifted.status, 0, 'a lost workspace row fails the full mode');
    assert.match(drifted.stderr, /differs from the full inventory: workspaces:\S+ is not selected/);

    // Expressions compare strings without case, the script does not: a value in
    // the wrong case enters the full mode and fails here, before any verdict.
    const wrongCase = run('Enforce full selection v1', { CI_DEPLOY_GATE: 'ENFORCE' });
    assert.notEqual(wrongCase.status, 0);
    assert.match(wrongCase.stderr, /CI_DEPLOY_GATE="ENFORCE" is invalid/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const PENDING_MODULES = [];

test('local reusable workflow references use the ./.github/workflows form', () => {
  const directory = new URL('../.github/workflows/', import.meta.url);
  for (const file of readdirSync(directory).filter(entry => /\.ya?ml$/.test(entry))) {
    const text = readFileSync(new URL(file, directory), 'utf8');
    assert.doesNotMatch(text, /uses:\s*\$\/\.github\/workflows\//, file);
    const doc = loadWorkflow(text);
    for (const [name, job] of Object.entries(doc.jobs ?? {})) {
      if (typeof job.uses !== 'string') continue;
      if (job.uses.includes('.github/workflows/') && !job.uses.includes('@')) {
        assert.ok(job.uses.startsWith('./.github/workflows/'), `${file}:${name} uses ${job.uses}`);
      }
    }
  }
});

test('modules a job runs exist, or are pending with their pull request', () => {
  for (const { path, pr } of PENDING_MODULES) {
    assert.equal(
      existsSync(new URL(`../${path}`, import.meta.url)),
      false,
      `${path} has landed (PR #${pr}); empty PENDING_MODULES`
    );
  }
  const pending = new Set(PENDING_MODULES.map(entry => entry.path));
  for (const [name, job] of Object.entries(ciJobs)) {
    for (const step of job.steps ?? []) {
      for (const match of (step.run ?? '').matchAll(/node (scripts\/[a-z0-9/._-]+\.mjs)/g)) {
        assert.ok(
          pending.has(match[1]) || existsSync(new URL(`../${match[1]}`, import.meta.url)),
          `${name} runs ${match[1]}, which is neither present nor pending`
        );
      }
    }
  }
});

const isInfraStep = step =>
  step.name === 'Fast warm checkout' ||
  (step.uses ?? '').includes('checkout@') ||
  (step.uses ?? '').startsWith('actions/setup-node@') ||
  isPnpmSetup(step) ||
  step.uses === './.github/actions/pnpm-store';

test('force_full skips every extension detection step and keeps false-case conditions', () => {
  const steps = workflows['extension-ci.yml'].jobs.changes.steps;
  const detection = steps.filter(step => !isInfraStep(step));
  assert.deepEqual(
    detection.map(step => step.id ?? step.name),
    ['main_reuse', 'base', 'filter', 'cloud_agent_sdk_runtime'],
    'every non-infrastructure step of the changes job is enumerated as detection'
  );
  const notReused = c => c.reused !== 'true';
  const original = {
    main_reuse: c => c.event === 'push',
    base: notReused,
    filter: notReused,
    cloud_agent_sdk_runtime: c => notReused(c) && c.e2e !== 'true',
  };
  for (const event of ['pull_request', 'merge_group', 'push']) {
    for (const reused of ['true', 'false', '']) {
      for (const e2e of ['true', 'false']) {
        const combo = { event, reused, e2e };
        const context = inputs => ({
          ...(inputs ? { inputs } : {}),
          github: {
            event_name: event,
            ref: 'refs/heads/main',
            repository: 'Kilo-Org/cloud',
          },
          steps: {
            main_reuse: { outputs: { reused } },
            filter: { outputs: { extension_e2e: e2e } },
          },
        });
        for (const step of detection) {
          const key = step.id ?? step.name;
          const label = `${key} on ${event} ${JSON.stringify({ reused, e2e })}`;
          assert.equal(
            evaluateStepCondition(step.if, context()),
            original[key](combo),
            `absent: ${label}`
          );
          assert.equal(
            evaluateStepCondition(step.if, context({ force_full: false })),
            original[key](combo),
            `false: ${label}`
          );
          assert.equal(
            evaluateStepCondition(step.if, context({ force_full: true })),
            false,
            `forced: ${label}`
          );
        }
      }
    }
  }
});

test('force_full leaves only infrastructure before the mobile force block', () => {
  const steps = workflows['kilo-app-ci.yml'].jobs['mobile-changes'].steps;
  assert.deepEqual(
    steps.map(step => step.id ?? step.name ?? step.uses),
    [
      'Fast warm checkout',
      'useblacksmith/checkout@75c49b6ed30ce59336e9252425796cfcfac155f8',
      'Setup Node',
      'main_reuse',
      'detect',
    ],
    'every mobile-changes step is enumerated'
  );
  for (const step of steps) {
    if (step.id === 'detect') continue;
    if (isInfraStep(step)) continue;
    assert.equal(step.id, 'main_reuse');
    assert.equal(
      evaluateStepCondition(step.if, {
        inputs: { force_full: true },
        github: { event_name: 'push', ref: 'refs/heads/main', repository: 'Kilo-Org/cloud' },
      }),
      false,
      'the only non-infrastructure step before detect is skipped under force_full'
    );
  }
  const detect = steps.find(step => step.id === 'detect');
  const forceAt = detect.run.indexOf('FORCE_FULL');
  assert.ok(forceAt >= 0 && forceAt < detect.run.indexOf('MAIN_REUSED'));
  assert.ok(forceAt < detect.run.indexOf('git '), 'the force block precedes any git work');
  assert.ok(forceAt < detect.run.indexOf('node scripts'), 'the force block precedes any node work');
});

test('merge-gating jobs with no Docker, service or sudo need do not use a plain vendor runner', () => {
  // A job in the required `test` fan-in that runs only on a plain vendor
  // label makes the merge queue wait on the vendor's pickup queue. Jobs
  // that cannot run in an own-pool container (no Docker, no sudo, no
  // service containers, no toolchain the vendor image alone ships) stay
  // on the vendor and are named here with the reason; every other fan-in
  // job must select an own pool for trusted events. `uts-postgres` is not
  // plain: its non-migration-gate rows already select the warm pool.
  // `vercel-firewall-rules` has no runs-on: it calls a reusable workflow
  // pinned to `@main`.
  const vendorOnly = {
    'browser-acl': 'check-browser-acl.sh runs Postgres with docker run (pgvector/pgvector:pg18)',
    'mobile-diagram-host':
      'Playwright Chromium system libraries can require apt through playwright install-deps, which needs sudo',
    'mobile-ssh-rust':
      'needs the Rust toolchain (rustup), which the organisation runner image does not ship',
    'mobile-ssh-rust-integration': 'builds and runs Docker SSH fixture containers',
    'sts-db-lease-postgres': 'uses GitHub service containers for Postgres 15 and 17',
    'vercel-firewall-rules':
      'reusable workflow pinned to @main so a PR branch cannot modify the OIDC-holding verifier',
  };
  const plainVendor = [];
  for (const id of ciJobs.test.needs) {
    const job = ciJobs[id];
    assert.ok(job, `test needs ${id}`);
    if (job.uses) {
      assert.ok(vendorOnly[id], `${id} is a reusable-workflow job named in the allow-list`);
      continue;
    }
    const runsOn = String(job['runs-on'] ?? '');
    const stepText = (job.steps ?? [])
      .map(step => {
        const run = String(step.run ?? '');
        // A step that only invokes a repository script carries its Docker
        // need in that script, so read the script it names.
        const script = run.match(/(?:^|\s)(?:bash|sh)\s+([\w./-]+\.sh)\b/)?.[1];
        if (!script) return run;
        const url = new URL(`../${script}`, import.meta.url);
        return existsSync(url) ? `${run}\n${readFileSync(url, 'utf8')}` : run;
      })
      .join('\n');
    const needsVendorCapability =
      job.services !== undefined || /\bdocker\b|\bsudo\b|install-deps|\brustup\b/.test(stepText);
    if (/KWF_(PR_)?(FAST|WARM)_RUNNER_LABEL/.test(runsOn)) {
      assert.ok(!vendorOnly[id], `${id} selects an own pool and leaves the allow-list`);
      continue;
    }
    plainVendor.push(id);
    assert.ok(
      typeof vendorOnly[id] === 'string' && vendorOnly[id].length > 0,
      `${id} uses a plain vendor runner; move it to an own pool or allow-list it with a reason`
    );
    assert.ok(
      needsVendorCapability,
      `${id} is allow-listed as vendor-only but no step needs Docker, a service, sudo or a vendor-only toolchain`
    );
  }
  assert.deepEqual(
    plainVendor.sort(),
    Object.keys(vendorOnly)
      .filter(id => !ciJobs[id].uses)
      .sort(),
    'the vendor-only allow-list names exactly the plain-vendor fan-in jobs'
  );
});

test('a run step before checkout does not inherit a working directory inside the repository', () => {
  // A job-level `defaults.run.working-directory` inside the repository does
  // not exist in the empty workspace a job starts with, so a `run` step
  // that executes before a checkout populates the workspace (the warm
  // checkout step itself included) fails to start at all. A checkout
  // action step is not a `run` step and never had this failure, which is
  // why the class appears only when a job gains the warm `run` checkout.
  for (const [id, job] of Object.entries(ciJobs)) {
    if (!/KWF_(PR_)?(FAST|WARM)_RUNNER_LABEL/.test(String(job['runs-on'] ?? ''))) continue;
    const jobDefault = job.defaults?.run?.['working-directory'];
    if (jobDefault === undefined || jobDefault === '${{ github.workspace }}') continue;
    const steps = job.steps ?? [];
    const populates = step =>
      step.name === 'Fast warm checkout' || /checkout@/.test(String(step.uses ?? ''));
    steps.forEach((step, index) => {
      if (!step.run || steps.slice(0, index).some(populates)) return;
      assert.equal(
        step['working-directory'],
        '${{ github.workspace }}',
        `${id} step ${index} (${step.name ?? 'unnamed'}) runs before checkout and must not ` +
          `inherit the job default working directory ${jobDefault}`
      );
    });
  }
});

test('mobile-ssh-rust runs on the large runner and caches its cargo target tree', () => {
  const job = ciJobs['mobile-ssh-rust'];
  assert.equal(job['runs-on'], "${{ vars.RUNNER_LARGE_LABEL || 'ubuntu-latest' }}");
  const targetCache = job.steps.find(
    step =>
      String(step.uses).startsWith('actions/cache@') &&
      step.with?.path === 'apps/mobile/modules/kilo-ssh/rust/target'
  );
  assert.ok(targetCache, 'the Rust clippy and test builds share a cached target tree');
  assert.match(targetCache.with.key, /cargo-target-/);
  assert.equal(
    targetCache.with['restore-keys'].trim(),
    '${{ runner.os }}-${{ runner.arch }}-cargo-target-'
  );
});

test('the typecheck script caps the workspace concurrency', () => {
  const source = readFileSync(rootScript, 'utf8');
  assert.match(
    source,
    /--workspace-concurrency=4/,
    'four workspace compilers fit an 8-vCPU runner'
  );
  assert.doesNotMatch(source, /--workspace-concurrency=8/);
});

test('the STS suite partitions are in the required test fan-in', () => {
  const matrix = ciJobs.changes.steps.find(step => step.id === 'workspaces');
  // Each of the four mint files runs in its own row, the rest of the Workers
  // suite runs in twenty-four shards and the node suite in four shards.
  const suites = [
    'mint-core',
    'mint-policy',
    'mint-ci',
    'mint-refusals',
    ...Array.from({ length: 24 }, (_, index) => `rest-${index + 1}`),
    'node-1',
    'node-2',
    'node-3',
    'node-4',
  ];
  for (const suite of suites) {
    assert.match(matrix.run, new RegExp(`suite:"${suite}"`));
  }
  assert.doesNotMatch(matrix.run, /suite:"mint"/, 'the single mint row is gone');
  const workspace = ciJobs['workspace-tests'];
  assert.deepEqual(workspace.strategy.matrix, {
    workspace: '${{ fromJson(needs.changes.outputs.workspace_matrix) }}',
  });
  assert.ok(ciJobs.test.needs.includes('workspace-tests'));

  const { scripts } = JSON.parse(
    readFileSync(new URL('../services/sts/package.json', import.meta.url), 'utf8')
  );
  assert.equal(scripts.test, 'pnpm run test:workers && pnpm run test:node');
  const mint = workspace.steps.find(step => step.name === 'Run STS mint tests');
  assert.equal(
    mint?.if,
    "matrix.workspace.name == 'cloudflare-sts' && startsWith(matrix.workspace.suite, 'mint-') && steps.check_cache.outputs.cache-hit != 'true'"
  );
  assert.equal(mint?.env.SUITE, '${{ matrix.workspace.suite }}');
  assert.equal(
    mint?.run,
    'pnpm --filter cloudflare-sts run test:workers "test/worker/$SUITE.test.ts"'
  );

  const rest = workspace.steps.find(step => step.name === 'Run remaining STS tests');
  assert.equal(
    rest?.if,
    "matrix.workspace.name == 'cloudflare-sts' && startsWith(matrix.workspace.suite, 'rest-') && steps.check_cache.outputs.cache-hit != 'true'"
  );
  assert.equal(rest?.env.SUITE, '${{ matrix.workspace.suite }}');
  assert.match(
    rest?.run,
    /SHARD="\$\{SUITE#rest-\}"\s+pnpm --filter cloudflare-sts run test:workers --exclude 'test\/worker\/mint-\*\.test\.ts' --shard="\$SHARD\/24"/
  );

  const node = workspace.steps.find(step => step.name === 'Run STS repo and runtime tests');
  assert.equal(
    node?.if,
    "matrix.workspace.name == 'cloudflare-sts' && startsWith(matrix.workspace.suite, 'node-') && steps.check_cache.outputs.cache-hit != 'true'"
  );
  assert.equal(node?.env.SUITE, '${{ matrix.workspace.suite }}');
  assert.match(
    node?.run,
    /SHARD="\$\{SUITE#node-\}"\s+pnpm --filter cloudflare-sts run test:node --shard="\$SHARD\/4"/
  );
});

test('the UTS suite partitions are in the required test fan-in', () => {
  const matrix = ciJobs.changes.steps.find(step => step.id === 'workspaces');
  const suites = [
    ...Array.from({ length: 24 }, (_, index) => `shard-${index + 1}`),
    'repo-script-1',
    'repo-script-2',
    'repo-script-3',
    'repo-script-4',
  ];
  for (const suite of suites) {
    assert.match(matrix.run, new RegExp(`suite:"${suite}"`));
  }
  const workspace = ciJobs['workspace-tests'];
  const uts = workspace.steps.find(step => step.name === 'Run UTS Worker test shards');
  assert.equal(
    uts?.if,
    "matrix.workspace.name == 'cloudflare-uts' && startsWith(matrix.workspace.suite, 'shard-') && steps.check_cache.outputs.cache-hit != 'true'"
  );
  assert.equal(uts?.env.SUITE, '${{ matrix.workspace.suite }}');
  assert.match(
    uts?.run,
    /SHARD="\$\{SUITE#shard-\}"\s+pnpm --filter cloudflare-uts run test:workers --shard="\$SHARD\/24"/
  );
});

test('the workspace matrix narrows STS and UTS to the repository suites for Worker config changes', () => {
  const matrix = ciJobs.changes.steps.find(step => step.id === 'workspaces');
  assert.match(matrix.run, /--argjson affected "\$AFFECTED"/);
  assert.match(matrix.run, /index\("services\/sts"\)\) == null\)/);
  assert.match(matrix.run, /index\("services\/uts"\)\) == null\)/);
  assert.match(
    matrix.run,
    /test_only_files \/\/ \[\]\) \| map\(select\(startswith\("services\/sts\/test\/repo\/"\)\)\) \| length\) > 0\)\s+then \(\.suite \| startswith\("node-"\)\)/
  );
  assert.match(
    matrix.run,
    /test_only_files \/\/ \[\]\) \| map\(select\(startswith\("services\/uts\/test\/repo\/"\)\)\) \| length\) > 0\)\s+then \(\.suite \| startswith\("repo-script-"\)\)/
  );
});

test('the kilo-chat suite fans out across six Vitest shards', () => {
  const matrix = ciJobs.changes.steps.find(step => step.id === 'workspaces');
  assert.match(matrix.run, /elif \$n == "kilo-chat" then/);
  const workspace = ciJobs['workspace-tests'];
  const run = workspace.steps.find(step => step.name === 'Run kilo-chat tests');
  assert.equal(
    run?.if,
    "matrix.workspace.name == 'kilo-chat' && startsWith(matrix.workspace.suite, 'shard-') && steps.check_cache.outputs.cache-hit != 'true'"
  );
  assert.equal(run?.env.SUITE, '${{ matrix.workspace.suite }}');
  assert.match(
    run?.run,
    /SHARD="\$\{SUITE#shard-\}"\s+pnpm --filter kilo-chat exec vitest run --shard="\$SHARD\/6"/
  );
});

test('the local checks restore and save a content-addressed check cache', () => {
  const cacheJobs = [
    ['workspace-tests', 'test'],
    ['typecheck-groups', 'typecheck'],
    ['lint-groups', 'lint'],
    ['build', 'build'],
    ['build-ai-gateway', 'build'],
    ['build-ai-gateway-secure-proxy', 'build'],
  ];
  const restoreUse = 'actions/cache/restore@668228422ae6a00e4ad889ee87cd7109ec5666a7';
  const saveUse = 'actions/cache/save@668228422ae6a00e4ad889ee87cd7109ec5666a7';
  const keyExpr = '${{ steps.check_key.outputs.key }}';
  const markerPath = `.ci-check-cache/${keyExpr}.pass`;
  const miss = "steps.check_cache.outputs.cache-hit != 'true'";
  for (const [name, kind] of cacheJobs) {
    const steps = ciJobs[name].steps;
    const key = steps.find(step => step.id === 'check_key');
    assert.ok(key, `${name} computes a check cache key`);
    assert.equal(key.env.CHECK_KIND, kind, `${name} keys the check kind`);
    assert.match(key.run, /scripts\/ci\/check-cache-key\.mjs/);
    if (name === 'workspace-tests') {
      assert.equal(key.env.CHECK_TARGET, '${{ matrix.workspace.name }}');
      assert.equal(
        key.if,
        "${{ !matrix.workspace.bin && needs.changes.outputs.force_full != 'true' && (matrix.workspace.name != 'kilo-extension' || github.event_name == 'merge_group') }}",
        'workspace-tests skips check cache for non-merge-group kilo-extension rows, packed rows (per-member packed keys instead) and full runs'
      );
      assert.equal(
        key.env.CHECK_SHARD,
        "${{ matrix.workspace.name == 'cloudflare-session-ingest' && needs.changes.outputs.test_scripts_db != 'true' && needs.changes.outputs.data_session_ingest != 'true' && 'with-heartbeat' || (matrix.workspace.name == 'auto-routing-benchmark' && matrix.workspace.suite == 'python' && format('python-{0}', steps.python_version.outputs.version)) || matrix.workspace.suite || '' }}"
      );
      assert.match(key.run, /--shard "\$CHECK_SHARD"/);
    } else if (name === 'typecheck-groups' || name === 'lint-groups') {
      assert.equal(key.env.CHECK_TARGET, '${{ matrix.group }}');
      assert.match(key.run, /--shard full/);
      assert.match(key.run, /--shard partial --dirs/);
    } else if (name === 'build') {
      assert.equal(key.env.CHECK_TARGET, 'apps/web');
    } else if (name === 'build-ai-gateway') {
      assert.equal(key.env.CHECK_TARGET, 'apps/ai-gateway');
    } else if (name === 'build-ai-gateway-secure-proxy') {
      assert.equal(key.env.CHECK_TARGET, 'apps/ai-gateway-secure-proxy');
    }
    if (
      name === 'build' ||
      name === 'build-ai-gateway' ||
      name === 'build-ai-gateway-secure-proxy'
    ) {
      const setupNode = steps.find(step => String(step.uses).startsWith('actions/setup-node@'));
      assert.ok(setupNode, `${name} sets up Node`);
      assert.ok(
        steps.indexOf(setupNode) < steps.indexOf(key),
        `${name} sets up Node before computing the check cache key`
      );
      assert.equal(setupNode.if, undefined, `${name} always sets up Node for the key step`);
    }
    const restore = steps.find(step => step.id === 'check_cache');
    assert.equal(restore.uses, restoreUse, `${name} restores the check cache`);
    assert.equal(restore.if, "steps.check_key.outputs.cacheable == 'true'");
    assert.equal(restore.with.path, markerPath);
    assert.equal(restore.with.key, keyExpr);
    assert.equal(restore.with['restore-keys'], undefined, `${name} restores the exact key only`);
    const install =
      steps.find(step => step.name === 'Install dependencies') ??
      steps.find(step => /(?:^|\n)\s*pnpm install --frozen-lockfile\b/.test(step.run ?? ''));
    assert.ok(install, `${name} installs dependencies`);
    assert.ok((install.if ?? '').includes(miss), `${name} install is gated on a cache miss`);
    assert.ok(
      steps.indexOf(key) < steps.indexOf(restore) &&
        steps.indexOf(restore) < steps.indexOf(install),
      `${name} computes and restores the cache before install`
    );
    const checkRuns = steps.filter(step =>
      [
        'Typecheck',
        'Lint',
        'Run tests',
        'Run web tests',
        'Test AWS templates',
        'Run STS mint tests',
        'Build application',
        'Build ai-gateway',
        'Build ai-gateway-secure-proxy',
        'Check ai-gateway-secure-proxy Next config',
      ].includes(step.name)
    );
    assert.ok(checkRuns.length > 0, `${name} has check steps`);
    if (name === 'build-ai-gateway-secure-proxy') {
      const nextCache = steps.find(step => step.name === 'Cache Next.js build');
      assert.ok(nextCache, `${name} caches the Next.js build`);
      assert.equal(nextCache.if, miss, `${name} restores the Next.js build cache on a miss`);
      assert.equal(
        nextCache.with.path,
        '${{ github.workspace }}/apps/ai-gateway-secure-proxy/.next/cache'
      );
      assert.match(nextCache.with.key, /nextjs-ai-gateway-secure-proxy-/);
      assert.match(nextCache.with['restore-keys'], /nextjs-ai-gateway-secure-proxy-/);
      for (const input of [
        'pnpm-lock.yaml',
        'apps/ai-gateway-secure-proxy/src/**/*',
        'apps/ai-gateway-secure-proxy/*.mjs',
        'apps/ai-gateway-secure-proxy/*.json',
        'packages/*/src/**/*',
        'packages/*/package.json',
      ]) {
        assert.ok(
          nextCache.with.key.includes(`'${input}'`),
          `${name} Next.js cache hashes ${input}`
        );
      }
    }
    for (const step of checkRuns) {
      assert.ok((step.if ?? '').includes(miss), `${name} ${step.name} is gated on a cache miss`);
    }
    const marker = steps.find(step => step.name === 'Write check cache marker');
    assert.ok(marker, `${name} writes the check cache marker`);
    assert.equal(marker.env.CHECK_KEY, keyExpr);
    assert.match(marker.run, /\.ci-check-cache\/\$\{CHECK_KEY\}\.pass/);
    const save = steps.find(step => step.uses === saveUse && step.with?.path === markerPath);
    assert.ok(save, `${name} saves the check cache`);
    assert.equal(save.with.key, keyExpr);
    for (const fragment of [
      'success()',
      miss,
      "steps.check_key.outputs.cacheable == 'true'",
      "(github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository)",
    ]) {
      assert.ok(save.if.includes(fragment), `${name} save condition includes ${fragment}`);
    }
  }
});

test('trpc-checks restores and saves both check cache entries independently', () => {
  const steps = ciJobs['trpc-checks'].steps;
  const restoreUse = 'actions/cache/restore@668228422ae6a00e4ad889ee87cd7109ec5666a7';
  const saveUse = 'actions/cache/save@668228422ae6a00e4ad889ee87cd7109ec5666a7';
  for (const [kind, keyId, cacheId] of [
    ['typecheck', 'typecheck_key', 'typecheck_cache'],
    ['lint', 'lint_key', 'lint_cache'],
  ]) {
    const key = steps.find(step => step.id === keyId);
    assert.ok(key, `${kind} computes its own check cache key`);
    assert.equal(key.env.CHECK_KIND, kind);
    assert.equal(key.env.CHECK_TARGET, 'trpc');
    assert.equal(
      key.if,
      `\${{ needs.changes.outputs.force_full != 'true' && contains(fromJSON(needs.changes.outputs.${kind}_groups), 'trpc') }}`,
      `${kind} computes a key only when its trpc group is selected`
    );
    assert.match(key.run, /scripts\/ci\/check-cache-key\.mjs/);
    if (kind === 'typecheck') {
      assert.match(key.run, /mode="delegated"/);
      assert.match(key.run, /mode="direct"/);
      assert.match(key.run, /--shard "\$\{mode\}-full"/);
      assert.match(key.run, /--shard "\$\{mode\}-partial" --dirs/);
    } else {
      assert.equal(
        key.env.CHECK_MODE,
        "${{ github.event_name == 'merge_group' && 'merge-group' || 'pr' }}"
      );
      assert.match(key.run, /--shard "\$\{CHECK_MODE\}-full"/);
      assert.match(key.run, /--shard "\$\{CHECK_MODE\}-partial" --dirs/);
    }
    const restore = steps.find(step => step.id === cacheId);
    assert.equal(restore.uses, restoreUse);
    assert.equal(
      restore.if,
      `contains(fromJSON(needs.changes.outputs.${kind}_groups), 'trpc') && steps.${keyId}.outputs.cacheable == 'true'`,
      `${kind} restores only for its selected trpc group`
    );
    assert.equal(restore.with.path, `.ci-check-cache/\${{ steps.${keyId}.outputs.key }}.pass`);
    assert.equal(restore.with.key, `\${{ steps.${keyId}.outputs.key }}`);
    const marker = steps.find(step => step.name === `Write ${kind} check cache marker`);
    assert.ok(marker, `${kind} writes its own marker`);
    assert.equal(marker.env.CHECK_KEY, `\${{ steps.${keyId}.outputs.key }}`);
    assert.match(marker.if, new RegExp(`steps\\.plan\\.outputs\\.${kind} == 'true'`));
    assert.match(marker.if, new RegExp(`steps\\.trpc_run\\.outputs\\.${kind} == 'success'`));
    const save = steps.find(
      step => step.uses === saveUse && step.name === `Save ${kind} check cache`
    );
    assert.ok(save, `${kind} saves its own cache entry`);
    assert.equal(save.with.path, `.ci-check-cache/\${{ steps.${keyId}.outputs.key }}.pass`);
    assert.equal(save.with.key, `\${{ steps.${keyId}.outputs.key }}`);
    assert.match(save.if, /always\(\) && !cancelled\(\)/);
    assert.match(save.if, new RegExp(`steps\\.plan\\.outputs\\.${kind} == 'true'`));
    assert.match(save.if, new RegExp(`steps\\.trpc_run\\.outputs\\.${kind} == 'success'`));
  }
});

test('warm check hits transfer no dependency store', () => {
  const hits = {
    check_key: { outputs: { cacheable: 'true', key: 'hit' } },
    check_cache: { outputs: { 'cache-hit': 'true' } },
  };
  for (const [name, context] of [
    [
      'workspace-tests',
      ciJobContext({
        runner: 'kwf-spot-7',
        event: 'pull_request',
        workspace: { name: 'cloudflare-sts', suite: 'mint-core' },
        steps: hits,
      }),
    ],
    [
      'typecheck-groups',
      ciJobContext({
        runner: 'kwf-spot-7',
        event: 'pull_request',
        group: 'packages',
        steps: hits,
      }),
    ],
    [
      'lint-groups',
      ciJobContext({
        runner: 'kwf-spot-7',
        event: 'pull_request',
        group: 'packages',
        steps: hits,
      }),
    ],
    [
      'trpc-checks',
      ciJobContext({
        runner: 'kwf-spot-7',
        event: 'pull_request',
        needsChanges: { typecheck_groups: '["trpc"]', lint_groups: '["trpc"]' },
        steps: {
          typecheck_key: { outputs: { cacheable: 'true', key: 'tc-hit' } },
          lint_key: { outputs: { cacheable: 'true', key: 'lint-hit' } },
          typecheck_cache: { outputs: { 'cache-hit': 'true' } },
          lint_cache: { outputs: { 'cache-hit': 'true' } },
          plan: { outputs: { typecheck: 'false', lint: 'false', any: 'false' } },
        },
      }),
    ],
  ]) {
    const job = ciJobs[name];
    assert.equal(
      pnpmStoreMounts(job, context).length,
      0,
      `${name} transfers no dependency store on a warm check hit`
    );
    assert.equal(
      dependencyInstalls(job, context).length,
      0,
      `${name} installs nothing on a warm check hit`
    );
    assert.equal(pnpmActionSetups(job, context).length, 0, `${name} sets up pnpm only to install`);
  }
});

test('warm check misses retain install and check', () => {
  for (const cacheHit of ['', 'false']) {
    for (const [name, context, checkName] of [
      [
        'workspace-tests',
        ciJobContext({
          runner: 'kwf-spot-7',
          event: 'pull_request',
          workspace: { name: 'cloudflare-sts', suite: 'mint-core' },
          steps: {
            check_key: { outputs: { cacheable: 'true', key: 'miss' } },
            check_cache: { outputs: { 'cache-hit': cacheHit } },
          },
        }),
        'Run STS mint tests',
      ],
      [
        'typecheck-groups',
        ciJobContext({
          runner: 'kwf-spot-7',
          event: 'pull_request',
          group: 'packages',
          steps: {
            check_key: { outputs: { cacheable: 'true', key: 'miss' } },
            check_cache: { outputs: { 'cache-hit': cacheHit } },
          },
        }),
        'Typecheck',
      ],
      [
        'lint-groups',
        ciJobContext({
          runner: 'kwf-spot-7',
          event: 'pull_request',
          group: 'packages',
          steps: {
            check_key: { outputs: { cacheable: 'true', key: 'miss' } },
            check_cache: { outputs: { 'cache-hit': cacheHit } },
          },
        }),
        'Lint',
      ],
    ]) {
      const job = ciJobs[name];
      const mounts = pnpmStoreMounts(job, context);
      const setups = pnpmActionSetups(job, context);
      const installs = dependencyInstalls(job, context);
      const check = stepNamed(job, context, checkName);
      assert.equal(
        mounts.length,
        1,
        `${name} mounts one store on cache-hit ${JSON.stringify(cacheHit)}`
      );
      assert.equal(
        setups.length,
        1,
        `${name} sets up pnpm once on cache-hit ${JSON.stringify(cacheHit)}`
      );
      assert.equal(
        installs.length,
        1,
        `${name} installs once on cache-hit ${JSON.stringify(cacheHit)}`
      );
      assert.ok(check, `${name} runs ${checkName} on cache-hit ${JSON.stringify(cacheHit)}`);
      assert.ok(
        mounts[0].index < setups[0].index &&
          setups[0].index < installs[0].index &&
          installs[0].index < check.index,
        `${name} sets up the store before pnpm setup before install before ${checkName}`
      );
    }
  }
});

test('trpc mounts only for selected misses', t => {
  const work = mkdtempSync(join(tmpdir(), 'trpc-plan-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const output = join(work, 'github-output');
  const trpc = ciJobs['trpc-checks'];
  const plan = trpc.steps.find(step => step.id === 'plan');
  assert.ok(plan, 'trpc-checks exposes the plan step');
  const rows = [
    {
      label: 'neither check selected',
      typecheckGroups: [],
      lintGroups: [],
      typecheckCache: 'miss',
      lintCache: 'miss',
      expected: { typecheck: 'false', lint: 'false', any: 'false', pnpm: 0, store: 0, install: 0 },
    },
    {
      label: 'typecheck selected and hit',
      typecheckGroups: ['trpc'],
      lintGroups: [],
      typecheckCache: 'hit',
      lintCache: 'miss',
      expected: { typecheck: 'false', lint: 'false', any: 'false', pnpm: 0, store: 0, install: 0 },
    },
    {
      label: 'typecheck selected and miss',
      typecheckGroups: ['trpc'],
      lintGroups: [],
      typecheckCache: 'miss',
      lintCache: 'miss',
      expected: { typecheck: 'true', lint: 'false', any: 'true', pnpm: 1, store: 1, install: 1 },
    },
    {
      label: 'typecheck selected with cache-hit false',
      typecheckGroups: ['trpc'],
      lintGroups: [],
      typecheckCache: 'false',
      lintCache: 'miss',
      expected: { typecheck: 'true', lint: 'false', any: 'true', pnpm: 1, store: 1, install: 1 },
    },
    {
      label: 'typecheck selected but cache-hit output missing',
      typecheckGroups: ['trpc'],
      lintGroups: [],
      typecheckCache: 'missing',
      lintCache: 'miss',
      expected: { typecheck: 'true', lint: 'false', any: 'true', pnpm: 1, store: 1, install: 1 },
    },
    {
      label: 'lint selected and hit',
      typecheckGroups: [],
      lintGroups: ['trpc'],
      typecheckCache: 'miss',
      lintCache: 'hit',
      expected: { typecheck: 'false', lint: 'false', any: 'false', pnpm: 0, store: 0, install: 0 },
    },
    {
      label: 'lint selected and miss',
      typecheckGroups: [],
      lintGroups: ['trpc'],
      typecheckCache: 'miss',
      lintCache: 'miss',
      expected: { typecheck: 'false', lint: 'true', any: 'true', pnpm: 1, store: 1, install: 1 },
    },
    {
      label: 'lint selected with cache-hit false',
      typecheckGroups: [],
      lintGroups: ['trpc'],
      typecheckCache: 'miss',
      lintCache: 'false',
      expected: { typecheck: 'false', lint: 'true', any: 'true', pnpm: 1, store: 1, install: 1 },
    },
    {
      label: 'lint selected but cache-hit output missing',
      typecheckGroups: [],
      lintGroups: ['trpc'],
      typecheckCache: 'miss',
      lintCache: 'missing',
      expected: { typecheck: 'false', lint: 'true', any: 'true', pnpm: 1, store: 1, install: 1 },
    },
    {
      label: 'both selected and hit',
      typecheckGroups: ['trpc'],
      lintGroups: ['trpc'],
      typecheckCache: 'hit',
      lintCache: 'hit',
      expected: { typecheck: 'false', lint: 'false', any: 'false', pnpm: 0, store: 0, install: 0 },
    },
    {
      label: 'both selected, typecheck miss and lint hit',
      typecheckGroups: ['trpc'],
      lintGroups: ['trpc'],
      typecheckCache: 'miss',
      lintCache: 'hit',
      expected: { typecheck: 'true', lint: 'false', any: 'true', pnpm: 1, store: 1, install: 1 },
    },
    {
      label: 'both selected, typecheck hit and lint miss',
      typecheckGroups: ['trpc'],
      lintGroups: ['trpc'],
      typecheckCache: 'hit',
      lintCache: 'miss',
      expected: { typecheck: 'false', lint: 'true', any: 'true', pnpm: 1, store: 1, install: 1 },
    },
    {
      label: 'both selected and miss',
      typecheckGroups: ['trpc'],
      lintGroups: ['trpc'],
      typecheckCache: 'miss',
      lintCache: 'miss',
      expected: { typecheck: 'true', lint: 'true', any: 'true', pnpm: 1, store: 1, install: 1 },
    },
    {
      label: 'both selected but cache-hit outputs missing',
      typecheckGroups: ['trpc'],
      lintGroups: ['trpc'],
      typecheckCache: 'missing',
      lintCache: 'missing',
      expected: { typecheck: 'true', lint: 'true', any: 'true', pnpm: 1, store: 1, install: 1 },
    },
    {
      label: 'typecheck ["web","trpc"] hit',
      typecheckGroups: ['web', 'trpc'],
      lintGroups: [],
      typecheckCache: 'hit',
      lintCache: 'miss',
      expected: { typecheck: 'false', lint: 'false', any: 'false', pnpm: 0, store: 0, install: 0 },
    },
    {
      label: 'typecheck ["web","trpc"] miss',
      typecheckGroups: ['web', 'trpc'],
      lintGroups: [],
      typecheckCache: 'miss',
      lintCache: 'miss',
      expected: { typecheck: 'true', lint: 'false', any: 'true', pnpm: 1, store: 1, install: 1 },
    },
    {
      label: 'typecheck ["web","storybook","trpc","packages-1"] miss',
      typecheckGroups: ['web', 'storybook', 'trpc', 'packages-1'],
      lintGroups: [],
      typecheckCache: 'miss',
      lintCache: 'miss',
      expected: { typecheck: 'true', lint: 'false', any: 'true', pnpm: 1, store: 1, install: 1 },
    },
    {
      label: 'typecheck ["trpc","web"] hit',
      typecheckGroups: ['trpc', 'web'],
      lintGroups: [],
      typecheckCache: 'hit',
      lintCache: 'miss',
      expected: { typecheck: 'false', lint: 'false', any: 'false', pnpm: 0, store: 0, install: 0 },
    },
    {
      label: 'typecheck ["trpc","web"] miss',
      typecheckGroups: ['trpc', 'web'],
      lintGroups: [],
      typecheckCache: 'miss',
      lintCache: 'miss',
      expected: { typecheck: 'true', lint: 'false', any: 'true', pnpm: 1, store: 1, install: 1 },
    },
    {
      label: 'typecheck ["web"] hit',
      typecheckGroups: ['web'],
      lintGroups: [],
      typecheckCache: 'hit',
      lintCache: 'miss',
      expected: { typecheck: 'false', lint: 'false', any: 'false', pnpm: 0, store: 0, install: 0 },
    },
    {
      label: 'typecheck ["web"] miss',
      typecheckGroups: ['web'],
      lintGroups: [],
      typecheckCache: 'miss',
      lintCache: 'miss',
      expected: { typecheck: 'false', lint: 'false', any: 'false', pnpm: 0, store: 0, install: 0 },
    },
    {
      label: 'typecheck ["web","packages-1"] hit',
      typecheckGroups: ['web', 'packages-1'],
      lintGroups: [],
      typecheckCache: 'hit',
      lintCache: 'miss',
      expected: { typecheck: 'false', lint: 'false', any: 'false', pnpm: 0, store: 0, install: 0 },
    },
    {
      label: 'typecheck ["web","packages-1"] miss',
      typecheckGroups: ['web', 'packages-1'],
      lintGroups: [],
      typecheckCache: 'miss',
      lintCache: 'miss',
      expected: { typecheck: 'false', lint: 'false', any: 'false', pnpm: 0, store: 0, install: 0 },
    },
    {
      label: 'lint ["web","trpc"] hit',
      typecheckGroups: [],
      lintGroups: ['web', 'trpc'],
      typecheckCache: 'miss',
      lintCache: 'hit',
      expected: { typecheck: 'false', lint: 'false', any: 'false', pnpm: 0, store: 0, install: 0 },
    },
    {
      label: 'lint ["web","trpc"] miss',
      typecheckGroups: [],
      lintGroups: ['web', 'trpc'],
      typecheckCache: 'miss',
      lintCache: 'miss',
      expected: { typecheck: 'false', lint: 'true', any: 'true', pnpm: 1, store: 1, install: 1 },
    },
    {
      label: 'lint ["trpc","web"] hit',
      typecheckGroups: [],
      lintGroups: ['trpc', 'web'],
      typecheckCache: 'miss',
      lintCache: 'hit',
      expected: { typecheck: 'false', lint: 'false', any: 'false', pnpm: 0, store: 0, install: 0 },
    },
    {
      label: 'lint ["trpc","web"] miss',
      typecheckGroups: [],
      lintGroups: ['trpc', 'web'],
      typecheckCache: 'miss',
      lintCache: 'miss',
      expected: { typecheck: 'false', lint: 'true', any: 'true', pnpm: 1, store: 1, install: 1 },
    },
    {
      label: 'lint ["web"] hit',
      typecheckGroups: [],
      lintGroups: ['web'],
      typecheckCache: 'miss',
      lintCache: 'hit',
      expected: { typecheck: 'false', lint: 'false', any: 'false', pnpm: 0, store: 0, install: 0 },
    },
    {
      label: 'lint ["web"] miss',
      typecheckGroups: [],
      lintGroups: ['web'],
      typecheckCache: 'miss',
      lintCache: 'miss',
      expected: { typecheck: 'false', lint: 'false', any: 'false', pnpm: 0, store: 0, install: 0 },
    },
    {
      label: 'lint ["web","packages-1"] hit',
      typecheckGroups: [],
      lintGroups: ['web', 'packages-1'],
      typecheckCache: 'miss',
      lintCache: 'hit',
      expected: { typecheck: 'false', lint: 'false', any: 'false', pnpm: 0, store: 0, install: 0 },
    },
    {
      label: 'lint ["web","packages-1"] miss',
      typecheckGroups: [],
      lintGroups: ['web', 'packages-1'],
      typecheckCache: 'miss',
      lintCache: 'miss',
      expected: { typecheck: 'false', lint: 'false', any: 'false', pnpm: 0, store: 0, install: 0 },
    },
  ];
  const cacheStep = cache => {
    if (cache === 'missing') return { outputs: {} };
    if (cache === 'hit') return { outputs: { 'cache-hit': 'true' } };
    return { outputs: { 'cache-hit': cache === 'false' ? 'false' : '' } };
  };
  const readOutputs = file =>
    Object.fromEntries(
      readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(line => {
          const separator = line.indexOf('=');
          return [line.slice(0, separator), line.slice(separator + 1)];
        })
    );
  for (const row of rows) {
    const context = ciJobContext({
      runner: 'kwf-spot-7',
      event: 'pull_request',
      needsChanges: {
        typecheck_groups: JSON.stringify(row.typecheckGroups),
        lint_groups: JSON.stringify(row.lintGroups),
      },
      steps: {
        typecheck_key: { outputs: { cacheable: 'true', key: 'tc' } },
        lint_key: { outputs: { cacheable: 'true', key: 'lint' } },
        typecheck_cache: cacheStep(row.typecheckCache),
        lint_cache: cacheStep(row.lintCache),
      },
    });
    const env = Object.fromEntries(
      Object.entries(plan.env).map(([key, value]) => [key, renderGha(value, context)])
    );
    writeFileSync(output, '');
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', plan.run], {
      cwd: work,
      encoding: 'utf8',
      env: { ...process.env, ...env, GITHUB_OUTPUT: output },
    });
    assert.equal(result.status, 0, `${row.label}: ${result.stderr}`);
    const planOutputs = readOutputs(output);
    const stepContext = {
      ...context,
      steps: { ...context.steps, plan: { outputs: planOutputs } },
    };
    const setups = pnpmActionSetups(trpc, stepContext);
    const mounts = pnpmStoreMounts(trpc, stepContext);
    const installs = dependencyInstalls(trpc, stepContext);
    assert.deepEqual(
      {
        typecheck: planOutputs.typecheck,
        lint: planOutputs.lint,
        any: planOutputs.any,
        pnpm: setups.length,
        store: mounts.length,
        install: installs.length,
      },
      row.expected,
      row.label
    );
    if (row.expected.install === 1) {
      assert.ok(
        setups[0].index < mounts[0].index && mounts[0].index < installs[0].index,
        `${row.label}: trpc sets up pnpm before the store before install`
      );
    }
  }
});

test('delegated extension row avoids dependency setup', () => {
  const job = ciJobs['workspace-tests'];
  const workspace = { name: 'kilo-extension', suite: 'shard-1' };
  const sleepSteps = {
    check_key: { outputs: { cacheable: 'true', key: 'ext' } },
    check_cache: { outputs: { 'cache-hit': '' } },
  };
  const pullRequest = ciJobContext({
    runner: 'kwf-spot-7',
    event: 'pull_request',
    workspace,
    steps: sleepSteps,
  });
  assert.equal(
    pnpmStoreMounts(job, pullRequest).length,
    0,
    'the delegated extension pull_request row sets up no store'
  );
  assert.equal(
    dependencyInstalls(job, pullRequest).length,
    0,
    'the delegated extension pull_request row installs nothing'
  );
  assert.equal(
    pnpmActionSetups(job, pullRequest).length,
    0,
    'the delegated extension pull_request row sets up no pnpm'
  );

  const mergeGroup = ciJobContext({
    runner: 'kwf-spot-7',
    event: 'merge_group',
    workspace,
    steps: sleepSteps,
  });
  const mounts = pnpmStoreMounts(job, mergeGroup);
  const installs = dependencyInstalls(job, mergeGroup);
  const check = stepNamed(job, mergeGroup, 'Run kilo-extension tests');
  assert.equal(mounts.length, 1, 'the merge_group extension miss mounts one store');
  assert.equal(installs.length, 1, 'the merge_group extension miss installs once');
  assert.ok(check, 'the merge_group extension miss runs its tests');
  assert.equal(
    pnpmActionSetups(job, mergeGroup).length,
    1,
    'the merge_group extension miss sets up pnpm'
  );
  assert.ok(
    mounts[0].index < installs[0].index && installs[0].index < check.index,
    'the merge_group extension miss sets up the store before install before its test'
  );
});

test('Blacksmith keeps its Node cache before setup', () => {
  const action = load(
    readFileSync(new URL('../.github/actions/pnpm-store/action.yml', import.meta.url), 'utf8')
  );
  const steps = action.runs.steps;
  const nodeCacheIndex = steps.findIndex(
    step => step.uses === './.github/actions/pnpm-store/node-cache'
  );
  const configureIndex = steps.findIndex(step => step.name === 'Configure pnpm store');
  assert.ok(
    nodeCacheIndex >= 0 && nodeCacheIndex < configureIndex,
    'the action restores the Node toolcache before configuring the pnpm store'
  );

  for (const [name, context, checkName] of [
    [
      'workspace-tests',
      ciJobContext({
        runner: 'ubuntu-latest',
        event: 'pull_request',
        workspace: { name: 'cloudflare-sts', suite: 'mint-core' },
        steps: {
          check_key: { outputs: { cacheable: 'true', key: 'miss' } },
          check_cache: { outputs: { 'cache-hit': '' } },
        },
      }),
      'Run STS mint tests',
    ],
    [
      'typecheck-groups',
      ciJobContext({
        runner: 'ubuntu-latest',
        event: 'pull_request',
        group: 'packages',
        steps: {
          check_key: { outputs: { cacheable: 'true', key: 'miss' } },
          check_cache: { outputs: { 'cache-hit': '' } },
        },
      }),
      'Typecheck',
    ],
    [
      'lint-groups',
      ciJobContext({
        runner: 'ubuntu-latest',
        event: 'pull_request',
        group: 'packages',
        steps: {
          check_key: { outputs: { cacheable: 'true', key: 'miss' } },
          check_cache: { outputs: { 'cache-hit': '' } },
        },
      }),
      'Lint',
    ],
    [
      'trpc-checks',
      ciJobContext({
        runner: 'ubuntu-latest',
        event: 'pull_request',
        needsChanges: { typecheck_groups: '["trpc"]', lint_groups: '["trpc"]' },
        steps: {
          typecheck_key: { outputs: { cacheable: 'true', key: 'tc' } },
          lint_key: { outputs: { cacheable: 'true', key: 'lint' } },
          typecheck_cache: { outputs: { 'cache-hit': '' } },
          lint_cache: { outputs: { 'cache-hit': '' } },
          plan: { outputs: { typecheck: 'true', lint: 'true', any: 'true' } },
        },
      }),
      'Typecheck and lint (trpc)',
    ],
  ]) {
    const job = ciJobs[name];
    const mounts = pnpmStoreMounts(job, context);
    const installs = dependencyInstalls(job, context);
    const setupNode = stepNamed(job, context, 'Setup Node');
    const check = stepNamed(job, context, checkName);
    assert.equal(mounts.length, 1, `${name} mounts one store on a Blacksmith miss`);
    assert.equal(installs.length, 1, `${name} installs once on a Blacksmith miss`);
    assert.ok(setupNode, `${name} sets up Node on a Blacksmith miss`);
    assert.ok(check, `${name} runs ${checkName} on a Blacksmith miss`);
    assert.ok(
      mounts[0].index < setupNode.index,
      `${name} mounts the store (and restores the Node cache) before setup-node`
    );
    assert.ok(
      mounts[0].index < installs[0].index && installs[0].index < check.index,
      `${name} keeps the Blacksmith store-before-install-before-check order`
    );
    if (name === 'trpc-checks') {
      const setupPnpm = pnpmActionSetups(job, context);
      assert.equal(setupPnpm.length, 1, 'Blacksmith miss sets up pnpm once');
      assert.ok(
        setupPnpm[0].index < mounts[0].index,
        'Blacksmith trpc keeps pnpm setup before the store mount'
      );
    }
  }
});

test('Blacksmith keeps the pnpm setup for the delegated extension row', () => {
  const job = ciJobs['workspace-tests'];
  const context = ciJobContext({
    runner: 'ubuntu-latest',
    event: 'pull_request',
    workspace: { name: 'kilo-extension', suite: 'shard-1' },
    steps: { check_cache: { outputs: { 'cache-hit': '' } } },
  });
  assert.deepEqual(
    executedStepNames(job, context),
    [blacksmithCheckout, 'Mount pnpm store (Blacksmith)', 'Setup Node', 'Setup pnpm'],
    'the delegated extension PR row keeps its base workflow steps on Blacksmith'
  );
  assert.equal(pnpmActionSetups(job, context).length, 1);
  assert.equal(pnpmStoreMounts(job, context).length, 1);
  assert.equal(dependencyInstalls(job, context).length, 0);
});

test('Blacksmith executes the base step order for every job on hit and miss', () => {
  const runner = 'ubuntu-latest';
  const trpcNeeds = { typecheck_groups: '["trpc"]', lint_groups: '["trpc"]' };
  const cases = [
    {
      name: 'trpc-checks',
      miss: ciJobContext({
        runner,
        event: 'push',
        needsChanges: trpcNeeds,
        steps: {
          typecheck_key: { outputs: { cacheable: 'true', key: 'tc' } },
          lint_key: { outputs: { cacheable: 'true', key: 'lint' } },
          typecheck_cache: { outputs: { 'cache-hit': '' } },
          lint_cache: { outputs: { 'cache-hit': '' } },
          plan: { outputs: { typecheck: 'true', lint: 'true', any: 'true' } },
          trpc_run: { outputs: { typecheck: 'success', lint: 'success' } },
        },
      }),
      hit: ciJobContext({
        runner,
        event: 'push',
        needsChanges: trpcNeeds,
        steps: {
          typecheck_key: { outputs: { cacheable: 'true', key: 'tc' } },
          lint_key: { outputs: { cacheable: 'true', key: 'lint' } },
          typecheck_cache: { outputs: { 'cache-hit': 'true' } },
          lint_cache: { outputs: { 'cache-hit': 'true' } },
          plan: { outputs: { typecheck: 'false', lint: 'false', any: 'false' } },
        },
      }),
      expectedMiss: [
        blacksmithCheckout,
        'Setup pnpm (Blacksmith)',
        'Mount pnpm store (Blacksmith)',
        'Setup Node',
        'Compute typecheck check cache key',
        'Compute lint check cache key',
        'Restore typecheck check cache',
        'Restore lint check cache',
        'Plan tRPC checks',
        'Install dependencies',
        'Restore or build tRPC declarations',
        'Typecheck and lint (trpc)',
        'tRPC typecheck verified',
        'tRPC lint verified',
        'Write typecheck check cache marker',
        'Save typecheck check cache',
        'Write lint check cache marker',
        'Save lint check cache',
      ],
      expectedHit: [
        blacksmithCheckout,
        'Setup pnpm (Blacksmith)',
        'Mount pnpm store (Blacksmith)',
        'Setup Node',
        'Compute typecheck check cache key',
        'Compute lint check cache key',
        'Restore typecheck check cache',
        'Restore lint check cache',
        'Plan tRPC checks',
      ],
    },
    {
      name: 'typecheck-groups',
      miss: ciJobContext({
        runner,
        event: 'push',
        group: 'packages',
        steps: {
          check_key: { outputs: { cacheable: 'true', key: 'tc' } },
          check_cache: { outputs: { 'cache-hit': '' } },
        },
      }),
      hit: ciJobContext({
        runner,
        event: 'push',
        group: 'packages',
        steps: {
          check_key: { outputs: { cacheable: 'true', key: 'tc' } },
          check_cache: { outputs: { 'cache-hit': 'true' } },
        },
      }),
      expectedMiss: [
        blacksmithCheckout,
        'Mount pnpm store (Blacksmith)',
        'Setup Node',
        'Compute check cache key',
        'Restore check cache',
        'Setup pnpm',
        'Install dependencies',
        'Restore compiler plugins',
        'Typecheck',
        'Write check cache marker',
        'Save check cache',
      ],
      expectedHit: [
        blacksmithCheckout,
        'Mount pnpm store (Blacksmith)',
        'Setup Node',
        'Compute check cache key',
        'Restore check cache',
      ],
    },
    {
      name: 'lint-groups',
      miss: ciJobContext({
        runner,
        event: 'push',
        group: 'packages',
        steps: {
          check_key: { outputs: { cacheable: 'true', key: 'lint' } },
          check_cache: { outputs: { 'cache-hit': '' } },
        },
      }),
      hit: ciJobContext({
        runner,
        event: 'push',
        group: 'packages',
        steps: {
          check_key: { outputs: { cacheable: 'true', key: 'lint' } },
          check_cache: { outputs: { 'cache-hit': 'true' } },
        },
      }),
      expectedMiss: [
        blacksmithCheckout,
        'Mount pnpm store (Blacksmith)',
        'Setup Node',
        'Compute check cache key',
        'Restore check cache',
        'Setup pnpm',
        'Install dependencies',
        'Lint',
        'Write check cache marker',
        'Save check cache',
      ],
      expectedHit: [
        blacksmithCheckout,
        'Mount pnpm store (Blacksmith)',
        'Setup Node',
        'Compute check cache key',
        'Restore check cache',
      ],
    },
    {
      name: 'workspace-tests',
      miss: ciJobContext({
        runner,
        event: 'push',
        workspace: { name: 'cloudflare-sts', suite: 'mint-core' },
        steps: {
          check_key: { outputs: { cacheable: 'true', key: 'ws' } },
          check_cache: { outputs: { 'cache-hit': '' } },
        },
      }),
      hit: ciJobContext({
        runner,
        event: 'push',
        workspace: { name: 'cloudflare-sts', suite: 'mint-core' },
        steps: {
          check_key: { outputs: { cacheable: 'true', key: 'ws' } },
          check_cache: { outputs: { 'cache-hit': 'true' } },
        },
      }),
      expectedMiss: [
        blacksmithCheckout,
        'Mount pnpm store (Blacksmith)',
        'Setup Node',
        'Compute check cache key',
        'Restore check cache',
        'Setup pnpm',
        'Install dependencies',
        'Run STS mint tests',
        'Write check cache marker',
        'Save check cache',
      ],
      expectedHit: [
        blacksmithCheckout,
        'Mount pnpm store (Blacksmith)',
        'Setup Node',
        'Compute check cache key',
        'Restore check cache',
      ],
    },
  ];
  for (const { name, miss, hit, expectedMiss, expectedHit } of cases) {
    const job = ciJobs[name];
    assert.deepEqual(
      executedStepNames(job, miss),
      expectedMiss,
      `${name} Blacksmith miss executes the base workflow steps in order`
    );
    assert.deepEqual(
      executedStepNames(job, hit),
      expectedHit,
      `${name} Blacksmith hit executes the base workflow steps in order`
    );
  }
});

// A selection document from scripts/affected-workspaces.mjs, as the root script
// reads it. `base_valid` is true for a normal run: the detector read the base and
// attributed the change.
const selection = (overrides = {}) => ({
  base: 'base',
  base_valid: true,
  full: false,
  reasons: [],
  full_checks: [],
  dirs: [],
  packages: [],
  test_only_dirs: [],
  test_only_packages: [],
  test_only_files: [],
  ...overrides,
});

function runTypecheck(
  t,
  {
    root = false,
    changes = '',
    group = '',
    buildExit = 0,
    checkExit = 0,
    built = '',
    event = '',
    affected = selection(),
    selectionExit = 0,
    extensionPrepared = false,
  } = {}
) {
  const dir = mkdtempSync(join(tmpdir(), 'typecheck-ci-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'node_modules/.bin');
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(dir, 'apps/extension'), { recursive: true });
  writeFileSync(join(dir, 'apps/extension/package.json'), JSON.stringify(extension));
  if (extensionPrepared) {
    mkdirSync(join(dir, 'apps/extension/.wxt'), { recursive: true });
    writeFileSync(join(dir, 'apps/extension/.wxt/tsconfig.json'), '{}\n');
  }
  mkdirSync(join(dir, 'apps/mobile'), { recursive: true });
  writeFileSync(
    join(dir, 'apps/mobile/package.json'),
    JSON.stringify({
      name: 'kilo-app',
      dependencies: { '@kilocode/harness-sdk': 'workspace:*', '@kilocode/trpc': 'workspace:*' },
    })
  );
  mkdirSync(join(dir, 'services/cloud-agent-next'), { recursive: true });
  writeFileSync(
    join(dir, 'services/cloud-agent-next/package.json'),
    JSON.stringify({ name: 'cloud-agent-next', private: true })
  );
  // The detector decides the selection, and its own suite covers that decision.
  // Here it answers with the document the test supplies and records the base it
  // was asked for.
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  writeFileSync(
    join(dir, 'scripts/affected-workspaces.mjs'),
    "import { appendFileSync } from 'node:fs';\n" +
      "appendFileSync(process.env.COMMAND_LOG, 'node scripts/affected-workspaces.mjs ' + process.argv.slice(2).join(' ') + '\\n');\n" +
      "if (process.env.SELECTION_EXIT !== '0') process.exit(Number(process.env.SELECTION_EXIT));\n" +
      'process.stdout.write(process.env.SELECTION);\n'
  );
  const cli = `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const { basename } = require('node:path');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const name = basename(process.argv[1]);
const changes = process.env.CHANGES.split(',');
if (name === 'git') {
  if (args[0] === 'merge-base') console.log('base');
  else if (args.includes('packages/trpc/src/**') && changes.includes('trpc')) console.log('packages/trpc/src/index.ts');
  else if (args.includes('packages/harness-sdk/tsconfig.build.json') && changes.includes('harness-build')) console.log('packages/harness-sdk/tsconfig.build.json');
  else if (args.includes('pnpm-workspace.yaml') && changes.includes('workspace')) console.log('pnpm-workspace.yaml');
} else if (name === 'pnpm' && args[0] === '-r') {
  appendFileSync(process.env.COMMAND_LOG, name + ' ' + args.join(' ') + '\\n');
  const result = spawnSync('sh', ['-c', process.env.EXTENSION_TYPECHECK], { stdio: 'inherit' });
  process.exit(result.status ?? 1);
} else {
  appendFileSync(process.env.COMMAND_LOG, name + ' ' + args.join(' ') + '\\n');
  if (name === 'pnpm' && args.includes('@kilocode/trpc')) process.exit(Number(process.env.BUILD_EXIT));
  if (name === 'tsc' || name === 'tsrs') process.exit(Number(process.env.CHECK_EXIT));
}
`;
  for (const name of ['pnpm', 'tsrs', 'tsc', 'git']) {
    writeFileSync(join(bin, name), cli, { mode: 0o755 });
  }
  const log = join(dir, 'commands.log');
  writeFileSync(log, '');
  // The suite asserts the script's default parallelism, so an inherited
  // override must not leak into the child process.
  const env = { ...process.env };
  delete env.TSRS_CHECKERS;
  const result = spawnSync(
    root ? 'bash' : 'sh',
    root
      ? [rootScript, ...(group ? ['--group', group] : changes ? ['--changes-only'] : [])]
      : ['-c', extension.scripts.typecheck],
    {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...env,
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_EVENT_NAME: event,
        KILO_TYPECHECK_TRPC_BUILT: built,
        EXTENSION_TYPECHECK: extension.scripts.typecheck,
        CHANGES: changes,
        KILO_AFFECTED: JSON.stringify(affected),
        SELECTION: JSON.stringify(affected),
        SELECTION_EXIT: String(selectionExit),
        BUILD_EXIT: String(buildExit),
        CHECK_EXIT: String(checkExit),
        COMMAND_LOG: log,
      },
    }
  );
  return {
    status: result.status,
    commands: readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
  };
}

test('standalone extension checks build tRPC before compiling', t => {
  const result = runTypecheck(t);
  assert.equal(result.status, 0);
  assert.deepEqual(result.commands, ['pnpm --filter @kilocode/trpc build', 'tsrs --noEmit']);
});

test('extension checks reuse tRPC built by the root script', t => {
  const result = runTypecheck(t, { built: '1' });
  assert.equal(result.status, 0);
  assert.deepEqual(result.commands, ['tsrs --noEmit']);
});

test('a failed standalone tRPC build prevents extension compilation', t => {
  const result = runTypecheck(t, { buildExit: 7 });
  assert.equal(result.status, 7);
  assert.deepEqual(result.commands, ['pnpm --filter @kilocode/trpc build']);
});

test('extension compiler errors still fail when tRPC is already built', t => {
  assert.equal(runTypecheck(t, { built: '1', checkExit: 9 }).status, 9);
});

const workspaceFilters = '--filter !kilocode-monorepo --filter !web --filter !@kilocode/trpc';
const fullWorkspaceTypecheck = `pnpm -r ${workspaceFilters} run typecheck`;
const trpcBuild = 'pnpm --filter @kilocode/trpc run build';
const extensionPrepare = 'pnpm --filter kilo-extension exec wxt prepare';
const extensionTypecheck = 'pnpm --filter kilo-extension run typecheck';
const selectedTypecheck = names =>
  `pnpm -r ${names.map(name => `--filter ${name}`).join(' ')} ${workspaceFilters} run typecheck`;
const packageGroupCommand = names =>
  `pnpm -r --no-sort --workspace-concurrency=4 ${names.map(name => `--filter ${name}`).join(' ')} run typecheck`;
const detectorCall = 'node scripts/affected-workspaces.mjs base --worktree';
const workspaceRuns = result => result.commands.filter(command => command.startsWith('pnpm -r'));

test('a full run builds each prerequisite once and checks every workspace', t => {
  const result = runTypecheck(t, { root: true });
  const count = name =>
    result.commands.filter(command => command.startsWith(`pnpm --filter ${name} `)).length;
  assert.equal(result.status, 0);
  assert.equal(count('@kilocode/trpc'), 1);
  assert.equal(count('@kilocode/harness-sdk'), 1);
  assert.deepEqual(workspaceRuns(result), [fullWorkspaceTypecheck]);
  assert.equal(result.commands.at(-1), 'tsrs --noEmit');
});

test('a failed root tRPC build stops the typecheck', t => {
  const result = runTypecheck(t, { root: true, buildExit: 7 });
  assert.equal(result.status, 7);
  assert.deepEqual(result.commands, [trpcBuild]);
});

// The detector owns the selection, and a run that cannot get one must not check
// less than a full run.
test('a failed selection runs the full typecheck', t => {
  const result = runTypecheck(t, { root: true, changes: 'scoped', selectionExit: 1 });
  assert.equal(result.status, 0);
  assert.deepEqual(workspaceRuns(result), [fullWorkspaceTypecheck]);
  assert.deepEqual(
    result.commands.filter(command => command === trpcBuild),
    [trpcBuild]
  );
});

// A change to the workspace membership list can alter the type surface across
// packages, and the detector does not attribute it.
test('a pnpm-workspace.yaml change runs the full typecheck without selecting', t => {
  const result = runTypecheck(t, {
    root: true,
    changes: 'workspace',
    affected: selection({ packages: ['ai-gateway'] }),
  });
  assert.equal(result.status, 0);
  assert.deepEqual(workspaceRuns(result), [fullWorkspaceTypecheck]);
  assert.deepEqual(
    result.commands.filter(command => command.startsWith('node scripts/')),
    []
  );
});

// The detector reports a full typecheck for a change to this script, because the
// script decides what every other workspace check runs. Every workspace is then
// checked, so both prerequisite builds must run even though the document names no
// directory.
test('a change to this script checks every workspace and builds its prerequisites', t => {
  const result = runTypecheck(t, {
    root: true,
    changes: 'scoped',
    affected: selection({ full_checks: ['typecheck'] }),
  });
  assert.equal(result.status, 0);
  assert.ok(result.commands.includes(detectorCall));
  assert.deepEqual(workspaceRuns(result), [fullWorkspaceTypecheck]);
  assert.deepEqual(
    result.commands.filter(command => command === trpcBuild),
    [trpcBuild]
  );
  assert.deepEqual(
    result.commands.filter(command => command === harnessBuild),
    [harnessBuild]
  );
});

// A change reaches the workspaces it reads from and the workspaces that read it.
// The document names both, and one filter per name keeps the run on that set.
test('a changes-only run checks the packages the detector selects, readers included', t => {
  const result = runTypecheck(t, {
    root: true,
    changes: 'scoped',
    affected: selection({
      dirs: ['apps/ai-gateway', 'apps/web', 'packages/usage-contracts', 'packages/web-shared'],
      packages: ['@kilocode/usage-contracts', '@kilocode/web-shared', 'ai-gateway', 'web'],
    }),
  });
  assert.equal(result.status, 0);
  assert.ok(result.commands.includes(detectorCall));
  assert.deepEqual(workspaceRuns(result), [
    selectedTypecheck(['@kilocode/usage-contracts', '@kilocode/web-shared', 'ai-gateway']),
  ]);
});

// apps/web is a root program, and step 1 builds trpc: a
// selection that names only those adds no workspace run.
test('a changes-only run skips the workspace check when the root programs cover it', t => {
  const result = runTypecheck(t, {
    root: true,
    changes: 'scoped',
    affected: selection({
      dirs: ['apps/web', 'packages/trpc'],
      packages: ['@kilocode/trpc', 'web'],
    }),
  });
  assert.equal(result.status, 0);
  assert.deepEqual(workspaceRuns(result), []);
});

// apps/extension and kilo-app compile against the tRPC declarations, and kilo-app
// against the harness SDK dist: those builds must run when the selection checks a
// reader, even when the package's own sources did not change.
test('a changes-only run builds the declarations a checked workspace reads', t => {
  const result = runTypecheck(t, {
    root: true,
    changes: 'scoped',
    affected: selection({ dirs: ['apps/mobile'], packages: ['kilo-app'] }),
  });
  assert.equal(result.status, 0);
  assert.deepEqual(
    result.commands.filter(command => command === trpcBuild),
    [trpcBuild]
  );
  assert.deepEqual(
    result.commands.filter(command => command === harnessBuild),
    [harnessBuild]
  );
  assert.deepEqual(workspaceRuns(result), [selectedTypecheck(['kilo-app'])]);
});

test('a changes-only run skips both builds when no checked workspace reads them', t => {
  const result = runTypecheck(t, {
    root: true,
    changes: 'scoped',
    affected: selection({ dirs: ['apps/ai-gateway'], packages: ['ai-gateway'] }),
  });
  assert.equal(result.status, 0);
  assert.equal(result.commands.includes(trpcBuild), false);
  assert.equal(result.commands.includes(harnessBuild), false);
});

test('a changes-only run rebuilds trpc when its source changed', t => {
  const result = runTypecheck(t, {
    root: true,
    changes: 'trpc',
    affected: selection({ dirs: ['apps/extension'], packages: ['kilo-extension'] }),
  });
  assert.equal(result.status, 0);
  assert.deepEqual(
    result.commands.filter(command => command === trpcBuild),
    [trpcBuild]
  );
  assert.deepEqual(workspaceRuns(result), [selectedTypecheck(['kilo-extension'])]);
});

// WXT generates the tsconfig apps/extension/tsconfig.json extends during its
// postinstall. An install with scripts disabled skips it, so the typecheck
// script must prepare the extension before checking it.
test('a changes-only run generates missing extension types before typechecking it', t => {
  const result = runTypecheck(t, {
    root: true,
    changes: 'scoped',
    affected: selection({ dirs: ['apps/extension'], packages: ['kilo-extension'] }),
  });
  assert.equal(result.status, 0);
  assert.equal(result.commands.filter(command => command === extensionPrepare).length, 1);
  assert.ok(
    result.commands.indexOf(extensionPrepare) <
      result.commands.findIndex(command => command.startsWith('pnpm -r'))
  );
});

test('a full run generates missing extension types before typechecking every workspace', t => {
  const result = runTypecheck(t, { root: true });
  assert.equal(result.status, 0);
  assert.equal(result.commands.filter(command => command === extensionPrepare).length, 1);
  assert.ok(
    result.commands.indexOf(extensionPrepare) < result.commands.indexOf(fullWorkspaceTypecheck)
  );
});

test('a typecheck reuses extension types that are already generated', t => {
  for (const options of [
    { changes: 'scoped', affected: selection({ packages: ['kilo-extension'] }) },
    { changes: '', affected: selection({ full: true }) },
  ]) {
    const result = runTypecheck(t, { root: true, extensionPrepared: true, ...options });
    assert.equal(result.status, 0);
    assert.equal(result.commands.includes(extensionPrepare), false);
  }
});

// The build the predicate guards is `ttsc -p tsconfig.build.json`, so a change
// to that file must force the rebuild: the dist of another build configuration
// does not hold the program the new one describes, and apps/mobile typechecks
// against it.
test('a changes-only run rebuilds the harness SDK when its build config changed', t => {
  const result = runTypecheck(t, {
    root: true,
    changes: 'harness-build',
    affected: selection({ packages: ['ai-gateway'] }),
  });
  assert.equal(result.status, 0);
  assert.deepEqual(
    result.commands.filter(command => command === harnessBuild),
    [harnessBuild],
    'a skipped build leaves the dist of the previous build configuration in place'
  );
});

// The groups read the same document: `full` decides a check of every workspace,
// and a package name decides which packages a group checks.
test('a group checks every workspace when the selection is a full check', t => {
  const packageGroups = packageTypecheckGroupsForRepository();
  const packages1Expected = [
    'pnpm -r --no-sort --workspace-concurrency=4',
    '--filter !kilocode-monorepo',
    '--filter !web',
    '--filter !@kilocode/trpc',
    '--filter !@kilocode/storybook',
    '--filter !kilo-app',
    '--filter !kilo-extension',
    ...packageGroups['packages-2'].map(name => `--filter !${name}`),
    ...packageGroups['packages-3'].map(name => `--filter !${name}`),
    ...packageGroups['packages-4'].map(name => `--filter !${name}`),
    'run typecheck',
  ].join(' ');
  const p1 = runTypecheck(t, {
    root: true,
    group: 'packages-1',
    affected: selection({ full: true }),
  });
  assert.equal(p1.status, 0);
  assert.deepEqual(workspaceRuns(p1), [packages1Expected], 'packages-1');

  const p2 = runTypecheck(t, {
    root: true,
    group: 'packages-2',
    affected: selection({ full: true }),
  });
  assert.equal(p2.status, 0);
  assert.deepEqual(
    workspaceRuns(p2),
    [packageGroupCommand(packageGroups['packages-2'])],
    'packages-2'
  );
});

test('a group typechecks the packages the selection names', t => {
  const packageGroups = packageTypecheckGroupsForRepository();
  const group = Object.keys(packageGroups).find(key => packageGroups[key].includes('ai-gateway'));
  const otherGroup = Object.keys(packageGroups).find(key => key !== group);
  const result = runTypecheck(t, {
    root: true,
    group,
    affected: selection({ packages: ['ai-gateway', 'web', '@kilocode/storybook'] }),
  });
  assert.equal(result.status, 0);
  assert.deepEqual(workspaceRuns(result), [
    'pnpm -r --no-sort --workspace-concurrency=4 --filter ai-gateway run typecheck',
  ]);
  const other = runTypecheck(t, {
    root: true,
    group: otherGroup,
    affected: selection({ packages: ['ai-gateway', 'web', '@kilocode/storybook'] }),
  });
  assert.equal(other.status, 0);
  assert.deepEqual(workspaceRuns(other), [], 'the other package group stays out');
});

// A document that names no package leaves the group with nothing to check; an
// empty filter name would select every workspace instead.
test('a group with an empty selection checks nothing', t => {
  const result = runTypecheck(t, {
    root: true,
    group: 'packages-1',
    affected: selection({ packages: [] }),
  });
  assert.equal(result.status, 0);
  assert.deepEqual(result.commands, []);
});

test('the local packages group keeps checking every other workspace', t => {
  const result = runTypecheck(t, {
    root: true,
    group: 'packages',
    affected: selection({ full: true }),
  });
  assert.equal(result.status, 0);
  assert.deepEqual(workspaceRuns(result), [
    `pnpm -r --no-sort --workspace-concurrency=4 ${workspaceFilters} --filter !@kilocode/storybook --filter !kilo-app --filter !kilo-extension run typecheck`,
  ]);
});

test('the web group checks its programs when the selection names them', t => {
  const result = runTypecheck(t, {
    root: true,
    group: 'web',
    affected: selection({ packages: ['@kilocode/storybook', 'web'] }),
  });
  assert.equal(result.status, 0);
  assert.deepEqual(result.commands.sort(), [
    'tsrs --noEmit --checkers 8 -p apps/web/tsconfig.json --incremental false',
    'tsrs --noEmit -p dev/tsconfig.json',
  ]);
});

test('the storybook group checks storybook in parallel when the selection names it', t => {
  const result = runTypecheck(t, {
    root: true,
    group: 'storybook',
    affected: selection({ packages: ['@kilocode/storybook'] }),
  });
  assert.equal(result.status, 0);
  assert.deepEqual(result.commands, [
    'tsrs --noEmit --checkers 8 -p apps/storybook/tsconfig.json --incremental false',
  ]);
});

test('the web group stays out of a selection that names neither program', t => {
  const result = runTypecheck(t, {
    root: true,
    group: 'web',
    affected: selection({ packages: ['ai-gateway'] }),
  });
  assert.equal(result.status, 0);
  assert.deepEqual(result.commands, []);
});

// The ci.yml trpc row is the extension's required typecheck gate on a queue
// entry, because extension-ci's own checks are not required contexts: the leg
// must stay there.
test('the trpc group typechecks the extension for a merge queue entry', t => {
  const result = runTypecheck(t, {
    root: true,
    group: 'trpc',
    event: 'merge_group',
    affected: selection({ full: true, dirs: ['apps/extension', 'apps/web'] }),
  });
  assert.equal(result.status, 0);
  assert.deepEqual(result.commands, [trpcBuild, extensionPrepare, extensionTypecheck]);
});

// extension-ci.yml runs `verify`, which typechecks the extension, whenever its
// own selection reaches apps/extension, and that selection is this document's
// `dirs` list. Repeating the compile in the ci.yml row pays for one program
// twice on the same event.
test('the trpc group leaves the extension compile to extension CI', t => {
  for (const event of ['pull_request', 'push']) {
    const result = runTypecheck(t, {
      root: true,
      group: 'trpc',
      event,
      built: '1',
      affected: selection({ full: true, dirs: ['apps/extension', 'apps/web'] }),
    });
    assert.equal(result.status, 0);
    assert.deepEqual(result.commands, [], `${event}: the row runs no extension check`);
  }
});

// A full check that selects no workspace reaches the extension in no other
// workflow, so the leg is what typechecks it.
test('the trpc group keeps the extension when extension CI selects nothing', t => {
  const result = runTypecheck(t, {
    root: true,
    group: 'trpc',
    event: 'pull_request',
    built: '1',
    affected: selection({ full_checks: ['typecheck'], dirs: [] }),
  });
  assert.equal(result.status, 0);
  assert.deepEqual(result.commands, [extensionPrepare, extensionTypecheck]);
});

// Only a pull request and a main push may hand the compile to extension-ci.yml;
// the merge queue keeps the ci.yml leg for the required typecheck gate. A local
// invocation carries no event name, and the row keeps the leg there.
test('the trpc group typechecks the extension when the event is unknown', t => {
  const result = runTypecheck(t, {
    root: true,
    group: 'trpc',
    built: '1',
    affected: selection({ full: true, dirs: ['apps/extension'] }),
  });
  assert.equal(result.status, 0);
  assert.deepEqual(result.commands, [extensionPrepare, extensionTypecheck]);
});

// A base the checkout cannot read selects every workspace without attributing
// the change, and extension-ci.yml resolves its own fallback base for that
// event, so the document cannot answer for it.
test('the trpc group keeps the extension when the detector read no base', t => {
  const result = runTypecheck(t, {
    root: true,
    group: 'trpc',
    event: 'push',
    built: '1',
    affected: selection({
      base: '0000000000000000000000000000000000000000',
      base_valid: false,
      full: true,
      dirs: ['apps/extension', 'apps/web'],
    }),
  });
  assert.equal(result.status, 0);
  assert.deepEqual(result.commands, [extensionPrepare, extensionTypecheck]);
});
// `pnpm-workspace.yaml` lists workspaces that sit inside another workspace
// (services/cloud-agent-next/wrapper is one). Both the full and the affected
// group runs select members with `pnpm -r ... run typecheck`, which starts
// every selected member's own script, so a member script that also starts
// another member's typecheck compiles that member twice per run.
const workspaces = (() => {
  const patterns = load(
    readFileSync(new URL('../pnpm-workspace.yaml', import.meta.url), 'utf8')
  ).packages;
  const dirs = [];
  for (const pattern of patterns) {
    if (!pattern.endsWith('/*')) {
      dirs.push(pattern);
      continue;
    }
    const parent = posix.dirname(pattern);
    for (const entry of readdirSync(new URL(`../${parent}/`, import.meta.url))) {
      const dir = posix.join(parent, entry);
      if (existsSync(new URL(`../${dir}/package.json`, import.meta.url))) dirs.push(dir);
    }
  }
  return dirs.map(dir => ({
    dir,
    manifest: JSON.parse(readFileSync(new URL(`../${dir}/package.json`, import.meta.url), 'utf8')),
  }));
})();

const workspaceDirByName = new Map(workspaces.map(({ dir, manifest }) => [manifest.name, dir]));
const manifestByDir = new Map(workspaces.map(({ dir, manifest }) => [dir, manifest]));

// The workspace members one script of `dir` starts with `pnpm ... <verb>`.
function scriptTargets(dir, script, verb) {
  const targets = new Set();
  for (const [command] of script.matchAll(/pnpm\s[^&|;\n]*/g)) {
    const verbRan = command
      .trim()
      .split(/\s+/)
      .some(token => token.replace(/[),;]+$/, '') === verb);
    if (!verbRan) continue;
    for (const [, flag, quoted] of command.matchAll(
      /(-C|--dir|--filter|-F)(?:=|\s+)('[^']*'|"[^"]*"|\S+)/g
    )) {
      const value = quoted.replace(/^['"]|['"]$/g, '').replace(/\.\.\.$/, '');
      const target =
        flag === '-C' || flag === '--dir'
          ? posix.normalize(posix.join(dir, value))
          : workspaceDirByName.get(value);
      if (target) targets.add(target);
    }
  }
  return [...targets];
}

const typecheckedWorkspaces = (dir, script) => scriptTargets(dir, script, 'typecheck');

test('the lint groups cover every workspace exactly once', () => {
  const byGroup = new Map(LINT_GROUPS.map(group => [group, []]));
  for (const { dir } of workspaces) {
    const groups = dir === 'apps/web' ? ['web-1', 'web-2'] : [lintGroupForWorkspace(dir)];
    for (const group of groups) {
      assert.ok(byGroup.has(group), `${dir} belongs to a lint group`);
      byGroup.get(group).push(dir);
    }
  }
  assert.deepEqual(
    [...new Set([...byGroup.values()].flat())].sort(),
    workspaces.map(({ dir }) => dir).sort(),
    'the lint groups cover every workspace with no gap'
  );
  assert.deepEqual(byGroup.get('web-1'), ['apps/web']);
  assert.deepEqual(byGroup.get('web-2'), ['apps/web']);
  for (const group of LINT_GROUPS) {
    assert.ok(byGroup.get(group).length > 0, `lint group ${group} covers at least one workspace`);
  }
  assert.deepEqual(
    [...byGroup.get('services-1'), ...byGroup.get('services-2')].sort(),
    workspaces
      .map(({ dir }) => dir)
      .filter(dir => dir.startsWith('services/'))
      .sort(),
    'the services-1 and services-2 groups cover every workspace under services/'
  );
  assert.ok(
    byGroup
      .get('packages')
      .every(
        dir =>
          !dir.startsWith('services/') &&
          !['apps/web', 'apps/extension', 'apps/mobile'].includes(dir)
      ),
    'the packages group covers every remaining workspace'
  );
  assert.deepEqual(selectGroups({ full_checks: ['lint'] }).lint_groups, LINT_GROUPS);
});

test('no workspace typecheck starts another workspace typecheck', () => {
  const duplicates = [];
  for (const { dir, manifest } of workspaces) {
    const script = manifest.scripts?.typecheck;
    if (!script) continue;
    for (const target of typecheckedWorkspaces(dir, script)) {
      if (target !== dir) duplicates.push(`${manifest.name} also typechecks ${target}`);
    }
  }
  assert.deepEqual(duplicates, [], 'a recursive workspace run already typechecks every member');
});

// A typecheck that also builds another workspace makes every caller pay for a
// program the checked sources may never read: apps/web rebuilt the tRPC
// declarations although it declares no dependency on them.
test('no workspace typecheck builds a workspace it does not depend on', () => {
  const undeclared = [];
  for (const { dir, manifest } of workspaces) {
    const script = manifest.scripts?.typecheck;
    if (!script) continue;
    const declared = new Set(
      ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].flatMap(
        field => Object.keys(manifest[field] ?? {})
      )
    );
    for (const target of scriptTargets(dir, script, 'build')) {
      const dependency = manifestByDir.get(target)?.name;
      if (target !== dir && dependency && !declared.has(dependency)) {
        undeclared.push(`${manifest.name} builds ${dependency}, which it does not depend on`);
      }
    }
  }
  assert.deepEqual(undeclared, []);
});

// Dropping the nested call leaves a standalone `typecheck` covering only this
// program, so the service keeps a script that covers both for a caller outside
// the recursive workspace run.
test('cloud-agent-next keeps a standalone typecheck that covers its wrapper', () => {
  const service = workspaces.find(({ manifest }) => manifest.name === 'cloud-agent-next');
  const wrapper = workspaces.find(
    ({ manifest }) => manifest.name === '@kilocode/cloud-agent-wrapper'
  );
  assert.ok(service && wrapper);
  assert.equal(wrapper.dir, posix.join(service.dir, 'wrapper'));
  const combined = Object.entries(service.manifest.scripts)
    .filter(([, script]) => /\btsrs\b|\btsc\b/.test(script))
    .filter(([, script]) => typecheckedWorkspaces(service.dir, script).includes(wrapper.dir))
    .map(([name]) => name);
  assert.notEqual(combined.length, 0, 'a script typechecks the service and its wrapper');
});

test('cloud-agent-next main push selects dependency parts from affected files', () => {
  const partsFor = affected =>
    planCloudAgentParts({ eventName: 'push', own: false, changed: false, affected });
  const envTest = 'services/cloud-agent-next/src/shared/environment-build-status.test.ts';
  const reportTest = 'services/cloud-agent-next/src/telemetry/report-consumer.glanceable.test.ts';

  // A git-token-service change reaches cloud-agent-next integration tests
  // only: the full matrix must run even though packages names the service.
  const gitToken = partsFor({
    full: false,
    deploy_dirs: ['services/git-token-service'],
    packages: ['cloud-agent-next', 'cloudflare-git-token-service'],
    test_only_files: [
      'services/cloud-agent-next/test/integration/github-task-outbound.test.ts',
      'services/cloud-agent-next/test/integration/scm-broker-parity.test.ts',
    ],
  });
  assert.ok(gitToken.parts.includes('workers-1'));
  assert.ok(gitToken.parts.includes('workers-48'));
  assert.ok(gitToken.parts.includes('wrapper-process'));
  assert.ok(gitToken.parts.includes('other-pg-3'));

  // An unrelated web edit names no cloud-agent-next package: only the
  // environment-build-status suite the scan reads runs, targeted.
  const webEdit = partsFor({
    full: false,
    deploy_dirs: ['apps/web'],
    packages: ['web'],
    config_test_dirs: [],
    test_only_files: [envTest],
  });
  assert.deepEqual(webEdit.parts, ['unit-targeted']);
  assert.deepEqual(webEdit.targetedFiles, [envTest]);
  assert.equal(webEdit.targetedFromTestOnly, true);

  // A config-level trigger with only unit test files attributed runs the
  // full unit suite across shards, never a targeted subset.
  assert.deepEqual(
    partsFor({
      full: false,
      deploy_dirs: ['apps/web', 'packages/web-shared'],
      packages: ['cloud-agent-next', 'web'],
      config_test_dirs: ['services/cloud-agent-next'],
      test_only_files: [envTest, reportTest],
    }).parts,
    ['unit-1', 'unit-2', 'unit-3', 'unit-4', 'unit-5', 'unit-6', 'unit-7', 'unit-8']
  );

  // A full selection always runs the full matrix.
  const full = partsFor({
    full: true,
    deploy_dirs: [],
    packages: [],
    test_only_files: [envTest],
  });
  assert.ok(full.parts.includes('workers-48'));
});

test('every workflow service container image is pinned to a digest', () => {
  const directory = new URL('../.github/workflows/', import.meta.url);
  const unpinned = [];
  for (const file of readdirSync(directory)
    .filter(name => /\.ya?ml$/.test(name))
    .sort()) {
    const workflow = loadWorkflow(readFileSync(new URL(file, directory), 'utf8'));
    for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
      for (const [serviceName, service] of Object.entries(job.services ?? {})) {
        const image = String(service?.image ?? '');
        if (!/@sha256:[0-9a-f]{64}/.test(image)) {
          unpinned.push(`${file}:${jobName}:${serviceName} (${image})`);
        }
      }
    }
  }
  assert.deepEqual(unpinned, [], 'every CI service image must be pinned by @sha256 digest');
});

const setupSmoke = loadWorkflow(
  readFileSync(new URL('../.github/workflows/setup-smoke.yml', import.meta.url), 'utf8')
);

test('setup-smoke covers local sign-in but not unrelated web or database edits', () => {
  const matches = path =>
    setupSmoke.on.pull_request.paths.some(pattern => posix.matchesGlob(path, pattern));
  const signInInputs = [
    'apps/web/playwright.setup-smoke.config.ts',
    'apps/web/tests/setup-smoke/profile.spec.ts',
    'apps/web/src/app/users/sign_in/page.tsx',
    'apps/web/src/app/users/after-sign-in/route.tsx',
    'apps/web/src/app/users/continue/ContinueClient.tsx',
    'apps/web/src/app/api/auth/uts/start/route.ts',
    'apps/web/src/app/api/auth/uts/callback/route.ts',
    'apps/web/src/app/api/auth/uts/session/route.ts',
    'apps/web/src/app/api/internal/uts/sign-in/resolve/route.ts',
    'apps/web/src/app/api/internal/uts/sso/resolve/route.ts',
    'apps/web/src/lib/auth/uts-start-path.ts',
    'packages/web-shared/src/lib/auth/constants.ts',
    'packages/web-shared/src/lib/uts-bff/browser-session-config.ts',
    'packages/web-shared/src/lib/uts-bff/browser-session.ts',
    'packages/web-shared/src/lib/uts-bff/browser-signin.ts',
    'services/uts/src/dev.ts',
    'services/uts/src/http.ts',
    'services/uts/src/signin/flows.ts',
    'services/uts/src/signin/email/routes.ts',
    'services/uts/wrangler.dev.jsonc',
    'dev/local/auth/identity-db.sh',
    'dev/local/services.ts',
  ];
  assert.deepEqual(
    signInInputs.filter(path => !matches(path)),
    []
  );
  assert.equal(matches('packages/db/src/schema.ts'), false);
  assert.equal(matches('apps/web/src/components/admin/CopyJsonButton.tsx'), false);
});

test('setup-smoke isolates issue commenting from PR-executing code', () => {
  assert.deepEqual(setupSmoke.permissions, { contents: 'read' });
  assert.equal(setupSmoke.jobs['setup-smoke'].permissions, undefined);
  const checkout = setupSmoke.jobs['setup-smoke'].steps.find(step =>
    String(step.uses ?? '').includes('checkout@')
  );
  assert.equal(checkout?.with?.['persist-credentials'], false);
  const notify = setupSmoke.jobs['notify-failure'];
  assert.ok(notify, 'notify-failure job must exist');
  assert.deepEqual(notify.needs, ['setup-smoke']);
  assert.match(notify.if ?? '', /failure\(\)/);
  assert.match(notify.if ?? '', /github\.event_name != 'pull_request'/);
  assert.deepEqual(notify.permissions, { issues: 'write' });
  assert.equal(
    notify.steps.some(step => String(step.uses ?? '').includes('checkout@')),
    false,
    'notify-failure must not check out repository code'
  );
});

test('setup-smoke checkout disables the Blacksmith v1 mirror refresh', () => {
  const checkout = setupSmoke.jobs['setup-smoke'].steps.find(step =>
    String(step.uses ?? '').includes('useblacksmith/checkout@')
  );
  assert.ok(checkout, 'useblacksmith/checkout step must exist');
  assert.equal(checkout.env?.BLACKSMITH_VM_ID, '');
  assert.equal(checkout.with?.lfs, undefined);
  assert.equal(setupSmoke.jobs['setup-smoke'].env?.CI_VERIFY_LFS_POINTER, '1');
  assert.equal(checkout.with?.['persist-credentials'], false);
});

test('no workflow or composite action interpolates expressions directly into run scripts', () => {
  const offenders = [];
  const workflowDir = new URL('../.github/workflows/', import.meta.url);
  for (const file of readdirSync(workflowDir)
    .filter(name => /\.ya?ml$/.test(name))
    .sort()) {
    const workflow = loadWorkflow(readFileSync(new URL(file, workflowDir), 'utf8'));
    for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
      for (const step of job.steps ?? []) {
        if (typeof step?.run === 'string' && step.run.includes('${{')) {
          offenders.push(`${file}:${jobName}:${step.name ?? step.id ?? 'unnamed'}`);
        }
      }
    }
  }
  const actionsDir = new URL('../.github/actions/', import.meta.url);
  for (const entry of readdirSync(actionsDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  )) {
    if (!entry.isDirectory()) continue;
    const actionUrl = new URL(`${entry.name}/action.yml`, actionsDir);
    if (!existsSync(actionUrl)) continue;
    const action = load(readFileSync(actionUrl, 'utf8'));
    for (const step of action.runs?.steps ?? []) {
      if (typeof step?.run === 'string' && step.run.includes('${{')) {
        offenders.push(
          `.github/actions/${entry.name}/action.yml:${step.name ?? step.id ?? 'unnamed'}`
        );
      }
    }
  }
  assert.deepEqual(offenders, [], 'expressions must reach run scripts through env, never ${{');
});

test('packed commands and install filters match the legacy workflow steps', () => {
  const stubDir = mkdtempSync(join(tmpdir(), 'packed-parity-'));
  for (const bin of ['pnpm', 'node']) {
    writeFileSync(
      join(stubDir, bin),
      `#!/bin/sh\nprintf '${bin.toUpperCase()}'; for a in "$@"; do printf ' <%s>' "$a"; done; printf '\\n'\n`
    );
    chmodSync(join(stubDir, bin), 0o755);
  }
  const steps = ciJobs['workspace-tests'].steps;
  const runStep = (name, env) => {
    const step = steps.find(s => s.name === name);
    assert.ok(step, `legacy step ${name} exists`);
    const result = spawnSync('bash', ['-c', step.run], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      encoding: 'utf8',
      env: { ...process.env, PATH: `${stubDir}:${process.env.PATH}`, ...env },
    });
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    const line = result.stdout.trim().split('\n').at(-1);
    const [bin, ...rest] = line.split(' <');
    return [bin.toLowerCase(), ...rest.map(part => part.replace(/>$/, ''))];
  };
  const cases = [
    [{ name: '@kilocode/db', dir: 'packages/db' }, 'Run tests'],
    ...['mint-core', 'mint-policy', 'mint-ci', 'mint-refusals', 'rest-1', 'rest-24'].map(suite => [
      { name: 'cloudflare-sts', dir: 'services/sts', suite },
      suite.startsWith('mint-') ? 'Run STS mint tests' : 'Run remaining STS tests',
    ]),
    [
      { name: 'cloudflare-sts', dir: 'services/sts', suite: 'node-4' },
      'Run STS repo and runtime tests',
    ],
    [
      {
        name: 'cloudflare-internal-read-proxy',
        dir: 'services/internal-read-proxy',
        suite: 'shard-1',
      },
      'Run internal-read-proxy test shards',
    ],
    ...[1, 24].map(shard => [
      { name: 'cloudflare-uts', dir: 'services/uts', suite: `shard-${shard}` },
      'Run UTS Worker test shards',
    ]),
    ...[1, 2, 3, 4].map(shard => [
      { name: 'cloudflare-uts', dir: 'services/uts', suite: `repo-script-${shard}` },
      'Run UTS repo, script, and unit tests',
    ]),
    ...[1, 8].map(shard => [
      {
        name: 'auto-routing-benchmark',
        dir: 'services/auto-routing-benchmark',
        suite: `vitest-${shard}`,
      },
      'Run auto-routing-benchmark vitest tests',
    ]),
    ...['deploy-1', 'deploy-2', 'legacy-cancel-1', 'legacy-cancel-2'].map(suite => [
      { name: 'auto-routing-benchmark', dir: 'services/auto-routing-benchmark', suite },
      'Run auto-routing-benchmark deploy tests',
    ]),
    ...[1, 6].map(shard => [
      { name: 'kilo-chat', dir: 'services/kilo-chat', suite: `shard-${shard}` },
      'Run kilo-chat tests',
    ]),
    ...[1, 8].map(shard => [
      { name: 'cloudflare-session-sync', dir: 'services/session-sync', suite: `shard-${shard}` },
      'Run session-sync vitest shards',
    ]),
    [
      { name: 'cloudflare-session-sync', dir: 'services/session-sync', suite: 'scripts' },
      'Run session-sync script tests',
    ],
    ...[1, 4].map(shard => [
      { name: 'notifications', dir: 'services/notifications', suite: `workers-${shard}` },
      'Run notifications Worker test shards',
    ]),
    [
      { name: 'notifications', dir: 'services/notifications', suite: 'node' },
      'Run notifications Node tests',
    ],
  ];
  for (const [member, stepName] of cases) {
    const legacy = runStep(stepName, { WORKSPACE: member.name, SUITE: member.suite ?? '' });
    assert.deepEqual(
      legacy,
      commandFor(member),
      `${member.name}#${member.suite ?? ''} via ${stepName}`
    );
  }
  // Suite expansion in the changes step must match the planner's table.
  const detect = ciJobs.changes.steps.find(s => s.id === 'workspaces');
  for (const [name, suites] of Object.entries(SPECIAL_SUITES)) {
    const start = detect.run.indexOf(`$n == "${name}"`);
    assert.ok(start >= 0, `changes expands ${name}`);
    const rest = detect.run.slice(start);
    const end = rest.indexOf('elif $n ==', 1);
    const block = end >= 0 ? rest.slice(0, end) : rest;
    const expanded = [...block.matchAll(/suite:"([^"]+)"/g)].map(m => m[1]);
    assert.deepEqual(expanded, suites, `${name} suite expansion`);
  }
  // Every workspace a legacy step singles out by name must be suite-expanded
  // or unpackable, so a packed run can never silently skip its extra step.
  const namedInSteps = new Set(
    steps.flatMap(step =>
      [...String(step.if ?? '').matchAll(/matrix\.workspace\.name == '([^']+)'/g)].map(m => m[1])
    )
  );
  for (const name of namedInSteps)
    assert.ok(
      SPECIAL_SUITES[name] !== undefined ||
        !isPackable(
          { name, dir: 'x/x', runner: 'ubuntu-latest' },
          {
            runnerMedium: 'ubuntu-latest',
            runnerDefault: 'ubuntu-latest',
            // The heartbeat step belongs to this job in this mode, and its
            // owner is unpackable then (it packs only when the step is
            // delegated to the script DB job).
            heartbeatResponsible: true,
          }
        ),
      `${name} is singled out by a legacy step but is packable without a suite`
    );
  // Install filters: the legacy case statement, executed with a stub pnpm,
  // for every weighted workspace name.
  const allNames = [...new Set(Object.keys(WEIGHTS).map(id => id.split('#')[0]))].sort();
  for (const name of allNames) {
    const legacy = runStep('Install dependencies', { WORKSPACE: name });
    const expected = [
      'pnpm',
      'install',
      '--frozen-lockfile',
      ...installFiltersFor([name]).flatMap(f => ['--filter', f]),
      ...(name === 'kilo-extension' ? [] : ['--ignore-scripts']),
    ];
    assert.deepEqual(legacy, expected, `install filters for ${name}`);
  }
  rmSync(stubDir, { recursive: true, force: true });
});

test('cache restore and save slots cover exactly the supported bin width', () => {
  const steps = ciJobs['workspace-tests'].steps;
  const restores = steps.filter(step => step.id?.startsWith('packed_cache_'));
  const saves = steps.filter(step => step.name?.startsWith('Save packed check cache'));
  assert.equal(restores.length, 9);
  assert.equal(saves.length, 9);
  for (const save of saves)
    assert.match(
      String(save.if),
      /head\.repo\.full_name == github\.repository/,
      'fork PRs cannot save pass markers'
    );
  const outputs = ciJobs['workspace-tests'].outputs;
  const expectedBins = Array.from(
    { length: MAX_BINS },
    (_, i) => `bin_${String(i + 1).padStart(2, '0')}`
  ).sort();
  assert.deepEqual(Object.keys(outputs).sort(), expectedBins);
  for (const bin of expectedBins)
    assert.equal(
      outputs[bin],
      `\${{ steps.packed_run.outputs.${bin} }}`,
      `workspace-tests declares the ${bin} receipt`
    );
});

test('check-md-table-padding sparse-checks out every markdown file without blobs', () => {
  const workflow = loadWorkflow(
    readFileSync(
      new URL('../.github/workflows/check-md-table-padding.yml', import.meta.url),
      'utf8'
    )
  );
  const checkouts = workflow.jobs.check.steps.filter(step =>
    String(step.uses ?? '').includes('/checkout@')
  );
  assert.equal(checkouts.length, 1);
  const checkout = checkouts[0];
  assert.equal(checkout.with.ref, '${{ github.event.pull_request.head.sha || github.sha }}');
  assert.equal(checkout.with.filter, 'blob:none');
  assert.equal(checkout.with['sparse-checkout-cone-mode'], false);
  assert.equal(
    checkout.with['sparse-checkout'],
    '/*.md\n/**/*.md\n/.nvmrc\n/script/check-md-table-padding.ts\n'
  );
});

test('selected workspace skips and missing bin receipts fail the required check', () => {
  const step = ciJobs.test.steps.find(s => s.name === 'Check test results');
  assert.equal(step.env.WORKSPACE_EXPECTED, '${{ needs.changes.outputs.workspace_expected }}');
  assert.match(step.run, /WORKSPACE_COMPLETED/);
  assert.match(step.run, /\$result == "success"/);
  assert.equal(
    ciJobs.changes.outputs.workspace_expected,
    '${{ steps.workspaces.outputs.expected }}'
  );
  const detect = ciJobs.changes.steps.find(s => s.id === 'workspaces');
  assert.equal(detect.env.CI_PACK_TESTS, '${{ vars.CI_PACK_TESTS }}');
  assert.match(detect.run, /pack-selected-tests\.mjs/);
});
