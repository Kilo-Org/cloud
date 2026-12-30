import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  bindReviewDetailPrefetchScope,
  createReviewDetailPrefetchScope,
  resolveReviewDetailAttempt,
  resolveReviewDetailAttempts,
  resolveReviewDetailOrganizationAccess,
  resolveReviewDetailReview,
  unbindReviewDetailPrefetchScope,
  type ReviewDetailPrefetchContext,
} from './review-detail-prefetch-cache';

const USER_ID = '00000000-0000-4000-8000-000000000001';
const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000002';
const OTHER_ORGANIZATION_ID = '00000000-0000-4000-8000-000000000003';
const REVIEW_ID = '00000000-0000-4000-8000-000000000004';
const ATTEMPT_ID = '00000000-0000-4000-8000-000000000005';
const MISSING_ATTEMPT_ID = '00000000-0000-4000-8000-000000000006';

type ContextOverrides = Omit<Partial<ReviewDetailPrefetchContext>, 'user'> & {
  user?: { id: string; is_admin?: boolean };
};

function makeContext(overrides: ContextOverrides = {}): ReviewDetailPrefetchContext {
  return {
    user: { id: USER_ID, is_admin: false },
    requestCache: {},
    ...overrides,
  };
}

function bindFreshScope(
  ctx: ReviewDetailPrefetchContext
): ReturnType<typeof createReviewDetailPrefetchScope> {
  const scope = createReviewDetailPrefetchScope();
  bindReviewDetailPrefetchScope(ctx, scope);
  return scope;
}

