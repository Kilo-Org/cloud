import { MAX_PERMISSION_POLICY_RULES } from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/permission-policy.schema';
import {
  applyKiloPermissionsV2,
  createV2ShellBlock,
  getDisplayedV2Shell,
  moveV2ShellRule,
  parseAgentPermissionsV2,
  parseKiloPermissions,
  setV2PermissionScope,
  setV2Shell,
  type AgentPermissionsV2Document,
  type V2ShellBlock,
} from './permission-policy-json';
import { newNamedPolicy } from './named-policy-ui';

describe('schema v2 authoring defaults', () => {
  it('creates an agent permissions draft with every supported shell enabled', () => {
    expect(newNamedPolicy('agent_permissions', [])).toEqual({
      kind: 'agent_permissions',
      name: 'Agent permissions',
      schema_version: 2,
      document: {
        shell: {
          allowed_shells: ['bash', 'powershell', 'zsh'],
          fallback: 'ask',
          rules: [],
        },
      },
    });
  });

  it('creates a minimal client configuration draft', () => {
    expect(newNamedPolicy('client_configuration', [])).toEqual({
      kind: 'client_configuration',
      name: 'Client configuration',
      schema_version: 2,
      document: {},
    });
  });

  it('projects omitted shell settings without materializing them', () => {
    const document: AgentPermissionsV2Document = {};

    expect(getDisplayedV2Shell(document, 'all')).toEqual({
      allowed_shells: ['bash', 'powershell', 'zsh'],
      fallback: 'ask',
      rules: [],
    });
    expect(document).toEqual({});
    expect(setV2Shell(document, 'linux', undefined)).toBe(document);
  });

  it('uses an explicit empty shell block instead of displayed defaults', () => {
    const shell = { allowed_shells: [], fallback: 'deny', rules: [] } satisfies V2ShellBlock;
    const document = { by_os: { linux: { shell } } } satisfies AgentPermissionsV2Document;

    expect(getDisplayedV2Shell(document, 'linux')).toBe(shell);
  });

  it('preserves unrelated permission sets while adding and removing an OS shell block', () => {
    const document: AgentPermissionsV2Document = {
      tools: { edit: 'deny' },
      mcp_tools: { fallback: 'ask', rules: [] },
      custom_tools: { fallback: 'deny', rules: [] },
      by_os: {
        macos: {},
        windows: { tools: { browser_open: 'deny' }, unrestricted_mode: 'deny' },
      },
    };
    const shell = {
      allowed_shells: ['zsh'],
      fallback: 'allow',
      rules: [{ pattern: 'git *', action: 'ask' }],
    } satisfies V2ShellBlock;

    const added = setV2Shell(document, 'windows', shell);
    expect(added).toEqual({
      ...document,
      by_os: { ...document.by_os, windows: { ...document.by_os?.windows, shell } },
    });
    expect(setV2Shell(added, 'windows', undefined)).toEqual(document);
  });

  it('prunes empty OS scopes and omits by_os when it becomes empty', () => {
    const document: AgentPermissionsV2Document = {
      tools: { edit: 'deny' },
      by_os: {
        linux: { mcp_tools: { fallback: 'deny', rules: [] } },
        windows: { tools: { browser_open: 'deny' } },
      },
    };

    const prunedLinux = setV2PermissionScope(document, 'linux', {});
    expect(prunedLinux).toEqual({
      tools: { edit: 'deny' },
      by_os: { windows: { tools: { browser_open: 'deny' } } },
    });
    expect(setV2PermissionScope(prunedLinux, 'windows', {})).toEqual({
      tools: { edit: 'deny' },
    });
  });
});

describe('raw schema v2 permissions JSON', () => {
  it('round-trips unified shell, MCP, custom tool, and OS-specific fields', () => {
    const document = {
      shell: {
        allowed_shells: ['bash', 'zsh'],
        fallback: 'deny',
        rules: [{ pattern: 'git status*', action: 'allow' }],
      },
      mcp_tools: {
        fallback: 'ask',
        rules: [{ pattern: 'search*', action: 'allow', server: { url: 'https://mcp.test/*' } }],
      },
      custom_tools: {
        fallback: 'deny',
        rules: [{ pattern: 'deploy*', action: 'ask', source: 'project' }],
      },
      by_os: { windows: { tools: { browser_open: 'deny' } } },
    };
    expect(parseAgentPermissionsV2(JSON.stringify(document))).toEqual({
      ok: true,
      value: document,
    });
  });

  it.each([
    ['{"shell":{"bash":{"fallback":"deny","rules":[]}}}', 'document.shell'],
    ['{"tools":{"edit":"ask","edit":"deny"}}', 'Duplicate JSON object key'],
  ])('rejects legacy or ambiguous input in %s', (text, error) => {
    expect(parseAgentPermissionsV2(text)).toEqual({
      ok: false,
      error: expect.stringContaining(error),
    });
  });
});

