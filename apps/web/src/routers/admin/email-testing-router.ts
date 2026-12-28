import { TRPCError } from '@trpc/server';
import { SUPPORT_EMAIL } from '@kilocode/app-shared/support';
import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import { sendViaMailgun } from '@kilocode/web-shared/lib/email-mailgun';
import {
  subjects,
  creditsVars,
  buildCreditsTopUpCreditsRowSection,
  buildCreditsTopUpExpirySection,
  buildCreditsTopUpReceiptSection,
  buildCreditsTopUpServiceFeeSection,
  buildMaintenanceAffectedServicesSection,
  buildMaintenanceAdminMessageSection,
  RawHtml,
  renderNonAutolinkedText,
  renderTemplate,
  type TemplateName,
} from '@kilocode/web-shared/lib/email';
import { securityFindingTemplateVars } from '@/lib/security-notification-email-vars';
import { USER_DELETION_COMPLETION_HTML } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import * as z from 'zod';
import { getLowerDomainFromEmail, normalizeEmail } from '@kilocode/web-shared/lib/email-address';
import { recordAdminAction } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { format } from 'date-fns';
import { MAGIC_LINK_EXPIRY_MINUTES } from '@kilocode/web-shared/lib/auth/email-code-policy';
import { getPaidCreditTerms } from '@kilocode/web-shared/lib/paidCreditPolicy.server';
import { addCalendarYearUtc } from '@kilocode/web-shared/lib/paidCreditPolicy';
import { enforceProcedureRateLimit } from '../procedure-rate-limit';

const templateNames = Object.keys(subjects) as [TemplateName, ...TemplateName[]];

const TemplateNameSchema = z.enum(templateNames);

/**
 * Every subject needs a preview fixture: the admin email-testing page renders
 * whatever `getTemplates` lists, so a subject without a case here breaks its
 * preview and send-test. Taking `never` makes a missing case a type error.
 */
function missingTemplateFixture(template: never): never {
  throw new Error(`Unknown template: ${String(template)}`);
}

