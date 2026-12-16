import {
  applyKiloPermissions,
  movePermissionPattern,
  parseAgentPermissions,
  parseAgentPermissionsV2,
  parseKiloPermissions,
  type AgentPermissionsDocument,
} from './permission-policy-json';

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
  ])('rejects v1-only or ambiguous input in %s', (text, error) => {
    expect(parseAgentPermissionsV2(text)).toEqual({
      ok: false,
      error: expect.stringContaining(error),
    });
  });
});

describe('moving a permission row between operating systems', () => {
  it('inserts the pattern at its displayed position without changing either scope’s default', () => {
    const moved = { pattern: 'src/*.ts', action: 'deny' } as const;
    const first = { pattern: 'src/*', action: 'allow' } as const;
    const retained = { pattern: 'docs/*', action: 'ask' } as const;
    const document: AgentPermissionsDocument = {
      tools: { edit: { fallback: 'ask', rules: [retained, moved] } },
      by_os: {
        windows: { tools: { edit: { fallback: 'deny', rules: [first] } } },
        macos: { tools: { glob: 'allow' } },
      },
    };
    expect(
      movePermissionPattern(document, 'all', 'windows', { kind: 'tool', key: 'edit' }, 1, 0)
    ).toEqual({
      ok: true,
      value: {
        tools: { edit: { fallback: 'ask', rules: [retained] } },
        by_os: {
          ...document.by_os,
          windows: { tools: { edit: { fallback: 'deny', rules: [moved, first] } } },
        },
      },
    });
  });

  it('moves a pattern off its source without clearing its default', () => {
    const pattern = { pattern: '*.md', action: 'deny' } as const;
    const document: AgentPermissionsDocument = {
      tools: { edit: { fallback: 'ask', rules: [pattern] } },
      by_os: { linux: { tools: { edit: 'deny' } } },
    };
    expect(
      movePermissionPattern(document, 'all', 'linux', { kind: 'tool', key: 'edit' }, 0, 0)
    ).toEqual({
      ok: true,
      value: {
        tools: { edit: 'ask' },
        by_os: { linux: { tools: { edit: { fallback: 'deny', rules: [pattern] } } } },
      },
    });
  });

  it('keeps both rules when a pattern already exists in the destination scope', () => {
    const pattern = { pattern: '*.md', action: 'deny' } as const;
    const existing = { ...pattern, action: 'allow' } as const;
    const document: AgentPermissionsDocument = {
      tools: { edit: { rules: [pattern] } },
      by_os: { linux: { tools: { edit: { rules: [existing] } } } },
    };
    expect(
      movePermissionPattern(document, 'all', 'linux', { kind: 'tool', key: 'edit' }, 0, 0)
    ).toEqual({
      ok: true,
      value: { tools: {}, by_os: { linux: { tools: { edit: { rules: [pattern, existing] } } } } },
    });
  });

  it('does not remove a source rule if a destination already has the maximum number of patterns', () => {
    const rule = { pattern: 'docs/*', action: 'ask' } as const;
    const full = Array.from({ length: 100 }, (_, index) => ({
      pattern: `src/${index}/*`,
      action: 'deny' as const,
    }));
    const document: AgentPermissionsDocument = {
      tools: { edit: { rules: [rule] } },
      by_os: { linux: { tools: { edit: { rules: full } } } },
    };
    const before = JSON.stringify(document);
    expect(
      movePermissionPattern(document, 'all', 'linux', { kind: 'tool', key: 'edit' }, 0, 0)
    ).toEqual({
      ok: false,
      error: expect.stringContaining('permissions limit for Linux'),
    });
    expect(JSON.stringify(document)).toBe(before);
  });

  it('retains the source shell fallback when moving a command rule', () => {
    const rule = { pattern: 'git status*', action: 'allow' } as const;
    const document: AgentPermissionsDocument = {
      shell: { bash: { fallback: 'deny', rules: [rule] } },
    };
    expect(
      movePermissionPattern(document, 'all', 'linux', { kind: 'shell', shell: 'bash' }, 0, 0)
    ).toEqual({
      ok: true,
      value: {
        shell: { bash: { fallback: 'deny', rules: [] } },
        by_os: { linux: { shell: { bash: { fallback: 'deny', rules: [rule] } } } },
      },
    });
  });
});

