import {
  deletionAttentionHint,
  deletionManualSearchHref,
} from '@/lib/user/deletion-queue/deletion-hints';

describe('deletionManualSearchHref', () => {
  it('preserves exact opaque user IDs in PostHog search links', () => {
    expect(
      deletionManualSearchHref({
        stepKey: 'posthog',
        userId: 'oauth/GitHub/Opaque ID+42',
        email: 'ignored@example.com',
      })
    ).toEqual({
      href: 'https://us.posthog.com/persons?search=oauth%2FGitHub%2FOpaque%20ID%2B42',
      label: 'Open PostHog persons',
    });
  });

  it.each([
    ['posthog', 'https://us.posthog.com/persons?search=customer%40example.com'],
    ['substack', 'https://kilocode.substack.com/publish/subscribers?s=customer%40example.com'],
  ])('retains email normalization for ordinary %s searches', (stepKey, href) => {
    expect(deletionManualSearchHref({ stepKey, email: ' Customer@Example.com ' })?.href).toBe(href);
  });

  it('leaves the PostHog search unfiltered when a user ID was scrubbed', () => {
    expect(deletionManualSearchHref({ stepKey: 'posthog', userId: null })?.href).toBe(
      'https://us.posthog.com/persons'
    );
  });
});

describe('deletionAttentionHint', () => {
  it('returns operator copy for known codes', () => {
    expect(deletionAttentionHint('protected_self')).toEqual({
      title: 'You cannot delete your own account',
      action: 'Ask another admin to submit this request.',
    });
    expect(deletionAttentionHint('credential_expired')).toEqual({
      title: 'Substack credential expired',
      action: 'Replace the Substack session credential, then Retry.',
    });
    expect(deletionAttentionHint('http_404')?.title).toBe('Provider returned HTTP 404');
    expect(deletionAttentionHint('posthog_ambiguous')?.action).toMatch(/Mark done/);
    expect(deletionAttentionHint('posthog_shared_identity')).toEqual({
      title: 'PostHog person is shared with another Kilo user',
      action:
        'Do not delete this PostHog person from this request. Split the shared person, then Retry or Mark done with evidence.',
    });
    expect(deletionAttentionHint('already_active')?.title).toMatch(/already in the queue/);
    expect(deletionAttentionHint('usage_prefix_progress_invalid')?.action).not.toMatch(/Mark done/);
    expect(deletionAttentionHint('delete_ready_missing')?.action).toMatch(/delete-ready/);
    expect(deletionAttentionHint('ticket_requester_unverified')?.action).toMatch(
      /verify|confirm mailbox ownership/i
    );
    expect(deletionAttentionHint('ticket_requester_unverified')?.action).toMatch(/re-enqueue/i);
    expect(deletionAttentionHint('completion_email_unavailable')).toEqual({
      title: 'Completion email provider is not configured',
      action: 'Repair the Mailgun configuration, then use Retry to send the completion email.',
    });
    expect(deletionAttentionHint('completion_email_ambiguous')?.action).toMatch(
      /without resending/
    );
    expect(deletionAttentionHint('session_worktree_deleting')?.title).toBe(
      'A worktree deletion keeps refusing session deletes'
    );
    expect(deletionAttentionHint('kfactory_erasure_failed')).toEqual({
      title: 'KFactory database erasure failed',
      action:
        'Confirm KFactory database migrations and factory_app grants are applied and the database is reachable, then Retry.',
    });
    expect(deletionAttentionHint('kfactory_erasure_failed')?.action).not.toMatch(/Mark done/);
  });

  it('distinguishes 403 permission from expiration and explains TOTP reauth', () => {
    expect(deletionAttentionHint('substack_forbidden')?.action).toMatch(/permission/);
    expect(deletionAttentionHint('substack_forbidden')?.title).not.toMatch(/expired/i);
    expect(deletionAttentionHint('substack_totp_invalid')?.action).toMatch(/base32/);
    expect(deletionAttentionHint('substack_reauth_required')?.action).toMatch(/TOTP secret/);
    expect(deletionAttentionHint('substack_reauth_method_unsupported')?.title).toMatch(/TOTP/);
    expect(deletionAttentionHint('substack_reauth_rejected')?.action).toMatch(/TOTP secret/);
    expect(deletionAttentionHint('substack_reauth_incomplete')?.action).toMatch(/Retry/);
    expect(deletionAttentionHint('substack_cookie_persist_failed')?.action).toMatch(/fresh cookie/);
    expect(deletionAttentionHint('substack_credential_changed')?.action).toMatch(/replaced/);
  });

  it('falls back for other HTTP statuses', () => {
    expect(deletionAttentionHint('http_401')).toEqual({
      title: 'Provider returned HTTP 401',
      action:
        'Open the provider, confirm the resource, then Retry. If the provider UI shows the work is already done, Mark done with evidence.',
    });
    expect(deletionAttentionHint('http_503')).toMatchObject({
      title: 'Provider returned HTTP 503',
    });
  });

  it('humanizes unknown codes and returns null for empty input', () => {
    expect(deletionAttentionHint(null)).toBeNull();
    expect(deletionAttentionHint(undefined)).toBeNull();
    expect(deletionAttentionHint('')).toBeNull();
    expect(deletionAttentionHint('totally_new_code')).toEqual({
      title: 'Totally new code',
      action:
        'Retry after fixing the cause, or Mark done if you completed this task outside the queue.',
    });
  });
});
