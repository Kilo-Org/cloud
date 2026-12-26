import { CODE_REVIEW_TERMINAL_REASONS } from '@kilocode/db/schema-types';
import { CODE_REVIEW_ACTION_REQUIRED_REASONS } from './action-required-shared';
import type * as TerminalReasonCopyModule from './terminal-reason-copy';
import {
  getCodeReviewTerminalReasonCopy,
  listAuthoredSummaryBodies,
  MODEL_NOT_FOUND_SUMMARY_BODY,
  REVIEW_SUMMARY_NOT_PUBLISHED_MARKER,
} from './terminal-reason-copy';

/**
 * Derived rather than hardcoded so the invariants below automatically cover any
 * reason added to the copy map later.
 */
const REASONS_WITH_COPY = CODE_REVIEW_TERMINAL_REASONS.filter(reason =>
  getCodeReviewTerminalReasonCopy(reason)
);

describe('getCodeReviewTerminalReasonCopy', () => {
  it('returns null for reasons without customer-facing copy', () => {
    expect(getCodeReviewTerminalReasonCopy(null)).toBeNull();
    expect(getCodeReviewTerminalReasonCopy(undefined)).toBeNull();
    expect(getCodeReviewTerminalReasonCopy('sandbox_error')).toBeNull();
    expect(getCodeReviewTerminalReasonCopy('assistant_failed')).toBeNull();
  });

  it('names the customer key for a byok rate limit', () => {
    expect(getCodeReviewTerminalReasonCopy('assistant_rate_limited_byok')).toMatchObject({
      label: 'Rate limited',
      message: 'Your provider API key hit its rate limit.',
      checkTitle: 'Kilo Code Review rate limited',
      checkSummary: 'Your provider API key hit its rate limit.',
    });
  });

  it('maps workspace and repository failures to recovery guidance', () => {
    const reasons = [
      'workspace_setup_failed',
      'repository_clone_failed',
      'repository_auth_failed',
      'repository_checkout_failed',
    ];

    for (const reason of reasons) {
      const copy = getCodeReviewTerminalReasonCopy(reason);
      expect(copy).not.toBeNull();
      expect(copy?.summaryBody.startsWith('<!-- kilo-review -->')).toBe(true);
      expect(copy?.label.length).toBeGreaterThan(0);
      expect(copy?.message.length).toBeGreaterThan(0);
      expect(copy?.checkTitle.length).toBeGreaterThan(0);
      expect(copy?.checkSummary.length).toBeGreaterThan(0);
    }

    expect(getCodeReviewTerminalReasonCopy('repository_auth_failed')).toMatchObject({
      label: 'Repository access denied',
      message:
        'Kilo could not authenticate to the repository. Check the repository integration permissions, then retry the review.',
      checkTitle: 'Kilo Code Review could not access the repository',
    });
    expect(getCodeReviewTerminalReasonCopy('workspace_setup_failed')?.summaryBody).toContain(
      'Retry the review'
    );
  });

  // Code-review sessions carry no setup commands, profile, or environment, and
  // Code Reviewer settings expose no setup-command field. Until a real remedy
  // can be stated, setup_command_failed keeps the raw diagnostic instead of
  // getting copy that points at nonexistent settings.
  it('leaves setup_command_failed without copy', () => {
    expect(getCodeReviewTerminalReasonCopy('setup_command_failed')).toBeNull();
  });

  it('explains the model-limitation reasons', () => {
    expect(getCodeReviewTerminalReasonCopy('assistant_output_limit')).toMatchObject({
      label: 'Output limit reached',
      checkTitle: 'Kilo Code Review hit the output limit',
    });
    expect(getCodeReviewTerminalReasonCopy('assistant_context_limit')).toMatchObject({
      label: 'Context limit reached',
      checkTitle: 'Kilo Code Review exceeded the context window',
    });
    expect(getCodeReviewTerminalReasonCopy('assistant_content_filter')).toMatchObject({
      label: 'Blocked by content filter',
      checkTitle: 'Kilo Code Review blocked by content filter',
    });
    expect(getCodeReviewTerminalReasonCopy('assistant_structured_output')).toMatchObject({
      label: 'Unexpected model output',
      checkTitle: 'Kilo Code Review produced unusable output',
    });
  });

  it('describes BYOK request rejection without claiming an invalid key or disabling reviews', () => {
    const copy = getCodeReviewTerminalReasonCopy('assistant_invalid_request_byok');
    expect(copy).toMatchObject({
      label: 'Provider rejected request',
      message: 'Your provider rejected the request. Check your provider account and settings.',
      checkTitle: 'Kilo Code Review request rejected by your provider',
      checkSummary: 'Your provider rejected the request. Check your provider account and settings.',
    });
    expect(copy?.summaryBody.replace(/\s+/g, ' ')).toContain('Kilo does not retry automatically');
    expect(copy?.summaryBody).toContain('inline comments');
    expect(copy?.summaryBody).not.toMatch(/disabled|invalid key/i);
    expect(getCodeReviewTerminalReasonCopy('assistant_invalid_request')).toBeNull();
  });

  it('tells the customer how to recover from each model-limit failure', () => {
    const remedies: Record<string, string> = {
      assistant_output_limit: 'thinking effort',
      assistant_context_limit: 'split the change',
      assistant_content_filter: 'different model',
      assistant_structured_output: 'different model',
    };

    for (const [reason, remedy] of Object.entries(remedies)) {
      const wording = getCodeReviewTerminalReasonCopy(reason)?.summaryBody.replace(/\s+/g, ' ');
      // Inline comments survive the notice, so each summary has to say they are
      // stale rather than let them read as current findings.
      expect(wording).toContain('inline comments');
      expect(wording).toContain(remedy);
    }
  });

  // The summary body replaces the PR comment in place. Losing the marker would
  // orphan the existing comment and post a duplicate on the next run, because
  // that marker is how the comment is found.
  it('starts every summary body with the kilo-review marker', () => {
    for (const reason of REASONS_WITH_COPY) {
      const copy = getCodeReviewTerminalReasonCopy(reason);
      expect(copy?.summaryBody.startsWith('<!-- kilo-review -->')).toBe(true);
    }
  });

  // This copy is published to the pull request, which may be a public
  // repository, so it must read as finished prose rather than a stub.
  it('gives every summary body real content', () => {
    for (const reason of REASONS_WITH_COPY) {
      const copy = getCodeReviewTerminalReasonCopy(reason);
      expect(copy?.summaryBody.replace('<!-- kilo-review -->', '').trim().length).toBeGreaterThan(
        40
      );
    }
  });

  it('explains that the byok rate limit is not retried', () => {
    const copy = getCodeReviewTerminalReasonCopy('assistant_rate_limited_byok');
    // Source line wrapping is not meaningful: markdown collapses single
    // newlines, so assert on the rendered wording rather than the layout.
    const wording = copy?.summaryBody.replace(/\s+/g, ' ');

    expect(wording).toContain('did not run');
    expect(wording).toContain('does not retry automatically');
    // Inline comments are deliberately left in place, so the summary has to say
    // they are stale rather than let them read as current findings.
    expect(wording).toContain('inline comments');
  });

  // 'managed' means the request used Kilo's credentials, which currently
  // conflates our upstream quota with our own abuse rules. Telling a customer to
  // check their key would be wrong in both cases.
  it('does not claim a customer key for managed or unqualified rate limits', () => {
    expect(getCodeReviewTerminalReasonCopy('assistant_rate_limited_managed')).toBeNull();
    expect(getCodeReviewTerminalReasonCopy('assistant_rate_limited')).toBeNull();
  });

  // This map is notification only. Action-required reasons additionally disable
  // Code Reviewer and own their own copy, so overlapping the two would give a
  // reason two competing messages.
  it('does not overlap with the action-required reasons', () => {
    const overlapping = CODE_REVIEW_ACTION_REQUIRED_REASONS.filter(reason =>
      getCodeReviewTerminalReasonCopy(reason)
    );

    expect(overlapping).toEqual([]);
  });

  it('ignores prototype keys', () => {
    expect(getCodeReviewTerminalReasonCopy('constructor')).toBeNull();
    expect(getCodeReviewTerminalReasonCopy('__proto__')).toBeNull();
    expect(getCodeReviewTerminalReasonCopy('toString')).toBeNull();
  });

  // The notice keeps the canonical marker so a later run can replace it, but
  // carries a fixed subtype so the GitLab verifier does not read it as a
  // published summary. It must not claim every inline finding is stale: the
  // review may have posted findings for this run.
  it('marks the missing-summary notice separately from a genuine summary', () => {
    const copy = getCodeReviewTerminalReasonCopy('review_summary_not_published');

    expect(copy).toMatchObject({
      label: 'Summary not published',
      message: 'The review finished, but its summary was not published to the merge request.',
      checkSummary: 'The review finished, but its summary was not published to the merge request.',
    });
    expect(REVIEW_SUMMARY_NOT_PUBLISHED_MARKER).toBe('<!-- kilo-review-summary-missing -->');
    expect(copy?.summaryBody.startsWith('<!-- kilo-review -->')).toBe(true);
    expect(copy?.summaryBody).toContain('<!-- kilo-review-summary-missing -->');
    expect(copy?.summaryBody).not.toMatch(/earlier review/i);
  });

  it('exposes every fixed authored notice to the GitLab verifier', () => {
    const bodies = new Set(listAuthoredSummaryBodies());
    for (const reason of CODE_REVIEW_TERMINAL_REASONS) {
      const copy = getCodeReviewTerminalReasonCopy(reason);
      if (copy) expect(bodies.has(copy.summaryBody)).toBe(true);
    }
    expect(bodies.has(MODEL_NOT_FOUND_SUMMARY_BODY)).toBe(true);
  });

  // The marker must come from the shared publication contract rather than a
  // local literal, so the web notice and the GitHub publisher sanitizer cannot
  // drift apart.
  it('derives the missing-summary marker from the shared review contract', () => {
    jest.isolateModules(() => {
      jest.doMock('@kilocode/app-shared/code-review', () => ({
        REVIEW_SUMMARY_MARKER: '<!-- drift-review -->',
        REVIEW_SUMMARY_MISSING_MARKER: '<!-- drift-sentinel -->',
      }));
      const isolated =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('./terminal-reason-copy') as typeof TerminalReasonCopyModule;
      expect(isolated.REVIEW_SUMMARY_NOT_PUBLISHED_MARKER).toBe('<!-- drift-sentinel -->');
      const copy = isolated.getCodeReviewTerminalReasonCopy('review_summary_not_published');
      expect(copy?.summaryBody.startsWith('<!-- drift-review -->')).toBe(true);
      expect(copy?.summaryBody).toContain('<!-- drift-sentinel -->');
    });
    jest.dontMock('@kilocode/app-shared/code-review');
  });
});
