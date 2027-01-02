import { describe, expect, it } from 'vitest';

import {
  defaultImportSelection,
  hasImportableItems,
  importCategoryViews,
  importIssueViews,
  type ImportPreviewInput,
  importSelectionRequest,
  selectedImportCount,
  selectedOverwriteCount,
  selectedReactivatedLabels,
} from '@/components/profiles/config-import-preview-model';

function makePreview(overrides: {
  agents?: ImportPreviewInput['agents'];
  commands?: ImportPreviewInput['commands'];
  skills?: ImportPreviewInput['skills'];
  instructions?: ImportPreviewInput['instructions'];
  issues?: ImportPreviewInput['issues'];
}): ImportPreviewInput {
  const empty = { added: [], changed: [] };
  return {
    agents: overrides.agents ?? empty,
    commands: overrides.commands ?? empty,
    skills: overrides.skills ?? empty,
    instructions: overrides.instructions ?? empty,
    issues: overrides.issues ?? [],
  };
}

type AgentItem = ImportPreviewInput['agents']['added'][number]['item'];
type CommandItem = ImportPreviewInput['commands']['added'][number]['item'];
type SkillItem = ImportPreviewInput['skills']['added'][number]['item'];
type InstructionItem = ImportPreviewInput['instructions']['added'][number]['item'];

/** Fixtures hold the server's own item shapes, so a fixture cannot describe a definition it never sends. */
function added<T>(id: string, item: T) {
  return { id, item };
}

type FieldChange = ImportPreviewInput['commands']['changed'][number]['changes'][number];

function changed<T>(id: string, ...args: readonly [before: T, after: T, changes?: FieldChange[]]) {
  const [before, after, changes = []] = args;
  return { id, before, after, changes };
}

function agent(slug: string): AgentItem {
  return { slug, name: slug, config: {} };
}

function command(name: string): CommandItem {
  return {
    name,
    description: null,
    template: '',
    agent: null,
    model: null,
    subtask: false,
    enabled: true,
  };
}

function skill(name: string): SkillItem {
  return {
    name,
    description: null,
    rawMarkdown: '',
    files: {},
    enabled: true,
    sourceType: 'custom',
    sourceUrl: null,
  };
}

function instruction(name: string): InstructionItem {
  return { name, content: '', enabled: true };
}

function issue(
  severity: ImportPreviewInput['issues'][number]['severity'],
  message: string
): ImportPreviewInput['issues'][number] {
  return {
    severity,
    code: 'invalid-archive',
    category: 'archive',
    path: null,
    field: null,
    message,
  };
}

const populated = makePreview({
  agents: {
    added: [added('agent-new', agent('reviewer'))],
    changed: [changed('agent-existing', agent('planner'), agent('planner'))],
  },
  commands: { added: [added('command-1', command('explain'))], changed: [] },
  skills: {
    added: [],
    changed: [changed('skill-1', skill('pdf-tools'), skill('pdf-tools'))],
  },
  instructions: { added: [added('instruction-1', instruction('release-notes'))], changed: [] },
});

