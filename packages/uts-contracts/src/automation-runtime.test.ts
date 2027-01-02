import { describe, expect, it } from 'vitest';
import { ORGANIZATION_SESSION_ACCESS_ROLES } from '@kilocode/app-shared/organizations';
import {
  AUTOMATION_RUNTIME_PRINCIPAL_ROLES,
  automationWorkspaceId,
  readAutomationRuntimeSource,
  sameAutomationRun,
} from './automation-runtime';
import { INTERNAL_BOT_ORGANIZATION_ROLES, UTS_EXCHANGE_POLICY, UTS_SCOPE_REGISTRY } from './scopes';
import {
  UTS_REVIEW_SESSION_RESUME_SCOPE,
  UTS_REVIEW_SESSION_START_SCOPE,
  UTS_SECURITY_ANALYSIS_CONTROL_SCOPE,
  UTS_WEBHOOK_CREATOR_EXECUTE_SCOPE,
  UTS_WEBHOOK_ORG_BOT_EXECUTE_SCOPE,
  UTS_WEBHOOK_PERSONAL_EXECUTE_SCOPE,
} from './work-grants';

const grantId = 'c0d0a6a2-022d-4c62-9c27-ce89fca421d2';
const resumeGrantId = '659026eb-cbe0-4bef-a995-f940ff6c564b';
const rootGrantId = 'c003ab30-b820-454e-af55-53be927ed7ec';
const firstRequest = '15139c97-d7c2-4252-afa1-204eeadfd421';
const secondRequest = '3de8ada8-fff3-4257-9daf-d3e54fa871a6';
const org = '2a840b90-7095-4e8c-89e2-e7de90a58082';
const actor = 'kilo-code-review-worker';
const review = {
  client_id: 'kilo-web',
  workflow_grant: true,
  workflow_root: rootGrantId,
  scope: 'cloud-agent-next:review-session.start',
  act: { sub: actor },
  req: actor,
  sid: grantId,
  sub: 'account',
  target: `review-attempt:${firstRequest}`,
  iat: 1796230800,
};
const webhookActor = 'cloudflare-webhook-agent-ingest';
const webhook = {
  client_id: 'kilo-web',
  workflow_grant: true,
  scope: 'cloud-agent-next:webhook.personal.execute',
  act: { sub: webhookActor },
  req: webhookActor,
  sid: grantId,
  sub: 'user/with/slashes',
  target: 'user/user/with/slashes/triggerName',
  iat: 1796230800,
};

function verified(claims: unknown, requestId?: string) {
  const parsed = readAutomationRuntimeSource(claims, requestId);
  if (!parsed) throw new Error('test launch was refused');
  return parsed.source;
}

