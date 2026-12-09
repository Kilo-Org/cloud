import { describe, expect, it } from 'vitest';
import {
  mcpInvokeHasOrganizationInput,
  mcpInvokeRequiredOrganizationMatches,
  mcpInvokeTenantMatches,
} from './mcp-invoke';

const org = 'abcdefab-0000-4000-8000-000000000001';
const otherOrg = 'abcdefab-0000-4000-8000-000000000002';

describe('MCP invoke tenant binding', () => {
  it.each([
    [undefined, true, true, false],
    [{ reviewId: 'review-id' }, true, true, false],
    [{ organizationId: org.toUpperCase() }, false, true, true],
    [{ organizationId: otherOrg }, false, false, false],
    [{ organizationId: 'not-a-uuid' }, false, false, false],
    [{ organizationId: null }, false, false, false],
    [{ organizationId: undefined }, false, false, false],
  ] as const)(
    'checks the invoke and pending-interactions gates for input %j',
    (input, personalInvoke, orgInvoke, pendingRead) => {
      expect(mcpInvokeTenantMatches(null, input)).toBe(personalInvoke);
      expect(mcpInvokeTenantMatches(org, input)).toBe(orgInvoke);
      expect(mcpInvokeRequiredOrganizationMatches(org, input)).toBe(pendingRead);
      expect(mcpInvokeRequiredOrganizationMatches(null, input)).toBe(false);
    }
  );

  it('requires an org-bound call to supply the organization declared by a chained input', () => {
    const schema = {
      allOf: [
        { properties: { name: {} } },
        { anyOf: [{ properties: { organizationId: {} } }, { type: 'null' }] },
      ],
    };
    expect(mcpInvokeHasOrganizationInput(schema)).toBe(true);
    expect(mcpInvokeTenantMatches(org, { name: 'profile' }, 'organization-input')).toBe(false);
    expect(mcpInvokeTenantMatches(org, { organizationId: org }, 'organization-input')).toBe(true);
    expect(mcpInvokeTenantMatches(org, undefined, 'personal')).toBe(false);
  });

  it('does not interpret a nested organization field as the tenant selector', () => {
    const schema = { properties: { filters: { properties: { organizationId: {} } } } };
    expect(mcpInvokeHasOrganizationInput(schema)).toBe(false);
  });
});
