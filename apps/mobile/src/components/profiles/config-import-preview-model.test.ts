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
      changes: [{ field: 'template', before: 'old', after: 'new' }],
    });
    expect(views[1]?.items[0]?.changes).toHaveLength(1);
    expect(views[2]?.items[0]).toMatchObject({ reactivates: true, changes: [] });
    expect(views[3]?.items[0]).toMatchObject({ reactivates: true, changes: [] });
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
      { field: 'template', before: 'line1\\nline2', after: 'line1\\nline3' },
      { field: 'agent', before: expect.stringContaining('…'), after: expect.stringContaining('…') },
    ]);
    expect(changes?.[2]?.before).toContain('OLD-tail');
    expect(changes?.[2]?.after).toContain('NEW-tail');
    expect(changes?.[2]?.before.startsWith('…')).toBe(true);
    expect(changes?.[2]?.before).not.toContain('a'.repeat(100));
    expect((changes?.[2]?.before.length ?? 0) <= 82).toBe(true);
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
