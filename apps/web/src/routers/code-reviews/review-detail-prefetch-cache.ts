export type ReviewDetailPrefetchContext = {
  user: { id: string; is_admin?: boolean };
  userBearerFamily?: string;
  requestCache?: object;
};

type ReviewDetailAttemptLike = { id: string };

export type ReviewDetailPrefetchScope = {
  loadReview<T>(key: string, resolve: () => Promise<T>): Promise<T>;
  loadAttempts<T extends readonly ReviewDetailAttemptLike[]>(
    key: string,
    resolve: () => Promise<T>
  ): Promise<T>;
  loadAttempt<T extends ReviewDetailAttemptLike>(
    key: string,
    attemptId: string,
    resolve: () => Promise<T | null>
  ): Promise<T | null>;
  loadOrganizationAccess<T>(key: string, resolve: () => Promise<T>): Promise<T>;
  invalidate(): void;
};

/**
 * Per-prefetch cache for the review detail's sequential `get` and
 * `getReviewStreamInfo` procedures. Sequential calls reuse the review row,
 * the ordinary-member organization access verdict, and the attempts already
 * loaded by `get`. Every entry expires when the prefetch settles, and rejected
 * promises are evicted so failures are never memoized.
 */
export function createReviewDetailPrefetchScope(): ReviewDetailPrefetchScope {
  let invalidated = false;
  const reviews = new Map<string, Promise<unknown>>();
  const attemptsByReview = new Map<string, Promise<unknown>>();
  const organizationAccess = new Map<string, Promise<unknown>>();

  function memoize<T>(
    map: Map<string, Promise<unknown>>,
    key: string,
    resolve: () => Promise<T>
  ): Promise<T> {
    if (invalidated) return resolve();
    const existing = map.get(key);
    if (existing !== undefined) return existing as Promise<T>;

    const promise = (async () => resolve())();
    map.set(key, promise);
    promise.then(undefined, () => {
      if (map.get(key) === promise) map.delete(key);
    });
    return promise;
  }

  return {
    loadReview<T>(key: string, resolve: () => Promise<T>): Promise<T> {
      return memoize(reviews, key, resolve);
    },
    loadAttempts<T extends readonly ReviewDetailAttemptLike[]>(
      key: string,
      resolve: () => Promise<T>
    ): Promise<T> {
      return memoize(attemptsByReview, key, resolve);
    },
    async loadAttempt<T extends ReviewDetailAttemptLike>(
      key: string,
      attemptId: string,
      resolve: () => Promise<T | null>
    ): Promise<T | null> {
      if (invalidated) return resolve();
      const cachedAttempts = attemptsByReview.get(key);
      if (cachedAttempts === undefined) return resolve();

      let attempts: readonly ReviewDetailAttemptLike[];
      try {
        attempts = (await cachedAttempts) as readonly ReviewDetailAttemptLike[];
      } catch {
        return resolve();
      }
      const match = attempts.find(attempt => attempt.id === attemptId);
      return match ? (match as T) : null;
    },
    loadOrganizationAccess<T>(key: string, resolve: () => Promise<T>): Promise<T> {
      return memoize(organizationAccess, key, resolve);
    },
    invalidate() {
      invalidated = true;
      reviews.clear();
      attemptsByReview.clear();
      organizationAccess.clear();
    },
  };
}

const reviewDetailPrefetchScopes = new WeakMap<object, ReviewDetailPrefetchScope>();

function scopeKey(ctx: ReviewDetailPrefetchContext): object {
  return ctx.requestCache ?? ctx;
}

function privateKey(ctx: ReviewDetailPrefetchContext, id: string): string {
  return `${ctx.user.id}\u0000${id}`;
}

export function bindReviewDetailPrefetchScope(
  ctx: ReviewDetailPrefetchContext,
  scope: ReviewDetailPrefetchScope
): void {
  reviewDetailPrefetchScopes.set(scopeKey(ctx), scope);
}

export function unbindReviewDetailPrefetchScope(
  ctx: ReviewDetailPrefetchContext,
  scope: ReviewDetailPrefetchScope
): void {
  const key = scopeKey(ctx);
  if (reviewDetailPrefetchScopes.get(key) === scope) {
    reviewDetailPrefetchScopes.delete(key);
  }
}

function getScope(ctx: ReviewDetailPrefetchContext): ReviewDetailPrefetchScope | undefined {
  return reviewDetailPrefetchScopes.get(scopeKey(ctx));
}

export function resolveReviewDetailReview<T>(
  ctx: ReviewDetailPrefetchContext,
  reviewId: string,
  resolve: () => Promise<T>
): Promise<T> {
  const scope = getScope(ctx);
  if (scope === undefined) return resolve();
  return scope.loadReview(privateKey(ctx, reviewId), resolve);
}

export function resolveReviewDetailAttempts<T extends readonly ReviewDetailAttemptLike[]>(
  ctx: ReviewDetailPrefetchContext,
  reviewId: string,
  resolve: () => Promise<T>
): Promise<T> {
  const scope = getScope(ctx);
  if (scope === undefined) return resolve();
  return scope.loadAttempts(privateKey(ctx, reviewId), resolve);
}

export function resolveReviewDetailAttempt<T extends ReviewDetailAttemptLike>(
  ctx: ReviewDetailPrefetchContext,
  reviewId: string,
  attemptId: string,
  resolve: () => Promise<T | null>
): Promise<T | null> {
  const scope = getScope(ctx);
  if (scope === undefined) return resolve();
  return scope.loadAttempt(privateKey(ctx, reviewId), attemptId, resolve);
}

/**
 * Only ordinary, non-staff, non-UTS requests can reuse their organization
 * access verdict. Staff, support, and UTS admissions depend on the procedure
 * path and audit/step-up state, matching the sidebar prefetch cache.
 */
function canShareOrganizationAccess(
  ctx: ReviewDetailPrefetchContext,
  organizationId: string | null | undefined
): organizationId is string {
  if (organizationId === null || organizationId === undefined) return false;
  if (ctx.userBearerFamily === 'uts') return false;
  return !ctx.user.is_admin;
}

export function resolveReviewDetailOrganizationAccess<T>(
  ctx: ReviewDetailPrefetchContext,
  organizationId: string | null | undefined,
  resolve: () => Promise<T>
): Promise<T> {
  if (!canShareOrganizationAccess(ctx, organizationId)) return resolve();
  const scope = getScope(ctx);
  if (scope === undefined) return resolve();
  return scope.loadOrganizationAccess(privateKey(ctx, organizationId.toLowerCase()), resolve);
}
