/* oxlint-disable max-lines -- the draft contract suite keeps its payload, validation, and prompt cases together */
import { describe, expect, expectTypeOf, it } from 'vitest';

import { triggerNameProblem } from '@kilocode/app-shared/utils';

import { i18n } from '@/i18n';
import { CATALOG_LOADERS } from '@/i18n/catalogs';
import {
  buildCreateInput,
  buildUpdateInput,
  type CloudTriggerDetail,
  type CloudTriggerListRow,
  createTriggerDraft,
  defaultPrompt,
  readBodySchema,
  type TriggerDraft,
  triggerDraftFromDetail,
  triggerDraftProblems,
  withRunAsCreator,
} from './trigger-draft';

const TIME_ZONE = 'Europe/Belgrade';

function webhookDraft(overrides: Partial<TriggerDraft> = {}): TriggerDraft {
  return {
    ...createTriggerDraft(TIME_ZONE),
    name: 'nightly-deps',
    repository: 'kilo-org/cloud',
    model: 'anthropic/claude-sonnet-4',
    prompt: 'Describe this webhook request payload:\n\n{{body}}',
    ...overrides,
  };
}

/** The stored configuration the detail screen derives its draft from. */
function detail(overrides: Partial<CloudTriggerDetail> = {}): CloudTriggerDetail {
  return {
    triggerId: 'nightly-deps',
    namespace: 'user',
    userId: 'user-1',
    orgId: null,
    createdAt: '2026-11-16T09:00:00.000Z',
    isActive: true,
    targetType: 'cloud_agent',
    githubRepo: 'kilo-org/cloud',
    mode: 'code',
    model: 'anthropic/claude-sonnet-4',
    promptTemplate: 'Describe',
    webhookAuthConfigured: false,
    activationMode: 'webhook',
    inboundUrl: 'https://kilo.ai/api/webhooks/users/user-1/nightly-deps',
    canEdit: true,
    canEditReason: null,
    canRun: true,
    ...overrides,
  };
}

describe('CloudTriggerListRow', () => {
  it('keeps the list row fields the triggers screen renders', () => {
    expectTypeOf<CloudTriggerListRow['triggerId']>().toEqualTypeOf<string>();
    expectTypeOf<CloudTriggerListRow['activationMode']>().toEqualTypeOf<string>();
    expectTypeOf<CloudTriggerListRow['githubRepo']>().toEqualTypeOf<string | null>();
    expectTypeOf<CloudTriggerListRow['isActive']>().toEqualTypeOf<boolean>();
    expectTypeOf<CloudTriggerListRow['canEdit']>().toEqualTypeOf<boolean | null>();
    expectTypeOf<CloudTriggerListRow['inboundUrl']>().toEqualTypeOf<string>();
  });
});

describe('withRunAsCreator', () => {
  it('clears a profile picked for the other owner and requires auth for a creator run', () => {
    const next = withRunAsCreator(
      webhookDraft({ profileId: 'org-profile', authEnabled: false }),
      true
    );
    expect(next).toMatchObject({ runAsCreator: true, authEnabled: true, profileId: null });
  });

  it('clears the profile when the run goes back to the organization', () => {
    const next = withRunAsCreator(
      webhookDraft({ runAsCreator: true, profileId: 'my-profile' }),
      false
    );
    expect(next.profileId).toBeNull();
  });

  it('keeps the profile when the switch does not change', () => {
    expect(withRunAsCreator(webhookDraft({ profileId: 'org-profile' }), false).profileId).toBe(
      'org-profile'
    );
  });
});

describe('skipIfRunning', () => {
  it('starts a new draft off and seeds an existing trigger from its stored setting', () => {
    expect(createTriggerDraft(TIME_ZONE).skipIfRunning).toBe(false);
    expect(triggerDraftFromDetail(detail({ skipIfRunning: true })).skipIfRunning).toBe(true);
    expect(triggerDraftFromDetail(detail()).skipIfRunning).toBe(false);
  });

  it('carries the setting in create and update payloads, including turning it off', () => {
    const enabled = webhookDraft({ skipIfRunning: true });
    expect(buildCreateInput(enabled, undefined)).toMatchObject({ skipIfRunning: true });
    expect(
      buildUpdateInput(enabled, { triggerId: 'nightly-deps', authConfigured: false })
    ).toMatchObject({ skipIfRunning: true });

    const disabled = webhookDraft({ skipIfRunning: false });
    expect(buildCreateInput(disabled, undefined)).toMatchObject({ skipIfRunning: false });
    expect(
      buildUpdateInput(disabled, { triggerId: 'nightly-deps', authConfigured: false })
    ).toMatchObject({ skipIfRunning: false });
  });
});

