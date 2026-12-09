import { describe, expect, it } from 'vitest';
import {
  mcpInvokeRequiredOrganizationMatches,
  mcpInvokeTenantForTarget,
  mcpInvokeTenantMatches,
} from './mcp-invoke';

const org = 'abcdefab-0000-4000-8000-000000000001';
const otherOrg = 'abcdefab-0000-4000-8000-000000000002';

describe('MCP invoke tenant binding', () => {
  const resource = mcpInvokeTenantForTarget('codeReviews.retrigger', [
    { properties: { reviewId: {} } },
  ]);

  it.each([
    [undefined, true, true, false],
    [{ reviewId: 'review-id' }, true, true, false],
    [{ organizationId: org.toUpperCase() }, false, true, true],
    [{ organizationId: otherOrg }, false, false, false],
    [{ organizationId: 'not-a-uuid' }, false, false, false],
    [{ organizationId: null }, true, false, false],
    [{ organizationId: undefined }, true, true, false],
    [{ organization_id: null }, true, false, false],
    [{ organizationIds: [] }, true, true, false],
    [{ organizationIds: org }, false, false, false],
    [{ organizationIds: [123] }, false, false, false],
    [{ organizationIds: [org, otherOrg] }, false, false, false],
    [{ organizationId: org, organization_id: otherOrg }, false, false, true],
  ] as const)(
    'checks the invoke and pending-interactions gates for input %j',
    (input, personalInvoke, orgInvoke, pendingRead) => {
      expect(mcpInvokeTenantMatches(null, input, resource)).toBe(personalInvoke);
      expect(mcpInvokeTenantMatches(org, input, resource)).toBe(orgInvoke);
      expect(mcpInvokeRequiredOrganizationMatches(org, input)).toBe(pendingRead);
      expect(mcpInvokeRequiredOrganizationMatches(null, input)).toBe(false);
    }
  );

  it('counts only declared organization selectors toward the required match', () => {
    const schema = {
      allOf: [
        { properties: { name: {} } },
        { anyOf: [{ properties: { organizationId: {} } }, { type: 'null' }] },
      ],
    };
    const tenant = mcpInvokeTenantForTarget('agentProfiles.create', [schema]);
    expect(mcpInvokeTenantMatches(org, { organization_id: org }, tenant)).toBe(false);
    expect(mcpInvokeTenantMatches(org, { organizationId: org }, tenant)).toBe(true);
  });

  it('does not interpret a nested organization field as the tenant selector', () => {
    const schema = { properties: { filters: { properties: { organizationId: {} } } } };
    const tenant = mcpInvokeTenantForTarget('agentProfiles.list', [schema]);
    expect(mcpInvokeTenantMatches(org, { filters: { organizationId: org } }, tenant)).toBe(false);
  });

  it.each([{}, { $schema: 'https://json-schema.org/draft/2020-12/schema' }, { $ref: '#/$defs/x' }])(
    'refuses an organization grant when an allowlisted procedure has opaque input %j',
    schema => {
      const tenant = mcpInvokeTenantForTarget('codeReviews.retrigger', [schema]);
      expect(mcpInvokeTenantMatches(org, { reviewId: 'review-id' }, tenant)).toBe(false);
    }
  );
});