describe('importCategoryViews', () => {
  it('lists each category with its added and changed definitions', () => {
    const views = importCategoryViews(populated);
    expect(views.map(section => section.category)).toEqual([
      'agents',
      'commands',
      'skills',
      'instructions',
    ]);
    expect(views[0]?.items).toEqual([
      { id: 'agent-new', label: 'reviewer', status: 'added', reactivates: false, changes: [] },
      {
        id: 'agent-existing',
        label: 'planner',
        status: 'changed',
        reactivates: false,
        changes: [],
      },
    ]);
  });

  it('preserves reactivation and field changes across categories', () => {
    const disabledCommand = { ...command('explain'), enabled: false };
    const disabledSkill = { ...skill('pdf-tools'), enabled: false };
    const disabledInstruction = { ...instruction('release-notes'), enabled: false };
    const views = importCategoryViews(
      makePreview({
        agents: {
          added: [],
          changed: [
            changed(
              'agent-existing',
              { ...agent('planner'), config: { model: 'old' } },
              { ...agent('planner'), config: { model: 'new' } },
              [{ field: 'config.model', before: 'old', after: 'new' }]
            ),
          ],
        },
        commands: {
          added: [],
          changed: [
            changed('cmd-explain', disabledCommand, command('explain'), [
              { field: 'enabled', before: false, after: true },
              { field: 'template', before: 'old', after: 'new' },
              { field: 'config.enabled', before: false, after: true },
            ]),
          ],
        },
        skills: {
          added: [],
          changed: [
            changed('skill-pdf-tools', disabledSkill, skill('pdf-tools'), [
              { field: 'enabled', before: false, after: true },
            ]),
          ],
        },
        instructions: {
          added: [],
          changed: [
            changed(
              'instruction-release-notes',
              disabledInstruction,
              instruction('release-notes'),
              [{ field: 'enabled', before: false, after: true }]
            ),
          ],
        },
      })
    );

    expect(views[0]?.items[0]).toMatchObject({
      reactivates: false,
      changes: [{ field: 'config.model', before: 'old', after: 'new' }],
    });
    expect(views[1]?.items[0]).toMatchObject({
      reactivates: true,
      changes: [
        { field: 'template', before: 'old', after: 'new' },
        { field: 'config.enabled', before: 'false', after: 'true' },
      ],
    });
    expect(views[1]?.items[0]?.changes).toHaveLength(2);
    expect(views[2]?.items[0]).toMatchObject({ reactivates: true, changes: [] });
    expect(views[3]?.items[0]).toMatchObject({ reactivates: true, changes: [] });
  });

  it('keeps non-reactivation enabled changes and formats structured and scalar values', () => {
    const views = importCategoryViews(
      makePreview({
        commands: {
          added: [],
          changed: [
            changed(
              'cmd-explain',
              { ...command('old-explain'), enabled: true },
              { ...command('explain'), enabled: false },
              [
                { field: 'enabled', before: true, after: false },
                { field: 'config', before: { model: 'old' }, after: { model: 'new' } },
                { field: 'list', before: [1, 2], after: [1, 3] },
                { field: 'count', before: 1, after: 2 },
                { field: 'description', before: 'a\rb', after: 'a\nb' },
              ]
            ),
          ],
        },
      })
    );
    expect(views[0]?.items[0]).toMatchObject({
      label: 'explain',
      reactivates: false,
      changes: [
        { field: 'enabled', before: 'true', after: 'false' },
        { field: 'config', before: '{"model":"old"}', after: '{"model":"new"}' },
        { field: 'list', before: '[1,2]', after: '[1,3]' },
        { field: 'count', before: '1', after: '2' },
        { field: 'description', before: 'a\\rb', after: 'a\\nb' },
      ],
    });
  });

  it('treats non-record before snapshots as not reactivated', () => {
    const views = importCategoryViews(
      makePreview({
        commands: {
          added: [],
          changed: [
            changed('cmd-null', null as unknown as CommandItem, command('null'), []),
            changed('cmd-array', [] as unknown as CommandItem, command('array'), []),
            changed('cmd-scalar', 'before' as unknown as CommandItem, command('scalar'), []),
          ],
        },
      })
    );
    expect(views[0]?.items).toMatchObject([
      { label: 'null', reactivates: false, changes: [] },
      { label: 'array', reactivates: false, changes: [] },
      { label: 'scalar', reactivates: false, changes: [] },
    ]);
  });

  it('does not reactivate when the after snapshot is not a record or lacks enabled', () => {
    const disabledCommand = { ...command('before'), enabled: false };
    const withoutEnabled = {
      name: 'without-enabled',
      description: null,
      template: '',
      agent: null,
      model: null,
      subtask: false,
    } satisfies Omit<CommandItem, 'enabled'> as CommandItem;
    const views = importCategoryViews(
      makePreview({
        commands: {
          added: [],
          changed: [
            changed('cmd-after-scalar', disabledCommand, 'after' as unknown as CommandItem, []),
            changed('cmd-after-missing-enabled', disabledCommand, withoutEnabled, []),
          ],
        },
      })
    );
    expect(views[0]?.items).toMatchObject([
      { reactivates: false, changes: [] },
      { label: 'without-enabled', reactivates: false, changes: [] },
    ]);
  });

  it('only reactivates when both snapshots carry the enabled transition', () => {
    const disabledCommand = { ...command('disabled'), enabled: false };
    const enabledCommand = command('enabled');
    const views = importCategoryViews(
      makePreview({
        commands: {
          added: [],
          changed: [
            changed('cmd-still-disabled', disabledCommand, disabledCommand, []),
            changed('cmd-still-enabled', enabledCommand, enabledCommand, []),
            changed('cmd-disabled-to-enabled', disabledCommand, enabledCommand, []),
          ],
        },
      })
    );
    expect(views[0]?.items).toMatchObject([
      { label: 'disabled', reactivates: false, changes: [] },
      { label: 'enabled', reactivates: false, changes: [] },
      { label: 'enabled', reactivates: true, changes: [] },
    ]);
  });

  it('keeps an enabled field change when the item itself is not reactivated', () => {
    const views = importCategoryViews(
      makePreview({
        agents: {
          added: [],
          changed: [
            changed('agent-existing', agent('planner'), agent('planner'), [
              { field: 'enabled', before: false, after: true },
            ]),
          ],
        },
      })
    );
    expect(views[0]?.items[0]).toMatchObject({
      reactivates: false,
      changes: [{ field: 'enabled', before: 'false', after: 'true' }],
    });
  });

  it('windows long values around their divergence with edge context', () => {
    const prefix = 'p'.repeat(20);
    const shared = 'a'.repeat(79);
    const views = importCategoryViews(
      makePreview({
        commands: {
          added: [],
          changed: [
            changed('cmd-explain', command('explain'), command('explain'), [
              {
                field: 'head',
                before: `${prefix}OLD${'b'.repeat(100)}`,
                after: `${prefix}NEW${'c'.repeat(100)}`,
              },
              {
                field: 'tail',
                before: `${shared}X`,
                after: `${shared}Y${'z'.repeat(50)}`,
              },
              { field: 'exact', before: `${shared}X`, after: `${shared}Y` },
            ]),
          ],
        },
      })
    );
    expect(views[0]?.items[0]?.changes).toEqual([
      {
        field: 'head',
        before: `${prefix}OLD${'b'.repeat(57)}…`,
        after: `${prefix}NEW${'c'.repeat(57)}…`,
      },
      {
        field: 'tail',
        before: `${shared}X`,
        after: `…${'a'.repeat(20)}Y${'z'.repeat(50)}`,
      },
      { field: 'exact', before: `${shared}X`, after: `${shared}Y` },
    ]);
  });

  it('starts the window at the beginning when long values diverge early', () => {
    const prefix = 'abcde';
    const views = importCategoryViews(
      makePreview({
        commands: {
          added: [],
          changed: [
            changed('cmd-explain', command('explain'), command('explain'), [
              {
                field: 'head',
                before: `${prefix}${'x'.repeat(100)}`,
                after: `${prefix}${'y'.repeat(100)}`,
              },
              {
                field: 'start',
                before: `X${'p'.repeat(100)}`,
                after: `Y${'q'.repeat(100)}`,
              },
            ]),
          ],
        },
      })
    );
    expect(views[0]?.items[0]?.changes).toEqual([
      {
        field: 'head',
        before: `${prefix}${'x'.repeat(75)}…`,
        after: `${prefix}${'y'.repeat(75)}…`,
      },
      {
        field: 'start',
        before: `X${'p'.repeat(79)}…`,
        after: `Y${'q'.repeat(79)}…`,
      },
    ]);
  });

  it('windows identical long values to their leading context instead of stalling', () => {
    const value = 'a'.repeat(100);
    const views = importCategoryViews(
      makePreview({
        commands: {
          added: [],
          changed: [
            changed('cmd-explain', command('explain'), command('explain'), [
              { field: 'description', before: value, after: value },
            ]),
          ],
        },
      })
    );
    expect(views[0]?.items[0]?.changes).toEqual([
      { field: 'description', before: `…${'a'.repeat(20)}`, after: `…${'a'.repeat(20)}` },
    ]);
  });

  it('keeps a short value intact while windowing its long counterpart', () => {
    const prefix = 'a'.repeat(30);
    const views = importCategoryViews(
      makePreview({
        commands: {
          added: [],
          changed: [
            changed('cmd-explain', command('explain'), command('explain'), [
              {
                field: 'description',
                before: `${prefix}SHORT`,
                after: `${prefix}LONG${'b'.repeat(100)}`,
              },
            ]),
          ],
        },
      })
    );
    expect(views[0]?.items[0]?.changes).toEqual([
      {
        field: 'description',
        before: `${prefix}SHORT`,
        after: `…${'a'.repeat(20)}LONG${'b'.repeat(56)}…`,
      },
    ]);
  });

  it('windows a long value when the other side is its shorter prefix', () => {
    const prefix = 'a'.repeat(30);
    const views = importCategoryViews(
      makePreview({
        commands: {
          added: [],
          changed: [
            changed('cmd-explain', command('explain'), command('explain'), [
              {
                field: 'description',
                before: `${prefix}LONG${'b'.repeat(100)}`,
                after: `${prefix}SHORT`,
              },
            ]),
          ],
        },
      })
    );
    expect(views[0]?.items[0]?.changes).toEqual([
      {
        field: 'description',
        before: `…${'a'.repeat(20)}LONG${'b'.repeat(56)}…`,
        after: `${prefix}SHORT`,
      },
    ]);
  });

  it('omits the trailing window marker when the slice ends exactly at the value end', () => {
    const prefix = 'a'.repeat(60);
    const views = importCategoryViews(
      makePreview({
        commands: {
          added: [],
          changed: [
            changed('cmd-explain', command('explain'), command('explain'), [
              {
                field: 'description',
                before: `${prefix}${'b'.repeat(60)}`,
                after: `${prefix}${'c'.repeat(60)}`,
              },
            ]),
          ],
        },
      })
    );
    expect(views[0]?.items[0]?.changes).toEqual([
      {
        field: 'description',
        before: `…${'a'.repeat(20)}${'b'.repeat(60)}`,
        after: `…${'a'.repeat(20)}${'c'.repeat(60)}`,
      },
    ]);
  });

  it('formats null, empty, multiline, and long-prefix field values for display', () => {
    const longPrefix = 'a'.repeat(120);
    const views = importCategoryViews(
      makePreview({
        commands: {
          added: [],
          changed: [
            changed('cmd-explain', command('explain'), command('explain'), [
              { field: 'description', before: null, after: '' },
              { field: 'missing', before: undefined, after: null },
              { field: 'template', before: 'line1\nline2', after: 'line1\nline3' },
              {
                field: 'agent',
                before: `${longPrefix}OLD-tail`,
                after: `${longPrefix}NEW-tail`,
              },
            ]),
          ],
        },
      })
    );
    const changes = views[0]?.items[0]?.changes;
    expect(changes).toEqual([
      { field: 'description', before: 'null', after: '""' },
      { field: 'missing', before: 'null', after: 'null' },
      { field: 'template', before: 'line1\\nline2', after: 'line1\\nline3' },
      { field: 'agent', before: expect.stringContaining('…'), after: expect.stringContaining('…') },
    ]);
    expect(changes?.[3]?.before).toContain('OLD-tail');
    expect(changes?.[3]?.after).toContain('NEW-tail');
    expect(changes?.[3]?.before.startsWith('…')).toBe(true);
    expect(changes?.[3]?.before).not.toContain('a'.repeat(100));
    expect((changes?.[3]?.before.length ?? 0) <= 82).toBe(true);
  });

  it('formats non-finite numbers with their scalar string value', () => {
    const views = importCategoryViews(
      makePreview({
        commands: {
          added: [],
          changed: [
            changed('cmd-explain', command('explain'), command('explain'), [
              { field: 'nan', before: Number.NaN, after: Number.POSITIVE_INFINITY },
              { field: 'neg', before: Number.NEGATIVE_INFINITY, after: 0 },
            ]),
          ],
        },
      })
    );
    expect(views[0]?.items[0]?.changes).toEqual([
      { field: 'nan', before: 'NaN', after: 'Infinity' },
      { field: 'neg', before: '-Infinity', after: '0' },
    ]);
  });

  it('formats fallback field values that are neither scalars nor records', () => {
    const views = importCategoryViews(
      makePreview({
        commands: {
          added: [],
          changed: [
            changed('cmd-explain', command('explain'), command('explain'), [
              { field: 'symbol', before: Symbol('old'), after: Symbol('new') },
              { field: 'bigint', before: 12n, after: 34n },
              { field: 'nested', before: { count: 1n }, after: { count: 2n } },
              { field: 'callable', before: () => 'old', after: () => 'new' },
            ]),
          ],
        },
      })
    );
    expect(views[0]?.items[0]?.changes).toEqual([
      { field: 'symbol', before: 'Symbol(old)', after: 'Symbol(new)' },
      { field: 'bigint', before: '12', after: '34' },
      { field: 'nested', before: 'null', after: 'null' },
      { field: 'callable', before: 'null', after: 'null' },
    ]);
  });

  it('keeps enabled field changes that are not the normalized reactivation transition', () => {
    const disabledCommand = { ...command('explain'), enabled: false };
    const views = importCategoryViews(
      makePreview({
        commands: {
          added: [],
          changed: [
            changed('cmd-explain', disabledCommand, command('explain'), [
              { field: 'enabled', before: false, after: true },
              { field: 'enabled', before: false, after: false },
              { field: 'enabled', before: true, after: true },
            ]),
          ],
        },
      })
    );
    expect(views[0]?.items[0]).toMatchObject({
      reactivates: true,
      changes: [
        { field: 'enabled', before: 'false', after: 'false' },
        { field: 'enabled', before: 'true', after: 'true' },
      ],
    });
  });

  it('drops a category with nothing to import', () => {
    const views = importCategoryViews(
      makePreview({ instructions: populated.instructions, issues: [] })
    );
    expect(views.map(section => section.category)).toEqual(['instructions']);
  });

  it('reports nothing to import for an archive that matches the profile', () => {
    expect(hasImportableItems(importCategoryViews(makePreview({})))).toBe(false);
  });
});

