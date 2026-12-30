import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BOUNCER_APP_SCOPES as GENERATED_BOUNCER_APP_SCOPES } from '@kilocode/sts-contracts';
import { describe, expect, it } from 'vitest';
import {
  deriveAppPolicyGrants,
  renderAppPolicyGrantsModule,
} from '../../scripts/compile-policies.mjs';
import { repoRoot, shippedPolicyDocuments } from './repo';

/**
 * The shared Bouncer client of `apps/web` and `apps/ai-gateway` installs the Bouncer scopes listed
 * in `BOUNCER_APP_SCOPES` (`packages/web-shared/src/lib/bouncer/sts-auth-contract.ts`). They must
 * be exactly the Bouncer scopes the app's policy grants in production, or the app would mint a
 * scope STS denies or never send one it holds; and no other place in the policy may grant one,
 * because Bouncer runs in production only. The scopes are generated from the policy YAML into
 * `@kilocode/sts-contracts`, and the contract module delegates to them.
 */

const CONTRACT = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../packages/web-shared/src/lib/bouncer/sts-auth-contract.ts'
);
const GENERATED = join(repoRoot, 'packages/sts-contracts/src/app-policy-grants.generated.ts');

const APPS = [
  { caller: 'kilocode-app', workload: 'web' },
  { caller: 'kilocode-ai-gateway', workload: 'ai-gateway' },
] as const;

type PolicyDocument = {
  workload?: unknown;
  scopes?: unknown;
  environmentGrants?: Record<string, { scopes?: unknown } | undefined>;
};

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
    '$caller has exactly the production Bouncer grant of the $workload policy, which no other place widens',
    ({ caller, workload }) => {
      const policy = policyOf(workload);
      const production = bouncerScopes(policy.environmentGrants?.production?.scopes);
      expect(production.length).toBeGreaterThan(0);
      expect([...GENERATED_BOUNCER_APP_SCOPES[caller]]).toEqual(production);
      expect(bouncerScopes(policy.scopes)).toEqual([]);
      for (const [environment, grant] of Object.entries(policy.environmentGrants ?? {})) {
        if (environment !== 'production') expect(bouncerScopes(grant?.scopes)).toEqual([]);
      }
    }
  );

  it('keeps the generated app policy grants in sync with the shipped policy YAML', () => {
    const documents = Object.fromEntries(
      shippedPolicyDocuments().map(({ file, document }) => [file, document])
    );
    const expected = renderAppPolicyGrantsModule(deriveAppPolicyGrants(documents));
    expect(readFileSync(GENERATED, 'utf8')).toBe(expected);
  });

  it('derives the contract scopes from the generated constants instead of hardcoding them', () => {
    const source = readFileSync(CONTRACT, 'utf8');
    expect(source).toContain("from '@kilocode/sts-contracts'");
    expect(source).not.toMatch(/'bouncer:[a-z.]+'/);
  });
});
