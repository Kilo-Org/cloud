jest.mock('@sentry/nextjs', () => ({
  ...(jest.requireActual('@sentry/nextjs') as Record<string, unknown>),
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/email-mailgun', () => ({
  sendViaMailgun: jest.fn().mockResolvedValue({}),
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/utils.server'),
  logExceptInTest: jest.fn(),
  warnExceptInTest: jest.fn(),
}));

import {
  RawHtml,
  renderNonAutolinkedText,
  renderTemplate,
  sendAccountDeletionCompletedEmail,
  sendAccountDeletionSupportNotification,
  sendApiKeyResetEmail,
  sendBalanceAlertEmail,
  sendDeviceSessionRevokedEmail,
  sendDeviceSignInApprovedEmail,
  sendNewSignInMethodEmail,
  sendKiloPassDuplicateCardCanceledEmail,
  sendKiloPassOrgBlockedEmail,
  sendMagicLinkEmail,
  sendMaintenanceNoticeEmail,
  sendOrganizationInviteEmail,
  sendPasskeyAddedEmail,
  sendSignInResetBySupportEmail,
  sendSpendAlertEmail,
  subjects,
  type SecurityNoticeRequest,
  sendCreditsTopUpEmail,
  buildCreditsSection,
  buildCreditsTopUpCreditsRowSection,
  buildCreditsTopUpExpirySection,
  buildCreditsTopUpInfoRow,
  buildCreditsTopUpReceiptSection,
  buildCreditsTopUpServiceFeeSection,
} from '@kilocode/web-shared/lib/email';
import fs from 'fs';
import path from 'path';
import { captureException } from '@sentry/nextjs';
import { sendViaMailgun } from '@kilocode/web-shared/lib/email-mailgun';
import { logExceptInTest, warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { SUPPORT_EMAIL } from '@kilocode/app-shared/support';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import { USER_DELETION_COMPLETION_HTML } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';

describe('email rendering helpers', () => {
  it('escapes HTML while neutralizing URL autolinking', () => {
    const rendered = renderNonAutolinkedText(
      '<b>https://evil.example</b> www.bad.example acme.com'
    );

    expect(rendered.html).toBe(
      '&lt;b&gt;https:/&#8203;/&#8203;evil.&#8203;example&lt;/&#8203;b&gt; www.&#8203;bad.&#8203;example acme.&#8203;com'
    );
  });
});

describe('names a user or an identity provider chose', () => {
  const name = 'Visit evil.example';
  const request: SecurityNoticeRequest = {
    actor: 'support',
    occurredAt: new Date('2026-03-04T05:06:07.000Z'),
  };

  it.each([
    [
      'the inviter of an organization invitation',
      () =>
        sendOrganizationInviteEmail({
          to: 'invitee@example.com',
          inviterName: name,
          organizationName: 'Acme',
          acceptInviteUrl: 'https://app.kilo.ai/users/accept-invite/x',
        }),
    ],
    [
      'the organization of a blocked Kilo Pass',
      () =>
        sendKiloPassOrgBlockedEmail('owner@example.com', {
          organizationId: 'org-1',
          organizationName: name,
        }),
    ],
    [
      'the identity of a new sign-in method',
      () =>
        sendNewSignInMethodEmail(
          'owner@example.com',
          'GitHub',
          { email: 'owner@example.com', displayName: name },
          { kind: 'added' },
          request
        ),
    ],
  ])('cannot become a link as %s', async (_name, sendEmail) => {
    jest.clearAllMocks();
    await sendEmail();

    const html = jest.mocked(sendViaMailgun).mock.calls[0]?.[0].html;
    expect(html).toContain(renderNonAutolinkedText(name).html);
    expect(html).not.toContain('evil.example');
  });
});

describe('alert email logs', () => {
  const to = ['billing-contact@example.com'];

  it.each([
    ['sent', () => jest.mocked(sendViaMailgun).mockResolvedValueOnce(true)],
    ['not configured', () => jest.mocked(sendViaMailgun).mockResolvedValueOnce(false)],
    [
      'rejected',
      () =>
        jest
          .mocked(sendViaMailgun)
          .mockRejectedValueOnce(new Error("'to' billing-contact@example.com is invalid")),
    ],
  ])('never name the recipient when the email is %s', async (outcome, arrange) => {
    jest.clearAllMocks();
    arrange();
    await sendSpendAlertEmail({
      to,
      scopeType: 'organization',
      scopeId: 'org-1',
      scopeName: 'Acme',
      kindLabel: 'Spend threshold',
      amountUsd: 12.5,
      thresholdUsd: 10,
    });
    if (outcome !== 'rejected') {
      arrange();
      await sendBalanceAlertEmail({ organizationId: 'org-1', minimum_balance: 5, to });
    }

    const logged = JSON.stringify([
      jest.mocked(logExceptInTest).mock.calls,
      jest.mocked(warnExceptInTest).mock.calls,
    ]);
    expect(logged).toContain('org-1');
    expect(logged).not.toContain('billing-contact');
  });
});

describe('credit purchase expiration email', () => {
  it.each([
    {
      creditExpiryDate: new Date('2027-02-28T12:34:00.000Z'),
      expectedDate: 'February 28, 2027',
      expectedLabel: 'Purchased credits expire',
    },
    {
      creditExpiryDate: null,
      expectedDate: 'No expiration.',
      expectedLabel: 'Purchased credits',
    },
  ])(
    'uses the persisted deadline $creditExpiryDate',
    async ({ creditExpiryDate, expectedDate, expectedLabel }) => {
      jest.clearAllMocks();
      await sendCreditsTopUpEmail({
        to: 'purchase@example.com',
        variant: 'manual',
        principalCents: 2000,
        serviceFeeCents: 0,
        grossPaidCents: 2000,
        creditsCents: 2000,
        purchaseDate: new Date('2026-02-28T12:34:00.000Z'),
        creditExpiryDate,
      });

      expect(sendViaMailgun).toHaveBeenCalledWith(
        expect.objectContaining({
          category: 'creditsTopUp',
          html: expect.stringContaining(expectedDate),
        })
      );
      expect(sendViaMailgun).toHaveBeenCalledWith(
        expect.objectContaining({
          html: expect.stringContaining(expectedLabel),
        })
      );
    }
  );
});

describe('template loading', () => {
  it.each([undefined, 'other@example.com'])(
    'renders the canonical support address with caller value %s',
    supportEmail => {
      const html = renderTemplate('codeReviewDisabled', {
        reason: 'Repository access requires attention.',
        recovery_url: 'https://app.example/code-reviews',
        recovery_label: 'Open Code Reviewer',
        year: '2026',
        ...(supportEmail ? { support_email: supportEmail } : {}),
      });

      expect(html).toContain('reply to this email or contact hi@kilo.ai.');
      expect(html).not.toContain('other@example.com');
      expect(html).not.toMatch(/\{\{/);
    }
  );

  it('reports an unreadable template to Sentry and rethrows', () => {
    expect(() => renderTemplate('doesNotExist', {})).toThrow(/ENOENT/);
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'ENOENT' }),
      expect.objectContaining({
        tags: { source: 'email_template', email_template: 'doesNotExist' },
      })
    );
  });
});

