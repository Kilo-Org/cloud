import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const WORKFLOW = readFileSync(
  new URL('../../.github/workflows/infra-apply.yml', import.meta.url),
  'utf8'
);
const EXCHANGE = 'uses: ./.github/actions/vercel-oidc-token';
const TOKEN_RECEIVER = /steps\.vercel_oidc\w*\.outputs/;

function jobSection(name) {
  const marker = `\n  ${name}:\n`;
  const start = WORKFLOW.indexOf(marker);
  assert.notEqual(start, -1, `missing job: ${name}`);
  const rest = WORKFLOW.slice(start + 1);
  const next = [...rest.matchAll(/^  [a-z][a-z0-9_-]*:\n/gm)]
    .map(match => match.index)
    .find(index => index > 0);
  return rest.slice(0, next ?? rest.length);
}

function stepsOf(section) {
  return section.split(/^(?= {6}- name: )/m).slice(1);
}

function stepIndex(steps, name) {
  const index = steps.findIndex(step => step.startsWith(`      - name: ${name}\n`));
  assert.notEqual(index, -1, `missing step: ${name}`);
  return index;
}

test('apply job exchanges a fresh Vercel token directly before plan and apply', () => {
  const steps = stepsOf(jobSection('apply'));
  const cases = [
    ['Plan and report', 'vercel_oidc', "if: inputs.root == 'infra/vercel'"],
    [
      'Apply plan',
      'vercel_oidc_apply',
      "if: inputs.mode == 'apply' && inputs.root == 'infra/vercel'",
    ],
  ];
  for (const [name, id, condition] of cases) {
    const index = stepIndex(steps, name);
    const exchange = steps[index - 1];
    assert.ok(exchange.includes(EXCHANGE), `${name} needs an exchange directly before it`);
    assert.ok(exchange.includes(`id: ${id}\n`));
    assert.ok(exchange.includes(`${condition}\n`));
    assert.ok(steps[index].includes(`VERCEL_API_TOKEN: \${{ steps.${id}.outputs.token }}\n`));
  }
  const receivers = steps.filter(step => TOKEN_RECEIVER.test(step));
  assert.deepEqual(receivers, [
    steps[stepIndex(steps, 'Plan and report')],
    steps[stepIndex(steps, 'Apply plan')],
  ]);
  assert.equal(steps.filter(step => step.includes(EXCHANGE)).length, 2);
});

test('drift job exchanges a Vercel token only for a listed Vercel root plan', () => {
  const steps = stepsOf(jobSection('drift'));
  const planIndex = stepIndex(steps, 'Plan each drift root');
  const exchange = steps[planIndex - 1];
  assert.ok(exchange.includes(EXCHANGE));
  assert.ok(exchange.includes('id: vercel_oidc\n'));
  assert.ok(exchange.includes("if: contains(env.INFRA_DRIFT_ROOTS, 'infra/vercel')\n"));
  assert.ok(exchange.includes('continue-on-error: true\n'));
  assert.ok(exchange.includes('policy-id: pol_e9e54193-ff42-4911-98f3-2243f5588bbb\n'));
  assert.ok(
    steps[planIndex].includes('VERCEL_API_TOKEN: ${{ steps.vercel_oidc.outputs.token }}\n')
  );
  const receivers = steps.filter(step => TOKEN_RECEIVER.test(step));
  assert.deepEqual(receivers, [steps[planIndex]]);
  assert.equal(steps.filter(step => step.includes(EXCHANGE)).length, 1);
});

const TOKENS = {
  CLOUDFLARE_API_TOKEN: 'cloudflare-test-token',
  VERCEL_API_TOKEN: 'vercel-test-token',
};

