import { KILO_GATEWAY_INFERENCE_SCOPE, utsScopeEntry } from '@kilocode/uts-contracts';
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

const CI_ORG = '1944703b-ea86-4f97-849a-64364a7f21e7';
const SMOKE_ORG = '94908d9b-0be2-42f3-9359-c85a5f63e577';
const BENCH_ORG = '3f6d2b8a-9c4e-4f1a-8b7d-2e5c9a1f6d30';

const ciPolicy = (workload: string, org: string, lifetimeSeconds = 3600) => ({
  workload,
  account: `bot-ci-${org}`,
  org,
  scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
  lifetimeSeconds,
});

const loadWith = (value: unknown, payers: Record<string, string> = {}) =>
  botTokenPolicies(
    {
      ...payers,
      BOT_TOKEN_POLICIES: typeof value === 'string' ? value : JSON.stringify(value),
    },
    utsScopeEntry
  );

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
    for (const scope of [
      'kilo-api:sessions.write',
      'kilo-api:mcp.read',
      'uts:pats.manage',
      'uts:probe.read',
    ]) {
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

  it('admit every new CI workload at the one-hour ceiling, and nothing longer', () => {
    const payers = {
      CI_BOT_PAYER_ORGANIZATION_ID: CI_ORG,
      RELEASE_SMOKE_PAYER_ORGANIZATION_ID: SMOKE_ORG,
      BENCH_BOT_PAYER_ORGANIZATION_ID: BENCH_ORG,
    };
    for (const workload of [
      'ci-kilocode-publish-version',
      'ci-kilo-bench-eval',
      'ci-kilo-bench-deepswe',
      'ci-kilo-bench-frontier',
      'ci-kilo-bench-smoke',
      'ci-handbook-weekly-digest',
      'ci-handbook-kilo-review',
    ]) {
      const org = workload.startsWith('ci-kilo-bench-') ? BENCH_ORG : CI_ORG;
      expect(loadWith([ciPolicy(workload, org)], payers)).toMatchObject({ status: 'on' });
      expect(loadWith([ciPolicy(workload, org, 3601)], payers).status).toBe('misconfigured');
    }
  });

  it('bill the bench payer, refusing one that reuses the CI or release-smoke payer', () => {
    const benchFor = (org: string) => [ciPolicy('ci-kilo-bench-eval', org)];
    expect(
      loadWith(benchFor(BENCH_ORG), {
        CI_BOT_PAYER_ORGANIZATION_ID: CI_ORG,
        RELEASE_SMOKE_PAYER_ORGANIZATION_ID: SMOKE_ORG,
        BENCH_BOT_PAYER_ORGANIZATION_ID: BENCH_ORG,
      })
    ).toMatchObject({ status: 'on' });
    for (const payer of [CI_ORG, SMOKE_ORG]) {
      expect(
        loadWith(benchFor(payer), {
          CI_BOT_PAYER_ORGANIZATION_ID: CI_ORG,
          RELEASE_SMOKE_PAYER_ORGANIZATION_ID: SMOKE_ORG,
          BENCH_BOT_PAYER_ORGANIZATION_ID: payer,
        }).status
      ).toBe('misconfigured');
    }
  });

  it('refuse a bench policy without a bench payer, leaving others unchanged', () => {
    expect(
      loadWith([ciPolicy('ci-kilo-bench-eval', BENCH_ORG)], {
        CI_BOT_PAYER_ORGANIZATION_ID: CI_ORG,
      }).status
    ).toBe('misconfigured');
    expect(loadWith([policy], { BENCH_BOT_PAYER_ORGANIZATION_ID: BENCH_ORG })).toEqual({
      status: 'on',
      policies: [policy],
    });
    expect(
      loadWith([ciPolicy('ci-kilocode-docs-sync', CI_ORG, 600)], {
        CI_BOT_PAYER_ORGANIZATION_ID: CI_ORG,
        BENCH_BOT_PAYER_ORGANIZATION_ID: CI_ORG,
      }).status
    ).toBe('misconfigured');
    expect(
      loadWith([ciPolicy('ci-kilocode-docs-sync', CI_ORG, 600)], {
        CI_BOT_PAYER_ORGANIZATION_ID: CI_ORG,
        BENCH_BOT_PAYER_ORGANIZATION_ID: BENCH_ORG,
      })
    ).toMatchObject({ status: 'on' });
  });
});