export function fixtureTemplateVars(template: TemplateName): Record<string, string | RawHtml> {
  const formatDate = (d: Date) => format(d, 'MMMM d, yyyy');
  const orgId = 'fixture-org-id';
  const organization_url = `${NEXTAUTH_URL}/organizations/${orgId}`;
  const invoices_url = `${NEXTAUTH_URL}/organizations/${orgId}/payment-details`;
  const organization_billing_url = invoices_url;
  const organization_claw_url = `${NEXTAUTH_URL}/organizations/${orgId}/claw`;
  const integrations_url = `${NEXTAUTH_URL}/organizations/${orgId}/integrations`;
  const code_reviews_url = `${NEXTAUTH_URL}/organizations/${orgId}/code-reviews`;
  const securityNoticeFixtureVars = {
    email: 'user@example.com',
    change_details: new RawHtml(
      'Time: 2026-01-01 12:00 UTC<br />IP address: 203.0.113.7<br />Approximate location: San Francisco, US<br />Browser: Chrome on macOS'
    ),
    connected_accounts_link: new RawHtml(
      `<a href="${NEXTAUTH_URL}/connected-accounts">${NEXTAUTH_URL}/connected-accounts</a>`
    ),
    profile_link: new RawHtml(`<a href="${NEXTAUTH_URL}/profile">${NEXTAUTH_URL}/profile</a>`),
  };

  switch (template) {
    case 'autoRoutingPoolNotice':
      return {
        cutover_at: 'Sunday, November 1, 2099 at 12:00 UTC',
        routers: new RawHtml(
          `<li><strong>Your personal pool:</strong> <code>kilo-auto/custom/efficient</code> · <a href="${NEXTAUTH_URL}/profile">Manage</a></li>`
        ),
      };
    case 'orgSubscription':
      return { seats: '5 seats', organization_url, invoices_url };
    case 'orgRenewed':
      return { seats: '5 seats', invoices_url };
    case 'orgCancelled':
      return { invoices_url };
    case 'orgSSOUserJoined':
      return { new_user_email: 'newuser@example.com', organization_url };
    case 'orgInvitation':
      return {
        organization_name: 'Acme Corp',
        inviter_name: 'Alice Smith',
        // fixture URL — non-functional by design (no real token in DB)
        accept_invite_url: `${NEXTAUTH_URL}/users/accept-invite/fixture-code`,
      };
    case 'magicLink':
      return {
        // fixture URL — non-functional by design (no real token in DB)
        magic_link_url: `${NEXTAUTH_URL}/auth/magic?token=fixture-token`,
        email: 'user@example.com',
        expires_in: `${MAGIC_LINK_EXPIRY_MINUTES} minutes`,
        expires_at: new Date(Date.now() + MAGIC_LINK_EXPIRY_MINUTES * 60 * 1000).toISOString(),
        app_url: NEXTAUTH_URL,
      };
    case 'signInCode':
      return { code: '482913', email: 'user@example.com', expires_in: '10 minutes', notice: '' };
    case 'accountLinkCode':
      return {
        code: '482913',
        email: 'user@example.com',
        provider_name: 'GitHub',
        expires_in: '10 minutes',
      };
    case 'newSignInMethod':
      return {
        ...securityNoticeFixtureVars,
        provider_name: 'GitHub',
        linked_identity: 'octocat (user@example.com)',
        replaced_note: '',
        sign_out_note: '',
        not_you_steps: new RawHtml(
          `remove this sign-in method at <a href="${NEXTAUTH_URL}/connected-accounts">${NEXTAUTH_URL}/connected-accounts</a>, reset your API token at <a href="${NEXTAUTH_URL}/profile">${NEXTAUTH_URL}/profile</a>, which signs out every browser, the app, and the CLI, and contact ${SUPPORT_EMAIL}.`
        ),
      };
    case 'signInMethodRemoved':
      return { ...securityNoticeFixtureVars, provider_name: 'GitHub' };
    case 'passkeyAdded':
    case 'passkeyRemoved':
      return { ...securityNoticeFixtureVars, passkey_name_note: ' (MacBook Pro)' };
    case 'deviceSignInApproved':
      return {
        ...securityNoticeFixtureVars,
        client_label: 'Kilo CLI',
        requesting_device: 'Kilo CLI',
        request_ip: '198.51.100.24',
      };
    case 'apiKeyReset':
      return {
        ...securityNoticeFixtureVars,
        reset_effect:
          'Every earlier token stopped working, and every browser, the app, and the CLI were signed out.',
        actor_note: 'If this was you, no action is needed.',
        not_you_lead: 'If this was not you:',
      };
    case 'browserSessionsRevoked':
      return {
        ...securityNoticeFixtureVars,
        actor_note: 'If this was you, no action is needed.',
        not_you_lead: 'If this was not you:',
      };
    case 'deviceSessionRevoked':
      return { ...securityNoticeFixtureVars, revoked_device: 'Kilo CLI' };
    case 'signInResetBySupport':
      return {
        ...securityNoticeFixtureVars,
        change_details: new RawHtml('Time: 2026-01-01 12:00 UTC<br />Done by: Kilo support'),
      };
    case 'newSignIn':
      return { ...securityNoticeFixtureVars, method_name: 'Google' };
    case 'signInMethodChangeCode':
      return {
        code: '482913',
        email: 'user@example.com',
        change_action: 'add',
        provider_name: 'GitHub',
        expires_in: '10 minutes',
      };
    case 'passkeyEnrollmentCode':
      return {
        code: '482913',
        email: 'user@example.com',
        expires_in: '10 minutes',
        connected_accounts_url: renderNonAutolinkedText(`${NEXTAUTH_URL}/connected-accounts`),
      };
    case 'balanceAlert':
      return { minimum_balance: '10', organization_url };
    case 'spendAlert':
      return {
        scope_name: 'Acme Corp',
        kind_label: 'Spend threshold',
        amount_usd: '12.50',
        threshold_usd: '10.00',
        spend_url: `${NEXTAUTH_URL}/organizations/${orgId}/usage-details`,
        cta_label: 'Open spend view',
      };
    case 'autoTopUpFailed':
      return { reason: 'Card declined', credits_url: `${NEXTAUTH_URL}/credits?show-auto-top-up` };
    case 'codeReviewDisabled':
      return {
        reason: `Code Reviewer was disabled after three repository clone timeouts today. Contact ${SUPPORT_EMAIL} for help, then enable Code Reviewer again.`,
        recovery_url: `mailto:${SUPPORT_EMAIL}?subject=Repository%20clone%20timeouts`,
        recovery_label: 'Contact support',
      };
    case 'ossInviteNewUser':
      return {
        organization_name: 'Acme OSS',
        // fixture URL — non-functional by design (no real token in DB)
        accept_invite_url: `${NEXTAUTH_URL}/users/accept-invite/fixture-oss-code`,
        integrations_url,
        code_reviews_url,
        tier_name: 'Premier',
        seats: '25',
        seat_value: '48,000',
        ...creditsVars(500),
      };
    case 'ossInviteExistingUser':
    case 'ossExistingOrgProvisioned':
      return {
        organization_name: 'Acme OSS',
        organization_url,
        integrations_url,
        code_reviews_url,
        tier_name: 'Premier',
        seats: '25',
        seat_value: '48,000',
        ...creditsVars(500),
      };
    case 'deployFailed':
      return {
        deployment_name: 'my-app',
        deployment_url: `${NEXTAUTH_URL}/deployments/fixture-id`,
        repository: 'acme/my-app',
      };
    case 'clawTrialEndingSoon':
      return { days_remaining: '5', claw_url: `${NEXTAUTH_URL}/claw` };
    case 'clawTrialExpiresTomorrow':
    case 'clawInstanceReady':
    case 'clawInstanceDestroyed':
      return { claw_url: `${NEXTAUTH_URL}/claw` };
    case 'clawScheduledRestartNotice':
    case 'clawScheduledRestartCancelled':
      return {
        user_first_name: 'Alice',
        instance_name: 'Research Claw',
        scheduled_at_display: 'Sep 26, 2026, 4:30 PM UTC',
        admin_message_section: new RawHtml(
          '<p class="kc-box" style="background-color: #f5f5f5; padding: 12px 16px; border-radius: 6px; font-style: italic">We are applying routine maintenance.</p>'
        ),
      };
    case 'clawScheduledVersionChangeNotice':
    case 'clawScheduledVersionChangeCancelled':
      return {
        user_first_name: 'Alice',
        instance_name: 'Research Claw',
        scheduled_at_display: 'Sep 26, 2026, 4:30 PM UTC',
        admin_message_section: new RawHtml(
          '<p class="kc-box" style="background-color: #f5f5f5; padding: 12px 16px; border-radius: 6px; font-style: italic">We are applying routine maintenance.</p>'
        ),
        version_change_section:
          'Upgrading from v1.2.3 (OpenClaw 0.9.0) to v1.2.4 (OpenClaw 0.9.1).',
      };
    case 'maintenanceNotice':
      return {
        user_first_name: 'Alice',
        maintenance_title: 'Database upgrade',
        window_starts_at_display: 'Dec 2, 2026, 4:30 PM UTC',
        window_ends_at_display: 'Dec 2, 2026, 6:30 PM UTC',
        affected_services_section: buildMaintenanceAffectedServicesSection([
          'Web app',
          'Cloud Agents',
        ]),
        admin_message_section: buildMaintenanceAdminMessageSection(
          'Expect brief interruptions while we upgrade the database.\nThanks for your patience.'
        ),
      };
    case 'maintenanceCancelled':
      return {
        user_first_name: 'Alice',
        maintenance_title: 'Database upgrade',
        window_starts_at_display: 'Dec 2, 2026, 4:30 PM UTC',
        window_ends_at_display: 'Dec 2, 2026, 6:30 PM UTC',
      };
    case 'clawSuspendedTrial':
    case 'clawSuspendedSubscription':
    case 'clawSuspendedPayment':
      return {
        destruction_date: formatDate(new Date(Date.now() + 7 * 86_400_000)),
        claw_url: `${NEXTAUTH_URL}/claw`,
      };
    case 'clawDestructionWarning':
      return {
        destruction_date: formatDate(new Date(Date.now() + 2 * 86_400_000)),
        claw_url: `${NEXTAUTH_URL}/claw`,
        instance_label: 'Research Claw',
        instance_id_short: '11111111',
      };
    case 'clawOrganizationTrialSuspendedBillingAuthority':
      return {
        organization_name: 'Acme Corp',
        instance_label: 'Research Claw',
        destruction_date: formatDate(new Date(Date.now() + 7 * 86_400_000)),
        organization_billing_url,
      };
    case 'clawOrganizationTrialSuspendedUser':
      return {
        organization_name: 'Acme Corp',
        instance_label: 'Research Claw',
        destruction_date: formatDate(new Date(Date.now() + 7 * 86_400_000)),
        organization_claw_url,
      };
    case 'clawOrganizationDestructionWarningBillingAuthority':
      return {
        organization_name: 'Acme Corp',
        instance_label: 'Research Claw',
        destruction_date: formatDate(new Date(Date.now() + 2 * 86_400_000)),
        organization_billing_url,
      };
    case 'clawOrganizationDestructionWarningUser':
      return {
        organization_name: 'Acme Corp',
        instance_label: 'Research Claw',
        destruction_date: formatDate(new Date(Date.now() + 2 * 86_400_000)),
        organization_claw_url,
      };
    case 'clawOrganizationInstanceDestroyedBillingAuthority':
      return {
        organization_name: 'Acme Corp',
        instance_label: 'Research Claw',
        organization_billing_url,
      };
    case 'clawOrganizationInstanceDestroyedUser':
      return {
        organization_name: 'Acme Corp',
        instance_label: 'Research Claw',
        organization_claw_url,
      };
    case 'clawEarlybirdEndingSoon':
      return { days_remaining: '14', expiry_date: '2026-09-26', claw_url: `${NEXTAUTH_URL}/claw` };
    case 'clawEarlybirdExpiresTomorrow':
      return { expiry_date: '2026-09-26', claw_url: `${NEXTAUTH_URL}/claw` };
    case 'clawCreditRenewalFailed':
      return { claw_url: `${NEXTAUTH_URL}/claw` };
    case 'clawComplementaryInferenceEnded':
      return { claw_url: `${NEXTAUTH_URL}/claw` };
    case 'accountDeletionRequest':
      return { email: 'user@example.com' };
    case 'accountDeletionCompleted':
      return { completion_message: new RawHtml(USER_DELETION_COMPLETION_HTML) };
    case 'dataExportDownloadCode':
      return { code: '123456', email: 'user@example.com', expires_in: '10 minutes' };
    case 'creditsTopUp':
      return {
        heading: 'Thanks for your top-up',
        intro:
          'Your Kilo credit top-up has been processed and the credits are now available on your account.',
        amount_label: 'Amount',
        amount_usd: '10.00',
        service_fee_section: buildCreditsTopUpServiceFeeSection({
          serviceFeeCents: 0,
          grossPaidCents: 1000,
        }),
        credits_row_section: buildCreditsTopUpCreditsRowSection({
          creditsCents: 1000,
          hasServiceFee: false,
        }),
        purchase_date: formatDate(new Date()),
        credit_expiry_section: buildCreditsTopUpExpirySection(
          getPaidCreditTerms('stripe') === 'one_year'
            ? new Date(addCalendarYearUtc(new Date()))
            : null
        ),
        credits_url: `${NEXTAUTH_URL}/credits`,
        receipt_section: buildCreditsTopUpReceiptSection('https://pay.stripe.com/receipts/test'),
      };
    case 'kiloClawSubscriptionStarted':
      return {
        plan_name: 'KiloClaw Standard',
        price_usd: '55.00',
        billing_period: 'May 1, 2026 - June 1, 2026',
        next_billing_date: formatDate(new Date(Date.now() + 30 * 86_400_000)),
        manage_url: `${NEXTAUTH_URL}/claw/subscription`,
      };
    case 'kiloPassOrgBlocked':
      return {
        organization_name: 'Acme Corp',
        manage_url: `${NEXTAUTH_URL}/organizations/${orgId}/subscriptions/kilo-pass`,
      };
    case 'kiloPassDuplicateCardCanceled':
      return { support_url: `mailto:${SUPPORT_EMAIL}` };
    case 'userDataExportReady':
      return {
        data_exports_url: `${NEXTAUTH_URL}/data-exports`,
        expiry_date: formatDate(new Date(Date.now() + 7 * 86_400_000)),
      };
    case 'securityFindingNew':
      return securityFindingTemplateVars({
        severity: 'high',
        repositoryName: 'acme/api',
        findingTitle: 'SQL injection in repository search endpoint',
        description:
          'Unsanitized repository search input can alter SQL query structure and expose repository metadata.',
        cveId: 'CVE-2026-0001',
        ghsaId: 'GHSA-abcd-1234-wxyz',
        cvssScore: 8.1,
        actionUrl: `${NEXTAUTH_URL}/security-agent/findings`,
        manageNotificationsUrl: `${NEXTAUTH_URL}/security-agent/config?tab=notifications`,
      });
    case 'securityFindingSlaWarning':
    case 'securityFindingSlaBreach':
      return securityFindingTemplateVars({
        severity: 'critical',
        repositoryName: 'acme/api',
        findingTitle: 'Unauthenticated access to admin token exchange',
        description:
          'The admin token exchange endpoint accepts requests without a verified session token.',
        cveId: 'CVE-2026-0002',
        ghsaId: 'GHSA-wxyz-1234-abcd',
        cvssScore: 9.8,
        slaDeadline: 'Jun 14, 2026, 17:00 UTC',
        actionUrl: `${NEXTAUTH_URL}/security-agent/findings`,
        manageNotificationsUrl: `${NEXTAUTH_URL}/security-agent/config?tab=sla`,
      });
    case 'recommendationsDigest': {
      const recRow = (title: string, description: string, label: string, url: string) =>
        `<tr><td class="kc-divider" style="padding: 14px 0; border-top: 1px solid #ebebea">` +
        `<p class="kc-strong" style="margin: 0 0 4px; font-size: 14px; font-weight: 600; color: #1a1a1a">${title}</p>` +
        `<p class="kc-muted" style="margin: 0 0 8px; font-size: 13px; line-height: 18px; color: #555">${description}</p>` +
        `<a class="kc-strong" href="${url}" style="font-size: 13px; color: #1a1a1a; text-decoration: underline">${label}</a>` +
        `</td></tr>`;
      return {
        organization_name: 'Acme Corp',
        adopted_summary: '4 of 6',
        open_count: '3',
        recommendations_section: new RawHtml(
          `<table width="100%" cellpadding="0" cellspacing="0" style="margin: 0 0 8px">${[
            recRow(
              'Add a security focus to Code Reviewer',
              'Code Reviewer is on but not reviewing for security issues.',
              'Open Code Reviewer settings',
              code_reviews_url
            ),
            recRow(
              'Reconnect GitHub',
              'Your GitHub integration needs to be reconnected; automation is paused.',
              'Open integrations',
              integrations_url
            ),
            recRow(
              'Set up SSO for your organization',
              'Require single sign-on for your team.',
              'Open organization settings',
              organization_url
            ),
          ].join('')}</table>`
        ),
        dashboard_url: `${NEXTAUTH_URL}/organizations/${orgId}/usage-details?view=feature-adoption`,
      };
    }
  }
  return missingTemplateFixture(template);
}

