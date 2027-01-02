import { describe, expect, it } from 'vitest';
import { KILO_GATEWAY_INFERENCE_SCOPE } from './gateway-scopes';
import {
  CLOUD_AGENT_TERMINAL_TICKET_SCOPE,
  isRuntimeDelegationScopePair,
  KILO_API_AUTO_ROUTING_READ_SCOPE,
  KILO_API_AUTO_ROUTING_WRITE_SCOPE,
  KILO_API_CLOUD_AGENT_SESSIONS_READ_SCOPE,
  KILO_API_CLOUD_AGENT_SESSIONS_WRITE_SCOPE,
  KILO_API_PROFILE_READ_SCOPE,
  KILO_API_UTS_SCOPES,
  KILO_EXTENSION_ORG_AGENT_LEGACY_SCOPES,
  KILO_EXTENSION_ORG_AGENT_SCOPES,
  UTS_EXCHANGE_POLICY,
  UTS_RUNTIME_DELEGATION_SCOPES,
  UTS_SCOPE_REGISTRY,
  utsWorkGrantActorForScope,
  utsWorkGrantScopesForPurpose,
} from './scopes';
import { UTS_TICKET_SCOPE_MAPPING } from './signin';
import {
  BOT_INFERENCE_SCOPES,
  BOT_LAUNCH_PURPOSES,
  BOT_RUNTIME_PLATFORMS,
  BOT_RUNTIME_PURPOSES,
  BOT_RUNTIME_PROVIDER_BY_PURPOSE,
  BOT_SESSION_APPLICATIONS,
  BOT_SESSION_SCOPES,
  BotRuntimeLinkSchema,
  BotRuntimePlatformSchema,
  BotRuntimePurposeSchema,
  BotRuntimeSessionIdSchema,
  isBotSessionScope,
  parseBotSessionScope,
  UTS_REVIEW_SESSION_RESUME_SCOPE,
  UTS_REVIEW_SESSION_START_SCOPE,
  UTS_SECURITY_ANALYSIS_CONTROL_SCOPE,
  UTS_SECURITY_ANALYSIS_INFERENCE_SCOPE,
  UTS_WEBHOOK_CREATOR_EXECUTE_SCOPE,
  UTS_WEBHOOK_ORG_BOT_EXECUTE_SCOPE,
  UTS_WEBHOOK_PERSONAL_EXECUTE_SCOPE,
  UtsInstallationTargetSchema,
  WebWorkGrantRevokeSchema,
  WorkGrantDeriveSchema,
} from './work-grants';

const uuid = (suffix: number) => `4b1d2c3e-5f6a-4b7c-8d9e-${String(suffix).padStart(12, '0')}`;

describe('WebWorkGrantRevokeSchema', () => {
  const grant_id = uuid(1);

  it('retires the root, installation and GitHub forge targets', () => {
    for (const target of [
      `security-config:${uuid(2)}`,
      `review-installation:${uuid(3)}`,
      `installation:${uuid(4)}`,
      `github-user-authorization:${uuid(5)}`,
    ])
      expect(WebWorkGrantRevokeSchema.safeParse({ grant_id, target }).success).toBe(true);
  });

  it('refuses the removed GitLab credential target', () => {
    expect(
      WebWorkGrantRevokeSchema.safeParse({
        grant_id,
        target: `gitlab-credential:${uuid(6)}`,
      }).success
    ).toBe(false);
  });
});

