import { createHash } from 'node:crypto';

import { createSignedToken, verifySignedTokenDetailed } from '@/lib/signed-token';

export const REVIEW_MEMORY_PREVIEW_TOKEN_TTL_SECONDS = 30 * 60;
const REVIEW_MEMORY_PREVIEW_TOKEN_PURPOSE = 'review-memory-guidance-preview';
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

export type ReviewMemoryPreviewStatus = 'updated' | 'already_present';

export type ReviewMemoryPreviewTokenPayload = {
  proposalId: string;
  proposalRevision: string;
  baseCommitSha: string;
  reviewMdBlobSha: string | null;
  contentSha256: string;
  previewStatus: ReviewMemoryPreviewStatus;
};

export function reviewMdContentSha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

export function reviewMemoryProposalRevision(proposal: {
  title: string;
  rationale: string;
  proposed_markdown: string;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify([proposal.title, proposal.rationale, proposal.proposed_markdown]),
      'utf8'
    )
    .digest('hex');
}

export async function createReviewMemoryPreviewToken(
  input: ReviewMemoryPreviewTokenPayload
): Promise<string> {
  return await createSignedToken({
    purpose: REVIEW_MEMORY_PREVIEW_TOKEN_PURPOSE,
    proposalId: input.proposalId,
    proposalRevision: input.proposalRevision,
    baseCommitSha: input.baseCommitSha,
    reviewMdBlobSha: input.reviewMdBlobSha,
    contentSha256: input.contentSha256,
    previewStatus: input.previewStatus,
  });
}

function parsePreviewTokenPayload(
  payload: Record<string, unknown>
): ReviewMemoryPreviewTokenPayload | null {
  if (payload.purpose !== REVIEW_MEMORY_PREVIEW_TOKEN_PURPOSE) return null;
  if (typeof payload.proposalId !== 'string' || payload.proposalId.length === 0) return null;
  if (
    typeof payload.proposalRevision !== 'string' ||
    !SHA256_PATTERN.test(payload.proposalRevision)
  ) {
    return null;
  }
  if (typeof payload.baseCommitSha !== 'string' || payload.baseCommitSha.length === 0) {
    return null;
  }
  if (
    payload.reviewMdBlobSha !== null &&
    (typeof payload.reviewMdBlobSha !== 'string' || payload.reviewMdBlobSha.length === 0)
  ) {
    return null;
  }
  if (typeof payload.contentSha256 !== 'string' || !SHA256_PATTERN.test(payload.contentSha256)) {
    return null;
  }
  if (payload.previewStatus !== 'updated' && payload.previewStatus !== 'already_present') {
    return null;
  }
  return {
    proposalId: payload.proposalId,
    proposalRevision: payload.proposalRevision,
    baseCommitSha: payload.baseCommitSha,
    reviewMdBlobSha: payload.reviewMdBlobSha as string | null,
    contentSha256: payload.contentSha256,
    previewStatus: payload.previewStatus,
  };
}

export async function verifyReviewMemoryPreviewToken(
  token: string
): Promise<ReviewMemoryPreviewTokenPayload | null> {
  const result = await verifySignedTokenDetailed(token, {
    ttlSeconds: REVIEW_MEMORY_PREVIEW_TOKEN_TTL_SECONDS,
    parse: parsePreviewTokenPayload,
  });
  return result.status === 'valid' ? result.value : null;
}

export async function validateReviewMemoryPreviewInput(input: {
  token: string;
  proposal: { id: string; title: string; rationale: string; proposed_markdown: string };
  previewedContent: string;
}): Promise<ReviewMemoryPreviewTokenPayload | null> {
  const payload = await verifyReviewMemoryPreviewToken(input.token);
  if (!payload) return null;
  if (payload.proposalId !== input.proposal.id) return null;
  if (payload.proposalRevision !== reviewMemoryProposalRevision(input.proposal)) return null;
  if (payload.contentSha256 !== reviewMdContentSha256(input.previewedContent)) return null;
  return payload;
}