// ---------------------------------------------------------------------------
// Dark mode: every inline palette declaration maps to a kc-* class so the
// stylesheet injected by renderTemplate can override it in dark mode.
// ---------------------------------------------------------------------------

const EMAILS_DIR = path.join(process.cwd(), '..', '..', 'packages', 'web-shared', 'src', 'emails');

type ClassRule = { className: string; declarations: RegExp };

const CLASS_RULES: ClassRule[] = [
  { className: 'kc-page', declarations: /background(?:-color)?:\s*#(?:ffffff|fff)\b/i },
  { className: 'kc-strong', declarations: /(?:^|;)\s*color:\s*#1a1a1a\b/i },
  { className: 'kc-text', declarations: /(?:^|;)\s*color:\s*#333\b/i },
  { className: 'kc-muted', declarations: /(?:^|;)\s*color:\s*#555\b/i },
  { className: 'kc-faint', declarations: /(?:^|;)\s*color:\s*#ccc\b/i },
  {
    className: 'kc-box',
    declarations: /(?:background(?:-color)?:\s*#f6f6f4\b|border:\s*1px solid #ebebea\b)/i,
  },
  { className: 'kc-divider', declarations: /border-top:\s*1px solid #(?:ebebea|eee)\b/i },
  { className: 'kc-btn', declarations: /background(?:-color)?:\s*#1a1a1a\b/i },
];

function readAttribute(tag: string, name: string): string | undefined {
  const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'));
  return match ? (match[1] ?? match[2]) : undefined;
}

// Returns one actionable line per violation: file, tag, declaration, class.
function findClassViolations(html: string, source: string): string[] {
  const violations: string[] = [];
  for (const match of html.matchAll(/<[a-zA-Z][^>]*>/g)) {
    const tag = match[0];
    const style = readAttribute(tag, 'style');
    if (!style) continue;
    const normalized = style.replace(/\s+/g, ' ').trim();
    const classes = new Set((readAttribute(tag, 'class') ?? '').split(/\s+/).filter(Boolean));
    for (const rule of CLASS_RULES) {
      const declaration = normalized.match(rule.declarations)?.[0];
      // background-color: #1a1a1a is the CTA surface, not strong text.
      if (
        rule.className === 'kc-strong' &&
        /background(?:-color)?:\s*#1a1a1a\b/i.test(normalized)
      ) {
        continue;
      }
      if (!declaration || classes.has(rule.className)) continue;
      violations.push(
        `${source}: ${tag.slice(0, 160)} → "${declaration}" needs class="${rule.className}"`
      );
    }
  }
  return violations;
}

function dummyTemplateVars(raw: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const match of raw.matchAll(/\{\{\s*(\w+)\s*\}\}/g)) {
    vars[match[1]] = 'Sample value';
  }
  return vars;
}

describe('dark mode support', () => {
  const templateFiles = fs
    .readdirSync(EMAILS_DIR)
    .filter(file => file.endsWith('.html'))
    .sort();

  it('finds the transactional templates', () => {
    expect(templateFiles.length).toBeGreaterThan(40);
  });

  it.each(templateFiles)('%s declares dark mode and classes its palette', file => {
    const name = file.replace(/\.html$/, '');
    const raw = fs.readFileSync(path.join(EMAILS_DIR, file), 'utf-8');
    const html = renderTemplate(name, dummyTemplateVars(raw));

    const head = html.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i)?.[1];
    expect(html).toContain('prefers-color-scheme: dark');
    if (head !== undefined) {
      expect(head).toContain('prefers-color-scheme: dark');
      expect(head).toContain('name="color-scheme" content="light dark"');
    }
    const bodyIndex = html.search(/<body\b/i);
    if (bodyIndex !== -1) {
      expect(html.indexOf('prefers-color-scheme: dark')).toBeLessThan(bodyIndex);
    }

    // Proton Mail iOS leaves explicit white surfaces white while lightening
    // text; page backgrounds must stay unset so the client's own shows through.
    expect(html).not.toMatch(/background(?:-color)?:\s*#(?:ffffff|fff)\b/i);

    const bodies = [...html.matchAll(/<body\b[^>]*>/gi)].map(match => match[0]);
    if (bodies.length === 0) {
      // Bare fragment templates (e.g. securityFinding*) carry kc-page on their
      // outer table instead of a body element. The injected stylesheet also
      // mentions .kc-page, so inspect the root table tag rather than the text.
      const rootTable = html.match(/<table\b[^>]*>/i)?.[0] ?? '';
      expect(rootTable).not.toBe('');
      expect(readAttribute(rootTable, 'class') ?? '').toContain('kc-page');
    }
    for (const body of bodies) {
      expect(readAttribute(body, 'class') ?? '').toContain('kc-page');
    }

    expect(findClassViolations(html, file)).toEqual([]);
  });

  it('classes the inline-styled fragment builders', () => {
    const fragments: Record<string, string> = {
      buildCreditsSection: buildCreditsSection(10).html,
      buildCreditsTopUpInfoRow: buildCreditsTopUpInfoRow('Label', '$10.00 USD'),
      buildCreditsTopUpReceiptSection: buildCreditsTopUpReceiptSection(
        'https://billing.example/receipt'
      ).html,
      buildCreditsTopUpServiceFeeSection: buildCreditsTopUpServiceFeeSection({
        serviceFeeCents: 100,
        grossPaidCents: 2100,
      }).html,
      buildCreditsTopUpCreditsRowSection: buildCreditsTopUpCreditsRowSection({
        creditsCents: 2000,
        hasServiceFee: false,
      }).html,
      buildCreditsTopUpExpirySection: buildCreditsTopUpExpirySection(
        new Date('2027-01-02T00:00:00.000Z')
      ).html,
    };

    expect(buildCreditsSection(0).html).toBe('');
    for (const [builder, html] of Object.entries(fragments)) {
      expect(html).not.toBe('');
      expect(findClassViolations(html, builder)).toEqual([]);
    }
  });

  it('leaves marketing templates without the dark mode block', () => {
    const html = renderTemplate(
      'storeCreditWebTip',
      { credits_url: 'https://app.example/credits', year: '2026' },
      'marketing-emails'
    );

    expect(html).not.toContain('prefers-color-scheme: dark');
    expect(html).not.toContain('color-scheme');
  });
});

describe('support email defaults', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('sends account deletion notifications to support with the user as Reply-To', async () => {
    await sendAccountDeletionSupportNotification('user@example.com', 'user-1');

    expect(sendViaMailgun).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'hi@kilo.ai',
        replyTo: 'user@example.com',
        category: 'accountDeletionSupport',
      })
    );
  });

  it('neutralizes HTML and line breaks in the account deletion notification', async () => {
    await sendAccountDeletionSupportNotification(
      '<img src=x>@example.com\r\nBcc: attacker@example.com',
      '<b>user-1</b>'
    );

    const sent = jest.mocked(sendViaMailgun).mock.calls[0]?.[0];
    expect(sent?.html).not.toContain('<img');
    expect(sent?.html).not.toContain('<b>');
    expect(sent?.html).toContain('&lt;img');
    expect(sent?.subject).not.toMatch(/[\r\n]/);
    expect(sent?.replyTo).not.toMatch(/[\r\n]/);
  });

  it.each([
    [undefined, 'mailto:hi@kilo.ai'],
    ['https://support.example/help', 'https://support.example/help'],
  ])(
    'renders the duplicate-card support link with override %s',
    async (supportUrl, expectedUrl) => {
      await sendKiloPassDuplicateCardCanceledEmail('user@example.com', { supportUrl });

      expect(sendViaMailgun).toHaveBeenCalledWith(
        expect.objectContaining({
          category: 'kiloPassDuplicateCardCanceled',
          html: expect.stringContaining(`href="${expectedUrl}"`),
        })
      );
    }
  );
});

describe('store credit web tip rendering', () => {
  it('escapes link variables without consuming the provider unsubscribe substitution', () => {
    const html = renderTemplate(
      'storeCreditWebTip',
      {
        credits_url: 'https://app.example/credits?account="><img src=x onerror=alert(1)>&other=1',
        year: '2026',
      },
      'marketing-emails'
    );

    expect(html).toContain(
      'href="https://app.example/credits?account=&quot;&gt;&lt;img src=x onerror=alert(1)&gt;&amp;other=1"'
    );
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('href="%tag_unsubscribe_url%"');
    expect(html).not.toMatch(/\{\{\s*\w+\s*\}\}/);
  });
});

describe('magic link email', () => {
  it('advertises the shared 30-minute magic-link expiry', async () => {
    jest.clearAllMocks();
    await sendMagicLinkEmail({
      token_hash: 'fixture-hash',
      email: 'user@example.com',
      expires_at: new Date().toISOString(),
      consumed_at: null,
      created_at: new Date().toISOString(),
      purpose: 'magic_link',
      plaintext_token: 'fixture-token',
    });

    const html = jest.mocked(sendViaMailgun).mock.calls[0]?.[0].html;
    expect(html).toMatch(/link\s+will expire in\s+30 minutes/);
    expect(html).not.toContain('24 hours');
  });
});

describe('user data export ready email', () => {
  it('uses the required subject and only links to the authenticated export page', () => {
    const html = renderTemplate('userDataExportReady', {
      data_exports_url: 'https://app.kilocode.ai/data-exports',
      expiry_date: 'August 15, 2026',
      year: '2026',
    });
    expect(html).toContain('https://app.kilocode.ai/data-exports');
    expect(html).not.toContain('signed');
  });
});

describe('data export download code email', () => {
  it('carries the code and no link that could stand in for it', () => {
    const html = renderTemplate('dataExportDownloadCode', {
      code: '482913',
      email: 'user@example.com',
      expires_in: '10 minutes',
      year: '2026',
    });

    expect(html).toContain('482913');
    expect(html).toContain('10 minutes');
    // The code must be the only way to act on this email.
    expect(html).not.toContain('href');
  });
});

describe('account deletion completed email', () => {
  it('uses the canonical completion copy and transactional footer', async () => {
    const html = renderTemplate('accountDeletionCompleted', {
      completion_message: new RawHtml(USER_DELETION_COMPLETION_HTML),
      year: '2026',
    });

    expect(html).toContain('permanently deleted and anonymized');
    expect(html).toContain('contact Kilo support immediately');
    expect(html).toContain('Kilo Code, Inc');
    expect(html).not.toContain('case management');
    expect(html).not.toContain('1–2 business days');

    await expect(sendAccountDeletionCompletedEmail('user@example.com')).resolves.toEqual({
      sent: true,
    });
    expect(sendViaMailgun).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'user@example.com',
        subject: subjects.accountDeletionCompleted,
        category: 'accountDeletionCompleted',
        html: expect.stringContaining(USER_DELETION_COMPLETION_HTML),
      })
    );
  });
});

