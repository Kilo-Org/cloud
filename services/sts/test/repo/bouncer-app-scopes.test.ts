import { BOUNCER_APP_SCOPES } from '@kilocode/sts-contracts';
import { describe, expect, it } from 'vitest';
import { deriveAppPolicyGrants } from '../../scripts/compile-policies.mjs';
import { shippedPolicyDocuments } from './repo';

/**
 * The shared Bouncer client of `apps/web` and `apps/ai-gateway` installs the Bouncer scopes listed
 * in `BOUNCER_APP_SCOPES` (`packages/web-shared/src/lib/bouncer/sts-auth-contract.ts`), generated
 * from `services/sts/policy/*.yaml` by `services/sts/scripts/compile-policies.mjs`. They must be
 * exactly the Bouncer scopes the app's policy grants in production, or the app would mint a scope
 * STS denies or never send one it holds; and no other place in the policy may grant one, because
 * Bouncer runs in production only.
 */

const APPS = [
  { caller: 'kilocode-app', workload: 'web' },
  { caller: 'kilocode-ai-gateway', workload: 'ai-gateway' },
] as const;

type PolicyDocument = {
  workload?: unknown;
  scopes?: unknown;
  environmentGrants?: Record<string, { scopes?: unknown } | undefined>;
};

function policyDocuments(): Record<string, PolicyDocument> {
  return Object.fromEntries(
    shippedPolicyDocuments().map(({ file, document }) => [file, document as PolicyDocument])
  );
}

function policyOf(workload: string): PolicyDocument {
  const found = shippedPolicyDocuments().find(
    ({ document }) => (document as PolicyDocument).workload === workload
  );
  if (found === undefined) throw new Error(`no policy for workload ${workload}`);
  return found.document as PolicyDocument;
}

const bouncerScopes = (scopes: unknown): string[] =>
  Array.isArray(scopes)
    ? scopes.filter((scope): scope is string => String(scope).startsWith('bouncer:'))
    : [];

describe('BOUNCER_APP_SCOPES', () => {
  it.each(APPS)(
    'gives $caller exactly the production Bouncer grant of the $workload policy, which no other place widens',
    ({ caller, workload }) => {
      const policy = policyOf(workload);
      const production = bouncerScopes(policy.environmentGrants?.production?.scopes);
      expect(production.length).toBeGreaterThan(0);
      expect([...BOUNCER_APP_SCOPES[caller]]).toEqual([...new Set(production)]);
      expect(bouncerScopes(policy.scopes)).toEqual([]);
      for (const [environment, grant] of Object.entries(policy.environmentGrants ?? {})) {
        if (environment !== 'production') expect(bouncerScopes(grant?.scopes)).toEqual([]);
      }
    }
  );

  it('rejects Bouncer scopes outside production environment grants', () => {
    const documents = policyDocuments();
    const web = documents['web.yaml'];
    if (web === undefined) throw new Error('missing web policy');
    documents['web.yaml'] = { ...web, scopes: [...(web.scopes as string[]), 'bouncer:decide'] };
    expect(() => deriveAppPolicyGrants(documents)).toThrow(/Bouncer scopes/);

    const withPreview = policyDocuments();
    const previewWeb = withPreview['web.yaml'];
    if (previewWeb === undefined) throw new Error('missing web policy');
    withPreview['web.yaml'] = {
      ...previewWeb,
      environmentGrants: {
        ...previewWeb.environmentGrants,
        preview: { scopes: ['bouncer:decide'] },
      },
    };
    expect(() => deriveAppPolicyGrants(withPreview)).toThrow(/Bouncer scopes/);
  });

  it('rejects a mapped app workload with no production Bouncer grant', () => {
    const documents = policyDocuments();
    const gateway = documents['ai-gateway.yaml'];
    if (gateway === undefined) throw new Error('missing ai-gateway policy');
    documents['ai-gateway.yaml'] = {
      ...gateway,
      environmentGrants: {
        production: { scopes: ['usage-ingest:usage.publish'] },
      },
    };
    expect(() => deriveAppPolicyGrants(documents)).toThrow(/no Bouncer scopes/);
  });
});
