import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

test('notify job has no Vercel exchange or token receiver', () => {
  const steps = stepsOf(jobSection('notify'));
  assert.equal(steps.filter(step => step.includes(EXCHANGE)).length, 0);
  assert.equal(steps.filter(step => TOKEN_RECEIVER.test(step)).length, 0);
});