describe('sandboxAllocation', () => {
  it('starts Automatic and seeds an existing trigger from its saved allocation', () => {
    expect(createTriggerDraft(TIME_ZONE).sandboxAllocation).toBeNull();
    expect(
      triggerDraftFromDetail(detail({ sandboxAllocation: 'aws-ec2-8g' })).sandboxAllocation
    ).toBe('aws-ec2-8g');
    expect(triggerDraftFromDetail(detail()).sandboxAllocation).toBeNull();
  });

  it('omits Automatic from create and includes a chosen allocation', () => {
    const automatic = webhookDraft();
    expect(buildCreateInput(automatic, undefined)).not.toHaveProperty('sandboxAllocation');
    const selected = webhookDraft({ sandboxAllocation: 'cloudflare-containers-standard-4' });
    expect(buildCreateInput(selected, undefined)).toMatchObject({
      sandboxAllocation: 'cloudflare-containers-standard-4',
    });
  });

  it('omits an unchanged saved allocation and sends set or clear on edit', () => {
    const saved = triggerDraftFromDetail(detail({ sandboxAllocation: 'aws-ec2-8g' }));
    const context = {
      triggerId: 'nightly-deps',
      authConfigured: false,
      initialSandboxAllocation: 'aws-ec2-8g' as const,
    };
    expect(buildUpdateInput(saved, context)).not.toHaveProperty('sandboxAllocation');
    expect(
      buildUpdateInput({ ...saved, sandboxAllocation: 'cloudflare-containers-standard-3' }, context)
    ).toMatchObject({ sandboxAllocation: 'cloudflare-containers-standard-3' });
    expect(buildUpdateInput({ ...saved, sandboxAllocation: null }, context)).toMatchObject({
      sandboxAllocation: null,
    });
  });

  it('keeps an unchanged saved legacy allocation omitted from the update payload', () => {
    const saved = triggerDraftFromDetail(detail({ sandboxAllocation: 'isolated-standard' }));
    const input = buildUpdateInput(saved, {
      triggerId: 'nightly-deps',
      authConfigured: false,
      initialSandboxAllocation: 'isolated-standard',
    });
    expect(input).not.toHaveProperty('sandboxAllocation');
  });
});

describe('readBodySchema', () => {
  it('treats an empty field as no schema', () => {
    expect(readBodySchema('   ')).toBeNull();
  });

  it('rejects text that is not a JSON object', () => {
    expect(readBodySchema('{oops')).toBeUndefined();
    expect(readBodySchema('[1, 2]')).toBeUndefined();
  });

  it('returns the parsed object', () => {
    expect(readBodySchema('{"type":"object"}')).toEqual({ type: 'object' });
  });
});

