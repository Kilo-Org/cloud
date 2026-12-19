import { planLinkImport, planSignupImport } from './uts-signup-import';

const GITHUB_ISSUER = 'https://github.com/login/oauth';

describe('uts-signup-import GitHub issuer', () => {
  it('records the canonical GitHub OAuth issuer on signup proofs', async () => {
    const plan = await planSignupImport({
      provider: 'github',
      subject: '998877',
      email: 'octo@example.com',
      emailVerified: true,
      clientId: 'github-client-1',
      environment: 'production',
    });

    expect(plan.importable).toBe(true);
    if (!plan.importable) return;
    expect(plan.proof).toEqual(
      expect.objectContaining({
        provider: 'github',
        providerAccountId: '998877',
        issuer: GITHUB_ISSUER,
      })
    );
  });

  it('records the canonical GitHub OAuth issuer on link proofs', async () => {
    const plan = await planLinkImport({
      provider: 'github',
      subject: '998877',
      email: 'octo@example.com',
      emailVerified: true,
      clientId: 'github-client-1',
      observedAt: new Date().toISOString(),
      environment: 'production',
    });

    expect(plan.importable).toBe(true);
    if (!plan.importable) return;
    expect(plan.proof).toEqual(
      expect.objectContaining({
        provider: 'github',
        providerAccountId: '998877',
        issuer: GITHUB_ISSUER,
      })
    );
  });
});