describe('moving a schema v2 shell rule between operating systems', () => {
  it('preserves source and destination settings, empty source lists, and unrelated fields', () => {
    const moved = { pattern: 'git status*', action: 'allow' } as const;
    const retained = { pattern: 'git *', action: 'ask' } as const;
    const destinationRule = { pattern: 'npm *', action: 'deny' } as const;
    const document: AgentPermissionsV2Document = {
      tools: { edit: 'deny' },
      mcp_tools: { fallback: 'ask', rules: [] },
      shell: { allowed_shells: ['bash'], fallback: 'deny', rules: [moved] },
      by_os: {
        macos: { custom_tools: { fallback: 'allow', rules: [] } },
        windows: {
          unrestricted_mode: 'deny',
          shell: {
            allowed_shells: ['powershell'],
            fallback: 'allow',
            rules: [retained, destinationRule],
          },
        },
      },
    };

    expect(moveV2ShellRule(document, 'all', 'windows', 0, 1)).toEqual({
      ok: true,
      value: {
        tools: document.tools,
        mcp_tools: document.mcp_tools,
        shell: { allowed_shells: ['bash'], fallback: 'deny', rules: [] },
        by_os: {
          macos: document.by_os?.macos,
          windows: {
            unrestricted_mode: 'deny',
            shell: {
              allowed_shells: ['powershell'],
              fallback: 'allow',
              rules: [retained, moved, destinationRule],
            },
          },
        },
      },
    });
  });

  it('materializes displayed defaults when moving into an omitted destination', () => {
    const rule = { pattern: 'pnpm test', action: 'ask' } as const;
    const document: AgentPermissionsV2Document = {
      by_os: {
        linux: {
          tools: { read: 'deny' },
          shell: { allowed_shells: ['bash'], fallback: 'deny', rules: [rule] },
        },
        windows: { tools: { edit: 'deny' } },
      },
    };

    expect(moveV2ShellRule(document, 'linux', 'windows', 0, 0)).toEqual({
      ok: true,
      value: {
        by_os: {
          linux: {
            tools: { read: 'deny' },
            shell: { allowed_shells: ['bash'], fallback: 'deny', rules: [] },
          },
          windows: {
            tools: { edit: 'deny' },
            shell: {
              allowed_shells: ['bash', 'powershell', 'zsh'],
              fallback: 'ask',
              rules: [rule],
            },
          },
        },
      },
    });
  });

  it.each([
    [{}, 0],
    [
      {
        shell: { allowed_shells: ['bash'], fallback: 'ask', rules: [] },
      } satisfies AgentPermissionsV2Document,
      0,
    ],
    [
      {
        shell: {
          allowed_shells: ['bash'],
          fallback: 'ask',
          rules: [{ pattern: 'git *', action: 'ask' }],
        },
      } satisfies AgentPermissionsV2Document,
      1,
    ],
  ])('rejects a stale source rule without changing the document', (document, index) => {
    const before = JSON.stringify(document);
    expect(moveV2ShellRule(document, 'all', 'linux', index, 0)).toEqual({
      ok: false,
      error: 'This rule is no longer in the selected OS scope.',
    });
    expect(JSON.stringify(document)).toBe(before);
  });

  it('allows a move into a destination with one open slot at the shared rule limit', () => {
    const rule = { pattern: 'source', action: 'ask' } as const;
    const nearFull = Array.from({ length: MAX_PERMISSION_POLICY_RULES - 1 }, (_, index) => ({
      pattern: `destination-${index}`,
      action: 'deny' as const,
    }));
    const document: AgentPermissionsV2Document = {
      shell: { ...createV2ShellBlock(), rules: [rule] },
      by_os: { linux: { shell: { ...createV2ShellBlock(), rules: nearFull } } },
    };

    const moved = moveV2ShellRule(document, 'all', 'linux', 0, 0);
    expect(moved.ok).toBe(true);
    if (!moved.ok) return;
    expect(getDisplayedV2Shell(moved.value, 'linux').rules).toHaveLength(
      MAX_PERMISSION_POLICY_RULES
    );
  });

  it('rejects a move into a full destination without removing the source rule', () => {
    const rule = { pattern: 'source', action: 'ask' } as const;
    const full = Array.from({ length: MAX_PERMISSION_POLICY_RULES }, (_, index) => ({
      pattern: `destination-${index}`,
      action: 'deny' as const,
    }));
    const document: AgentPermissionsV2Document = {
      shell: { ...createV2ShellBlock(), rules: [rule] },
      by_os: { linux: { shell: { ...createV2ShellBlock(), rules: full } } },
    };
    const before = JSON.stringify(document);

    expect(moveV2ShellRule(document, 'all', 'linux', 0, 0)).toEqual({
      ok: false,
      error: expect.stringContaining('permissions limit for Linux'),
    });
    expect(JSON.stringify(document)).toBe(before);
  });
});