export const emailTestingRouter = createTRPCRouter({
  getTemplates: adminProcedure.query(() => {
    return templateNames.map(name => ({ name, subject: subjects[name] }));
  }),

  getPreview: adminProcedure
    .input(z.object({ template: TemplateNameSchema }))
    .query(({ input }) => {
      const vars = fixtureTemplateVars(input.template);
      return {
        subject: subjects[input.template],
        html: renderTemplate(input.template, { ...vars, year: String(new Date().getFullYear()) }),
      };
    }),

  sendTest: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['email_test.send'] } })
    .input(
      z.object({
        template: TemplateNameSchema,
        recipient: z.string().max(254).email(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      await enforceProcedureRateLimit({
        operation: 'email-test-actor',
        subject: ctx.user.id,
        limit: 20,
        windowSeconds: 3600,
      });
      await enforceProcedureRateLimit({
        operation: 'email-test-recipient',
        subject: normalizeEmail(input.recipient),
        limit: 5,
        windowSeconds: 3600,
      });
      const vars = fixtureTemplateVars(input.template);
      const subject = subjects[input.template];
      const html = renderTemplate(input.template, {
        ...vars,
        year: String(new Date().getFullYear()),
      });
      const result = await sendViaMailgun({
        to: input.recipient,
        subject,
        html,
        category: input.template,
      });
      if (!result) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'MAILGUN_API_KEY/MAILGUN_DOMAIN is not configured — email was not sent',
        });
      }
      // Store the recipient domain only; the full address is not needed to
      // spot misuse and would put arbitrary email addresses in the audit log.
      await recordAdminAction(ctx, {
        action: 'email_test.send',
        target: null,
        message: `Sent test email: ${input.template}`,
        metadata: {
          template: input.template,
          recipientDomain: getLowerDomainFromEmail(input.recipient),
        },
      });
      return { recipient: input.recipient };
    }),
});
