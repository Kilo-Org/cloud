import { describe, expect, it } from 'vitest';

import {
  reconcileModelPreference,
  type StoredModelPreference,
} from '@/lib/hooks/agent-model-preference';
import { type ModelOption } from '@/lib/hooks/use-available-models';
import { pickAutoSelectedModel } from './auto-select-model';

const efficient = {
  id: 'kilo-auto/efficient',
  name: 'Auto Efficient',
  variants: [],
  isPreferred: false,
};
const claude = {
  id: 'anthropic/claude',
  name: 'Claude',
  variants: ['thinking'],
  isPreferred: true,
};
const opus = {
  id: 'anthropic/opus',
  name: 'Opus',
  variants: ['low', 'high'],
  isPreferred: false,
};
const gpt = { id: 'openai/gpt', name: 'GPT', variants: [], isPreferred: false };

function pick(input: {
  models: ModelOption[];
  lastSelected?: { model: string; variant?: string } | null;
  stored?: StoredModelPreference;
  organizationId?: string;
  serverAvailable?: boolean;
  orgDefaultModel?: string;
  isDev?: boolean;
}) {
  const preference = reconcileModelPreference({
    lastSelected: input.lastSelected ?? null,
    serverAvailable: input.serverAvailable ?? true,
    stored: input.stored ?? {},
    organizationId: input.organizationId,
    options: input.models,
  });
  return pickAutoSelectedModel({
    models: input.models,
    preference,
    orgDefaultModel: input.orgDefaultModel,
    isDev: input.isDev ?? true,
  });
}

describe('reconcileModelPreference', () => {
  it('prefers a successful server selection over a stale local entry and mirrors it', () => {
    expect(
      reconcileModelPreference({
        lastSelected: { model: 'anthropic/opus', variant: 'high' },
        serverAvailable: true,
        stored: { org_1: { model: 'anthropic/claude', variant: 'thinking' } },
        organizationId: 'org_1',
        options: [claude, opus],
      })
    ).toEqual({
      selection: { model: 'anthropic/opus', variant: 'high' },
      source: 'server',
      mirror: { model: 'anthropic/opus', variant: 'high' },
      promote: null,
    });
  });

  it('falls back to the local entry without mirroring when the server read fails', () => {
    expect(
      reconcileModelPreference({
        lastSelected: null,
        serverAvailable: false,
        stored: { personal: { model: 'openai/gpt', variant: '' } },
        organizationId: undefined,
        options: [claude, gpt],
      })
    ).toEqual({
      selection: { model: 'openai/gpt', variant: '' },
      source: 'local',
      mirror: null,
      promote: null,
    });
  });

  it('promotes a legacy personal local entry when the server has no selection', () => {
    expect(
      reconcileModelPreference({
        lastSelected: null,
        serverAvailable: true,
        stored: { personal: { model: 'openai/gpt', variant: '' } },
        organizationId: undefined,
        options: [claude, gpt],
      })
    ).toEqual({
      selection: { model: 'openai/gpt', variant: '' },
      source: 'local',
      mirror: null,
      promote: { model: 'openai/gpt', variant: '' },
    });
  });

  it('does not promote an organization-scoped fallback over a global server choice', () => {
    expect(
      reconcileModelPreference({
        lastSelected: null,
        serverAvailable: true,
        stored: { org_1: { model: 'openai/gpt', variant: '' } },
        organizationId: 'org_1',
        options: [claude, gpt],
      })
    ).toEqual({
      selection: { model: 'openai/gpt', variant: '' },
      source: 'local',
      mirror: null,
      promote: null,
    });
  });

  it('falls through an invalid server model to a valid local fallback', () => {
    expect(
      reconcileModelPreference({
        lastSelected: { model: 'gone/model', variant: 'high' },
        serverAvailable: true,
        stored: { org_1: { model: 'anthropic/claude', variant: 'thinking' } },
        organizationId: 'org_1',
        options: [claude],
      })
    ).toEqual({
      selection: { model: 'anthropic/claude', variant: 'thinking' },
      source: 'local',
      mirror: null,
      promote: null,
    });
  });

  it('returns no selection when neither persisted model is in the catalog', () => {
    expect(
      reconcileModelPreference({
        lastSelected: { model: 'gone/server', variant: 'high' },
        serverAvailable: true,
        stored: { org_1: { model: 'gone/local', variant: 'low' } },
        organizationId: 'org_1',
        options: [claude],
      })
    ).toEqual({ selection: null, source: 'none', mirror: null, promote: null });
  });
});