describe('review detail prefetch cache', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('reuses the review row and organization access across sequential procedures', async () => {
    const ctx = makeContext();
    bindFreshScope(ctx);
    const review = { id: REVIEW_ID, owned_by_organization_id: ORGANIZATION_ID };
    const resolveReview = jest.fn(async () => review);
    const resolveAccess = jest.fn(async () => 'member' as const);

    const firstReview = await resolveReviewDetailReview(ctx, REVIEW_ID, resolveReview);
    const firstAccess = await resolveReviewDetailOrganizationAccess(
      ctx,
      ORGANIZATION_ID,
      resolveAccess
    );
    const secondReview = await resolveReviewDetailReview(ctx, REVIEW_ID, resolveReview);
    const secondAccess = await resolveReviewDetailOrganizationAccess(
      ctx,
      ORGANIZATION_ID,
      resolveAccess
    );

    expect(firstReview).toEqual(review);
    expect(secondReview).toEqual(review);
    expect(firstAccess).toBe('member');
    expect(secondAccess).toBe('member');
    expect(resolveReview).toHaveBeenCalledTimes(1);
    expect(resolveAccess).toHaveBeenCalledTimes(1);
  });

  it('reuses the recorded attempt row without another attempt lookup', async () => {
    const ctx = makeContext();
    bindFreshScope(ctx);
    const attempt = { id: ATTEMPT_ID, status: 'completed' };
    const resolveAttempts = jest.fn(async () => [attempt]);
    const resolveAttempt = jest.fn(async () => attempt);

    const attempts = await resolveReviewDetailAttempts(ctx, REVIEW_ID, resolveAttempts);
    const resolved = await resolveReviewDetailAttempt(ctx, REVIEW_ID, ATTEMPT_ID, resolveAttempt);

    expect(attempts).toEqual([attempt]);
    expect(resolved).toEqual(attempt);
    expect(resolveAttempts).toHaveBeenCalledTimes(1);
    expect(resolveAttempt).not.toHaveBeenCalled();
  });

  it('returns null for an attempt absent from the recorded attempts', async () => {
    const ctx = makeContext();
    bindFreshScope(ctx);
    const resolveAttempts = jest.fn(async () => [{ id: ATTEMPT_ID, status: 'completed' }]);
    const resolveAttempt = jest.fn(async () => ({ id: 'other', status: 'completed' }));

    await resolveReviewDetailAttempts(ctx, REVIEW_ID, resolveAttempts);
    const resolved = await resolveReviewDetailAttempt(
      ctx,
      REVIEW_ID,
      MISSING_ATTEMPT_ID,
      resolveAttempt
    );

    expect(resolved).toBeNull();
    expect(resolveAttempt).not.toHaveBeenCalled();
  });

  it('falls back when attempts were not recorded in this scope', async () => {
    const ctx = makeContext();
    bindFreshScope(ctx);
    const attempt = { id: ATTEMPT_ID, status: 'completed' };
    const resolveAttempt = jest.fn(async () => attempt);

    const resolved = await resolveReviewDetailAttempt(ctx, REVIEW_ID, ATTEMPT_ID, resolveAttempt);

    expect(resolved).toEqual(attempt);
    expect(resolveAttempt).toHaveBeenCalledTimes(1);
  });

  it('evicts rejected review, attempts, and organization access lookups', async () => {
    const ctx = makeContext();
    bindFreshScope(ctx);
    const reviewFailure = new Error('review unavailable');
    const resolveReview = jest
      .fn<() => Promise<{ id: string }>>()
      .mockRejectedValueOnce(reviewFailure)
      .mockResolvedValueOnce({ id: REVIEW_ID });
    const accessFailure = new Error('membership unavailable');
    const resolveAccess = jest
      .fn<() => Promise<'member'>>()
      .mockRejectedValueOnce(accessFailure)
      .mockResolvedValueOnce('member');
    const attemptsFailure = new Error('attempts unavailable');
    const resolveAttempts = jest
      .fn<() => Promise<readonly { id: string }[]>>()
      .mockRejectedValueOnce(attemptsFailure)
      .mockResolvedValueOnce([{ id: ATTEMPT_ID }]);

    const firstReview = resolveReviewDetailReview(ctx, REVIEW_ID, resolveReview);
    await expect(firstReview).rejects.toBe(reviewFailure);
    const secondReview = await resolveReviewDetailReview(ctx, REVIEW_ID, resolveReview);
    expect(secondReview).toEqual({ id: REVIEW_ID });

    const firstAccess = resolveReviewDetailOrganizationAccess(ctx, ORGANIZATION_ID, resolveAccess);
    await expect(firstAccess).rejects.toBe(accessFailure);
    const secondAccess = await resolveReviewDetailOrganizationAccess(
      ctx,
      ORGANIZATION_ID,
      resolveAccess
    );
    expect(secondAccess).toBe('member');

    const firstAttempts = resolveReviewDetailAttempts(ctx, REVIEW_ID, resolveAttempts);
    await expect(firstAttempts).rejects.toBe(attemptsFailure);
    const secondAttempts = await resolveReviewDetailAttempts(ctx, REVIEW_ID, resolveAttempts);
    expect(secondAttempts).toEqual([{ id: ATTEMPT_ID }]);

    expect(resolveReview).toHaveBeenCalledTimes(2);
    expect(resolveAccess).toHaveBeenCalledTimes(2);
    expect(resolveAttempts).toHaveBeenCalledTimes(2);
  });

  it('does not share access for staff, UTS, personal, or unbound contexts', async () => {
    const staff = makeContext({ user: { id: USER_ID, is_admin: true } });
    bindFreshScope(staff);
    const uts = makeContext({ userBearerFamily: 'uts' });
    bindFreshScope(uts);
    const unbound = makeContext();
    const resolve = jest.fn(async () => 'member' as const);

    await resolveReviewDetailOrganizationAccess(staff, ORGANIZATION_ID, resolve);
    await resolveReviewDetailOrganizationAccess(staff, ORGANIZATION_ID, resolve);
    await resolveReviewDetailOrganizationAccess(uts, ORGANIZATION_ID, resolve);
    await resolveReviewDetailOrganizationAccess(uts, ORGANIZATION_ID, resolve);
    await resolveReviewDetailOrganizationAccess(unbound, ORGANIZATION_ID, resolve);
    await resolveReviewDetailOrganizationAccess(unbound, ORGANIZATION_ID, resolve);
    await resolveReviewDetailOrganizationAccess(makeContext(), null, resolve);
    await resolveReviewDetailOrganizationAccess(makeContext(), null, resolve);

    expect(resolve).toHaveBeenCalledTimes(8);
  });

  it('does not share entries across requests, organizations, or invalidated scopes', async () => {
    const first = makeContext();
    bindFreshScope(first);
    const second = makeContext();
    bindFreshScope(second);
    const resolveReview = jest.fn(async () => ({ id: REVIEW_ID }));

    await resolveReviewDetailReview(first, REVIEW_ID, resolveReview);
    await resolveReviewDetailReview(second, REVIEW_ID, resolveReview);
    await resolveReviewDetailReview(first, REVIEW_ID, resolveReview);
    expect(resolveReview).toHaveBeenCalledTimes(2);

    const resolveAccess = jest.fn(async () => 'member' as const);
    await resolveReviewDetailOrganizationAccess(first, ORGANIZATION_ID, resolveAccess);
    await resolveReviewDetailOrganizationAccess(first, OTHER_ORGANIZATION_ID, resolveAccess);
    await resolveReviewDetailOrganizationAccess(first, ORGANIZATION_ID, resolveAccess);
    expect(resolveAccess).toHaveBeenCalledTimes(2);

    const scope = bindFreshScope(first);
    await resolveReviewDetailReview(first, REVIEW_ID, resolveReview);
    scope.invalidate();
    await resolveReviewDetailReview(first, REVIEW_ID, resolveReview);
    await resolveReviewDetailReview(first, REVIEW_ID, resolveReview);
    expect(resolveReview).toHaveBeenCalledTimes(5);
  });

  it('unbinds a scope so later lookups fall back to direct resolution', async () => {
    const ctx = makeContext();
    const scope = bindFreshScope(ctx);
    const resolve = jest.fn(async () => ({ id: REVIEW_ID }));

    await resolveReviewDetailReview(ctx, REVIEW_ID, resolve);
    unbindReviewDetailPrefetchScope(ctx, scope);
    await resolveReviewDetailReview(ctx, REVIEW_ID, resolve);
    await resolveReviewDetailReview(ctx, REVIEW_ID, resolve);

    expect(resolve).toHaveBeenCalledTimes(3);
  });
});
