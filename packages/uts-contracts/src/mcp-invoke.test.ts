import { describe, expect, it } from 'vitest';
import { mcpInvokeRequiredOrganizationMatches, mcpInvokeTenantMatches } from './mcp-invoke';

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
});