describe('pickAutoSelectedModel', () => {
  it('dev, no overrides, efficient in catalog → selects efficient', () => {
    expect(pick({ models: [claude, efficient, gpt] })).toEqual({
      model: 'kilo-auto/efficient',
      variant: '',
      source: 'dev-default',
    });
  });

  it('dev, efficient absent → falls back to models[0]', () => {
    expect(pick({ models: [claude, gpt] })).toEqual({
      model: 'anthropic/claude',
      variant: 'thinking',
      source: 'catalog-first',
    });
  });

  it('dev, efficient wins over a matching org default', () => {
    expect(pick({ models: [claude, efficient], orgDefaultModel: 'anthropic/claude' })).toEqual({
      model: 'kilo-auto/efficient',
      variant: '',
      source: 'dev-default',
    });
  });

  it('dev, org default not in catalog → efficient', () => {
    expect(pick({ models: [claude, efficient], orgDefaultModel: 'gone/model' })).toEqual({
      model: 'kilo-auto/efficient',
      variant: '',
      source: 'dev-default',
    });
  });

  it('dev, persisted server combo wins over the efficient default', () => {
    expect(
      pick({
        models: [claude, efficient],
        lastSelected: { model: 'anthropic/claude', variant: 'thinking' },
      })
    ).toEqual({ model: 'anthropic/claude', variant: 'thinking', source: 'last-selected' });
  });

  it('dev, server combo restores the selected effort', () => {
    expect(
      pick({
        models: [opus, efficient],
        lastSelected: { model: 'anthropic/opus', variant: 'high' },
      })
    ).toEqual({ model: 'anthropic/opus', variant: 'high', source: 'last-selected' });
  });

  it('dev, server choice wins over a stale local preference', () => {
    expect(
      pick({
        models: [claude, opus, efficient],
        lastSelected: { model: 'anthropic/opus', variant: 'high' },
        stored: { personal: { model: 'anthropic/claude', variant: 'thinking' } },
      })
    ).toEqual({ model: 'anthropic/opus', variant: 'high', source: 'last-selected' });
  });

  it('dev, local persisted combo wins over the efficient default', () => {
    expect(
      pick({
        models: [gpt, efficient],
        stored: { personal: { model: 'openai/gpt', variant: '' } },
      })
    ).toEqual({ model: 'openai/gpt', variant: '', source: 'stored' });
  });

  it('dev, persisted model gone from the catalog → falls back to efficient', () => {
    expect(
      pick({
        models: [claude, efficient],
        stored: { personal: { model: 'gone/model', variant: 'high' } },
      })
    ).toEqual({ model: 'kilo-auto/efficient', variant: '', source: 'dev-default' });
  });

  it('dev, efficient absent → server lastSelected still wins', () => {
    expect(
      pick({
        models: [claude, gpt],
        lastSelected: { model: 'openai/gpt' },
      })
    ).toEqual({ model: 'openai/gpt', variant: '', source: 'last-selected' });
  });

  it('release, efficient in catalog → keeps production fallback models[0]', () => {
    expect(pick({ models: [claude, efficient], isDev: false })).toEqual({
      model: 'anthropic/claude',
      variant: 'thinking',
      source: 'catalog-first',
    });
  });

  it('release, matching org default → org default', () => {
    expect(
      pick({
        models: [claude, efficient],
        isDev: false,
        orgDefaultModel: 'anthropic/claude',
      })
    ).toEqual({ model: 'anthropic/claude', variant: 'thinking', source: 'org-default' });
  });

  it('release, org default not in catalog → models[0]', () => {
    expect(
      pick({
        models: [claude, efficient],
        isDev: false,
        orgDefaultModel: 'gone/model',
      })
    ).toEqual({ model: 'anthropic/claude', variant: 'thinking', source: 'catalog-first' });
  });

  it('empty catalog → null', () => {
    expect(pick({ models: [] })).toBeNull();
  });

  it('dev, efficient absent, matching org default → org default wins', () => {
    expect(pick({ models: [claude, gpt], orgDefaultModel: 'openai/gpt' })).toEqual({
      model: 'openai/gpt',
      variant: '',
      source: 'org-default',
    });
  });
});