describe('bot work-grant canonical contract', () => {
  const expected = [
    { application: 'slack', platform: 'slack', purpose: 'slack-bot' },
    { application: 'github-bot', platform: 'github', purpose: 'github-bot' },
    { application: 'discord', platform: 'discord', purpose: 'discord-bot' },
  ] as const;
  const scopes = expected.flatMap(({ application }) =>
    ['session.launch', 'session.continue'].map(
      operation => `cloud-agent-next:${application}.${operation}`
    )
  );

  it('keeps the application, provider, and purpose mapping canonical', () => {
    expect(BOT_SESSION_APPLICATIONS).toEqual(
      Object.fromEntries(
        expected.map(({ application, platform, purpose }) => [application, { platform, purpose }])
      )
    );
    expect(BOT_RUNTIME_PROVIDER_BY_PURPOSE).toEqual(
      Object.fromEntries(expected.map(({ platform, purpose }) => [purpose, platform]))
    );
    for (const { purpose } of expected) {
      expect(BotRuntimePurposeSchema.safeParse(purpose).success).toBe(true);
    }
  });

  it('derives runtime purposes and platforms from the canonical application table', () => {
    expect(BOT_RUNTIME_PURPOSES).toEqual(expected.map(({ purpose }) => purpose));
    expect(BOT_RUNTIME_PLATFORMS).toEqual(expected.map(({ platform }) => platform));
    expect(BotRuntimePurposeSchema.options).toEqual(BOT_RUNTIME_PURPOSES);
    expect(BotRuntimePlatformSchema.options).toEqual(BOT_RUNTIME_PLATFORMS);
    for (const { platform, purpose } of expected) {
      expect(BotRuntimePurposeSchema.safeParse(purpose).success).toBe(true);
      expect(BotRuntimePlatformSchema.safeParse(platform).success).toBe(true);
    }
  });

  it('derives accepted scopes, parsing, registry entries, and launch purposes', () => {
    expect(BOT_SESSION_SCOPES.map(entry => entry.scope)).toEqual(scopes);
    for (const expectedEntry of expected) {
      for (const operation of ['session.launch', 'session.continue'] as const) {
        const scope = `cloud-agent-next:${expectedEntry.application}.${operation}`;
        expect(isBotSessionScope(scope)).toBe(true);
        expect(parseBotSessionScope(scope)).toEqual({ ...expectedEntry, operation });
        expect(UTS_SCOPE_REGISTRY[scope]).toBeDefined();
      }
    }
    expect(isBotSessionScope('cloud-agent-next:slack.session.other')).toBe(false);
    expect(BOT_LAUNCH_PURPOSES).toEqual({
      'cloud-agent-next:slack.session.launch': 'slack-bot',
      'cloud-agent-next:github-bot.session.launch': 'github-bot',
      'cloud-agent-next:discord.session.launch': 'discord-bot',
    });
    const webRules = UTS_EXCHANGE_POLICY.web ?? [];
    for (const { purpose } of expected) {
      const inferenceScopes =
        purpose === 'slack-bot'
          ? ['kilo-gateway:slack.inference']
          : purpose === 'github-bot'
            ? ['kilo-gateway:github-bot.inference']
            : [];
      expect(
        webRules
          .filter(rule => 'purpose' in rule && rule.purpose === purpose)
          .map(rule => rule.targetScope)
      ).toEqual([
        ...inferenceScopes,
        ...scopes.filter(scope =>
          expected.some(
            entry =>
              entry.purpose === purpose &&
              scope.startsWith(`cloud-agent-next:${entry.application}.`)
          )
        ),
      ]);
    }
  });

  it('derives every bot inference scope from the canonical application registry', () => {
    expect(BOT_INFERENCE_SCOPES).toEqual({
      slack: 'kilo-gateway:slack.inference',
      'github-bot': 'kilo-gateway:github-bot.inference',
      discord: null,
    });
    for (const scope of Object.values(BOT_INFERENCE_SCOPES)) {
      if (scope !== null) expect(UTS_SCOPE_REGISTRY[scope]).toBeDefined();
    }
  });

  it('validates installation targets with the canonical lowercase schema', () => {
    const target = `installation:${uuid(4)}`;
    expect(UtsInstallationTargetSchema.safeParse(target).success).toBe(true);
    expect(
      UtsInstallationTargetSchema.safeParse(target.replace('4b1d2c3e', '4B1D2C3E')).success
    ).toBe(false);
  });

  it('validates bot session IDs and link targets with the canonical lowercase schemas', () => {
    const sessionId = `workspace_${uuid(7)}`;
    expect(BotRuntimeSessionIdSchema.safeParse(sessionId).success).toBe(true);
    expect(
      BotRuntimeSessionIdSchema.safeParse(sessionId.replace('4b1d2c3e', '4B1D2C3E')).success
    ).toBe(false);
    const link = {
      grantId: uuid(1),
      subject: 'linked-user',
      purpose: 'slack-bot',
      target: `installation:${uuid(4)}`,
      organizationId: null,
    };
    expect(BotRuntimeLinkSchema.safeParse(link).success).toBe(true);
    expect(
      BotRuntimeLinkSchema.safeParse({
        ...link,
        target: link.target.replace('4b1d2c3e', '4B1D2C3E'),
      }).success
    ).toBe(false);
  });
});

