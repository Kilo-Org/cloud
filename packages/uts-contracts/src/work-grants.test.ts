import { describe, expect, it } from 'vitest';
import { UTS_EXCHANGE_POLICY, UTS_SCOPE_REGISTRY } from './scopes';
import {
  BOT_INFERENCE_SCOPES,
  BOT_LAUNCH_PURPOSES,
  BOT_RUNTIME_PROVIDER_BY_PURPOSE,
  BOT_SESSION_APPLICATIONS,
  BOT_SESSION_SCOPES,
  botInferenceScopeForPlatform,
  botSessionGrantConsent,
  botSessionScopeForPlatform,
  BotRuntimePurposePairSchema,
  BotRuntimePurposeSchema,
  BotRuntimeSessionIdSchema,
  isBotSessionScope,
  parseBotInferenceScope,
  parseBotSessionScope,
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
    {
      application: 'slack',
      platform: 'slack',
      purpose: 'slack-bot',
      inferenceScope: 'kilo-gateway:slack.inference',
    },
    {
      application: 'github-bot',
      platform: 'github',
      purpose: 'github-bot',
      inferenceScope: 'kilo-gateway:github-bot.inference',
    },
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
        expected.map(entry => {
          const { application, ...rest } = entry;
          return [application, rest];
        })
      )
    );
    expect(BOT_RUNTIME_PROVIDER_BY_PURPOSE).toEqual(
      Object.fromEntries(expected.map(({ platform, purpose }) => [purpose, platform]))
    );
    for (const { purpose } of expected) {
      expect(BotRuntimePurposeSchema.safeParse(purpose).success).toBe(true);
    }
  });

  it('derives inference scopes, consent, and purpose pairs from the canonical table', () => {
    expect(
      BOT_INFERENCE_SCOPES.map(({ scope, platform, purpose }) => ({ scope, platform, purpose }))
    ).toEqual([
      { scope: 'kilo-gateway:slack.inference', platform: 'slack', purpose: 'slack-bot' },
      {
        scope: 'kilo-gateway:github-bot.inference',
        platform: 'github',
        purpose: 'github-bot',
      },
    ]);
    expect(botInferenceScopeForPlatform('slack')).toBe('kilo-gateway:slack.inference');
    expect(botInferenceScopeForPlatform('github')).toBe('kilo-gateway:github-bot.inference');
    expect(botInferenceScopeForPlatform('discord')).toBeNull();
    expect(parseBotInferenceScope('kilo-gateway:github-bot.inference')).toEqual({
      application: 'github-bot',
      platform: 'github',
      purpose: 'github-bot',
    });
    expect(botSessionScopeForPlatform('github', 'continue')).toBe(
      'cloud-agent-next:github-bot.session.continue'
    );
    expect(botSessionGrantConsent('slack')).toEqual({
      purpose: 'slack-bot',
      scopes: [
        'kilo-gateway:slack.inference',
        'cloud-agent-next:slack.session.launch',
        'cloud-agent-next:slack.session.continue',
      ],
    });
    expect(
      BotRuntimePurposePairSchema.safeParse({ purpose: 'discord-bot', provider: 'slack' }).success
    ).toBe(false);
    expect(
      BotRuntimePurposePairSchema.safeParse({ purpose: 'discord-bot', provider: 'discord' })
    ).toMatchObject({ success: true, data: 'discord-bot' });
    expect(BotRuntimePurposePairSchema.safeParse({}).success).toBe(true);
  });

  it('derives accepted scopes, parsing, registry entries, and launch purposes', () => {
    expect(BOT_SESSION_SCOPES.map(entry => entry.scope)).toEqual(scopes);
    for (const { application, platform, purpose } of expected) {
      for (const operation of ['session.launch', 'session.continue'] as const) {
        const scope = `cloud-agent-next:${application}.${operation}`;
        expect(isBotSessionScope(scope)).toBe(true);
        expect(parseBotSessionScope(scope)).toEqual({ application, platform, purpose, operation });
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

  it('validates installation targets and bot-runtime sessions with lowercase schemas', () => {
    const target = `installation:${uuid(4)}`;
    expect(UtsInstallationTargetSchema.safeParse(target).success).toBe(true);
    expect(
      UtsInstallationTargetSchema.safeParse(target.replace('4b1d2c3e', '4B1D2C3E')).success
    ).toBe(false);
    const session = `workspace_${uuid(4)}`;
    expect(BotRuntimeSessionIdSchema.safeParse(session).success).toBe(true);
    expect(BotRuntimeSessionIdSchema.safeParse(session.toUpperCase()).success).toBe(false);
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
