import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateProjectFirewallRules } from './vercel-firewall-rules.mjs';

const SAMPLE_RULE = {
  id: 'device-auth-deny',
  name: 'device-auth-deny',
  keys: ['header:x-vercel-rate-limit-key'],
  algo: 'fixed_window',
  action: 'rate_limit',
  limit: 60,
  window: 60,
  minLimit: 60,
  maxWindow: 60,
};

function makeLiveRule(overrides = {}) {
  return {
    id: 'rule_device_auth_deny_abc',
    name: 'device-auth-deny',
    active: true,
    conditionGroup: [
      {
        conditions: [{ type: 'rate_limit_api_id', op: 'eq', value: 'device-auth-deny' }],
      },
    ],
    action: {
      mitigate: {
        action: 'rate_limit',
        rateLimit: {
          algo: 'fixed_window',
          keys: ['header:x-vercel-rate-limit-key'],
          limit: 60,
          window: 60,
        },
      },
    },
    ...overrides,
  };
}

test('passes when active rule matches contract', () => {
  const res = evaluateProjectFirewallRules([SAMPLE_RULE], {
    firewallEnabled: true,
    rules: [makeLiveRule()],
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.warnings, []);
});

test('fails closed when rule is missing', () => {
  const res = evaluateProjectFirewallRules([SAMPLE_RULE], {
    firewallEnabled: true,
    rules: [],
  });
  assert.equal(res.ok, false);
  assert.match(res.errors[0], /Missing active firewall rule.*device-auth-deny/);
});

test('fails closed when rule exists but is inactive', () => {
  const res = evaluateProjectFirewallRules([SAMPLE_RULE], {
    firewallEnabled: true,
    rules: [makeLiveRule({ active: false })],
  });
  assert.equal(res.ok, false);
  assert.match(res.errors[0], /inactive/);
});

test('fails closed when rule keys use ip instead of header:x-vercel-rate-limit-key', () => {
  const live = makeLiveRule();
  live.action.mitigate.rateLimit.keys = ['ip'];
  const res = evaluateProjectFirewallRules([SAMPLE_RULE], {
    firewallEnabled: true,
    rules: [live],
  });
  assert.equal(res.ok, false);
  assert.match(res.errors[0], /missing 'header:x-vercel-rate-limit-key'/);
});

test('fails closed when action is log instead of rate_limit', () => {
  const live = makeLiveRule();
  live.action.mitigate.action = 'log';
  const res = evaluateProjectFirewallRules([SAMPLE_RULE], {
    firewallEnabled: true,
    rules: [live],
  });
  assert.equal(res.ok, false);
  assert.match(res.errors[0], /action=log/);
});

test('fails closed when limit drops below minLimit or window exceeds maxWindow', () => {
  const lowLimit = makeLiveRule();
  lowLimit.action.mitigate.rateLimit.limit = 10;
  const r1 = evaluateProjectFirewallRules([SAMPLE_RULE], {
    firewallEnabled: true,
    rules: [lowLimit],
  });
  assert.equal(r1.ok, false);
  assert.match(r1.errors[0], /limit=10 < minLimit 60/);

  const wideWindow = makeLiveRule();
  wideWindow.action.mitigate.rateLimit.window = 300;
  const r2 = evaluateProjectFirewallRules([SAMPLE_RULE], {
    firewallEnabled: true,
    rules: [wideWindow],
  });
  assert.equal(r2.ok, false);
  assert.match(r2.errors[0], /window=300 > maxWindow 60/);
});

test('warns on raised limit in default mode and fails in strict mode', () => {
  const raised = makeLiveRule();
  raised.action.mitigate.rateLimit.limit = 120;

  const nonStrict = evaluateProjectFirewallRules([SAMPLE_RULE], {
    firewallEnabled: true,
    rules: [raised],
  });
  assert.equal(nonStrict.ok, true);
  assert.equal(nonStrict.warnings.length, 1);
  assert.match(nonStrict.warnings[0], /threshold drift/);

  const strict = evaluateProjectFirewallRules(
    [SAMPLE_RULE],
    { firewallEnabled: true, rules: [raised] },
    { strict: true }
  );
  assert.equal(strict.ok, false);
  assert.match(strict.errors[0], /threshold drift/);
});

test('fails closed when firewallEnabled is false', () => {
  const res = evaluateProjectFirewallRules([SAMPLE_RULE], {
    firewallEnabled: false,
    rules: [makeLiveRule()],
  });
  assert.equal(res.ok, false);
  assert.match(res.errors[0], /disabled/);
});
