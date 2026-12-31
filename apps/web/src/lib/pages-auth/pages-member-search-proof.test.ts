import {
  admitsSsoPolicy,
  type SsoAdmissionPolicy,
} from '@kilocode/app-shared/organizations/sso-policy';
import { ssoProofFromContext } from '@/lib/organizations/organization-sso-admission';
import { createSignedToken } from '@/lib/signed-token';
import { createPagesAuthCode } from './pages-auth-code';
import {
  createPagesMemberSearchProof,
  isPagesMemberSearchProofFor,
  pagesMemberSearchSsoContext,
  verifyPagesMemberSearchProof,
} from './pages-member-search-proof';

const NOW = new Date('2026-03-01T12:00:00.000Z');
const HOUR_MS = 60 * 60 * 1000;
const subject = { userId: 'user-1', audience: 'pages-dev' };
const ssoPolicy: SsoAdmissionPolicy = {
  status: 'required',
  organizationId: 'org-1',
  sourceOrganizationId: 'org-1',
  workosOrganizationId: 'workos-org-a',
};

describe('pages-member-search-proof', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('a proof holds for the person and deployment it was minted for', async () => {
    const proof = await createPagesMemberSearchProof(subject);

    expect(await isPagesMemberSearchProofFor(proof, subject)).toBe(true);
    expect(await isPagesMemberSearchProofFor(proof, { ...subject, userId: 'user-2' })).toBe(false);
    expect(await isPagesMemberSearchProofFor(proof, { ...subject, audience: 'pages' })).toBe(false);
  });

  test('a proof lasts one eight-hour Pages session', async () => {
    const proof = await createPagesMemberSearchProof(subject);

    jest.setSystemTime(NOW.getTime() + 8 * HOUR_MS);
    expect(await isPagesMemberSearchProofFor(proof, subject)).toBe(true);

    jest.setSystemTime(NOW.getTime() + 8 * HOUR_MS + 1000);
    expect(await isPagesMemberSearchProofFor(proof, subject)).toBe(false);
  });

  test('a Pages sign-in code is not a proof', async () => {
    const code = await createPagesAuthCode({ ...subject, state: 'A'.repeat(43) });

    expect(await isPagesMemberSearchProofFor(code, subject)).toBe(false);
  });

  test('a proof carries browser SSO provenance', async () => {
    const browserSso = {
      ssoOrganizationId: 'org-source',
      workosOrganizationId: 'workos-org',
    };
    const proof = await createPagesMemberSearchProof({ ...subject, browserSso });

    expect(await verifyPagesMemberSearchProof(proof, subject)).toEqual({
      ...subject,
      browserSso,
    });
  });

  test('a proof carries the interactive SSO amr fallback', async () => {
    const proof = await createPagesMemberSearchProof({
      ...subject,
      browserSso: { amr: ['sso'] },
    });

    expect(await verifyPagesMemberSearchProof(proof, subject)).toEqual({
      ...subject,
      browserSso: { amr: ['sso'] },
    });
  });

  test('a browser SSO context retains the WorkOS organization when amr is present', () => {
    expect(
      pagesMemberSearchSsoContext({ amr: ['sso'], workosOrganizationId: 'workos-org-b' })
    ).toEqual({
      userBearerFamily: 'uts',
      utsInteractiveSso: { amr: ['sso'], ssoOrganizationId: 'workos-org-b' },
    });
    expect(pagesMemberSearchSsoContext({ workosOrganizationId: 'workos-org-b' })).toEqual({
      browserSso: { workosOrganizationId: 'workos-org-b' },
    });
  });

  test('a proof combining amr with a mismatched WorkOS organization is refused by SSO policy', async () => {
    const proof = await createPagesMemberSearchProof({
      ...subject,
      browserSso: { amr: ['sso'], workosOrganizationId: 'workos-org-b' },
    });
    const verified = await verifyPagesMemberSearchProof(proof, subject);
    if (verified === null) throw new Error('expected a verified proof');

    const ctx = pagesMemberSearchSsoContext(verified.browserSso);
    expect(ssoProofFromContext(ctx)).toMatchObject({
      kind: 'interactive',
      amr: ['sso'],
      workosOrganizationId: 'workos-org-b',
    });
    expect(admitsSsoPolicy(ssoPolicy, ssoProofFromContext(ctx))).toBe(false);
    expect(
      admitsSsoPolicy(
        ssoPolicy,
        ssoProofFromContext(
          pagesMemberSearchSsoContext({
            amr: ['sso'],
            workosOrganizationId: 'workos-org-a',
          })
        )
      )
    ).toBe(true);
    expect(
      admitsSsoPolicy(ssoPolicy, ssoProofFromContext(pagesMemberSearchSsoContext({ amr: ['sso'] })))
    ).toBe(true);
  });

  test('a proof minted without provenance answers with an empty browserSso', async () => {
    const proof = await createPagesMemberSearchProof(subject);

    expect(await verifyPagesMemberSearchProof(proof, subject)).toEqual({
      ...subject,
      browserSso: {},
    });
  });

  test('a proof minted before provenance existed answers with an empty browserSso', async () => {
    const legacy = await createSignedToken({
      purpose: 'pages-member-search',
      ...subject,
    });

    expect(await verifyPagesMemberSearchProof(legacy, subject)).toEqual({
      ...subject,
      browserSso: {},
    });
  });

  test.each([
    { browserSso: null },
    { browserSso: 'none' },
    { browserSso: { ssoOrganizationId: '' } },
    { browserSso: { ssoOrganizationId: 7 } },
    { browserSso: { workosOrganizationId: '' } },
    { browserSso: { workosOrganizationId: 7 } },
    { browserSso: { amr: 'sso' } },
    { browserSso: { amr: [] } },
    { browserSso: { amr: [''] } },
    { browserSso: { amr: [7] } },
  ])('a signed proof with an unusable browserSso is refused: %j', async payload => {
    const proof = await createSignedToken({
      purpose: 'pages-member-search',
      ...subject,
      ...payload,
    });

    expect(await verifyPagesMemberSearchProof(proof, subject)).toBeNull();
    expect(await isPagesMemberSearchProofFor(proof, subject)).toBe(false);
  });

  test('a token for another purpose, or a tampered proof, is not a proof', async () => {
    const other = await createSignedToken({ purpose: 'something-else', ...subject });
    const [payload, signature] = (await createPagesMemberSearchProof(subject)).split('.');
    const forged = `${Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString()), userId: 'x' })
    ).toString('base64url')}.${signature}`;

    expect(await isPagesMemberSearchProofFor(other, subject)).toBe(false);
    expect(await isPagesMemberSearchProofFor(forged, { ...subject, userId: 'x' })).toBe(false);
  });
});
