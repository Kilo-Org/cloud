import { describe, expect, it } from 'vitest';
import {
  getOrganizationGroupNameError,
  isOrganizationGroupsEnabled,
  ORGANIZATION_GROUP_DESCRIPTION_MAX_LENGTH,
  ORGANIZATION_GROUP_MEMBER_SEARCH_MAX_LENGTH,
  ORGANIZATION_GROUP_NAME_MAX_LENGTH,
  OrganizationGroupMetadataSchema,
  OrganizationGroupNameSchema,
} from './organization-groups';

describe('organization group shared rules', () => {
  it('entitles only the Enterprise plan to organization groups', () => {
    expect(isOrganizationGroupsEnabled('enterprise')).toBe(true);
    expect(isOrganizationGroupsEnabled('teams')).toBe(false);
    expect(isOrganizationGroupsEnabled('pro')).toBe(false);
    expect(isOrganizationGroupsEnabled(null)).toBe(false);
    expect(isOrganizationGroupsEnabled(undefined)).toBe(false);
  });

  it('keeps the canonical metadata bounds at 80 and 500 UTF-16 code units', () => {
    expect(ORGANIZATION_GROUP_NAME_MAX_LENGTH).toBe(80);
    expect(ORGANIZATION_GROUP_DESCRIPTION_MAX_LENGTH).toBe(500);
  });

  it('keeps the canonical member search bound at 100 UTF-16 code units', () => {
    expect(ORGANIZATION_GROUP_MEMBER_SEARCH_MAX_LENGTH).toBe(100);
  });

  it('validates group names trim-first with visible text and the 80-unit bound', () => {
    expect(OrganizationGroupNameSchema.parse('  Engineering  ')).toBe('Engineering');
    expect(OrganizationGroupNameSchema.safeParse('   ').success).toBe(false);
    expect(OrganizationGroupNameSchema.safeParse('\u200B\u200B').success).toBe(false);
    expect(OrganizationGroupNameSchema.safeParse('a'.repeat(80)).success).toBe(true);
    expect(OrganizationGroupNameSchema.safeParse('a'.repeat(81)).success).toBe(false);
  });

  it('reports the same name verdict as the schema', () => {
    expect(getOrganizationGroupNameError('  Engineering  ')).toBeNull();
    expect(getOrganizationGroupNameError('   ')).toBe('required');
    expect(getOrganizationGroupNameError('\u200B\u200B')).toBe('required');
    expect(getOrganizationGroupNameError('a'.repeat(80))).toBeNull();
    expect(getOrganizationGroupNameError('a'.repeat(81))).toBe('tooLong');
    expect(getOrganizationGroupNameError(`${'a'.repeat(80)}\u200B`)).toBe('tooLong');
  });

  it('keeps the description bound at 500 code units', () => {
    expect(
      OrganizationGroupMetadataSchema.safeParse({
        name: 'Engineering',
        description: 'a'.repeat(500),
      }).success
    ).toBe(true);
    expect(
      OrganizationGroupMetadataSchema.safeParse({
        name: 'Engineering',
        description: 'a'.repeat(501),
      }).success
    ).toBe(false);
  });
});
