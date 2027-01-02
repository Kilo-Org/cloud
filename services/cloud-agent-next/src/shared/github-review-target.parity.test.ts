import {
  COUNCIL_VERDICT_BLOCK_DELIMITERS as canonicalCouncilVerdictBlockDelimiters,
  REVIEW_SUMMARY_FOOTER_MARKERS as canonicalFooterMarkers,
  REVIEW_SUMMARY_HISTORY_BLOCK_DELIMITERS as canonicalHistoryBlockDelimiters,
  REVIEW_SUMMARY_HISTORY_ENTRY as canonicalHistoryEntry,
  REVIEW_SUMMARY_MARKER as canonicalSummaryMarker,
  REVIEW_SUMMARY_MISSING_MARKER as canonicalSummaryMissingMarker,
  REVIEW_SUMMARY_PUBLICATION_FAILURE_MARKER as canonicalPublicationFailureMarker,
  createCouncilVerdictBlockPattern as createCanonicalCouncilVerdictBlockPattern,
  createReviewHistoryBlockPattern as createCanonicalReviewHistoryBlockPattern,
} from '@kilocode/app-shared/code-review';
import { describe, expect, it } from 'vitest';
import { controlPlaneRouteSpecSchema } from './control-plane-protocol.js';
import {
  COUNCIL_VERDICT_BLOCK_DELIMITERS,
  GITHUB_REVIEW_PUBLICATION_FAILURE_MARKER,
  GITHUB_REVIEW_SUMMARY_MARKER,
  GITHUB_REVIEW_SUMMARY_MISSING_MARKER,
  REVIEW_SUMMARY_FOOTER_MARKERS,
  REVIEW_SUMMARY_HISTORY_BLOCK_DELIMITERS,
  REVIEW_SUMMARY_HISTORY_ENTRY,
  createCouncilVerdictBlockPattern,
  createReviewHistoryBlockPattern,
  githubReviewTargetSchema,
  parseGitHubReviewTarget,
  serializeGitHubReviewTarget,
  type GitHubReviewTarget,
} from './github-review-target.js';

describe('github review summary marker mirror parity', () => {
  it('uses the same constants as the canonical contract', () => {
    expect(GITHUB_REVIEW_SUMMARY_MARKER).toBe(canonicalSummaryMarker);
    expect(GITHUB_REVIEW_SUMMARY_MISSING_MARKER).toBe(canonicalSummaryMissingMarker);
    expect(GITHUB_REVIEW_PUBLICATION_FAILURE_MARKER).toBe(canonicalPublicationFailureMarker);
    expect(REVIEW_SUMMARY_HISTORY_ENTRY).toBe(canonicalHistoryEntry);
    expect(REVIEW_SUMMARY_FOOTER_MARKERS).toEqual(canonicalFooterMarkers);
    expect(REVIEW_SUMMARY_HISTORY_BLOCK_DELIMITERS).toEqual(canonicalHistoryBlockDelimiters);
    expect(COUNCIL_VERDICT_BLOCK_DELIMITERS).toEqual(canonicalCouncilVerdictBlockDelimiters);
  });

  it('matches and strips the same blocks as the canonical patterns', () => {
    const bodies = [
      'Summary\n<!-- kilo-review-history -->old<!-- /kilo-review-history -->\nTail',
      'Summary\n<!-- kilo-council-verdict:start -->\nverdict\n<!-- kilo-council-verdict:end -->\nTail',
      '<!-- kilo-review-history -->unclosed',
      '<!-- kilo-council-verdict:end -->stray',
      'No reserved blocks here.',
    ];
    for (const body of bodies) {
      const history = createReviewHistoryBlockPattern();
      const canonicalHistory = createCanonicalReviewHistoryBlockPattern();
      expect(history.source).toBe(canonicalHistory.source);
      expect(history.flags).toBe(canonicalHistory.flags);
      expect(body.match(history)?.[0] ?? null).toBe(body.match(canonicalHistory)?.[0] ?? null);
      expect(body.replace(history, '')).toBe(body.replace(canonicalHistory, ''));

      const council = createCouncilVerdictBlockPattern();
      const canonicalCouncil = createCanonicalCouncilVerdictBlockPattern();
      expect(council.source).toBe(canonicalCouncil.source);
      expect(council.flags).toBe(canonicalCouncil.flags);
      expect(body.match(council)?.[0] ?? null).toBe(body.match(canonicalCouncil)?.[0] ?? null);
      expect(body.replace(council, '')).toBe(body.replace(canonicalCouncil, ''));
    }
  });
});