describe('triggerDraftProblems', () => {
  it('refuses a name that is shorter than a new trigger may use', () => {
    const problems = triggerDraftProblems(webhookDraft({ name: 'short' }), {
      mode: 'create',
      authConfigured: false,
    });
    expect(problems.name).toBe('tooShort');
  });

  it('accepts the same name on an existing trigger', () => {
    const problems = triggerDraftProblems(webhookDraft({ name: 'short' }), {
      mode: 'edit',
      authConfigured: true,
    });
    expect(problems.name).toBeUndefined();
  });

  it('refuses a built-in "custom" agent and an invalid slug', () => {
    expect(
      triggerDraftProblems(webhookDraft({ agent: 'custom' }), {
        mode: 'create',
        authConfigured: true,
      }).agent
    ).toBe('agentInvalid');
    expect(
      triggerDraftProblems(webhookDraft({ agent: 'Foreman' }), {
        mode: 'create',
        authConfigured: true,
      }).agent
    ).toBe('agentInvalid');
  });

  it('requires a secret only while none is stored', () => {
    const required = triggerDraftProblems(
      webhookDraft({ authEnabled: true, authHeader: 'x-secret' }),
      {
        mode: 'edit',
        authConfigured: false,
      }
    );
    const kept = triggerDraftProblems(webhookDraft({ authEnabled: true, authHeader: 'x-secret' }), {
      mode: 'edit',
      authConfigured: true,
    });
    expect(required.authSecret).toBe('authSecretRequired');
    expect(kept.authSecret).toBeUndefined();
  });

  it('refuses a short secret whoever the trigger runs as', () => {
    const problems = triggerDraftProblems(
      webhookDraft({ authEnabled: true, authHeader: 'x-secret', authSecret: 'short' }),
      { mode: 'create', authConfigured: false }
    );
    expect(problems.authSecret).toBe('authSecretTooShort');
  });

  it('checks the body schema only where the field is shown', () => {
    expect(
      triggerDraftProblems(webhookDraft({ bodySchemaJson: '{oops' }), {
        mode: 'create',
        authConfigured: false,
      }).bodySchema
    ).toBe('bodySchemaInvalid');
    expect(
      triggerDraftProblems(
        webhookDraft({ activation: 'scheduled', cron: '0 9 * * *', bodySchemaJson: '{oops' }),
        {
          mode: 'edit',
          authConfigured: false,
        }
      ).bodySchema
    ).toBeUndefined();
  });
});

describe('buildCreateInput', () => {
  it('posts a webhook trigger with its secret header and body schema', () => {
    const input = buildCreateInput(
      webhookDraft({
        authEnabled: true,
        authHeader: ' x-secret ',
        authSecret: ' super-secret-value ',
        bodySchemaJson: '{"type":"object"}',
        autoCommit: true,
      }),
      'org-1'
    );
    expect(input).toEqual({
      triggerId: 'nightly-deps',
      organizationId: 'org-1',
      activationMode: 'webhook',
      githubRepo: 'kilo-org/cloud',
      mode: 'code',
      model: 'anthropic/claude-sonnet-4',
      promptTemplate: 'Describe this webhook request payload:\n\n{{body}}',
      environmentId: null,
      profileId: null,
      bodySchema: { type: 'object' },
      autoCommit: true,
      condenseOnComplete: false,
      skipIfRunning: false,
      webhookAuth: { header: 'x-secret', secret: 'super-secret-value' },
    });
  });

  it('posts a scheduled trigger with its cron and no webhook authentication', () => {
    const input = buildCreateInput(
      webhookDraft({
        activation: 'scheduled',
        cron: ' 0 9 * * 1-5 ',
        timezone: TIME_ZONE,
        authEnabled: true,
        authHeader: 'x-secret',
        authSecret: 'super-secret-value',
      }),
      undefined
    );
    expect(input).toMatchObject({
      activationMode: 'scheduled',
      cronExpression: '0 9 * * 1-5',
      cronTimezone: TIME_ZONE,
    });
    expect(input).not.toHaveProperty('webhookAuth');
    expect(input).not.toHaveProperty('bodySchema');
  });

  it('refuses to build a payload from an unparseable body schema', () => {
    expect(buildCreateInput(webhookDraft({ bodySchemaJson: '{oops' }), undefined)).toBeNull();
  });
});

describe('buildUpdateInput', () => {
  it('clears a variant, an environment and the secret header the person removed', () => {
    const draft = triggerDraftFromDetail(detail({ environmentId: 'env-1', variant: 'high' }));
    expect(
      buildUpdateInput(
        { ...draft, variant: '', environmentId: null, authEnabled: false },
        { triggerId: 'nightly-deps', authConfigured: true }
      )
    ).toMatchObject({
      triggerId: 'nightly-deps',
      variant: null,
      environmentId: null,
      webhookAuth: { header: null, secret: null },
    });
  });

  it('keeps a stored secret when the field is left blank', () => {
    const draft = triggerDraftFromDetail(
      detail({ webhookAuthConfigured: true, webhookAuthHeader: 'x-secret' })
    );
    const input = buildUpdateInput(draft, {
      triggerId: 'nightly-deps',
      organizationId: 'org-1',
      authConfigured: true,
    });
    expect(input?.webhookAuth).toEqual({ header: 'x-secret' });
    expect(input?.organizationId).toBe('org-1');
  });
});