describe('schema v2 Kilo permissions import', () => {
  it('parses JSONC directly into v2 tools and one unified shell block', () => {
    expect(
      parseKiloPermissions(`
        {
          "model": "example/model",
          "permission": {
            "bash": { "git *": "ask", "git status *": "allow", },
            "edit": "deny",
          },
        }
      `)
    ).toEqual({
      ok: true,
      value: {
        tools: { edit: 'deny' },
        shell: {
          allowed_shells: ['bash', 'powershell', 'zsh'],
          fallback: 'ask',
          rules: [
            { pattern: 'git *', action: 'ask' },
            { pattern: 'git status *', action: 'allow' },
          ],
        },
      },
    });
  });

  it('adds imported rules to one OS without changing unrelated v2 permission sets', () => {
    const document: AgentPermissionsV2Document = {
      tools: { read: 'deny' },
      mcp_tools: { fallback: 'deny', rules: [] },
      by_os: { windows: { custom_tools: { fallback: 'ask', rules: [] } } },
    };
    const imported = parseKiloPermissions('{"permission":{"webfetch":"ask"}}');
    if (!imported.ok) throw new Error(imported.error);

    expect(applyKiloPermissionsV2(document, 'windows', imported.value, 'add')).toEqual({
      ok: true,
      value: {
        ...document,
        by_os: {
          windows: {
            custom_tools: { fallback: 'ask', rules: [] },
            tools: { webfetch: 'ask' },
          },
        },
      },
    });
  });

  it('rejects shell and tool conflicts atomically', () => {
    const document: AgentPermissionsV2Document = {
      tools: { edit: 'deny' },
      shell: {
        ...createV2ShellBlock(),
        rules: [{ pattern: 'git *', action: 'deny' }],
      },
    };
    const imported = parseKiloPermissions(
      '{"permission":{"edit":"allow","bash":{"git status *":"allow"}}}'
    );
    if (!imported.ok) throw new Error(imported.error);
    const before = JSON.stringify(document);

    expect(applyKiloPermissionsV2(document, 'all', imported.value, 'add')).toEqual({
      ok: false,
      error: expect.stringContaining('edit, bash'),
    });
    expect(JSON.stringify(document)).toBe(before);
  });

  it('treats the seeded default shell block as non-conflicting when adding bash rules', () => {
    const policy = newNamedPolicy('agent_permissions', []);
    if (policy.kind !== 'agent_permissions') throw new Error('Expected agent permissions policy');
    const imported = parseKiloPermissions('{"permission":{"edit":"deny","bash":{"git *":"ask"}}}');
    if (!imported.ok) throw new Error(imported.error);

    expect(applyKiloPermissionsV2(policy.document, 'all', imported.value, 'add')).toEqual({
      ok: true,
      value: {
        tools: { edit: 'deny' },
        shell: {
          allowed_shells: ['bash', 'powershell', 'zsh'],
          fallback: 'ask',
          rules: [{ pattern: 'git *', action: 'ask' }],
        },
      },
    });
  });

  it.each([
    ['{"agent":{"plan":{"permission":{"edit":"deny"}}}}', 'top-level "permission"'],
    ['{"permission":{}}', 'does not contain any rules'],
    ['{"permission":"deny"}', 'single action for every tool'],
    ['{"permission":{"*":"deny","edit":"ask"}}', 'Use exact tool names'],
    ['{"permission":{"edit":{"*":"deny","*":"allow"}}}', 'Duplicate key "*"'],
    ['{"permission":{"__proto__":"deny"}}', 'Invalid tool name'],
    ['{"permission":{"edit":{" ":"deny"}}}', 'document.tools.edit'],
  ])('rejects unsupported or ambiguous Kilo rules in %s', (text, error) => {
    expect(parseKiloPermissions(text)).toEqual({
      ok: false,
      error: expect.stringContaining(error),
    });
  });
});