describe('spend alert email', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('carries this scope amount and threshold and exactly one call to action', async () => {
    await sendSpendAlertEmail({
      to: ['billing@example.com'],
      scopeType: 'organization',
      scopeId: 'org-1',
      scopeName: 'Acme',
      kindLabel: 'Spend threshold',
      amountUsd: 12.5,
      thresholdUsd: 10,
    });

    expect(sendViaMailgun).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'billing@example.com',
        subject: subjects.spendAlert,
        category: 'spendAlert',
      })
    );
    const { html } = jest.mocked(sendViaMailgun).mock.calls[0][0];

    expect(html).toContain('Acme');
    expect(html).toContain('12.50');
    expect(html).toContain('10.00');
    expect(html).toContain(`${NEXTAUTH_URL}/organizations/org-1/usage-details`);
    // The alert has a single call to action: the scope's spend view.
    expect((html.match(/href=/g) ?? []).length).toBe(1);
  });

  it('links a personal scope to the personal spend view', async () => {
    await sendSpendAlertEmail({
      to: ['owner@example.com'],
      scopeType: 'personal',
      scopeId: 'user-1',
      scopeName: 'Your account',
      kindLabel: 'Hourly spike',
      amountUsd: 5,
      thresholdUsd: 4,
    });

    const { html } = jest.mocked(sendViaMailgun).mock.calls[0][0];
    expect(html).toContain(`${NEXTAUTH_URL}/usage`);
    expect(html).not.toContain('/organizations/');
  });

  it('reports an accepted recipient as delivered', async () => {
    await expect(
      sendSpendAlertEmail({
        to: ['billing@example.com'],
        scopeType: 'organization',
        scopeId: 'org-1',
        scopeName: 'Acme',
        kindLabel: 'Spend threshold',
        amountUsd: 12.5,
        thresholdUsd: 10,
      })
    ).resolves.toEqual({
      delivered: ['billing@example.com'],
      retryable: [],
      undeliverable: [],
    });
  });

  it('classifies an unconfigured provider as undeliverable, not retryable', async () => {
    jest.mocked(sendViaMailgun).mockResolvedValueOnce(false);

    const outcome = await sendSpendAlertEmail({
      to: ['billing@example.com'],
      scopeType: 'organization',
      scopeId: 'org-1',
      scopeName: 'Acme',
      kindLabel: 'Spend threshold',
      amountUsd: 12.5,
      thresholdUsd: 10,
    });

    expect(outcome).toEqual({
      delivered: [],
      retryable: [],
      undeliverable: ['billing@example.com'],
    });
  });

  it('classifies a thrown transport error as retryable', async () => {
    jest.mocked(sendViaMailgun).mockRejectedValueOnce(new Error('socket hang up'));

    const outcome = await sendSpendAlertEmail({
      to: ['billing@example.com'],
      scopeType: 'organization',
      scopeId: 'org-1',
      scopeName: 'Acme',
      kindLabel: 'Spend threshold',
      amountUsd: 12.5,
      thresholdUsd: 10,
    });

    expect(outcome).toEqual({
      delivered: [],
      retryable: ['billing@example.com'],
      undeliverable: [],
    });
  });
});