const CHAT_ID = 'workspace_00000000-0000-4000-8000-000000000001';

function existingChatDraft(overrides: Partial<TriggerDraft> = {}): TriggerDraft {
  return webhookDraft({
    targetType: 'cloud_agent_chat',
    cloudAgentSessionId: CHAT_ID,
    repository: '',
    ...overrides,
  });
}

describe('existing chat target', () => {
  it('derives the target and chat id from the detail', () => {
    const draft = triggerDraftFromDetail(
      detail({
        targetType: 'cloud_agent_chat',
        cloudAgentSessionId: CHAT_ID,
        githubRepo: null,
      })
    );
    expect(draft).toMatchObject({
      targetType: 'cloud_agent_chat',
      cloudAgentSessionId: CHAT_ID,
    });
  });

  it('requires a valid chat id instead of a repository', () => {
    const empty = triggerDraftProblems(existingChatDraft({ cloudAgentSessionId: '' }), {
      mode: 'create',
      authConfigured: false,
    });
    expect(empty.chatId).toBe('chatIdRequired');
    expect(empty.repository).toBeUndefined();

    const invalid = triggerDraftProblems(
      existingChatDraft({ cloudAgentSessionId: 'not-a-chat-id' }),
      { mode: 'create', authConfigured: false }
    );
    expect(invalid.chatId).toBe('chatIdInvalid');

    const valid = triggerDraftProblems(existingChatDraft(), {
      mode: 'create',
      authConfigured: false,
    });
    expect(valid.chatId).toBeUndefined();
  });

  it('requires creator execution and webhook auth for an organization existing-chat trigger', () => {
    const problems = triggerDraftProblems(
      existingChatDraft({ authEnabled: false, runAsCreator: false }),
      { mode: 'create', authConfigured: false, organizationId: 'org-1' }
    );
    expect(problems).toMatchObject({
      runAsCreator: 'runAsCreatorRequired',
      auth: 'webhookAuthRequired',
    });

    const ready = triggerDraftProblems(
      existingChatDraft({
        authEnabled: true,
        authHeader: 'x-secret',
        authSecret: 'super-secret-value',
        runAsCreator: true,
      }),
      { mode: 'create', authConfigured: false, organizationId: 'org-1' }
    );
    expect(ready).toEqual({});
  });

  it('builds existing-chat create input without workspace settings', () => {
    const input = buildCreateInput(
      existingChatDraft({
        authEnabled: true,
        authHeader: 'x-secret',
        authSecret: 'super-secret-value',
        environmentId: 'env-1',
        profileId: 'profile-1',
      }),
      'org-1'
    );
    expect(input).toMatchObject({
      triggerId: 'nightly-deps',
      organizationId: 'org-1',
      targetType: 'cloud_agent_chat',
      cloudAgentSessionId: CHAT_ID,
      activationMode: 'webhook',
      mode: 'code',
      model: 'anthropic/claude-sonnet-4',
      webhookAuth: { header: 'x-secret', secret: 'super-secret-value' },
    });
    expect(input).not.toHaveProperty('githubRepo');
    expect(input).not.toHaveProperty('environmentId');
    expect(input).not.toHaveProperty('profileId');
  });

  it('refuses to build existing-chat create input from an invalid chat id', () => {
    expect(
      buildCreateInput(existingChatDraft({ cloudAgentSessionId: 'not-a-chat-id' }), undefined)
    ).toBeNull();
  });

  it('keeps runAsCreator on an organization existing-chat create', () => {
    const input = buildCreateInput(
      existingChatDraft({
        runAsCreator: true,
        authEnabled: true,
        authHeader: 'x-secret',
        authSecret: 'super-secret-value',
      }),
      'org-1'
    );
    expect(input).toMatchObject({
      runAsCreator: true,
      targetType: 'cloud_agent_chat',
      cloudAgentSessionId: CHAT_ID,
    });
  });

  it('updates only mutable existing-chat fields and keeps the chat id locked', () => {
    const draft = triggerDraftFromDetail(
      detail({
        targetType: 'cloud_agent_chat',
        cloudAgentSessionId: CHAT_ID,
        githubRepo: null,
        environmentId: 'env-1',
        profileId: 'profile-1',
      })
    );
    const input = buildUpdateInput(
      {
        ...draft,
        prompt: 'New prompt',
        model: 'kilo/new-model',
        variant: 'high',
        autoCommit: true,
        authEnabled: false,
      },
      { triggerId: 'nightly-deps', organizationId: 'org-1', authConfigured: true }
    );
    expect(input).toMatchObject({
      triggerId: 'nightly-deps',
      organizationId: 'org-1',
      promptTemplate: 'New prompt',
      model: 'kilo/new-model',
      variant: 'high',
      autoCommit: true,
      webhookAuth: { header: null, secret: null },
    });
    expect(input).not.toHaveProperty('cloudAgentSessionId');
    expect(input).not.toHaveProperty('environmentId');
    expect(input).not.toHaveProperty('profileId');
  });
});

