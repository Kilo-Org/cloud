import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateProjectFirewallRules, validateManifest } from './vercel-firewall-rules.mjs';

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
    valid: true,
    conditionGroup: [
      {
        conditions: [{ type: 'rate_limit_api_id', op: 'eq', value: 'device-auth-deny' }],
      },
    ],
    action: {
      mitigate: {
        action: 'rate_limit',
        rateLimit: {
          action: 'rate_limit',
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

test('passes when active base rule matches contract (including negated prefix exemptions)', () => {
  const baseWithNegatedExemption = makeLiveRule({
    conditionGroup: [
      {
        conditions: [
          { type: 'rate_limit_api_id', op: 'eq', value: 'device-auth-deny' },
          { type: 'header', key: 'x-vercel-rate-limit-key', op: 'pre', value: 'bot:', neg: true },
        ],
      },
    ],
  });
  const declared = evaluateProjectFirewallRules([{ ...SAMPLE_RULE, exemptKeyPrefixes: ['bot:'] }], {
    firewallEnabled: true,
    rules: [baseWithNegatedExemption],
  });
  assert.equal(declared.ok, true);
  assert.deepEqual(declared.errors, []);
  assert.deepEqual(declared.warnings, []);

  // Undeclared negated exemption must fail closed
  const undeclared = evaluateProjectFirewallRules([SAMPLE_RULE], {
    firewallEnabled: true,
    rules: [baseWithNegatedExemption],
  });
  assert.equal(undeclared.ok, false);

  // Alternate OR group matching apiId without the declared exemption must fail closed
  const withUnexemptOrGroup = makeLiveRule({
    conditionGroup: [
      {
        conditions: [
          { type: 'rate_limit_api_id', op: 'eq', value: 'device-auth-deny' },
          { type: 'header', key: 'x-vercel-rate-limit-key', op: 'pre', value: 'bot:', neg: true },
        ],
      },
      {
        conditions: [{ type: 'rate_limit_api_id', op: 'eq', value: 'device-auth-deny' }],
      },
    ],
  });
  assert.equal(
    evaluateProjectFirewallRules([{ ...SAMPLE_RULE, exemptKeyPrefixes: ['bot:'] }], {
      firewallEnabled: true,
      rules: [withUnexemptOrGroup],
    }).ok,
    false
  );
});

test('fails closed when rule is missing, negated, or only a positive scoped override', () => {
  const missing = evaluateProjectFirewallRules([SAMPLE_RULE], {
    firewallEnabled: true,
    rules: [],
  });
  assert.equal(missing.ok, false);
  assert.match(missing.errors[0], /Missing active base firewall rule.*device-auth-deny/);

  const negated = makeLiveRule({
    conditionGroup: [
      {
        conditions: [{ type: 'rate_limit_api_id', op: 'eq', value: 'device-auth-deny', neg: true }],
      },
    ],
  });
  assert.equal(
    evaluateProjectFirewallRules([SAMPLE_RULE], { firewallEnabled: true, rules: [negated] }).ok,
    false
  );

  const scopedOverrideOnly = makeLiveRule({
    conditionGroup: [
      {
        conditions: [
          { type: 'rate_limit_api_id', op: 'eq', value: 'device-auth-deny' },
          { type: 'header', key: 'x-vercel-rate-limit-key', op: 'pre', value: 'bot:' },
        ],
      },
    ],
  });
  assert.equal(
    evaluateProjectFirewallRules([SAMPLE_RULE], {
      firewallEnabled: true,
      rules: [scopedOverrideOnly],
    }).ok,
    false
  );
});

test('fails closed when rule is inactive or marked valid: false', () => {
  assert.equal(
    evaluateProjectFirewallRules([SAMPLE_RULE], {
      firewallEnabled: true,
      rules: [makeLiveRule({ active: false })],
    }).ok,
    false
  );
  assert.equal(
    evaluateProjectFirewallRules([SAMPLE_RULE], {
      firewallEnabled: true,
      rules: [makeLiveRule({ valid: false })],
    }).ok,
    false
  );
});

test('fails closed on wrong or extra bucket keys', () => {
  const ipOnly = makeLiveRule();
  ipOnly.action.mitigate.rateLimit.keys = ['ip'];
  assert.equal(
    evaluateProjectFirewallRules([SAMPLE_RULE], { firewallEnabled: true, rules: [ipOnly] }).ok,
    false
  );

  const extraIpKey = makeLiveRule();
  extraIpKey.action.mitigate.rateLimit.keys = ['header:x-vercel-rate-limit-key', 'ip'];
  assert.equal(
    evaluateProjectFirewallRules([SAMPLE_RULE], { firewallEnabled: true, rules: [extraIpKey] }).ok,
    false
  );
});

test('fails closed when mitigate.action or rateLimit.action is log instead of rate_limit', () => {
  const outerLog = makeLiveRule();
  outerLog.action.mitigate.action = 'log';
  assert.equal(
    evaluateProjectFirewallRules([SAMPLE_RULE], { firewallEnabled: true, rules: [outerLog] }).ok,
    false
  );

  const innerLog = makeLiveRule();
  innerLog.action.mitigate.rateLimit.action = 'log';
  const r = evaluateProjectFirewallRules([SAMPLE_RULE], {
    firewallEnabled: true,
    rules: [innerLog],
  });
  assert.equal(r.ok, false);
  assert.match(r.errors[0], /rateLimit\.action=log/);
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

  const strict = evaluateProjectFirewallRules(
    [SAMPLE_RULE],
    { firewallEnabled: true, rules: [raised] },
    { strict: true }
  );
  assert.equal(strict.ok, false);
});

test('fails closed when firewallEnabled is false or omitted', () => {
  assert.equal(
    evaluateProjectFirewallRules([SAMPLE_RULE], {
      firewallEnabled: false,
      rules: [makeLiveRule()],
    }).ok,
    false
  );
  assert.equal(
    evaluateProjectFirewallRules([SAMPLE_RULE], {
      rules: [makeLiveRule()],
    }).ok,
    false
  );
});

test('validateManifest rejects empty rules and option-like rule names', () => {
  assert.throws(
    () => validateManifest({ projects: { 'kilocode-app': { rules: [] } } }),
    /non-empty rules array/
  );
  assert.throws(
    () =>
      validateManifest({
        projects: { 'kilocode-app': { rules: [{ ...SAMPLE_RULE, name: '--help' }] } },
      }),
    /not starting with '-'/
  );
});
