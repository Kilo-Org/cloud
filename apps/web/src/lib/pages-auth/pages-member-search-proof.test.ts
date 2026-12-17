import { interactiveSsoProof, NO_SSO_PROOF } from '@kilocode/app-shared/organizations/sso-policy';
import { createSignedToken } from '@/lib/signed-token';
import { createPagesAuthCode } from './pages-auth-code';
import {
  createPagesMemberSearchProof,
  isPagesMemberSearchProofFor,
  verifyPagesMemberSearchProof,
} from './pages-member-search-proof';

const NOW = new Date('2026-03-01T12:00:00.000Z');
const HOUR_MS = 60 * 60 * 1000;
const subject = { userId: 'user-1', audience: 'pages-dev' };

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

  test('recovers the SSO provenance the proof was minted with', async () => {
    const ssoProof = interactiveSsoProof({
      amr: ['sso'],
      workosOrganizationId: 'org_workos_1',
    });
    const proof = await createPagesMemberSearchProof({ ...subject, ssoProof });

    expect(await verifyPagesMemberSearchProof(proof, subject)).toEqual({
      ...subject,
      ssoProof,
    });
  });

  test('a pre-deploy proof without SSO fields parses with no SSO provenance', async () => {
    const proof = await createSignedToken({ purpose: 'pages-member-search', ...subject });

    expect(await verifyPagesMemberSearchProof(proof, subject)).toEqual({
      ...subject,
      ssoProof: NO_SSO_PROOF,
    });
  });

  test('a proof with malformed SSO fields is refused', async () => {
    const proof = await createSignedToken({
      purpose: 'pages-member-search',
      ...subject,
      ssoProof: { kind: 'browser', workosOrganizationId: 7 },
    });

    expect(await verifyPagesMemberSearchProof(proof, subject)).toBeNull();
  });

  test('a Pages sign-in code is not a proof', async () => {
    const code = await createPagesAuthCode({ ...subject, state: 'A'.repeat(43) });

    expect(await isPagesMemberSearchProofFor(code, subject)).toBe(false);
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