describe('utsWorkGrantScopesForPurpose', () => {
  it('derives exact scopes from work-grant exchange rules', () => {
    expect(utsWorkGrantScopesForPurpose('code-review')).toEqual([
      UTS_REVIEW_SESSION_START_SCOPE,
      UTS_REVIEW_SESSION_RESUME_SCOPE,
    ]);
    expect(utsWorkGrantScopesForPurpose('security-auto-analysis')).toEqual([
      UTS_SECURITY_ANALYSIS_CONTROL_SCOPE,
      UTS_SECURITY_ANALYSIS_INFERENCE_SCOPE,
    ]);
  });

  it('ignores access_token rules, unknown purposes, and duplicate scopes', () => {
    expect(utsWorkGrantScopesForPurpose('unknown-purpose')).toEqual([]);
    for (const [actor, rules] of Object.entries(UTS_EXCHANGE_POLICY)) {
      for (const rule of rules ?? []) {
        if (rule.source === 'access_token') {
          expect(utsWorkGrantScopesForPurpose(actor)).toEqual([]);
        }
      }
    }
    const webhookScopes = utsWorkGrantScopesForPurpose('webhook-trigger');
    expect(webhookScopes).toEqual([
      UTS_WEBHOOK_CREATOR_EXECUTE_SCOPE,
      UTS_WEBHOOK_PERSONAL_EXECUTE_SCOPE,
      UTS_WEBHOOK_ORG_BOT_EXECUTE_SCOPE,
    ]);
    expect(new Set(webhookScopes).size).toBe(webhookScopes.length);
  });
});

describe('work-grant scope constants', () => {
  it('pin the wire values used by schemas, the registry, and the exchange policy', () => {
    expect(UTS_SECURITY_ANALYSIS_CONTROL_SCOPE).toBe('cloud-agent-next:security-analysis.control');
    expect(UTS_SECURITY_ANALYSIS_INFERENCE_SCOPE).toBe('kilo-gateway:security-analysis.inference');
    expect(UTS_REVIEW_SESSION_START_SCOPE).toBe('cloud-agent-next:review-session.start');
    expect(UTS_REVIEW_SESSION_RESUME_SCOPE).toBe('cloud-agent-next:review-session.resume');

    for (const scope of [UTS_REVIEW_SESSION_START_SCOPE, UTS_REVIEW_SESSION_RESUME_SCOPE]) {
      expect(
        WorkGrantDeriveSchema.safeParse({
          grant_id: uuid(1),
          scope,
          target: `review-attempt:${uuid(2)}`,
        }).success
      ).toBe(true);
      expect(UTS_SCOPE_REGISTRY[scope]).toBeDefined();
    }
    for (const scope of [
      UTS_SECURITY_ANALYSIS_CONTROL_SCOPE,
      UTS_SECURITY_ANALYSIS_INFERENCE_SCOPE,
    ]) {
      expect(
        WorkGrantDeriveSchema.safeParse({
          grant_id: uuid(1),
          scope,
          target: `finding:${uuid(2)}:${'a'.repeat(64)}`,
        }).success
      ).toBe(true);
      expect(UTS_SCOPE_REGISTRY[scope]).toBeDefined();
    }
    expect(
      WorkGrantDeriveSchema.safeParse({
        grant_id: uuid(1),
        scope: UTS_REVIEW_SESSION_START_SCOPE.replace('start', 'starrt'),
        target: `review-attempt:${uuid(2)}`,
      }).success
    ).toBe(false);
    expect(
      (UTS_EXCHANGE_POLICY['kilo-code-review-worker'] ?? []).map(rule => rule.targetScope)
    ).toEqual([UTS_REVIEW_SESSION_START_SCOPE, UTS_REVIEW_SESSION_RESUME_SCOPE]);
    expect(
      (UTS_EXCHANGE_POLICY['security-auto-analysis'] ?? []).map(rule => rule.targetScope)
    ).toEqual([UTS_SECURITY_ANALYSIS_CONTROL_SCOPE, UTS_SECURITY_ANALYSIS_INFERENCE_SCOPE]);
  });
});

describe('runtime delegation and automation scope contracts', () => {
  it('pins the one renewable runtime delegation pair to the shared scope constants', () => {
    expect(UTS_RUNTIME_DELEGATION_SCOPES).toEqual({
      subjectScope: 'kilo-api:cloud-agent.sessions.write',
      targetScope: 'kilo-gateway:inference',
    });
    expect(isRuntimeDelegationScopePair({ ...UTS_RUNTIME_DELEGATION_SCOPES })).toBe(true);
    expect(
      isRuntimeDelegationScopePair({
        subjectScope: 'kilo-gateway:inference',
        targetScope: 'kilo-api:cloud-agent.sessions.write',
      })
    ).toBe(false);
    expect(
      isRuntimeDelegationScopePair({
        subjectScope: 'kilo-api:profile.read',
        targetScope: 'kilo-gateway:inference',
      })
    ).toBe(false);
    expect(
      isRuntimeDelegationScopePair({
        subjectScope: 'kilo-api:cloud-agent.sessions.write',
        targetScope: 'kilo-gateway:profile.read',
      })
    ).toBe(false);
  });

  it('derives each automation actor from its exchange policy rule', () => {
    const expected = {
      [UTS_SECURITY_ANALYSIS_CONTROL_SCOPE]: 'security-auto-analysis',
      [UTS_REVIEW_SESSION_START_SCOPE]: 'kilo-code-review-worker',
      [UTS_REVIEW_SESSION_RESUME_SCOPE]: 'kilo-code-review-worker',
      [UTS_WEBHOOK_PERSONAL_EXECUTE_SCOPE]: 'cloudflare-webhook-agent-ingest',
      [UTS_WEBHOOK_CREATOR_EXECUTE_SCOPE]: 'cloudflare-webhook-agent-ingest',
      [UTS_WEBHOOK_ORG_BOT_EXECUTE_SCOPE]: 'cloudflare-webhook-agent-ingest',
    } as const;
    for (const [scope, actor] of Object.entries(expected)) {
      expect(utsWorkGrantActorForScope(scope)).toBe(actor);
      expect(
        (UTS_EXCHANGE_POLICY[actor] ?? []).some(
          rule => rule.source !== 'access_token' && rule.targetScope === scope
        )
      ).toBe(true);
    }
    expect(utsWorkGrantActorForScope('cloud-agent-next:unknown')).toBeNull();
    expect(utsWorkGrantActorForScope('kilo-api:profile.read')).toBeNull();
  });
});