describe('automation execution source', () => {
  it('uses the same workspace for reminted and resume credentials of the exact Review attempt', async () => {
    const launch = verified(review);
    const resume = verified({
      ...review,
      scope: 'cloud-agent-next:review-session.resume',
      sid: resumeGrantId,
      iat: review.iat + 90,
    });
    const anotherAttempt = verified({ ...review, target: `review-attempt:${secondRequest}` });
    expect(await automationWorkspaceId(launch)).toBe(await automationWorkspaceId(resume));
    expect(sameAutomationRun(launch, resume)).toBe(true);
    expect(sameAutomationRun(launch, anotherAttempt)).toBe(false);
    expect(sameAutomationRun(launch, verified({ ...review, org }))).toBe(false);
  });

  it('refuses an uppercase case variant of the Review attempt', () => {
    expect(
      readAutomationRuntimeSource(
        { ...review, target: `review-attempt:${firstRequest.toUpperCase()}` },
        undefined
      )
    ).toBeNull();
  });

  it('requires the Security finding attempt and its exact workload and root', () => {
    const securityActor = 'security-auto-analysis';
    const security = {
      ...review,
      scope: 'cloud-agent-next:security-analysis.control',
      req: securityActor,
      act: { sub: securityActor },
      target: `finding:${firstRequest}:${'a'.repeat(64)}`,
    };
    verified(security);
    expect(readAutomationRuntimeSource({ ...security, req: actor }, undefined)).toBeNull();
    expect(
      readAutomationRuntimeSource({ ...security, workflow_root: undefined }, undefined)
    ).toBeNull();
    expect(
      readAutomationRuntimeSource({ ...security, target: `finding:${firstRequest}` }, undefined)
    ).toBeNull();
    expect(
      readAutomationRuntimeSource(
        {
          ...security,
          target: `finding:11111111-1111-1111-1111-111111111111:${'a'.repeat(64)}`,
        },
        undefined
      )
    ).toBeNull();
  });

  it('keeps webhook namespaces opaque and isolates each request and reenrollment', async () => {
    const first = verified(webhook, firstRequest);
    const second = verified(webhook, secondRequest);
    const reenrolled = verified({ ...webhook, sid: resumeGrantId }, firstRequest);
    expect(await automationWorkspaceId(first)).not.toBe(await automationWorkspaceId(second));
    expect(sameAutomationRun(first, reenrolled)).toBe(false);
    expect(readAutomationRuntimeSource(webhook, undefined)).toBeNull();
    expect(
      readAutomationRuntimeSource(
        { ...webhook, target: 'user/with/slashes/triggerName' },
        firstRequest
      )
    ).toBeNull();
  });

  it('does not confuse personal, creator and fixed organization bot credentials', () => {
    const orgClaims = { ...webhook, org, target: `org/${org}/triggerName` };
    const bot = {
      ...orgClaims,
      scope: 'cloud-agent-next:webhook.org-bot.execute',
      sub: `bot-webhook-${org}`,
      bot_user: true,
    };
    verified(bot, firstRequest);
    verified({ ...orgClaims, scope: 'cloud-agent-next:webhook.creator.execute' }, firstRequest);
    expect(readAutomationRuntimeSource(orgClaims, firstRequest)).toBeNull();
    expect(readAutomationRuntimeSource({ ...bot, sub: 'another-bot' }, firstRequest)).toBeNull();
    expect(readAutomationRuntimeSource({ ...bot, bot_user: undefined }, firstRequest)).toBeNull();
    expect(
      readAutomationRuntimeSource(
        { ...bot, scope: 'cloud-agent-next:webhook.creator.execute' },
        firstRequest
      )
    ).toBeNull();
  });
});

describe('automation runtime scope and principal role contracts', () => {
  it('pins the webhook execute wire scopes and their registry and exchange rules', () => {
    expect(UTS_WEBHOOK_PERSONAL_EXECUTE_SCOPE).toBe('cloud-agent-next:webhook.personal.execute');
    expect(UTS_WEBHOOK_CREATOR_EXECUTE_SCOPE).toBe('cloud-agent-next:webhook.creator.execute');
    expect(UTS_WEBHOOK_ORG_BOT_EXECUTE_SCOPE).toBe('cloud-agent-next:webhook.org-bot.execute');
    const webhookScopes = [
      UTS_WEBHOOK_CREATOR_EXECUTE_SCOPE,
      UTS_WEBHOOK_PERSONAL_EXECUTE_SCOPE,
      UTS_WEBHOOK_ORG_BOT_EXECUTE_SCOPE,
    ];
    for (const scope of webhookScopes) {
      expect(UTS_SCOPE_REGISTRY[scope]).toBeDefined();
    }
    expect(
      (UTS_EXCHANGE_POLICY['cloudflare-webhook-agent-ingest'] ?? []).map(rule => rule.targetScope)
    ).toEqual(webhookScopes);
  });

  it('maps every automation source scope to its allowed principal organization roles', () => {
    expect(AUTOMATION_RUNTIME_PRINCIPAL_ROLES).toEqual({
      [UTS_SECURITY_ANALYSIS_CONTROL_SCOPE]: INTERNAL_BOT_ORGANIZATION_ROLES,
      [UTS_REVIEW_SESSION_START_SCOPE]: null,
      [UTS_REVIEW_SESSION_RESUME_SCOPE]: null,
      [UTS_WEBHOOK_PERSONAL_EXECUTE_SCOPE]: null,
      [UTS_WEBHOOK_CREATOR_EXECUTE_SCOPE]: ORGANIZATION_SESSION_ACCESS_ROLES,
      [UTS_WEBHOOK_ORG_BOT_EXECUTE_SCOPE]: INTERNAL_BOT_ORGANIZATION_ROLES,
    });
  });
});