describe('Kilo permissions import', () => {
  it('retains existing pattern references so adding unrelated rules keeps the visual order', () => {
    const rule = { pattern: '*.md', action: 'deny' } as const;
    const edit = { rules: [rule] };
    const document: AgentPermissionsDocument = { by_os: { linux: { tools: { edit } } } };
    const result = applyKiloPermissions(document, 'linux', { tools: { glob: 'ask' } }, 'add');
    if (!result.ok) throw new Error(result.error);
    expect(result.value.by_os?.linux?.tools?.edit).toBe(edit);
  });

  it('reads only top-level permissions from JSONC and preserves pattern order', () => {
    expect(
      parseKiloPermissions(`
      // Other settings are not part of the import.
      {
        "model": "example/model",
        "permission": { "edit": { "2": "ask", "*": "deny", "1": "allow" }, "read": "ask", },
        "agent": { "plan": { "permission": { "edit": "deny" } } },
      }
    `)
    ).toEqual({
      ok: true,
      value: {
        tools: {
          edit: {
            rules: [
              { pattern: '2', action: 'ask' },
              { pattern: '*', action: 'deny' },
              { pattern: '1', action: 'allow' },
            ],
          },
          read: 'ask',
        },
      },
    });
  });

  it('converts Bash patterns into a Bash profile with a guarded fallback', () => {
    expect(
      parseKiloPermissions('{"permission":{"bash":{"*":"deny","git status*":"allow"}}}')
    ).toEqual({
      ok: true,
      value: {
        tools: {},
        shell: {
          bash: {
            fallback: 'ask',
            rules: [
              { pattern: '*', action: 'deny' },
              { pattern: 'git status*', action: 'allow' },
            ],
          },
        },
      },
    });
  });

  it.each([
    ['{"agent":{"plan":{"permission":{"edit":"deny"}}}}', 'top-level "permission"'],
    ['{"permissions":[]}', 'top-level "permission"'],
    ['{"permission":{}}', 'does not contain any rules'],
    ['{"permission":"deny"}', 'single action for every tool'],
    ['{"permission":{"*":"deny","edit":"ask"}}', 'Use exact tool names'],
    ['{"permission":{"edit":null}}', 'nonempty pattern map'],
    ['{"permission":{"edit":false}}', 'nonempty pattern map'],
    ['{"permission":{"edit":{"*":"deny","*":"allow"}}}', 'Duplicate key "*"'],
    ['{"permission":{"edit":{"":"deny","":"allow"}}}', 'Duplicate key ""'],
    ['{"permission":{"edit":{"*":null}}}', 'Invalid action'],
    ['{"permission":{"__proto__":"deny"}}', 'Invalid tool name'],
    ['{"permission":{"edit":{" ":"deny"}}}', 'document.tools.edit'],
  ])('rejects unsupported or ambiguous rules in %s', (text, error) => {
    expect(parseKiloPermissions(text)).toEqual({
      ok: false,
      error: expect.stringContaining(error),
    });
  });

  it('reports nested configurations that exceed the parser stack limit', () => {
    const depth = 20_000;
    const input = `{"extra":${'['.repeat(depth)}0${']'.repeat(depth)},"permission":{"glob":"deny"}}`;
    expect(parseKiloPermissions(input)).toEqual({
      ok: false,
      error: 'The JSON document is nested too deeply.',
    });
  });

  it('adds new tools without changing existing permissions or other OS scopes', () => {
    const document = {
      tools: { read: 'deny' },
      by_os: {
        linux: { tools: { read: 'allow' } },
        windows: { tools: { edit: 'deny' }, unrestricted_mode: 'deny' },
      },
    } as const;
    expect(
      applyKiloPermissions(document, 'windows', { tools: { webfetch: 'ask' } }, 'add')
    ).toEqual({
      ok: true,
      value: {
        ...document,
        by_os: {
          ...document.by_os,
          windows: { tools: { edit: 'deny', webfetch: 'ask' }, unrestricted_mode: 'deny' },
        },
      },
    });
  });

  it('rejects conflicting tool or Bash-profile imports atomically', () => {
    const document = { tools: { edit: 'deny', bash: 'deny' } } as const;
    expect(
      applyKiloPermissions(document, 'all', { tools: { edit: 'allow', webfetch: 'ask' } }, 'add')
    ).toEqual({
      ok: false,
      error: expect.stringContaining('Rules already exist for edit'),
    });
    expect(
      applyKiloPermissions(
        document,
        'all',
        { shell: { bash: { fallback: 'ask', rules: [] } } },
        'add'
      )
    ).toEqual({
      ok: false,
      error: expect.stringContaining('Rules already exist for bash'),
    });
    expect(document).toEqual({ tools: { edit: 'deny', bash: 'deny' } });
  });

  it('replaces exactly the chosen scope, including its old shell and unrestricted settings', () => {
    const document = {
      tools: { edit: 'deny' },
      unrestricted_mode: 'deny',
      shell: { powershell: { fallback: 'deny', rules: [] } },
      by_os: { windows: { tools: { edit: 'allow' } } },
    } satisfies Parameters<typeof applyKiloPermissions>[0];
    expect(applyKiloPermissions(document, 'all', { tools: { read: 'ask' } }, 'replace')).toEqual({
      ok: true,
      value: { tools: { read: 'ask' }, by_os: document.by_os },
    });
    expect(
      applyKiloPermissions(document, 'windows', { tools: { read: 'ask' } }, 'replace')
    ).toEqual({
      ok: true,
      value: { ...document, by_os: { windows: { tools: { read: 'ask' } } } },
    });
  });
});

describe('raw permissions JSON', () => {
  it('retains unchanged shell and path rules when editing an unrelated field', () => {
    const bash = { fallback: 'ask', rules: [{ pattern: 'git status', action: 'allow' }] } as const;
    const edit = { rules: [{ pattern: '*.ts', action: 'deny' as const }] };
    const original: AgentPermissionsDocument = {
      tools: { edit },
      by_os: { linux: { shell: { bash: { ...bash, rules: [...bash.rules] } } } },
    };
    const result = parseAgentPermissions(
      JSON.stringify({ ...original, unrestricted_mode: 'deny' }),
      original
    );
    if (!result.ok) throw new Error(result.error);
    expect(result.value.tools?.edit).toBe(edit);
    expect(result.value.by_os?.linux?.shell?.bash).toBe(original.by_os?.linux?.shell?.bash);
    expect(result.value.unrestricted_mode).toBe('deny');
  });

  it.each([
    '{"tools":{"read":"ask",}}',
    '{/* comment */"tools":{}}',
    '{"permission":{"read":"ask"}}',
  ])('rejects %s', text => {
    expect(parseAgentPermissions(text).ok).toBe(false);
  });

  it('retains Cloud pattern order and OS-specific rules', () => {
    const document = {
      tools: {
        edit: {
          fallback: 'deny',
          rules: [
            { pattern: '*', action: 'ask' },
            { pattern: 'src/*', action: 'allow' },
          ],
        },
      },
      by_os: { windows: { tools: { edit: 'deny' } } },
    };
    expect(parseAgentPermissions(JSON.stringify(document))).toEqual({ ok: true, value: document });
  });
});
