import { BOUNCER_APP_POLICY_SCOPES } from '@kilocode/sts-contracts';
import { describe, expect, it } from 'vitest';
import { deriveAppPolicyGrants } from '../../scripts/compile-policies.mjs';
import { parsePolicySources } from '../../src/policy/load';
import { shippedPolicySources } from './repo';

/**
 * The shared Bouncer client of `apps/web` and `apps/ai-gateway` installs the Bouncer scopes listed
 * in `BOUNCER_APP_SCOPES` (`packages/web-shared/src/lib/bouncer/sts-auth-contract.ts`). They must
 * be exactly the Bouncer scopes the app's policy grants in production, or the app would mint a
 * scope STS denies or never send one it holds; and no other place in the policy may grant one,
 * because Bouncer runs in production only. Both the table and the policy compiler derive from
 * `BOUNCER_APP_POLICY_SCOPES`, generated from these policy files by `compile-policies.mjs`.
 */

const APPS = [
  { caller: 'kilocode-app', workload: 'web' },
  { caller: 'kilocode-ai-gateway', workload: 'ai-gateway' },
] as const;

type PolicyDocument = {
  workload?: unknown;
  scopes?: unknown;
  environmentGrants?: Record<string, { scopes?: unknown; secrets?: unknown } | undefined>;
};

type PolicyDocuments = Record<string, PolicyDocument>;

const policies = parsePolicySources(shippedPolicySources()) as unknown as PolicyDocuments;

function policyOf(workload: string): PolicyDocument {
  const found = Object.values(policies).find(document => document.workload === workload);
  if (found === undefined) throw new Error(`no policy for workload ${workload}`);
  return found;
}

const bouncerScopes = (scopes: unknown): string[] =>
  Array.isArray(scopes)
    ? scopes.filter((scope): scope is string => String(scope).startsWith('bouncer:'))
    : [];

function validDocument(workload: string, productionScopes: string[] = ['bouncer:decide']) {
  return {
    workload,
    scopes: [],
    environmentGrants: {
      production: {
        scopes: productionScopes,
        ...(workload === 'web' ? { secrets: ['NEXTAUTH_SECRET'] } : {}),
      },
    },
  };
}

function documentsWith(override: { file: string; document: unknown }): PolicyDocuments {
  return {
    'web.yaml': validDocument('web'),
    'ai-gateway.yaml': validDocument('ai-gateway'),
    [override.file]: override.document as PolicyDocument,
  };
}

describe('BOUNCER_APP_POLICY_SCOPES', () => {
  it.each(APPS)(
    'gives $caller exactly the production Bouncer grant of the $workload policy, which no other place widens',
    ({ caller, workload }) => {
      const policy = policyOf(workload);
      const production = bouncerScopes(policy.environmentGrants?.production?.scopes);
      expect(production.length).toBeGreaterThan(0);
      expect([...BOUNCER_APP_POLICY_SCOPES[caller]]).toEqual(production);
      expect(bouncerScopes(policy.scopes)).toEqual([]);
      for (const [environment, grant] of Object.entries(policy.environmentGrants ?? {})) {
        if (environment !== 'production') expect(bouncerScopes(grant?.scopes)).toEqual([]);
      }
    }
  );

  it('derives the generated table from the shipped policy documents', () => {
    expect(deriveAppPolicyGrants(policies).bouncerScopes).toEqual(BOUNCER_APP_POLICY_SCOPES);
  });

  it('rejects a workload without a production Bouncer grant', () => {
    expect(() =>
      deriveAppPolicyGrants(documentsWith({ file: 'web.yaml', document: validDocument('web', []) }))
    ).toThrow(/bouncer scope/);
  });

  it('rejects a Bouncer scope in base scopes', () => {
    const document = { ...validDocument('ai-gateway'), scopes: ['bouncer:decide'] };
    expect(() =>
      deriveAppPolicyGrants(documentsWith({ file: 'ai-gateway.yaml', document }))
    ).toThrow(/base scopes/);
  });

  it('rejects a Bouncer scope in a non-production environment grant', () => {
    const base = validDocument('web');
    const document = {
      ...base,
      environmentGrants: {
        ...base.environmentGrants,
        preview: { scopes: ['bouncer:decide'] },
      },
    };
    expect(() => deriveAppPolicyGrants(documentsWith({ file: 'web.yaml', document }))).toThrow(
      /preview/
    );
  });
});
