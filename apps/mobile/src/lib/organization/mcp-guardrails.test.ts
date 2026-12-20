import { describe, expect, it } from 'vitest';

import {
  connectionNeedsApproval,
  guardrailMatchesSearch,
  mcpEnforcementRequiresBlockAllConfirmation,
  mcpGuardrailIdentity,
} from '@/lib/organization/mcp-guardrails';

const REMOTE = { kind: 'remote', url: 'https://mcp.example.com/sse' } as const;
const PACKAGE = {
  kind: 'package',
  ecosystem: 'npm',
  identifier: '@modelcontextprotocol/server-github',
} as const;

describe('mcpGuardrailIdentity', () => {
  it('reads the URL of a remote server and the identifier of a package', () => {
    expect(mcpGuardrailIdentity(REMOTE)).toBe('https://mcp.example.com/sse');
    expect(mcpGuardrailIdentity(PACKAGE)).toBe('@modelcontextprotocol/server-github');
  });
});

describe('connectionNeedsApproval', () => {
  it('offers approval for a denied server that is not on the allow list', () => {
    expect(connectionNeedsApproval({ isOnAllowedList: false, deniedUsers: 2 })).toBe(true);
  });

  it('keeps approval off once an entry already allows the server', () => {
    expect(connectionNeedsApproval({ isOnAllowedList: true, deniedUsers: 2 })).toBe(false);
  });

  it('keeps approval off when nobody was denied on an unlisted server', () => {
    expect(connectionNeedsApproval({ isOnAllowedList: false, deniedUsers: 0 })).toBe(false);
  });
});

describe('guardrailMatchesSearch', () => {
  const guardrail = {
    name: 'GitHub MCP',
    description: 'Repository and issue tools.',
    config: PACKAGE,
  };

  it('keeps every row for an empty or whitespace query', () => {
    expect(guardrailMatchesSearch(guardrail, '')).toBe(true);
    expect(guardrailMatchesSearch(guardrail, '   ')).toBe(true);
  });

  it('matches the name, description and identity case-insensitively', () => {
    expect(guardrailMatchesSearch(guardrail, 'github')).toBe(true);
    expect(guardrailMatchesSearch(guardrail, 'ISSUE')).toBe(true);
    expect(guardrailMatchesSearch(guardrail, 'server-github')).toBe(true);
  });

  it('rejects a query no field contains', () => {
    expect(guardrailMatchesSearch(guardrail, 'slack')).toBe(false);
  });
});

describe('mcpEnforcementRequiresBlockAllConfirmation', () => {
  it('asks before turning audit mode off with no allowed servers', () => {
    expect(
      mcpEnforcementRequiresBlockAllConfirmation({
        enforcement: 'shadow',
        nextAuditMode: false,
        allowedCount: 0,
      })
    ).toBe(true);
  });

  it('does not ask while turning audit mode on', () => {
    expect(
      mcpEnforcementRequiresBlockAllConfirmation({
        enforcement: 'shadow',
        nextAuditMode: true,
        allowedCount: 0,
      })
    ).toBe(false);
  });

  it('does not ask when at least one server is allowed', () => {
    expect(
      mcpEnforcementRequiresBlockAllConfirmation({
        enforcement: 'shadow',
        nextAuditMode: false,
        allowedCount: 1,
      })
    ).toBe(false);
  });

  it('does not ask while enforcement is off', () => {
    expect(
      mcpEnforcementRequiresBlockAllConfirmation({
        enforcement: 'off',
        nextAuditMode: false,
        allowedCount: 0,
      })
    ).toBe(false);
  });
});