/** Runs the script of the drift plan step with a stub `node` that records what each root receives. */
function runDriftPlan(tokens) {
  const steps = stepsOf(jobSection('drift'));
  const script = steps[stepIndex(steps, 'Plan each drift root')]
    .split('        run: |\n')[1]
    .replace(/^ {10}/gm, '');
  const roots = /INFRA_DRIFT_ROOTS: \|\n((?: {4}\S+\n)+)/.exec(WORKFLOW)[1].replace(/^ {4}/gm, '');
  const dir = mkdtempSync(join(tmpdir(), 'infra-drift-test-'));
  try {
    const bin = join(dir, 'bin');
    const seen = join(dir, 'seen');
    mkdirSync(bin);
    mkdirSync(seen);
    writeFileSync(
      join(bin, 'node'),
      `#!/usr/bin/env bash
{ env; printf '%s\\n' "$@"; } > "$SEEN/\${4//\\//-}"
if [[ "$1" == *"inventory.mjs"* ]]; then
  if [ -z "\${CLOUDFLARE_API_TOKEN:-}" ]; then
    printf 'inventory d1 unchecked error=missing_token\\ninventory kv unchecked error=missing_token\\ninventory r2 unchecked error=missing_token\\ninventory queues unchecked error=missing_token\\ninventory hyperdrive unchecked error=missing_token\\ninventory r2-retention unchecked error=missing_token\\n'
  else
    printf 'inventory d1 clean undeclared=0\\ninventory kv clean undeclared=0\\ninventory r2 clean undeclared=0\\ninventory queues clean undeclared=0\\ninventory hyperdrive clean undeclared=0\\ninventory r2-retention clean mismatches=0\\n'
  fi
  exit \${INVENTORY_CODE:-0}
else
  printf 'root: %s\\nstate: clean\\ncounts: import=0\\nnot in plan: 1\\nrestapi_object.f: update [etag]\\n' "$4"
fi
`,
      { mode: 0o755 }
    );
    const output = join(dir, 'output');
    const result = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        RUNNER_TEMP: dir,
        GITHUB_OUTPUT: output,
        INFRA_DRIFT_ROOTS: roots,
        SEEN: seen,
        ...tokens,
      },
    });
    const received = {};
    for (const root of roots.trim().split('\n')) {
      let text = null;
      try {
        text = readFileSync(join(seen, root.replaceAll('/', '-')), 'utf8');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      received[root] =
        text === null ? 'not planned' : Object.values(TOKENS).filter(token => text.includes(token));
    }
    return {
      status: result.status,
      log: result.stdout + result.stderr,
      summary: readFileSync(output, 'utf8').split('\n').slice(1, -2),
      received,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const INV_CLEAN_LINES = [
  'inventory d1 clean undeclared=0',
  'inventory kv clean undeclared=0',
  'inventory r2 clean undeclared=0',
  'inventory queues clean undeclared=0',
  'inventory hyperdrive clean undeclared=0',
  'inventory r2-retention clean mismatches=0',
];
const INV_UNCHECKED_LINES = INV_CLEAN_LINES.map(l =>
  l.replace(/clean (undeclared|mismatches)=0/, 'unchecked error=missing_token')
);

test('drift plan gives each provider token only to its own root', () => {
  const run = runDriftPlan(TOKENS);
  assert.equal(run.status, 0, run.log);
  assert.deepEqual(run.received, {
    'infra/gcp': [],
    'infra/vercel': [TOKENS.VERCEL_API_TOKEN],
    infra: [TOKENS.CLOUDFLARE_API_TOKEN],
  });
  for (const token of Object.values(TOKENS)) assert.equal(run.log.includes(token), false);
  assert.ok(run.log.includes('not in plan: 1\nrestapi_object.f: update [etag]\n'));
  assert.deepEqual(run.summary, [
    'infra/gcp clean import=0',
    'infra/vercel clean import=0',
    'infra clean import=0',
    ...INV_CLEAN_LINES,
  ]);
});

test('a non-zero inventory exit fails the job even when all roots are clean', () => {
  const run = runDriftPlan({ ...TOKENS, INVENTORY_CODE: '2' });
  assert.equal(run.status, 1, run.log);
  assert.deepEqual(run.summary, [
    'infra/gcp clean import=0',
    'infra/vercel clean import=0',
    'infra clean import=0',
    ...INV_CLEAN_LINES,
  ]);
});

test('a missing provider token leaves only its own root unchecked and fails the job', () => {
  const cases = [
    ['CLOUDFLARE_API_TOKEN', 'infra', 'missing_cloudflare_token'],
    ['VERCEL_API_TOKEN', 'infra/vercel', 'missing_vercel_token'],
  ];
  for (const [name, root, error] of cases) {
    const run = runDriftPlan({ ...TOKENS, [name]: '' });
    assert.equal(run.status, 1);
    assert.equal(run.received[root], 'not planned');
    assert.ok(run.log.includes(`error: ${error}\n`));
    assert.deepEqual(run.summary, [
      ...['infra/gcp', 'infra/vercel', 'infra'].map(name =>
        name === root ? `${name} unchecked -` : `${name} clean import=0`
      ),
      ...(root === 'infra' ? INV_UNCHECKED_LINES : INV_CLEAN_LINES),
    ]);
  }
});

test('drift job mints one Cloudflare token for the plan step and always revokes it', () => {
  const steps = stepsOf(jobSection('drift'));
  const mint = stepIndex(steps, 'Mint read-only Cloudflare token from STS');
  const plan = stepIndex(steps, 'Plan each drift root');
  const revoke = stepIndex(steps, 'Revoke STS token');
  assert.ok(mint < plan);
  assert.equal(revoke, plan + 1);
  assert.ok(steps[mint].includes('        id: sts\n        continue-on-error: true\n'));
  assert.ok(steps[mint].includes('run: bash scripts/ci/sts-deploy-token.sh mint\n'));
  assert.equal(
    steps[revoke].trimEnd(),
    `      - name: Revoke STS token
        if: always() && steps.sts.outputs.token_id != ''
        env:
          STS_ENVIRONMENT: production
          TOKEN_ID: \${{ steps.sts.outputs.token_id }}
        run: bash scripts/ci/sts-deploy-token.sh revoke "$TOKEN_ID"`
  );
  // `\b` keeps `token_id` out; the match covers the whole job, so also its env and outputs.
  assert.equal(jobSection('drift').match(/steps\.sts\.outputs\.token\b/g).length, 1);
  assert.ok(steps[plan].includes('CLOUDFLARE_API_TOKEN: ${{ steps.sts.outputs.token }}\n'));
  assert.equal(steps.filter(step => step.includes('sts-deploy-token.sh mint')).length, 1);
});

test('notify job has no Vercel exchange or token receiver', () => {
  const steps = stepsOf(jobSection('notify'));
  assert.equal(steps.filter(step => step.includes(EXCHANGE)).length, 0);
  assert.equal(steps.filter(step => TOKEN_RECEIVER.test(step)).length, 0);
});
