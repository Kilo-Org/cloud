import { createSignedToken } from '@/lib/signed-token';
import {
  createReviewMemoryPreviewToken,
  REVIEW_MEMORY_PREVIEW_TOKEN_TTL_SECONDS,
  reviewMemoryProposalRevision,
  reviewMdContentSha256,
  validateReviewMemoryPreviewInput,
  verifyReviewMemoryPreviewToken,
} from './preview-token';

const originalEnv = process.env;
const NOW = new Date('2026-03-01T12:00:00.000Z');
const proposalContent = {
  title: 'Generated fixtures',
  rationale: 'Maintainers corrected repeated generated fixture comments.',
  proposed_markdown: '## Generated fixtures\n\nDo not flag generated fixtures.',
};
const payload = {
  proposalId: '00000000-0000-4000-8000-000000000001',
  proposalRevision: reviewMemoryProposalRevision(proposalContent),
  baseCommitSha: 'b'.repeat(40),
  reviewMdBlobSha: 'a'.repeat(40),
  contentSha256: reviewMdContentSha256('# Guide\n- Rule'),
  previewStatus: 'updated' as const,
};

beforeEach(() => {
  process.env = { ...originalEnv, NEXTAUTH_SECRET: 'synthetic-preview-token-secret' };
  jest.useFakeTimers({ now: NOW });
});

afterEach(() => {
  process.env = originalEnv;
  jest.useRealTimers();
});

describe('review memory preview token', () => {
  it('round-trips the signed preview payload', async () => {
    const token = await createReviewMemoryPreviewToken(payload);

    await expect(verifyReviewMemoryPreviewToken(token)).resolves.toEqual(payload);
  });

  it('accepts a missing REVIEW.md blob SHA as null', async () => {
    const token = await createReviewMemoryPreviewToken({ ...payload, reviewMdBlobSha: null });

    await expect(verifyReviewMemoryPreviewToken(token)).resolves.toEqual({
      ...payload,
      reviewMdBlobSha: null,
    });
  });

  it('round-trips an already_present preview token', async () => {
    const token = await createReviewMemoryPreviewToken({
      ...payload,
      previewStatus: 'already_present',
    });

    await expect(verifyReviewMemoryPreviewToken(token)).resolves.toEqual({
      ...payload,
      previewStatus: 'already_present',
    });
  });

  it('rejects a token without a base commit SHA', async () => {
    const token = await createSignedToken({ ...payload, baseCommitSha: undefined });

    await expect(verifyReviewMemoryPreviewToken(token)).resolves.toBeNull();
  });

  it('rejects a tampered token and a token with another purpose', async () => {
    const token = await createReviewMemoryPreviewToken(payload);
    const [encoded, signature] = token.split('.') as [string, string];
    const tamperedSignature = `${signature.slice(0, -1)}${signature.endsWith('A') ? 'B' : 'A'}`;
    const foreignPurpose = await createSignedToken({ ...payload, purpose: 'other' });

    await expect(
      verifyReviewMemoryPreviewToken(`${encoded}.${tamperedSignature}`)
    ).resolves.toBeNull();
    await expect(verifyReviewMemoryPreviewToken(foreignPurpose)).resolves.toBeNull();
    await expect(verifyReviewMemoryPreviewToken('not-a-token')).resolves.toBeNull();
  });

  it('rejects a stale token after its TTL', async () => {
    const token = await createReviewMemoryPreviewToken(payload);

    jest.setSystemTime(new Date(NOW.getTime() + REVIEW_MEMORY_PREVIEW_TOKEN_TTL_SECONDS * 1000));
    await expect(verifyReviewMemoryPreviewToken(token)).resolves.toEqual(payload);

    jest.setSystemTime(
      new Date(NOW.getTime() + (REVIEW_MEMORY_PREVIEW_TOKEN_TTL_SECONDS + 1) * 1000)
    );
    await expect(verifyReviewMemoryPreviewToken(token)).resolves.toBeNull();
  });

  it('validates the proposal content revision and previewed content hash', async () => {
    const token = await createReviewMemoryPreviewToken(payload);
    const proposal = { id: payload.proposalId, ...proposalContent };

    await expect(
      validateReviewMemoryPreviewInput({
        token,
        proposal,
        previewedContent: '# Guide\n- Rule',
      })
    ).resolves.toEqual(payload);
    await expect(
      validateReviewMemoryPreviewInput({
        token,
        proposal: { ...proposal, proposed_markdown: '## Edited guidance' },
        previewedContent: '# Guide\n- Rule',
      })
    ).resolves.toBeNull();
    await expect(
      validateReviewMemoryPreviewInput({
        token,
        proposal: { ...proposal, id: '00000000-0000-4000-8000-000000000002' },
        previewedContent: '# Guide\n- Rule',
      })
    ).resolves.toBeNull();
    await expect(
      validateReviewMemoryPreviewInput({
        token,
        proposal,
        previewedContent: '# Guide\n- Other rule',
      })
    ).resolves.toBeNull();
  });
});
