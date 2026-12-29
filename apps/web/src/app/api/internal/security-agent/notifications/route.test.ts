import { after, NextRequest } from 'next/server';
import { and, eq, sql } from 'drizzle-orm';
import { Client, db } from '@kilocode/web-shared/lib/drizzle';
import { captureException } from '@sentry/nextjs';
import { RawHtml, send as sendEmail } from '@kilocode/web-shared/lib/email';
import {
  agent_configs,
  kilocode_users,
  organization_memberships,
  organizations,
  security_findings,
  security_finding_notifications,
} from '@kilocode/db/schema';
import {
  SecurityFindingNotificationKind,
  SecurityFindingNotificationStatus,
} from '@kilocode/db/schema-types';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  NEXTAUTH_URL: 'https://app.example.test',
}));

jest.mock('@kilocode/web-shared/lib/email', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/email');
  return {
    ...actual,
    send: jest.fn(),
  };
});

jest.mock('@kilocode/web-shared/lib/notifications-worker-client', () => ({
  dispatchSecurityFindingPush: jest.fn().mockResolvedValue(undefined),
  dispatchSecurityLifecyclePush: jest.fn().mockResolvedValue(undefined),
  dispatchLowBalancePush: jest.fn().mockResolvedValue(undefined),
}));

// Mock next/server's after function which requires request context.
// Track async after bodies on the mock so tests can drain push work.
jest.mock('next/server', () => {
  const pending: Promise<unknown>[] = [];
  const afterMock = jest.fn((fn: () => void | Promise<void>) => {
    const result = fn();
    if (result != null && typeof (result as Promise<unknown>).then === 'function') {
      pending.push(Promise.resolve(result));
    }
  });
  return {
    ...jest.requireActual('next/server'),
    after: Object.assign(afterMock, { pending }),
  };
});

import { POST } from './route';
import {
  dispatchSecurityFindingPush,
  dispatchSecurityLifecyclePush,
} from '@kilocode/web-shared/lib/notifications-worker-client';

const mockSendEmail = jest.mocked(sendEmail);
const mockCaptureException = jest.mocked(captureException);
const mockDispatchSecurityFindingPush = jest.mocked(dispatchSecurityFindingPush);
const mockDispatchSecurityLifecyclePush = jest.mocked(dispatchSecurityLifecyclePush);

async function drainAfterCallbacks(): Promise<void> {
  const mock = after as typeof after & { pending: Promise<unknown>[] };
  const batch = mock.pending.splice(0);
  await Promise.all(batch);
}

function createRequest(notificationId: string, secret = 'security-notification-secret') {
  return new NextRequest('http://localhost:3000/api/internal/security-agent/notifications', {
    method: 'POST',
    body: JSON.stringify({ notificationId }),
    headers: {
      'content-type': 'application/json',
      'X-Internal-Secret': secret,
    },
  });
}

function createRawRequest(body: unknown, secret = 'security-notification-secret') {
  return new NextRequest('http://localhost:3000/api/internal/security-agent/notifications', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: {
      'content-type': 'application/json',
      'X-Internal-Secret': secret,
    },
  });
}

async function insertPersonalNotification(params: {
  kind?: SecurityFindingNotificationKind;
  status?: SecurityFindingNotificationStatus;
  config?: Record<string, unknown>;
  configEnabled?: boolean;
  omitConfig?: boolean;
  finding?: Partial<typeof security_findings.$inferInsert>;
  user?: Partial<typeof kilocode_users.$inferInsert>;
}) {
  const user = await insertTestUser(params.user);
  if (!params.omitConfig) {
    await db.insert(agent_configs).values({
      owned_by_user_id: user.id,
      agent_type: 'security_scan',
      platform: 'github',
      config: params.config ?? { new_finding_notifications_enabled: true },
      is_enabled: params.configEnabled ?? true,
      created_by: user.id,
    });
  }
  const [finding] = await db
    .insert(security_findings)
    .values({
      owned_by_user_id: user.id,
      repo_full_name: 'acme/api',
      source: 'dependabot',
      source_id: crypto.randomUUID(),
      severity: 'high',
      package_name: 'lodash',
      package_ecosystem: 'npm',
      title: 'Prototype Pollution in lodash',
      description: 'Lodash merge allows prototype pollution through crafted payloads.',
      cve_id: 'CVE-2026-0001',
      ghsa_id: 'GHSA-aaaa-bbbb-cccc',
      cvss_score: '7.5',
      status: 'open',
      ...params.finding,
    })
    .returning();
  const status = params.status ?? SecurityFindingNotificationStatus.Sending;
  const [notification] = await db
    .insert(security_finding_notifications)
    .values({
      finding_id: finding.id,
      recipient_user_id: user.id,
      kind: params.kind ?? SecurityFindingNotificationKind.NewFinding,
      status,
      claimed_at:
        status === SecurityFindingNotificationStatus.Sending ? new Date().toISOString() : null,
    })
    .returning();

  return { user, finding, notification };
}

