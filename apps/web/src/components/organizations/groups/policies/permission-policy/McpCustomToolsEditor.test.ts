import { describe, expect, it } from '@jest/globals';
import {
  moveCategoryRule,
  permissionSetForScope,
  setCustomToolsPolicy,
  setMcpToolsPolicy,
} from './McpCustomToolsEditor';
import { parseAgentPermissionsV2, type AgentPermissionsV2Document } from './permission-policy-json';

const document = {
  tools: { edit: 'allow' },
  shell: { allowed_shells: ['bash'], fallback: 'ask', rules: [] },
  mcp_tools: {
    fallback: 'deny',
    rules: [{ pattern: 'catalog_*', action: 'ask', server: { url: 'https://mcp.test/*' } }],
  },
  custom_tools: {
    fallback: 'ask',
    rules: [{ pattern: 'lint_*', action: 'allow', source: 'plugin' }],
  },
  by_os: {
    windows: {
      tools: { websearch: 'deny' },
      mcp_tools: { fallback: 'ask', rules: [] },
    },
  },
} satisfies AgentPermissionsV2Document;

describe('MCP and custom tool policy editing', () => {
  it('keeps independent category fallbacks and unrelated fields', () => {
    const next = setMcpToolsPolicy(document, 'all', {
      fallback: 'allow',
      rules: [
        { pattern: 'remote_*', action: 'ask', server: { url: 'https://remote.test/*' } },
        { pattern: 'local_*', action: 'deny' },
      ],
    });

    expect(next).toEqual({
      ...document,
      mcp_tools: {
        fallback: 'allow',
        rules: [
          { pattern: 'remote_*', action: 'ask', server: { url: 'https://remote.test/*' } },
          { pattern: 'local_*', action: 'deny' },
        ],
      },
    });
    expect(next.custom_tools).toBe(document.custom_tools);
    expect(next.shell).toBe(document.shell);
    expect(next.by_os).toBe(document.by_os);
    expect(parseAgentPermissionsV2(JSON.stringify(next))).toEqual({ ok: true, value: next });
  });

  it('edits and removes one OS category without changing another', () => {
    const withCustomTools = setCustomToolsPolicy(document, 'windows', {
      fallback: 'deny',
      rules: [
        { pattern: 'project_*', action: 'ask', source: 'project' },
        { pattern: 'plugin_*', action: 'allow', source: 'plugin' },
      ],
    });
    const withoutMcpTools = setMcpToolsPolicy(withCustomTools, 'windows', undefined);

    expect(permissionSetForScope(withoutMcpTools, 'windows')).toEqual({
      tools: { websearch: 'deny' },
      custom_tools: {
        fallback: 'deny',
        rules: [
          { pattern: 'project_*', action: 'ask', source: 'project' },
          { pattern: 'plugin_*', action: 'allow', source: 'plugin' },
        ],
      },
    });
    expect(withoutMcpTools.mcp_tools).toBe(document.mcp_tools);
    expect(parseAgentPermissionsV2(JSON.stringify(withoutMcpTools))).toEqual({
      ok: true,
      value: withoutMcpTools,
    });
  });

  it('returns a fresh all-OS permission set without by_os', () => {
    const permissionSet = permissionSetForScope(document, 'all');
    expect(permissionSet).toEqual({
      tools: { edit: 'allow' },
      shell: { allowed_shells: ['bash'], fallback: 'ask', rules: [] },
      mcp_tools: document.mcp_tools,
      custom_tools: document.custom_tools,
    });
    expect('by_os' in permissionSet).toBe(false);
    expect(permissionSet).not.toBe(document);
  });

  it('reorders rules without changing their contents', () => {
    const rules = [
      { pattern: 'first', action: 'allow' as const },
      { pattern: 'second', action: 'ask' as const },
      { pattern: 'third', action: 'deny' as const },
    ];

    expect(moveCategoryRule(rules, 0, 2)).toEqual([rules[1], rules[2], rules[0]]);
    expect(moveCategoryRule(rules, 1, 1)).toEqual(rules);
    expect(moveCategoryRule(rules, 0, -1)).toEqual(rules);
    expect(rules.map(rule => rule.pattern)).toEqual(['first', 'second', 'third']);
  });
});