describe('consolidated scope constants', () => {
  it('keeps the canonical API scope constants aligned with the scope map and registry', () => {
    expect(KILO_API_UTS_SCOPES.profileRead).toBe(KILO_API_PROFILE_READ_SCOPE);
    expect(KILO_API_UTS_SCOPES.autoRoutingRead).toBe(KILO_API_AUTO_ROUTING_READ_SCOPE);
    expect(KILO_API_UTS_SCOPES.autoRoutingWrite).toBe(KILO_API_AUTO_ROUTING_WRITE_SCOPE);
    expect(KILO_API_UTS_SCOPES.cloudAgentSessionsRead).toBe(
      KILO_API_CLOUD_AGENT_SESSIONS_READ_SCOPE
    );
    expect(KILO_API_UTS_SCOPES.cloudAgentSessionsWrite).toBe(
      KILO_API_CLOUD_AGENT_SESSIONS_WRITE_SCOPE
    );
    for (const scope of [
      KILO_API_PROFILE_READ_SCOPE,
      KILO_API_AUTO_ROUTING_READ_SCOPE,
      KILO_API_AUTO_ROUTING_WRITE_SCOPE,
      KILO_API_CLOUD_AGENT_SESSIONS_READ_SCOPE,
      KILO_API_CLOUD_AGENT_SESSIONS_WRITE_SCOPE,
      KILO_GATEWAY_INFERENCE_SCOPE,
    ]) {
      expect(UTS_SCOPE_REGISTRY[scope]).toBeDefined();
    }
    expect(KILO_GATEWAY_INFERENCE_SCOPE).toBe(UTS_RUNTIME_DELEGATION_SCOPES.targetScope);
  });

  it('derives grant, ticket, and extension scopes from the shared session write constant', () => {
    expect(KILO_EXTENSION_ORG_AGENT_SCOPES).toContain(KILO_API_CLOUD_AGENT_SESSIONS_WRITE_SCOPE);
    expect(KILO_EXTENSION_ORG_AGENT_LEGACY_SCOPES).toContain(
      KILO_API_CLOUD_AGENT_SESSIONS_WRITE_SCOPE
    );
    expect(UTS_TICKET_SCOPE_MAPPING[CLOUD_AGENT_TERMINAL_TICKET_SCOPE]?.grant?.scope).toBe(
      KILO_API_CLOUD_AGENT_SESSIONS_WRITE_SCOPE
    );
  });
});

describe('resource targets', () => {
  it('refuses an uppercase case variant of a target UTS matches by exact text', () => {
    const upper = 'review-attempt:4B1D2C3E-5F6A-4B7C-8D9E-0000000000AB';
    const derive = { grant_id: uuid(1), scope: 'cloud-agent-next:review-session.start' };
    expect(
      WorkGrantDeriveSchema.safeParse({ ...derive, target: upper.toLowerCase() }).success
    ).toBe(true);
    expect(WorkGrantDeriveSchema.safeParse({ ...derive, target: upper }).success).toBe(false);
    for (const target of [
      `security-config:${uuid(2)}`,
      `review-installation:${uuid(3)}`,
      `installation:${uuid(4)}`,
      `github-user-authorization:${uuid(5)}`,
    ]) {
      const variant = target.replace('4b1d2c3e', '4B1D2C3E');
      expect(
        WebWorkGrantRevokeSchema.safeParse({ grant_id: uuid(1), target: variant }).success
      ).toBe(false);
    }
  });
});