describe('triggerNameProblem', () => {
  it('refuses a reserved name and a name with capitals', () => {
    expect(triggerNameProblem('requests', 'edit')).toBe('reserved');
    expect(triggerNameProblem('Nightly', 'edit')).toBe('characters');
    expect(triggerNameProblem('nightly-deps', 'create')).toBeNull();
  });
});

describe('defaultPrompt', () => {
  /** The nested shape a catalog's own default prompts sit at. */
  type TriggerPromptCatalog = {
    cloudAgent?: {
      triggers?: { defaultPromptWebhook?: string; defaultPromptScheduled?: string };
    };
  };

  const PLACEHOLDER = /\{\{(\w+)\}\}/g;

  /** A catalog's own default prompt, `undefined` while that key is untranslated. */
  function catalogPrompt(
    load: () => unknown,
    key: 'defaultPromptWebhook' | 'defaultPromptScheduled'
  ): string | undefined {
    return (load() as TriggerPromptCatalog).cloudAgent?.triggers?.[key];
  }

  /** The placeholder names one template carries, so a key cannot drop or add one. */
  function placeholders(value: string): string[] {
    return [...value.matchAll(PLACEHOLDER)]
      .map(match => match[1] ?? '')
      .sort((left, right) => left.localeCompare(right));
  }

  it('starts each activation on its English catalog prompt', () => {
    expect(defaultPrompt('webhook')).toBe(
      catalogPrompt(CATALOG_LOADERS.en, 'defaultPromptWebhook')
    );
    expect(defaultPrompt('scheduled')).toBe(
      catalogPrompt(CATALOG_LOADERS.en, 'defaultPromptScheduled')
    );
    expect(placeholders(defaultPrompt('webhook'))).toStrictEqual(['body']);
    expect(placeholders(defaultPrompt('scheduled'))).toStrictEqual(['scheduledTime']);
  });

  it('reads the prompt in the language the app is showing', async () => {
    await i18n.changeLanguage('pt-BR');
    const pt = catalogPrompt(CATALOG_LOADERS['pt-BR'], 'defaultPromptWebhook');
    const en = catalogPrompt(CATALOG_LOADERS.en, 'defaultPromptWebhook');
    const actual = defaultPrompt('webhook');
    await i18n.changeLanguage('en');
    expect(actual).toBe(pt ?? en);
  });

  it('keeps both placeholders in every catalog', async () => {
    try {
      for (const language of Object.keys(CATALOG_LOADERS)) {
        // The active language is one piece of global i18next state, so each
        // catalog has to be selected before its prompts are read.
        // eslint-disable-next-line no-await-in-loop
        await i18n.changeLanguage(language);
        expect(placeholders(defaultPrompt('webhook')), language).toStrictEqual(['body']);
        // A double-escaped catalog value parses to literal backslashes, so the
        // body placeholder would sit on the same line as the sentence.
        expect(defaultPrompt('webhook').endsWith('\n\n{{body}}'), language).toBe(true);
        expect(placeholders(defaultPrompt('scheduled')), language).toStrictEqual(['scheduledTime']);
      }
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});