async function insertOrganizationNotification(params: {
  membershipRole: 'owner' | 'member';
  kind?: SecurityFindingNotificationKind;
  recipient?: Partial<typeof kilocode_users.$inferInsert>;
  organizationDeletedAt?: string;
}) {
  const owner = await insertTestUser();
  const recipient = await insertTestUser(params.recipient);
  const [organization] = await db
    .insert(organizations)
    .values({
      name: `Security Notifications ${crypto.randomUUID()}`,
      created_by_kilo_user_id: owner.id,
      deleted_at: params.organizationDeletedAt ?? null,
    })
    .returning();
  await db.insert(organization_memberships).values([
    { organization_id: organization.id, kilo_user_id: owner.id, role: 'owner' },
    { organization_id: organization.id, kilo_user_id: recipient.id, role: params.membershipRole },
  ]);
  await db.insert(agent_configs).values({
    owned_by_organization_id: organization.id,
    agent_type: 'security_scan',
    platform: 'github',
    config: { new_finding_notifications_enabled: true },
    is_enabled: true,
    created_by: owner.id,
  });
  const [finding] = await db
    .insert(security_findings)
    .values({
      owned_by_organization_id: organization.id,
      repo_full_name: 'acme/org-api',
      source: 'dependabot',
      source_id: crypto.randomUUID(),
      severity: 'critical',
      package_name: 'express',
      package_ecosystem: 'npm',
      title: 'Unauthenticated admin token exchange',
      status: 'open',
    })
    .returning();
  const [notification] = await db
    .insert(security_finding_notifications)
    .values({
      finding_id: finding.id,
      recipient_user_id: recipient.id,
      kind: params.kind ?? SecurityFindingNotificationKind.NewFinding,
      status: SecurityFindingNotificationStatus.Sending,
      claimed_at: new Date().toISOString(),
    })
    .returning();

  return { organization, recipient, notification };
}

const originalInternalApiSecret = process.env.INTERNAL_API_SECRET;

beforeEach(() => {
  process.env.INTERNAL_API_SECRET = 'security-notification-secret';
});

afterEach(() => {
  if (originalInternalApiSecret === undefined) delete process.env.INTERNAL_API_SECRET;
  else process.env.INTERNAL_API_SECRET = originalInternalApiSecret;
});