describe('github review target validation parity', () => {
  const routeSpec = (target: unknown) => ({
    sessionId: 'workspace_00000000-0000-4000-8000-000000000001',
    kiloSessionId: 'session_00000000-0000-4000-8000-000000000001',
    directory: '/workspace/repo',
    attemptId: 'attempt-1',
    githubReviewTarget: target,
  });

  const validTarget = {
    repo: 'owner/repo',
    pullRequestNumber: 42,
    appType: 'standard' as const,
    botUserId: '123456',
  };

  it('accepts and round-trips the same valid targets at both boundaries', () => {
    const validTargets: GitHubReviewTarget[] = [
      validTarget,
      { ...validTarget, appType: 'lite' },
      {
        ...validTarget,
        repo: `${'a'.repeat(100)}/${'b'.repeat(100)}`,
        botUserId: 'x'.repeat(256),
      },
    ];
    for (const target of validTargets) {
      expect(githubReviewTargetSchema.safeParse(target).success).toBe(true);
      expect(controlPlaneRouteSpecSchema.safeParse(routeSpec(target)).success).toBe(true);
      const raw = serializeGitHubReviewTarget(target);
      expect(parseGitHubReviewTarget(raw)).toEqual(target);
      expect(JSON.parse(raw)).toEqual(target);
    }
  });

  it('rejects the same invalid targets at both boundaries', () => {
    const invalidTargets: Array<[string, unknown]> = [
      ['extra key', { ...validTarget, extra: true }],
      ['missing field', { ...validTarget, botUserId: undefined }],
      ['empty repo', { ...validTarget, repo: '' }],
      ['overlong repo', { ...validTarget, repo: `${'a'.repeat(101)}/${'b'.repeat(100)}` }],
      ['overlong repo segment', { ...validTarget, repo: `${'a'.repeat(100)}/${'b'.repeat(101)}` }],
      ['repo without slash', { ...validTarget, repo: 'ownerrepo' }],
      ['repo with leading slash', { ...validTarget, repo: '/repo' }],
      ['repo with trailing slash', { ...validTarget, repo: 'owner/' }],
      ['repo with extra segment', { ...validTarget, repo: 'owner/repo/extra' }],
      ['repo with dot segment', { ...validTarget, repo: 'acme/..' }],
      ['repo with dot segment', { ...validTarget, repo: 'acme/.' }],
      ['repo with whitespace', { ...validTarget, repo: 'acme/re po' }],
      ['repo with query character', { ...validTarget, repo: 'acme/repo?x=1' }],
      ['repo with fragment character', { ...validTarget, repo: 'acme/repo#frag' }],
      ['repo with url-reserved character', { ...validTarget, repo: 'acme/re%70o' }],
      ['empty bot user id', { ...validTarget, botUserId: '' }],
      ['overlong bot user id', { ...validTarget, botUserId: 'x'.repeat(257) }],
      ['zero pull request', { ...validTarget, pullRequestNumber: 0 }],
      ['negative pull request', { ...validTarget, pullRequestNumber: -1 }],
      ['fractional pull request', { ...validTarget, pullRequestNumber: 1.5 }],
      ['string pull request', { ...validTarget, pullRequestNumber: '42' }],
      ['unknown app type', { ...validTarget, appType: 'enterprise' }],
    ];
    for (const [name, target] of invalidTargets) {
      expect(githubReviewTargetSchema.safeParse(target).success, name).toBe(false);
      expect(controlPlaneRouteSpecSchema.safeParse(routeSpec(target)).success, name).toBe(false);
      expect(parseGitHubReviewTarget(JSON.stringify(target)), name).toBeNull();
    }
  });

  it('returns null for absent, empty, or malformed JSON payloads', () => {
    for (const raw of [undefined, null, '', '{', 'null', '[]', '"owner/repo"']) {
      expect(parseGitHubReviewTarget(raw)).toBeNull();
    }
  });
});
