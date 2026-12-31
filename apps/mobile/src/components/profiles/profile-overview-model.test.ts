import { describe, expect, it } from 'vitest';

import {
  defaultDescriptionKey,
  deleteErrorMessage,
  metadataFormKey,
  overviewSectionRows,
} from '@/components/profiles/profile-overview-model';

describe('defaultDescriptionKey', () => {
  it('explains the personal rule for a personal profile', () => {
    expect(defaultDescriptionKey(false)).toBe('profiles.personalDefaultDescription');
  });

  it('explains the organization rule for an org profile', () => {
    expect(defaultDescriptionKey(true)).toBe('profiles.organizationDefaultDescription');
  });
});

describe('deleteErrorMessage', () => {
  it('classifies a PRECONDITION_FAILED response as blocked', () => {
    expect(deleteErrorMessage({ data: { code: 'PRECONDITION_FAILED' } })).toBe('blocked');
  });

  it('reads a shaped or top-level tRPC error code', () => {
    expect(deleteErrorMessage({ shape: { data: { code: 'PRECONDITION_FAILED' } } })).toBe(
      'blocked'
    );
    expect(deleteErrorMessage({ code: 'PRECONDITION_FAILED' })).toBe('blocked');
  });

  it('classifies a generic failure as failed', () => {
    expect(deleteErrorMessage(new Error('network down'))).toBe('failed');
    expect(deleteErrorMessage({ data: { code: 'INTERNAL_SERVER_ERROR' } })).toBe('failed');
    expect(deleteErrorMessage(null)).toBe('failed');
    expect(deleteErrorMessage(undefined)).toBe('failed');
  });
});

describe('metadataFormKey', () => {
  it('is stable when only the profile timestamp changes', () => {
    expect(metadataFormKey({ id: 'profile-1', name: 'Backend', description: 'Old' })).toBe(
      metadataFormKey({ id: 'profile-1', name: 'Backend', description: 'Old' })
    );
  });

  it('changes when the profile identity changes with identical metadata', () => {
    expect(metadataFormKey({ id: 'profile-1', name: 'Backend', description: 'Old' })).not.toBe(
      metadataFormKey({ id: 'profile-2', name: 'Backend', description: 'Old' })
    );
  });

  it('changes when the name or the description changes', () => {
    const base = metadataFormKey({ id: 'profile-1', name: 'Backend', description: 'Old' });
    expect(metadataFormKey({ id: 'profile-1', name: 'Renamed', description: 'Old' })).not.toBe(
      base
    );
    expect(metadataFormKey({ id: 'profile-1', name: 'Backend', description: 'New' })).not.toBe(
      base
    );
  });

  it('normalizes name and description whitespace like the saved form values', () => {
    expect(metadataFormKey({ id: 'profile-1', name: ' Backend ', description: ' Old ' })).toBe(
      metadataFormKey({ id: 'profile-1', name: 'Backend', description: 'Old' })
    );
    expect(metadataFormKey({ id: 'profile-1', name: 'Backend', description: '   ' })).toBe(
      metadataFormKey({ id: 'profile-1', name: 'Backend', description: null })
    );
  });

  it('treats an absent description as an empty one', () => {
    expect(metadataFormKey({ id: 'profile-1', name: 'Backend', description: null })).toBe(
      metadataFormKey({ id: 'profile-1', name: 'Backend', description: '' })
    );
  });
});

describe('overviewSectionRows', () => {
  it('returns the seven sections in a fixed order with their counts', () => {
    const rows = overviewSectionRows({
      varCount: 3,
      commandCount: 2,
      kiloCommandCount: 4,
      mcpServerCount: 1,
      skillCount: 1,
      instructionCount: 3,
      agentCount: 2,
    });

    expect(rows).toEqual([
      { key: 'variables', titleKey: 'profiles.variablesTitle', count: 3 },
      { key: 'commands', titleKey: 'profiles.commandsTitle', count: 2 },
      { key: 'slashCommands', titleKey: 'profiles.slashCommands.title', count: 4 },
      { key: 'mcp', titleKey: 'profiles.mcp.title', count: 1 },
      { key: 'skills', titleKey: 'profiles.skillsTitle', count: 1 },
      { key: 'instructions', titleKey: 'profiles.instructionsTitle', count: 3 },
      { key: 'agents', titleKey: 'profiles.agents.title', count: 2 },
    ]);
  });

  it('keeps every row with zero counts for an empty profile', () => {
    expect(
      overviewSectionRows({
        varCount: 0,
        commandCount: 0,
        kiloCommandCount: 0,
        mcpServerCount: 0,
        skillCount: 0,
        instructionCount: 0,
        agentCount: 0,
      })
    ).toEqual([
      { key: 'variables', titleKey: 'profiles.variablesTitle', count: 0 },
      { key: 'commands', titleKey: 'profiles.commandsTitle', count: 0 },
      { key: 'slashCommands', titleKey: 'profiles.slashCommands.title', count: 0 },
      { key: 'mcp', titleKey: 'profiles.mcp.title', count: 0 },
      { key: 'skills', titleKey: 'profiles.skillsTitle', count: 0 },
      { key: 'instructions', titleKey: 'profiles.instructionsTitle', count: 0 },
      { key: 'agents', titleKey: 'profiles.agents.title', count: 0 },
    ]);
  });
});