describe('POST /api/internal/security-agent/notifications', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSendEmail.mockResolvedValue({ sent: true });
  });

  afterEach(async () => {
    await db.delete(security_finding_notifications).where(sql`true`);
    await db.delete(security_findings).where(sql`true`);
    await db.delete(agent_configs).where(sql`true`);
    await db.delete(organization_memberships).where(sql`true`);
    await db.delete(organizations).where(sql`true`);
    await db.delete(kilocode_users).where(sql`true`);
  });

  it('returns 401 when internal secret is wrong', async () => {
    const { notification } = await insertPersonalNotification({});

    const response = await POST(createRequest(notification.id, 'wrong-secret'));

    expect(response.status).toBe(401);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('rejects request bodies with extra fields', async () => {
    const { notification } = await insertPersonalNotification({});

    const response = await POST(createRawRequest({ notificationId: notification.id, email: 'x' }));

    expect(response.status).toBe(400);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('sends eligible personal new-finding notifications', async () => {
    const { notification, user, finding } = await insertPersonalNotification({});

    const response = await POST(createRequest(notification.id));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ outcome: 'sent' });
    expect(mockSendEmail).toHaveBeenCalledWith({
      to: user.google_user_email,
      templateName: 'securityFindingNew',
      templateVars: {
        severity: 'high',
        repository_name: 'acme/api',
        finding_title: 'Prototype Pollution in lodash',
        finding_description: 'Lodash merge allows prototype pollution through crafted payloads.',
        finding_details: expect.any(RawHtml),
        sla_deadline: '',
        action_url: 'https://app.example.test/security-agent/findings',
        manage_notifications_url:
          'https://app.example.test/security-agent/config?tab=notifications',
      },
    });
    const sentEmail = mockSendEmail.mock.calls[0]?.[0];
    const findingDetails = sentEmail?.templateVars.finding_details;
    expect(findingDetails).toBeInstanceOf(RawHtml);
    if (!(findingDetails instanceof RawHtml)) throw new Error('Expected finding details HTML');
    expect(findingDetails.html).toContain('href="https://github.com/acme/api"');
    expect(findingDetails.html).toContain('href="https://www.cve.org/CVERecord?id=CVE-2026-0001"');
    expect(findingDetails.html).toContain(
      'href="https://github.com/advisories/GHSA-AAAA-BBBB-CCCC"'
    );
    expect(findingDetails.html).toContain('CVSS 7.5');
    expect(findingDetails.html).not.toContain('Lodash merge allows prototype pollution');
    // Push is scheduled via after() so it does not block the route response.
    expect(jest.mocked(after)).toHaveBeenCalledTimes(1);
    await drainAfterCallbacks();
    expect(mockDispatchSecurityFindingPush).toHaveBeenCalledTimes(1);
    expect(mockDispatchSecurityFindingPush).toHaveBeenCalledWith({
      recipientUserId: user.id,
      notificationId: notification.id,
      findingId: finding.id,
      scope: 'personal',
      notificationKind: 'new_finding',
      severity: 'high',
      repoFullName: 'acme/api',
      title: 'Prototype Pollution in lodash',
      ghsaId: 'GHSA-aaaa-bbbb-cccc',
    });
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('keeps sent response when security-finding push dispatch rejects', async () => {
    mockDispatchSecurityFindingPush.mockRejectedValueOnce(new Error('push worker down'));
    const { notification, user, finding } = await insertPersonalNotification({});

    const response = await POST(createRequest(notification.id));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ outcome: 'sent' });
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    await drainAfterCallbacks();
    expect(mockDispatchSecurityFindingPush).toHaveBeenCalledWith({
      recipientUserId: user.id,
      notificationId: notification.id,
      findingId: finding.id,
      scope: 'personal',
      notificationKind: 'new_finding',
      severity: 'high',
      repoFullName: 'acme/api',
      title: 'Prototype Pollution in lodash',
      ghsaId: 'GHSA-aaaa-bbbb-cccc',
    });
  });

  it('cancels new-finding notifications when they are disabled by default', async () => {
    const { notification } = await insertPersonalNotification({ config: {} });

    const response = await POST(createRequest(notification.id));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      outcome: 'cancelled',
      reason: 'finding_ineligible',
    });
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('cancels when the security-agent config is disabled', async () => {
    const { notification } = await insertPersonalNotification({ configEnabled: false });

    const response = await POST(createRequest(notification.id));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      outcome: 'cancelled',
      reason: 'security_agent_disabled',
    });
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('cancels when the security-agent config is absent', async () => {
    const { notification } = await insertPersonalNotification({ omitConfig: true });

    const response = await POST(createRequest(notification.id));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      outcome: 'cancelled',
      reason: 'security_agent_disabled',
    });
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('loads the security-agent config in the primary dispatch query', async () => {
    const { notification } = await insertPersonalNotification({});

    const clientQuerySpy = jest.spyOn(Client.prototype, 'query');
    let response: Response;
    let queryTexts: string[] = [];
    try {
      response = await POST(createRequest(notification.id));
    } finally {
      queryTexts = clientQuerySpy.mock.calls.map(call => {
        const arg: unknown = call[0];
        if (typeof arg === 'string') return arg;
        if (arg != null && typeof arg === 'object' && 'text' in arg) return String(arg.text);
        return '';
      });
      clientQuerySpy.mockRestore();
    }

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ outcome: 'sent' });
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    // Personal dispatch runs no membership query, so the joined primary
    // SELECT is its only SQL statement; the unjoined version ran a second
    // serial SELECT against agent_configs.
    expect(queryTexts).toHaveLength(1);
    expect(queryTexts[0]).toContain('security_finding_notifications');
    expect(queryTexts[0]).toContain('agent_configs');
    await drainAfterCallbacks();
  });

  it('defers when current notification config is malformed', async () => {
    const { notification } = await insertPersonalNotification({
      config: { new_finding_notifications_enabled: true, sla_notification_warning_days: 0 },
    });

    const response = await POST(createRequest(notification.id));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      outcome: 'deferred',
      reason: 'invalid_notification_config',
    });
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('cancels organization notifications when recipient is not an owner', async () => {
    const { notification } = await insertOrganizationNotification({ membershipRole: 'member' });

    const response = await POST(createRequest(notification.id));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      outcome: 'cancelled',
      reason: 'recipient_not_authorized',
    });
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('cancels personal notifications when the recipient is blocked by blocked_at', async () => {
    const { notification } = await insertPersonalNotification({
      user: { blocked_at: new Date().toISOString() },
    });

    const response = await POST(createRequest(notification.id));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      outcome: 'cancelled',
      reason: 'recipient_not_authorized',
    });
    expect(mockSendEmail).not.toHaveBeenCalled();
    await drainAfterCallbacks();
    expect(mockDispatchSecurityFindingPush).not.toHaveBeenCalled();
  });

  it('cancels personal notifications when the recipient is blocked by blocked_reason', async () => {
    const { notification } = await insertPersonalNotification({
      user: { blocked_reason: 'abuse' },
    });

    const response = await POST(createRequest(notification.id));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      outcome: 'cancelled',
      reason: 'recipient_not_authorized',
    });
    expect(mockSendEmail).not.toHaveBeenCalled();
    await drainAfterCallbacks();
    expect(mockDispatchSecurityFindingPush).not.toHaveBeenCalled();
  });

  it('cancels organization notifications when the owner recipient is blocked', async () => {
    const { notification } = await insertOrganizationNotification({
      membershipRole: 'owner',
      recipient: { blocked_at: new Date().toISOString() },
    });

    const response = await POST(createRequest(notification.id));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      outcome: 'cancelled',
      reason: 'recipient_not_authorized',
    });
    expect(mockSendEmail).not.toHaveBeenCalled();
    await drainAfterCallbacks();
    expect(mockDispatchSecurityFindingPush).not.toHaveBeenCalled();
  });

  it('cancels organization notifications when the organization is soft-deleted', async () => {
    const { notification } = await insertOrganizationNotification({
      membershipRole: 'owner',
      organizationDeletedAt: new Date().toISOString(),
    });

    const response = await POST(createRequest(notification.id));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      outcome: 'cancelled',
      reason: 'recipient_not_authorized',
    });
    expect(mockSendEmail).not.toHaveBeenCalled();
    await drainAfterCallbacks();
    expect(mockDispatchSecurityFindingPush).not.toHaveBeenCalled();
  });

  it('sends organization notifications to current organization owners', async () => {
    const { organization, recipient, notification } = await insertOrganizationNotification({
      membershipRole: 'owner',
    });

    const response = await POST(createRequest(notification.id));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ outcome: 'sent' });
    expect(mockSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: recipient.google_user_email,
        templateName: 'securityFindingNew',
        templateVars: expect.objectContaining({
          action_url: `https://app.example.test/organizations/${organization.id}/security-agent/findings`,
          manage_notifications_url: `https://app.example.test/organizations/${organization.id}/security-agent/config?tab=notifications`,
        }),
      })
    );
    await drainAfterCallbacks();
    expect(mockDispatchSecurityFindingPush).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientUserId: recipient.id,
        notificationId: notification.id,
        scope: organization.id,
        notificationKind: 'new_finding',
        severity: 'critical',
        repoFullName: 'acme/org-api',
        title: 'Unauthenticated admin token exchange',
      })
    );
  });

  it('cancels SLA warning notifications after breach boundary', async () => {
    const dueAt = new Date(Date.now() - 60_000).toISOString();
    const { notification } = await insertPersonalNotification({
      kind: SecurityFindingNotificationKind.SlaWarning,
      config: { new_finding_notifications_enabled: true, sla_notifications_enabled: true },
      finding: { sla_due_at: dueAt },
    });

    const response = await POST(createRequest(notification.id));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      outcome: 'cancelled',
      reason: 'finding_ineligible',
    });
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('sends SLA notification management links to the SLA tab', async () => {
    const dueAt = new Date(Date.now() - 60_000).toISOString();
    const { notification } = await insertPersonalNotification({
      kind: SecurityFindingNotificationKind.SlaBreach,
      config: { new_finding_notifications_enabled: true, sla_notifications_enabled: true },
      finding: { sla_due_at: dueAt },
    });

    const response = await POST(createRequest(notification.id));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ outcome: 'sent' });
    expect(mockSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        templateName: 'securityFindingSlaBreach',
        templateVars: expect.objectContaining({
          action_url: 'https://app.example.test/security-agent/findings',
          manage_notifications_url: 'https://app.example.test/security-agent/config?tab=sla',
        }),
      })
    );
  });

  it('returns permanent failure when recipient email is unavailable', async () => {
    const { notification } = await insertPersonalNotification({
      user: { google_user_email: '' },
    });

    const response = await POST(createRequest(notification.id));

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual({
      outcome: 'permanent_failure',
      reason: 'no_usable_email',
    });
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('returns retryable failure when email provider throws', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    const { notification, user, finding } = await insertPersonalNotification({});
    const rejection = Object.assign(new Error(`mailgun rejected ${user.google_user_email}`), {
      requestConfig: { headers: { authorization: 'Bearer secret' } },
    });
    mockSendEmail.mockRejectedValueOnce(rejection);

    try {
      const response = await POST(createRequest(notification.id));

      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toEqual({
        outcome: 'retryable_failure',
        reason: 'provider_unavailable',
      });
      expect(jest.mocked(after)).not.toHaveBeenCalled();
      expect(mockDispatchSecurityFindingPush).not.toHaveBeenCalled();

      expect(consoleError).toHaveBeenCalledTimes(1);
      const logged = JSON.parse(String(consoleError.mock.calls[0]?.[0]));
      expect(logged).toEqual({
        event: 'security_notification_email_send_failed',
        route: 'security_agent_notifications',
        notificationId: notification.id,
        findingId: finding.id,
        notificationKind: 'new_finding',
        templateName: 'securityFindingNew',
        errorName: 'Error',
        error: 'mailgun rejected [redacted]',
      });
      expect(consoleError.mock.calls[0]?.[0]).not.toContain(user.google_user_email);

      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      const [capturedError, captureContext] = mockCaptureException.mock.calls[0] ?? [];
      expect(capturedError).toBeInstanceOf(Error);
      expect((capturedError as Error).message).toBe('mailgun rejected [redacted]');
      expect(capturedError).not.toHaveProperty('requestConfig');
      expect(JSON.stringify(capturedError)).not.toContain(user.google_user_email);
      expect(captureContext).toEqual({
        tags: {
          source: 'security-agent-notifications-api',
          operation: 'security_notification_email_send',
          notificationKind: 'new_finding',
          templateName: 'securityFindingNew',
        },
        extra: {
          notificationId: notification.id,
          findingId: finding.id,
        },
      });
      expect(JSON.stringify(captureContext)).not.toContain(user.google_user_email);
    } finally {
      consoleError.mockRestore();
    }
  });

  it('returns cancelled when notification was no longer claimed', async () => {
    const { notification } = await insertPersonalNotification({
      status: SecurityFindingNotificationStatus.Pending,
    });

    const response = await POST(createRequest(notification.id));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ outcome: 'cancelled', reason: 'not_sending' });
    expect(mockSendEmail).not.toHaveBeenCalled();
    expect(jest.mocked(after)).not.toHaveBeenCalled();
    expect(mockDispatchSecurityFindingPush).not.toHaveBeenCalled();
  });

  it('persists no mutation itself; sweep owns state transition', async () => {
    const { notification } = await insertPersonalNotification({});

    await POST(createRequest(notification.id));
    await drainAfterCallbacks();

    const [row] = await db
      .select()
      .from(security_finding_notifications)
      .where(
        and(
          eq(security_finding_notifications.id, notification.id),
          eq(security_finding_notifications.status, SecurityFindingNotificationStatus.Sending)
        )
      );
    expect(row).toBeDefined();
  });

  it('dispatches lifecycle push only: no email and no notification-row read', async () => {
    const { user, finding } = await insertPersonalNotification({});
    const findingId = finding.id;
    const response = await POST(
      createRawRequest({
        event: 'remediation_pr_opened',
        findingId,
        scope: 'personal',
        remediationId: crypto.randomUUID(),
        prUrl: 'https://github.com/acme/api/pull/42',
        recipientUserIds: [user.id],
      })
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ outcome: 'sent' });
    expect(mockSendEmail).not.toHaveBeenCalled();
    expect(mockDispatchSecurityFindingPush).not.toHaveBeenCalled();
    // Push is scheduled via after() so it does not block the route response.
    expect(jest.mocked(after)).toHaveBeenCalledTimes(1);
    await drainAfterCallbacks();
    expect(mockDispatchSecurityLifecyclePush).toHaveBeenCalledTimes(1);
    expect(mockDispatchSecurityLifecyclePush).toHaveBeenCalledWith({
      event: 'remediation_pr_opened',
      findingId,
      scope: 'personal',
      remediationId: expect.any(String),
      prUrl: 'https://github.com/acme/api/pull/42',
      recipientUserIds: [user.id],
    });
  });

  it('pushes an organization finding only to its owners, under its own scope', async () => {
    const { organization, recipient, notification } = await insertOrganizationNotification({
      membershipRole: 'owner',
    });
    const member = await insertTestUser();
    const outsider = await insertTestUser();
    await db
      .insert(organization_memberships)
      .values({ organization_id: organization.id, kilo_user_id: member.id, role: 'member' });

    const response = await POST(
      createRawRequest({
        event: 'analysis_completed',
        findingId: notification.finding_id,
        scope: 'personal',
        recipientUserIds: [outsider.id, member.id, recipient.id],
      })
    );

    await expect(response.json()).resolves.toEqual({ outcome: 'sent' });
    await drainAfterCallbacks();
    expect(mockDispatchSecurityLifecyclePush).toHaveBeenCalledWith(
      expect.objectContaining({ scope: organization.id, recipientUserIds: [recipient.id] })
    );
  });

  it('pushes to nobody when no requested recipient may see the finding', async () => {
    const { finding } = await insertPersonalNotification({});
    const blocked = await insertPersonalNotification({ user: { blocked_reason: 'abuse' } });
    const outsider = await insertTestUser();

    for (const [findingId, recipientId] of [
      [finding.id, outsider.id],
      [blocked.finding.id, blocked.user.id],
      [crypto.randomUUID(), outsider.id],
    ]) {
      const response = await POST(
        createRawRequest({
          event: 'analysis_completed',
          findingId,
          scope: 'personal',
          recipientUserIds: [recipientId],
        })
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        outcome: 'cancelled',
        reason: 'recipient_not_authorized',
      });
    }
    await drainAfterCallbacks();
    expect(mockDispatchSecurityLifecyclePush).not.toHaveBeenCalled();
  });

  it('rejects a lifecycle pull request link that is not HTTPS', async () => {
    const response = await POST(
      createRawRequest({
        event: 'remediation_pr_opened',
        findingId: crypto.randomUUID(),
        scope: 'personal',
        prUrl: 'javascript:alert(1)',
        recipientUserIds: ['user-a'],
      })
    );

    expect(response.status).toBe(400);
  });

  it('keeps sent response when lifecycle push dispatch rejects', async () => {
    mockDispatchSecurityLifecyclePush.mockRejectedValueOnce(new Error('push worker down'));
    const { user, finding } = await insertPersonalNotification({});
    const findingId = finding.id;
    const response = await POST(
      createRawRequest({
        event: 'analysis_completed',
        findingId,
        scope: 'personal',
        recipientUserIds: [user.id],
      })
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ outcome: 'sent' });
    expect(mockSendEmail).not.toHaveBeenCalled();
    await drainAfterCallbacks();
    expect(mockDispatchSecurityLifecyclePush).toHaveBeenCalledWith({
      event: 'analysis_completed',
      findingId,
      scope: 'personal',
      remediationId: undefined,
      prUrl: undefined,
      recipientUserIds: [user.id],
    });
  });

  it('dispatches lifecycle push for the minimal analysis event shape', async () => {
    const { user, finding } = await insertPersonalNotification({});
    const findingId = finding.id;
    const response = await POST(
      createRawRequest({
        event: 'analysis_failed',
        findingId,
        scope: 'personal',
        recipientUserIds: [user.id],
      })
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ outcome: 'sent' });
    await drainAfterCallbacks();
    expect(mockDispatchSecurityLifecyclePush).toHaveBeenCalledWith({
      event: 'analysis_failed',
      findingId,
      scope: 'personal',
      remediationId: undefined,
      prUrl: undefined,
      recipientUserIds: [user.id],
    });
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('rejects lifecycle bodies with an unknown event', async () => {
    const response = await POST(
      createRawRequest({
        event: 'finding_created',
        findingId: crypto.randomUUID(),
        scope: 'personal',
        recipientUserIds: ['user-a'],
      })
    );

    expect(response.status).toBe(400);
    expect(mockDispatchSecurityLifecyclePush).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('rejects lifecycle bodies with an empty recipient list', async () => {
    const response = await POST(
      createRawRequest({
        event: 'analysis_completed',
        findingId: crypto.randomUUID(),
        scope: 'personal',
        recipientUserIds: [],
      })
    );

    expect(response.status).toBe(400);
    expect(mockDispatchSecurityLifecyclePush).not.toHaveBeenCalled();
  });
});