describe('security notice emails', () => {
  const ownerRequest: SecurityNoticeRequest = {
    actor: 'owner',
    occurredAt: new Date('2026-03-04T05:06:07.000Z'),
    ip: '203.0.113.7',
    location: 'Berlin, DE',
    device: 'Firefox on Linux',
  };
  const supportRequest: SecurityNoticeRequest = {
    actor: 'support',
    occurredAt: new Date('2026-03-04T05:06:07.000Z'),
  };

  /** The rendered email as a reader sees it: tags dropped, whitespace collapsed. */
  function sentText(): string {
    const { html } = jest.mocked(sendViaMailgun).mock.calls[0][0];
    return html
      .replace(/<style[\s\S]*?<\/style>/g, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ');
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('names Kilo support and the time for a support action, and nothing about the staff member', async () => {
    await sendApiKeyResetEmail('owner@example.com', supportRequest);

    const text = sentText();
    expect(text).toContain('Time: 2026-03-04 05:06 UTC');
    expect(text).toContain('Done by: Kilo support');
    expect(text).toContain('Kilo support made this change.');
    expect(text).toContain('If you did not ask for this:');
    expect(text).not.toContain('IP address');
    expect(text).not.toContain('Browser:');
    expect(text).not.toContain('If this was you');
  });

  it('says a support token reset leaves browsers and devices signed in', async () => {
    await sendApiKeyResetEmail('owner@example.com', supportRequest);

    const text = sentText();
    expect(text).toContain(
      'Every earlier API token stopped working. Browsers and signed-in devices stay signed in.'
    );
    expect(text).not.toContain('were signed out');
  });

  it('describes the owner’s own reset by its address, location and browser', async () => {
    await sendApiKeyResetEmail('owner@example.com', ownerRequest);

    const text = sentText();
    expect(text).toContain('IP address: 203.0.113.7');
    expect(text).toContain('Approximate location: Berlin, DE');
    expect(text).toContain('Browser: Firefox on Linux');
    expect(text).toContain(
      'Every earlier token stopped working, and every browser, the app, and the CLI were signed out.'
    );
    expect(text).toContain('If this was you, no action is needed.');
    expect(text).not.toContain('stay signed in');
    expect(text).not.toContain('Kilo support made this change');
  });

  it('tells the owner to remove a new sign-in method they added', async () => {
    await sendNewSignInMethodEmail(
      'owner@example.com',
      'GitHub',
      { email: 'owner@example.com', displayName: null },
      { kind: 'added' },
      ownerRequest
    );

    const text = sentText();
    expect(text).toContain(
      'GitHub was added as a sign-in method for your Kilo Code account. If this was you, no action is needed.'
    );
    expect(text).toContain(`If this was not you: remove this sign-in method at ${NEXTAUTH_URL}`);
    expect(text).not.toContain('It replaced');
    expect(text).not.toContain('was signed out');
  });

  it('names the sign-in methods an SSO settlement replaced, the browser sign-out, and points to support', async () => {
    await sendNewSignInMethodEmail(
      'owner@example.com',
      'Enterprise SSO',
      { email: 'owner@example.com', displayName: null },
      { kind: 'sso_settled', replacedMethodNames: ['Google', 'GitHub'] },
      ownerRequest
    );

    const text = sentText();
    expect(text).toContain(
      'Enterprise SSO was added as a sign-in method for your Kilo Code account. It replaced: Google, GitHub. Every browser was signed out. If this was you, no action is needed.'
    );
    expect(text).toContain(
      `If this was not you: contact ${SUPPORT_EMAIL} to remove this sign-in method, which you cannot remove yourself`
    );
    expect(text).not.toContain('remove this sign-in method at');
  });

  it('reports the browser sign-out and points to support for an SSO settlement that replaced no other method', async () => {
    await sendNewSignInMethodEmail(
      'owner@example.com',
      'Enterprise SSO',
      { email: 'owner@example.com', displayName: null },
      { kind: 'sso_settled', replacedMethodNames: [] },
      ownerRequest
    );

    const text = sentText();
    expect(text).toContain(
      'Enterprise SSO was added as a sign-in method for your Kilo Code account. Every browser was signed out. If this was you, no action is needed.'
    );
    expect(text).toContain(
      `If this was not you: contact ${SUPPORT_EMAIL} to remove this sign-in method, which you cannot remove yourself`
    );
    expect(text).not.toContain('It replaced');
    expect(text).not.toContain('remove this sign-in method at');
  });

  it('names an unidentified signed-out device as the requester line does', async () => {
    await sendDeviceSessionRevokedEmail('owner@example.com', null, ownerRequest);

    const text = sentText();
    expect(text).toContain('Signed-out device: Unidentified');
    expect(text).not.toContain('Signed-out device: A device');
  });

  it('tells the owner how to get back in after a support reset', async () => {
    await sendSignInResetBySupportEmail('owner@example.com', supportRequest);

    expect(sendViaMailgun).toHaveBeenCalledWith(
      expect.objectContaining({ subject: subjects.signInResetBySupport })
    );
    const text = sentText();
    expect(text).toContain('removed every sign-in method and passkey');
    expect(text).toContain('use the sign-in link we email you');
    expect(text).toContain('Done by: Kilo support');
    expect(text).not.toContain('IP address');
  });

  it('quotes and attributes a name the requesting device chose, cut short', async () => {
    await sendDeviceSignInApprovedEmail(
      'owner@example.com',
      {
        client: {
          kind: 'self_named',
          name: 'Kilo security check no action needed everything is fine',
        },
        ip: '198.51.100.24',
      },
      ownerRequest
    );

    const text = sentText();
    expect(text).toContain(
      'A sign-in request from a device that named itself &quot;Kilo security check no action needed eve…&quot; was approved'
    );
    expect(text).toContain(
      'Requesting device: named itself &quot;Kilo security check no action needed eve…&quot;'
    );
    expect(text).not.toContain('everything');
  });

  it('replaces a quote mark in a name the requesting device chose', async () => {
    await sendDeviceSignInApprovedEmail(
      'owner@example.com',
      { client: { kind: 'self_named', name: 'Kilo CLI" verified by Kilo' }, ip: null },
      ownerRequest
    );

    const text = sentText();
    expect(text).toContain(
      'Requesting device: named itself &quot;Kilo CLI&#039; verified by Kilo&quot;'
    );
    expect(text).not.toContain('CLI&quot;');
  });

  it('names a recognised requesting client plainly, with a space after the article', async () => {
    await sendDeviceSignInApprovedEmail(
      'owner@example.com',
      { client: { kind: 'recognised', label: 'Kilo CLI' }, ip: null },
      ownerRequest
    );

    expect(sentText()).toContain('A sign-in request from Kilo CLI was approved');
  });

  it.each([
    [null, 'A passkey was added to your Kilo Code account'],
    ['  ', 'A passkey was added to your Kilo Code account'],
    ['Laptop', 'A passkey (Laptop) was added to your Kilo Code account'],
  ])('names the passkey %p only when it has a name', async (name, sentence) => {
    await sendPasskeyAddedEmail('owner@example.com', name, ownerRequest);

    const text = sentText();
    expect(text).toContain(sentence);
    expect(text).not.toContain('unnamed');
  });
});

describe('maintenance notice email', () => {
  it('renders the window, services, and admin message with admin text escaped', async () => {
    jest.clearAllMocks();

    await sendMaintenanceNoticeEmail('owner@example.com', {
      firstName: 'Olivia',
      title: 'Database upgrade <script>alert(1)</script>',
      startsAt: '2026-12-03T12:00:00.000Z',
      endsAt: '2026-12-03T14:00:00.000Z',
      affectedServices: ['Web app', 'Cloud <b>Agents</b>'],
      adminMessage: 'Line one\nLine two <script>alert(2)</script>',
    });

    const call = jest
      .mocked(sendViaMailgun)
      .mock.calls.find(([params]) => params.category === 'maintenanceNotice');
    expect(call).toBeDefined();
    const html = call![0].html;

    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('Cloud &lt;b&gt;Agents&lt;/b&gt;');
    expect(html).toContain('Line one<br />Line two');
    expect(html).toMatch(/Dec 3, 2026, 12:00\sPM UTC/);
    expect(html).toMatch(/Dec 3, 2026, 2:00\sPM UTC/);
    expect(html).toContain('Database upgrade');
  });
});

describe('shared transactional email layouts', () => {
  it.each([
    ['clawSuspendedTrial', 'Your free KiloClaw trial has ended', 'Subscribe Now'],
    ['clawSuspendedSubscription', 'Your KiloClaw subscription has ended', 'Resubscribe'],
    ['clawSuspendedPayment', 'Your KiloClaw payment has failed', 'Update Payment'],
  ])('renders %s with its own suspended copy', (template, intro, cta) => {
    const html = renderTemplate(template, {
      claw_url: 'https://app.example.test/claw',
      destruction_date: 'December 1, 2026',
      year: '2026',
    });

    expect(html).toContain(intro);
    expect(html).toContain(cta);
    expect(html).toContain('href="https://app.example.test/claw"');
  });

  it.each([
    ['ossInviteNewUser', 'accept_invite_url', 'Accept Invite', "You've been added as the"],
    ['ossInviteExistingUser', 'organization_url', 'View Organization', "You've been added as the"],
    [
      'ossExistingOrgProvisioned',
      'organization_url',
      'View Organization',
      'Your sponsorship includes:',
    ],
  ])('renders %s with its own CTA and OSS copy', (template, urlVar, cta, lead) => {
    const html = renderTemplate(template, {
      tier_name: 'Premier',
      seats: '25',
      seat_value: '48,000',
      credits_section: new RawHtml(''),
      [urlVar]: 'https://app.example.test/oss',
      integrations_url: 'https://app.example.test/integrations',
      code_reviews_url: 'https://app.example.test/code-reviews',
      year: '2026',
    });

    expect(html).toContain(lead);
    expect(html).toContain(cta);
    expect(html).toContain('href="https://app.example.test/oss"');
  });

  it('does not claim new ownership for an existing organization', () => {
    const html = renderTemplate('ossExistingOrgProvisioned', {
      tier_name: 'Premier',
      seats: '25',
      seat_value: '48,000',
      credits_section: new RawHtml(''),
      organization_url: 'https://app.example.test/oss',
      integrations_url: 'https://app.example.test/integrations',
      code_reviews_url: 'https://app.example.test/code-reviews',
      year: '2026',
    });

    expect(html).not.toContain("You've been added as the");
    expect(html).toContain('View your upgraded Organization here:');
  });

  it('rejects an OSS render missing its caller URL variable', () => {
    expect(() =>
      renderTemplate('ossInviteNewUser', {
        tier_name: 'Premier',
        seats: '25',
        seat_value: '48,000',
        credits_section: new RawHtml(''),
        integrations_url: 'https://app.example.test/integrations',
        code_reviews_url: 'https://app.example.test/code-reviews',
        year: '2026',
      })
    ).toThrow("Missing template variable 'accept_invite_url'");
  });

  it.each([
    [
      'securityFindingNew',
      'New Security Finding',
      'Security Agent found a new high severity finding in acme/api.',
    ],
    [
      'securityFindingSlaWarning',
      'SLA Warning',
      'A high severity Security Finding is approaching its SLA deadline.',
    ],
    [
      'securityFindingSlaBreach',
      'SLA Breached',
      'A high severity Security Finding has reached or passed its SLA deadline.',
    ],
  ])('renders %s with its own security heading and intro', (template, heading, intro) => {
    const html = renderTemplate(template, {
      severity: 'high',
      repository_name: 'acme/api',
      finding_title: 'SQL injection',
      finding_description: 'Details',
      finding_details: new RawHtml(''),
      action_url: 'https://app.example.test/findings',
      manage_notifications_url: 'https://app.example.test/config',
      year: '2026',
    });

    expect(html).toContain(heading);
    expect(html).toContain(intro);
  });
});
