import {
  BENCHMARK_BOT,
  BENCHMARK_BOT_SCOPES,
  GATEWAY_CI_BOTS,
  gatewayCiBotAccountId,
  gatewayCiBotMaxLifetimeSeconds,
  KILO_CI_BOT_PAYER_ORGANIZATION_ID,
  KILO_GATEWAY_INFERENCE_SCOPE,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import {
  BotTokenPolicySchema,
  botTokenLifetimeSeconds,
  botTokenPolicies,
} from '../../src/bot-token/policy';

/** The bot-token policy loader (src/bot-token/policy.ts): the switch and every load rule. */

const policy = {
  workload: 'bouncer-watch',
  account: 'bot-internal-bouncer-watch',
  org: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
  scopes: [KILO_GATEWAY_INFERENCE_SCOPE, 'kilo-api:organizations.read'],
  lifetimeSeconds: 3600,
};

const load = (value: unknown) =>
  botTokenPolicies(
    { BOT_TOKEN_POLICIES: typeof value === 'string' ? value : JSON.stringify(value) },
    utsScopeEntry
  );

const OTHER_ORG = '1944703b-ea86-4f97-849a-64364a7f21e7';

const ciPolicy = (
  workload: string,
  lifetimeSeconds = gatewayCiBotMaxLifetimeSeconds(workload)
) => ({
  workload,
  account: gatewayCiBotAccountId(workload),
  org: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
  scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
  lifetimeSeconds,
});

describe('bot-token policies', () => {
  it('stay off without the var, with an empty var and with an empty list', () => {
    expect(botTokenPolicies({}, utsScopeEntry)).toEqual({ status: 'off' });
    expect(load('  ')).toEqual({ status: 'off' });
    expect(load([])).toEqual({ status: 'off' });
  });

  it('turn on with valid policies, one workload holding two bot accounts', () => {
    const second = { ...policy, account: 'bot-internal-other' };
    expect(load([policy, second])).toEqual({ status: 'on', policies: [policy, second] });
  });

  it('accept a product bot id and refuse an id that only looks like one', () => {
    const webhook = {
      ...policy,
      account: 'bot-webhook-7c9e6679-7425-40de-944b-e07fc1f90ae7',
    };
    expect(load([webhook])).toEqual({ status: 'on', policies: [webhook] });
    for (const account of [
      'bot-webhook-',
      'bot-webhook-7c9e6679-7425-40de-944b-e07fc1f90ae',
      'bot-webhook-7C9E6679-7425-40DE-944B-E07FC1F90AE7',
      'bot-webhook-7c9e6679-7425-40de-944b-e07fc1f90ae78',
      'bot-webhook-7c9e6679-7425-40de-944b-e07fc1f90ae7-extra',
      'bot-internal--webhook',
    ]) {
      expect(load([{ ...policy, account }]).status).toBe('misconfigured');
    }
  });

  it('stay off and name the rule for a var that is not JSON or breaks the schema', () => {
    expect(load('{')).toEqual({
      status: 'misconfigured',
      problems: ['BOT_TOKEN_POLICIES is not JSON'],
    });
    for (const broken of [
      { ...policy, account: 'oauth/human-user' },
      { ...policy, workload: 'Bouncer Watch' },
      { ...policy, org: 'not-a-uuid' },
      { ...policy, scopes: [] },
      { ...policy, lifetimeSeconds: 3601 },
      { ...policy, lifetimeSeconds: 59 },
      { ...policy, extra: true },
    ]) {
      expect(load([broken]).status).toBe('misconfigured');
    }
  });

  it('refuse two policies for one workload and bot account, and a repeated scope', () => {
    expect(load([policy, { ...policy, scopes: [KILO_GATEWAY_INFERENCE_SCOPE] }])).toEqual({
      status: 'misconfigured',
      problems: ['two policies share a workload and bot account'],
    });
    expect(
      load([{ ...policy, scopes: [KILO_GATEWAY_INFERENCE_SCOPE, KILO_GATEWAY_INFERENCE_SCOPE] }])
    ).toEqual({
      status: 'misconfigured',
      problems: ['policy bouncer-watch bot-internal-bouncer-watch: scopes contains a duplicate'],
    });
  });

  it('refuse an unregistered, session-bound, broker-only, credential or UTS scope', () => {
    const at = 'policy bouncer-watch bot-internal-bouncer-watch';
    expect(load([{ ...policy, scopes: ['kilo-gateway:unknown'] }])).toEqual({
      status: 'misconfigured',
      problems: [`${at}: a scope is not registered`],
    });
    for (const scope of ['kilo-api:sessions.write', 'kilo-api:mcp.read', 'uts:pats.manage']) {
      expect(load([{ ...policy, scopes: [scope] }])).toEqual({
        status: 'misconfigured',
        problems: [`${at}: a scope is session-bound, privileged, staff-only or a UTS scope`],
      });
    }
  });

  it('let a PAT-eligible scope live the policy lifetime and cap any other at its registered maximum', () => {
    const parsed = BotTokenPolicySchema.parse(policy);
    const gateway = utsScopeEntry(KILO_GATEWAY_INFERENCE_SCOPE);
    const organizations = utsScopeEntry('kilo-api:organizations.read');
    if (gateway === null || organizations === null) throw new Error('scopes are registered');
    expect(botTokenLifetimeSeconds(parsed, gateway)).toBe(3600);
    expect(botTokenLifetimeSeconds(parsed, organizations)).toBe(600);
    expect(botTokenLifetimeSeconds({ ...parsed, lifetimeSeconds: 300 }, organizations)).toBe(300);
  });

  it('cap bench workloads at one hour and every other CI workload at 600', () => {
    const workloads = Object.keys(GATEWAY_CI_BOTS);
    for (const workload of workloads) {
      const max = gatewayCiBotMaxLifetimeSeconds(workload);
      expect(max).toBe(workload.startsWith('ci-kilo-bench-') ? 3600 : 600);
      expect(load([ciPolicy(workload, max)])).toMatchObject({ status: 'on' });
      expect(load([ciPolicy(workload, max + 1)]).status).toBe('misconfigured');
    }
    expect(load(workloads.map(workload => ciPolicy(workload)))).toMatchObject({
      status: 'on',
    });
  });

  it('pin every CI policy to its exact registered account and the fixed Kilo payer', () => {
    const good = ciPolicy('ci-kilocode-docs-sync');
    for (const broken of [
      { ...good, org: OTHER_ORG },
      { ...good, account: gatewayCiBotAccountId('ci-kilo-bench-eval') },
      { ...good, account: `bot-ci-${KILO_CI_BOT_PAYER_ORGANIZATION_ID}` },
      { ...good, account: 'bot-internal-bouncer-watch' },
      { ...good, scopes: [KILO_GATEWAY_INFERENCE_SCOPE, 'kilo-api:organizations.read'] },
    ]) {
      expect(load([broken]).status).toBe('misconfigured');
    }
    expect(load([good, ciPolicy('ci-kilocode-docs-sync', 300)]).status).toBe('misconfigured');
  });

  it('refuse any other workload claiming a reserved CI subject', () => {
    for (const account of [
      gatewayCiBotAccountId('ci-kilo-bench-eval'),
      `bot-ci-${KILO_CI_BOT_PAYER_ORGANIZATION_ID}`,
    ]) {
      expect(
        load([
          {
            workload: 'some-other-worker',
            account,
            org: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
            scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
            lifetimeSeconds: 600,
          },
        ]).status
      ).toBe('misconfigured');
    }
    expect(load([policy])).toEqual({ status: 'on', policies: [policy] });
  });

  it('memoizes the last (raw, environment, scopes) without leaking across registries', () => {
    const raw = JSON.stringify([policy]);
    const first = botTokenPolicies({ BOT_TOKEN_POLICIES: raw }, utsScopeEntry);
    expect(botTokenPolicies({ BOT_TOKEN_POLICIES: raw }, utsScopeEntry)).toBe(first);
    // A different environment under the bundled selector is a different entry, never the
    // cached production answer.
    const bundled = botTokenPolicies(
      { BOT_TOKEN_POLICIES: 'bundled:production', UTS_ENVIRONMENT: 'production' },
      utsScopeEntry
    );
    expect(bundled.status).toBe('on');
    expect(
      botTokenPolicies(
        { BOT_TOKEN_POLICIES: 'bundled:production', UTS_ENVIRONMENT: 'staging' },
        utsScopeEntry
      )
    ).not.toBe(bundled);
    // A fixture registry that registers nothing must not inherit the cached `on`.
    const emptyRegistry = () => null;
    expect(botTokenPolicies({ BOT_TOKEN_POLICIES: raw }, emptyRegistry).status).toBe(
      'misconfigured'
    );
    expect(botTokenPolicies({ BOT_TOKEN_POLICIES: raw }, utsScopeEntry)).toEqual(first);
  });

  it('treat inherited Object.prototype keys as inline JSON, not bundled selectors', () => {
    for (const raw of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(load(raw)).toEqual({
        status: 'misconfigured',
        problems: ['BOT_TOKEN_POLICIES is not JSON'],
      });
      expect(
        botTokenPolicies({ BOT_TOKEN_POLICIES: raw, UTS_ENVIRONMENT: 'production' }, utsScopeEntry)
      ).toEqual({
        status: 'misconfigured',
        problems: ['BOT_TOKEN_POLICIES is not JSON'],
      });
    }
  });

  it('admit bundled:production only when UTS_ENVIRONMENT is production', () => {
    for (const raw of ['bundled:production', '  bundled:production\n']) {
      const prod = botTokenPolicies(
        { BOT_TOKEN_POLICIES: raw, UTS_ENVIRONMENT: 'production' },
        utsScopeEntry
      );
      expect(prod.status).toBe('on');
    }
    for (const envName of [undefined, 'staging', 'development', 'test']) {
      expect(
        botTokenPolicies(
          {
            BOT_TOKEN_POLICIES: 'bundled:production',
            ...(envName === undefined ? {} : { UTS_ENVIRONMENT: envName }),
          },
          utsScopeEntry
        )
      ).toEqual({
        status: 'misconfigured',
        problems: ['bundled:production BOT_TOKEN_POLICIES requires UTS_ENVIRONMENT=production'],
      });
    }
  });

  it('admit bundled:development only when UTS_ENVIRONMENT is development', () => {
    const benchmarkPolicy = {
      workload: BENCHMARK_BOT.workload,
      account: BENCHMARK_BOT.userId,
      org: BENCHMARK_BOT.organizationId,
      scopes: Object.values(BENCHMARK_BOT_SCOPES),
      lifetimeSeconds: BENCHMARK_BOT.maxLifetimeSeconds,
    };
    for (const raw of ['bundled:development', '  bundled:development\n']) {
      expect(
        botTokenPolicies({ BOT_TOKEN_POLICIES: raw, UTS_ENVIRONMENT: 'development' }, utsScopeEntry)
      ).toEqual({ status: 'on', policies: [benchmarkPolicy] });
    }
    for (const envName of [undefined, 'production', 'staging', 'test']) {
      expect(
        botTokenPolicies(
          {
            BOT_TOKEN_POLICIES: 'bundled:development',
            ...(envName === undefined ? {} : { UTS_ENVIRONMENT: envName }),
          },
          utsScopeEntry
        )
      ).toEqual({
        status: 'misconfigured',
        problems: ['bundled:development BOT_TOKEN_POLICIES requires UTS_ENVIRONMENT=development'],
      });
    }
  });
});