describe('selection', () => {
  const views = importCategoryViews(populated);

  it('selects every section with something to import', () => {
    expect(defaultImportSelection(views)).toEqual({
      agents: true,
      commands: true,
      skills: true,
      instructions: true,
    });
  });

  it('counts the definitions the selection imports', () => {
    expect(selectedImportCount(views, defaultImportSelection(views))).toBe(5);
    expect(
      selectedImportCount(views, {
        agents: true,
        commands: false,
        skills: false,
        instructions: false,
      })
    ).toBe(2);
  });

  it('counts the definitions that overwrite a cloud definition', () => {
    expect(selectedOverwriteCount(views, defaultImportSelection(views))).toBe(2);
    expect(
      selectedOverwriteCount(views, {
        agents: false,
        commands: false,
        skills: false,
        instructions: true,
      })
    ).toBe(0);
  });

  it('lists selected reactivated labels and drops unselected sections', () => {
    const disabledCommand = { ...command('explain'), enabled: false };
    const reactivationViews = importCategoryViews(
      makePreview({
        commands: {
          added: [],
          changed: [
            changed('cmd-explain', disabledCommand, command('explain'), [
              { field: 'enabled', before: false, after: true },
            ]),
            changed('cmd-plain', command('plain'), command('plain'), []),
          ],
        },
        skills: {
          added: [],
          changed: [
            changed(
              'skill-pdf-tools',
              { ...skill('pdf-tools'), enabled: false },
              skill('pdf-tools'),
              [{ field: 'enabled', before: false, after: true }]
            ),
          ],
        },
      })
    );
    expect(
      selectedReactivatedLabels(reactivationViews, {
        agents: true,
        commands: true,
        skills: false,
        instructions: true,
      })
    ).toEqual(['explain']);
    expect(
      selectedReactivatedLabels(reactivationViews, {
        agents: false,
        commands: false,
        skills: true,
        instructions: false,
      })
    ).toEqual(['pdf-tools']);
  });

  it('starts categories with nothing to import unselected', () => {
    const partialViews = importCategoryViews(
      makePreview({ instructions: populated.instructions, issues: [] })
    );
    expect(defaultImportSelection(partialViews)).toEqual({
      agents: false,
      commands: false,
      skills: false,
      instructions: true,
    });
  });

  it('builds the id lists the server takes, dropping unselected sections', () => {
    expect(
      importSelectionRequest(views, {
        agents: true,
        commands: false,
        skills: true,
        instructions: false,
      })
    ).toEqual({
      agents: ['agent-new', 'agent-existing'],
      commands: [],
      skills: ['skill-1'],
      instructions: [],
    });
  });
});

describe('importIssueViews', () => {
  it('keeps the server severity and message', () => {
    expect(
      importIssueViews(
        makePreview({
          issues: [
            issue('error', 'line 2, column 4: Unexpected token'),
            issue('warning', 'Ignored an unmapped file'),
          ],
        })
      )
    ).toEqual([
      { severity: 'error', message: 'line 2, column 4: Unexpected token' },
      { severity: 'warning', message: 'Ignored an unmapped file' },
    ]);
  });
});
