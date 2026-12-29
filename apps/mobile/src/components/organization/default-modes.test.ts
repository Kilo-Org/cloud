import { describe, expect, it } from 'vitest';

import {
  DEFAULT_MODES,
  findBuiltInOrganizationMode,
  isBuiltInOrganizationModeSlug,
  partitionOrganizationModes,
} from '@/components/organization/default-modes';
import { type OrgMode, orgModeFormValues } from '@/components/organization/org-mode-form-model';

function storedMode({
  id,
  name,
  slug,
  description = '',
}: {
  id: string;
  name: string;
  slug: string;
  description?: string;
}): OrgMode {
  return {
    id,
    organization_id: '00000000-0000-4000-8000-000000000001',
    name,
    slug,
    created_by: 'user-1',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    config: {
      roleDefinition: `You are the ${name} mode.`,
      description,
      whenToUse: '',
      customInstructions: '',
      groups: [],
    },
  };
}

describe('built-in organization modes', () => {
  it('lists the five built-in modes in the web page order', () => {
    expect(DEFAULT_MODES.map(mode => [mode.slug, mode.name])).toEqual([
      ['architect', 'Architect'],
      ['code', 'Code'],
      ['ask', 'Ask'],
      ['debug', 'Debug'],
      ['orchestrator', 'Orchestrator'],
    ]);
    expect(isBuiltInOrganizationModeSlug('architect')).toBe(true);
    expect(isBuiltInOrganizationModeSlug('reviewer')).toBe(false);
  });

  it('turns a built-in default into prefilled form values', () => {
    const architect = findBuiltInOrganizationMode('architect');
    expect(architect).toBeDefined();
    if (architect === undefined) {
      return;
    }

    expect(orgModeFormValues(architect)).toMatchObject({
      name: 'Architect',
      slug: 'architect',
      description: 'Plan and design before implementation',
      editFileRegex: '\\.md$',
      editRestrictionLabel: 'Markdown files only',
    });
  });
});

describe('partitionOrganizationModes', () => {
  it('always renders built-in modes even when the stored list is empty', () => {
    const { builtInModes, customModes } = partitionOrganizationModes([]);

    expect(builtInModes).toHaveLength(DEFAULT_MODES.length);
    expect(builtInModes.every(mode => mode.override === undefined)).toBe(true);
    expect(customModes).toEqual([]);
  });

  it('merges a stored override into its built-in entry instead of custom modes', () => {
    const override = storedMode({
      id: 'mode-code',
      name: 'Code',
      slug: 'code',
      description: 'House coding standards',
    });
    const { builtInModes, customModes } = partitionOrganizationModes([override]);
    const code = builtInModes.find(mode => mode.slug === 'code');

    expect(code).toMatchObject({
      slug: 'code',
      name: 'Code',
      description: 'House coding standards',
      override,
    });
    expect(customModes).toEqual([]);
  });

  it('keeps stored modes with custom slugs in the custom section', () => {
    const override = storedMode({
      id: 'mode-code',
      name: 'Code',
      slug: 'code',
      description: 'House coding standards',
    });
    const reviewer = storedMode({
      id: 'mode-reviewer',
      name: 'Reviewer',
      slug: 'reviewer',
      description: 'Reviews changes',
    });
    const { builtInModes, customModes } = partitionOrganizationModes([reviewer, override]);

    expect(builtInModes.find(mode => mode.slug === 'code')?.override).toBe(override);
    expect(builtInModes.find(mode => mode.slug === 'reviewer')).toBeUndefined();
    expect(customModes).toEqual([reviewer]);
  });
});
