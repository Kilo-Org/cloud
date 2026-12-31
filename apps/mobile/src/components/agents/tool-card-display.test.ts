/* eslint-disable max-lines -- one cohesive pure-projection suite for getToolDisplay and toolPartHasDetails */
import { type FilePart, type ToolPart } from '@kilocode/cloud-agent-sdk';
import { describe, expect, it, vi } from 'vitest';

import {
  Cpu,
  Eye,
  FileDiff,
  FilePlus,
  FileSearch,
  FolderOpen,
  Globe,
  ListTodo,
  Pencil,
  Plug,
  Search,
  Sparkles,
  Terminal,
} from '@/components/ui/icons';

import { i18n } from '@/i18n';

import { getToolDisplay, type ToolDisplay, toolPartHasDetails } from './tool-card-display';
import { TOOL_LABEL_KEYS } from './tool-label-keys';
import { getToolRowIcon } from './tool-row-icon';
import { buildResultRowsModel, countResultRows } from './tool-list-model';
import type * as ToolListModel from './tool-list-model';
import { CANONICAL_TOOL_NAMES, type CanonicalToolName } from './tool-presentation';

// tool-card-display imports the Lucide icon components; the pure project cannot
// parse the Flow-sourced react-native runtime, so stub the module with distinct
// sentinels and assert the exact icon each tool maps to.
vi.mock('./tool-list-model', async importOriginal => {
  const actual = await importOriginal<typeof ToolListModel>();
  return {
    ...actual,
    buildResultRowsModel: vi.fn(actual.buildResultRowsModel),
    countResultRows: vi.fn(actual.countResultRows),
  };
});

vi.mock('@/components/ui/icons', () => ({
  Cpu: 'Cpu',
  Eye: 'Eye',
  FileDiff: 'FileDiff',
  FilePlus: 'FilePlus',
  FileSearch: 'FileSearch',
  FolderOpen: 'FolderOpen',
  Globe: 'Globe',
  ListTodo: 'ListTodo',
  Pencil: 'Pencil',
  Plug: 'Plug',
  Search: 'Search',
  Sparkles: 'Sparkles',
  Terminal: 'Terminal',
}));

function makeToolPart(tool: string, state: ToolPart['state'], cloudDetail?: unknown): ToolPart {
  return {
    id: 'part-1',
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'tool',
    callID: 'call-1',
    tool,
    state,
    ...(cloudDetail === undefined ? {} : { cloudDetail }),
  } as unknown as ToolPart;
}

function previewMarker(omitted: string[]) {
  return {
    version: 1,
    revision: 3,
    omitted,
    omittedCount: omitted.length,
    omittedBytes: 2048,
  };
}

function completed(
  input: Record<string, unknown> = {},
  output = ''
): Extract<ToolPart['state'], { status: 'completed' }> {
  return {
    status: 'completed',
    input,
    output,
    title: '',
    metadata: {},
    time: { start: 0, end: 1 },
  };
}

function running(input: Record<string, unknown> = {}): ToolPart['state'] {
  return { status: 'running', input, time: { start: 0 } };
}

function errorState(input: Record<string, unknown> = {}, error = 'failed'): ToolPart['state'] {
  return { status: 'error', input, error, time: { start: 0, end: 1 } };
}

function makeAttachment(mime: string): FilePart {
  return {
    id: 'att-1',
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'file',
    mime,
    url: '',
  };
}

/**
 * Typed read of the visible projection. The `translatable` provenance flag has
 * its own suite below, so it is dropped here to keep the title/subtitle/badge
 * assertions exact.
 */
function getDisplay(part: ToolPart): Omit<ToolDisplay, 'translatable'> {
  const display = getToolDisplay(part);
  return { title: display.title, subtitle: display.subtitle, badge: display.badge };
}

describe('getToolDisplay mapping', () => {
  it('labels a projected agent notice with its description instead of its tool id', () => {
    const description = 'The active agent has changed from dev to Code.';
    const output = `${description}\nThe new agent can edit files.`;
    const part = makeToolPart('agent_notice', {
      ...completed({}, output),
      title: 'agent_notice',
      metadata: {
        backgroundResult: {
          kind: 'notice',
          state: 'unknown',
          outcome: 'unknown',
          description,
          output,
        },
      },
    });

    expect(getToolDisplay(part)).toEqual({ title: description, translatable: true });
    expect(toolPartHasDetails(part)).toBe(true);
  });

  it('maps read with and without a file path', () => {
    expect(getDisplay(makeToolPart('read', completed({ filePath: '/repo/src/app.ts' })))).toEqual({
      title: 'read',
      subtitle: 'app.ts',
    });
    expect(getDisplay(makeToolPart('read', completed()))).toEqual({
      title: 'read',
      subtitle: 'read',
    });
  });

  it('maps edit with and without a file path', () => {
    expect(getDisplay(makeToolPart('edit', completed({ filePath: 'src/app.tsx' })))).toEqual({
      title: 'edit',
      subtitle: 'app.tsx',
    });
    expect(getDisplay(makeToolPart('edit', completed()))).toEqual({
      title: 'edit',
      subtitle: 'edit',
    });
  });

  it('maps write with and without a file path', () => {
    expect(getDisplay(makeToolPart('write', completed({ filePath: 'new-file.ts' })))).toEqual({
      title: 'write',
      subtitle: 'new-file.ts',
    });
    expect(getDisplay(makeToolPart('write', completed()))).toEqual({
      title: 'write',
      subtitle: 'write',
    });
  });

  it('maps bash description, command, and empty input', () => {
    expect(getDisplay(makeToolPart('bash', completed({ description: 'List files' })))).toEqual({
      title: 'bash',
      subtitle: 'List files',
    });
    expect(getDisplay(makeToolPart('bash', completed({ command: 'ls -la' })))).toEqual({
      title: 'bash',
      subtitle: 'ls -la',
    });
    expect(getDisplay(makeToolPart('bash', completed()))).toEqual({
      title: 'bash',
      subtitle: 'bash',
    });
  });

  it('truncates a long bash command to 60 characters', () => {
    const command = 'x'.repeat(70);
    expect(getDisplay(makeToolPart('bash', completed({ command }))).subtitle).toBe(
      `${'x'.repeat(60)}\u2026`
    );
  });

  it('maps glob with a pattern', () => {
    expect(getDisplay(makeToolPart('glob', completed({ pattern: '**/*.ts' })))).toEqual({
      title: 'glob',
      subtitle: '**/*.ts',
    });
  });

  it('maps grep with pattern and include', () => {
    expect(
      getDisplay(makeToolPart('grep', completed({ pattern: 'foo', include: '*.ts' })))
    ).toEqual({ title: 'grep', subtitle: 'foo (*.ts)' });
    expect(getDisplay(makeToolPart('grep', completed({ pattern: 'foo' })))).toEqual({
      title: 'grep',
      subtitle: 'foo',
    });
    expect(getDisplay(makeToolPart('grep', completed()))).toEqual({
      title: 'grep',
      subtitle: 'grep',
    });
  });

  it('maps list from path or filePath', () => {
    expect(getDisplay(makeToolPart('list', completed({ path: '/repo/src' })))).toEqual({
      title: 'list',
      subtitle: 'src',
    });
    expect(getDisplay(makeToolPart('list', completed({ filePath: '/repo/src' })))).toEqual({
      title: 'list',
      subtitle: 'src',
    });
    expect(getDisplay(makeToolPart('list', completed()))).toEqual({
      title: 'list',
      subtitle: 'list',
    });
  });

  it('maps a single-file patch to its filename for both patch tool names', () => {
    const patchText = '*** Begin Patch\n*** Update File: src/app.ts\n@@\n-old\n+new\n*** End Patch';
    expect(getDisplay(makeToolPart('patch', completed({ patchText })))).toEqual({
      title: 'patch',
      subtitle: 'app.ts',
    });
    expect(getDisplay(makeToolPart('apply_patch', completed({ patchText })))).toEqual({
      title: 'patch',
      subtitle: 'app.ts',
    });
  });

  it('names a patch file from an absolute cloud workspace path', () => {
    const patchText =
      '*** Begin Patch\n*** Update File: /workspace/user-1/sessions/ses_abc123/src/app.ts\n@@\n-old\n+new\n*** End Patch';
    expect(getDisplay(makeToolPart('patch', completed({ patchText }))).subtitle).toBe('app.ts');
  });

  it('maps a multi-file patch to the file count', () => {
    const patchText =
      '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old\n+new\n' +
      '*** Add File: src/b.ts\n+x\n*** Delete File: src/c.ts\n*** End Patch';
    expect(getDisplay(makeToolPart('apply_patch', completed({ patchText })))).toEqual({
      title: 'patch',
      subtitle: '3 files',
    });
  });

  it('falls back to the patch label for headerless garbage patchText', () => {
    expect(
      getDisplay(makeToolPart('apply_patch', completed({ patchText: 'not a patch' })))
    ).toEqual({ title: 'patch', subtitle: 'patch' });
    expect(getDisplay(makeToolPart('apply_patch', completed()))).toEqual({
      title: 'patch',
      subtitle: 'patch',
    });
  });

  it('labels files from a header scan even when the chunk grammar is corrupt', () => {
    const patchText =
      '*** Begin Patch\n*** Update File: src/a.ts\n@@\ngarbage\n*** Update File: src/b.ts\n@@\n-bad\n*** End Patch';
    expect(getDisplay(makeToolPart('apply_patch', completed({ patchText })))).toEqual({
      title: 'patch',
      subtitle: '2 files',
    });
  });

  it('labels a previewed patch from the marker summary paths when patchText is shortened', () => {
    const patchText = '*** Begin Patch\n*** Update File: src/a.ts\n@@\n+partial';
    const part = makeToolPart('apply_patch', completed({ patchText }), {
      ...previewMarker(['input.patchText']),
      summary: { paths: ['src/a.ts', 'src/b.ts'] },
    });
    expect(getDisplay(part)).toEqual({ title: 'patch', subtitle: '2 files' });
  });

  it('keeps a moved file destination that is also an explicit file header', () => {
    const patchText =
      '*** Begin Patch\n*** Update File: src/a.ts\n*** Move to: src/b.ts\n@@\n+partial\n' +
      '*** Add File: src/b.ts\n+x';
    const part = makeToolPart('apply_patch', completed({ patchText }), {
      ...previewMarker(['input.patchText']),
      summary: { paths: ['src/a.ts', 'src/b.ts'] },
    });
    expect(getDisplay(part)).toEqual({ title: 'patch', subtitle: '2 files' });
  });

  it('keeps canonical summary paths when the explicit header is past the preview cutoff', () => {
    const patchText =
      '*** Begin Patch\n*** Update File: src/a.ts\n*** Move to: src/b.ts\n@@\n+partial';
    const part = makeToolPart('apply_patch', completed({ patchText }), {
      ...previewMarker(['input.patchText']),
      summary: { paths: ['src/a.ts', 'src/b.ts'], pathsExcludeMoveTo: true },
    });
    expect(getDisplay(part)).toEqual({ title: 'patch', subtitle: '2 files' });
  });

  it('does not count a moved file destination from the marker summary as a second file', () => {
    const patchText =
      '*** Begin Patch\n*** Update File: src/a.ts\n*** Move to: src/b.ts\n@@\n+partial';
    const part = makeToolPart('apply_patch', completed({ patchText }), {
      ...previewMarker(['input.patchText']),
      summary: { paths: ['src/a.ts', 'src/b.ts'] },
    });
    expect(getDisplay(part)).toEqual({ title: 'patch', subtitle: 'a.ts' });
  });

  it('ignores a partial trailing file header when filtering legacy move destinations', () => {
    const patchText =
      '*** Begin Patch\n*** Update File: src/a.ts\n*** Move to: src/b\n@@\n+partial\n' +
      '*** Add File: src/b';
    const part = makeToolPart('apply_patch', completed({ patchText }), {
      ...previewMarker(['input.patchText']),
      summary: { paths: ['src/a.ts', 'src/b'] },
    });
    expect(getDisplay(part)).toEqual({ title: 'patch', subtitle: 'a.ts' });
  });

  it('maps websearch, codesearch, and webfetch from query or url', () => {
    expect(getDisplay(makeToolPart('websearch', completed({ query: 'search terms' })))).toEqual({
      title: 'searching online',
      subtitle: 'search terms',
    });
    expect(
      getDisplay(makeToolPart('websearch', completed({ url: 'https://example.com' })))
    ).toEqual({ title: 'searching online', subtitle: 'https://example.com' });
    expect(
      getDisplay(makeToolPart('websearch', completed({ query: '', url: 'https://example.com' })))
    ).toEqual({ title: 'searching online', subtitle: 'https://example.com' });
    expect(getDisplay(makeToolPart('websearch', completed()))).toEqual({
      title: 'searching online',
      subtitle: 'searching online',
    });
    expect(getDisplay(makeToolPart('codesearch', completed({ query: 'foo' })))).toEqual({
      title: 'searching code',
      subtitle: 'foo',
    });
    expect(getDisplay(makeToolPart('webfetch', completed({ url: 'https://example.com' })))).toEqual(
      { title: 'fetching a web page', subtitle: 'https://example.com' }
    );
  });

  it('maps todo read and todo write to the one todo list label', () => {
    expect(getDisplay(makeToolPart('todoread', completed()))).toEqual({
      title: 'todo list',
      subtitle: 'Read plan',
    });
    expect(getDisplay(makeToolPart('todowrite', completed()))).toEqual({
      title: 'todo list',
      subtitle: 'Update plan',
    });
  });

  it('maps task from description or prompt', () => {
    expect(getDisplay(makeToolPart('task', completed({ description: 'Do the thing' })))).toEqual({
      title: 'task',
      subtitle: 'Do the thing',
    });
    expect(getDisplay(makeToolPart('task', completed({ prompt: 'short' })))).toEqual({
      title: 'task',
      subtitle: 'short',
    });
    expect(getDisplay(makeToolPart('task', completed()))).toEqual({
      title: 'task',
      subtitle: 'task',
    });
  });

  it('maps suggest completed and error labels', () => {
    expect(getDisplay(makeToolPart('suggest', completed()))).toEqual({
      title: 'Suggestion',
      subtitle: 'Suggestion',
    });
    expect(getDisplay(makeToolPart('suggest', errorState()))).toEqual({
      title: 'Suggestion',
      subtitle: 'Suggestion dismissed',
    });
  });

  it('uses the suggest input text and recognizes completed dismissal metadata', () => {
    expect(
      getDisplay(makeToolPart('suggest', completed({ suggest: 'Review the changes?' })))
    ).toEqual({
      title: 'Suggestion',
      subtitle: 'Review the changes?',
    });
    expect(
      getDisplay(
        makeToolPart('suggest', {
          ...completed({ suggest: 'Review the changes?' }),
          metadata: { dismissed: true, truncated: false },
        })
      )
    ).toEqual({ title: 'Suggestion', subtitle: 'Suggestion dismissed' });
  });

  it('maps an MCP tool to server/tool title', () => {
    expect(
      getDisplay(
        makeToolPart('mcp', completed({ server_name: 'filesystem', tool_name: 'read_file' }))
      )
    ).toEqual({ title: 'mcp', subtitle: 'filesystem/read_file' });
  });

  it('falls back to the tool name for an incomplete MCP envelope', () => {
    expect(getDisplay(makeToolPart('mcp', completed({ server_name: 'github' })))).toEqual({
      title: 'mcp',
      subtitle: 'mcp',
    });
  });

  it('falls back to the tool name for unknown tools', () => {
    expect(getDisplay(makeToolPart('unknown-tool', completed()))).toEqual({
      title: 'unknown-tool',
      subtitle: 'unknown-tool',
    });
  });

  it('maps a sent file to its label and the file name', () => {
    const attachment: FilePart = { ...makeAttachment('text/plain'), filename: 'random.txt' };
    expect(
      getDisplay(
        makeToolPart('send_file', {
          ...completed({ path: '/tmp/random.txt' }),
          attachments: [attachment],
        })
      )
    ).toEqual({ title: 'Sent file', subtitle: 'random.txt' });
  });

  it('names the sent file from the input path until the attachment arrives', () => {
    expect(getDisplay(makeToolPart('send_file', completed({ filePath: '/w/report.pdf' })))).toEqual(
      {
        title: 'Sent file',
        subtitle: 'report.pdf',
      }
    );
  });

  it('reports the action, not the outcome, while a send is unfinished', () => {
    // A running call must not claim a delivery, and a failed one must not read
    // as a successful send.
    expect(getDisplay(makeToolPart('send_file', running({ path: '/tmp/random.txt' })))).toEqual({
      title: 'Send file',
      subtitle: 'random.txt',
    });
    expect(getDisplay(makeToolPart('send_file', errorState({ path: '/tmp/random.txt' })))).toEqual({
      title: 'Send file',
      subtitle: 'random.txt',
    });
  });

  it('marks only the completed send for a header without the repeated name', () => {
    // The completed part renders a file chip that names the file, so its header
    // shows the label alone. An unfinished part has no chip yet, so its header
    // keeps the name in the prefix.
    expect(
      getToolDisplay(makeToolPart('send_file', completed({ path: '/a.txt' }))).headerTitleOnly
    ).toBe(true);
    expect(
      getToolDisplay(makeToolPart('send_file', running({ path: '/a.txt' }))).headerTitleOnly
    ).toBe(undefined);
  });

  it('keeps the sent-file label alone when the part carries no file name', () => {
    expect(getDisplay(makeToolPart('send_file', completed()))).toEqual({
      title: 'Sent file',
      subtitle: undefined,
    });
  });

  it('summarizes a generic tool from its arguments', () => {
    expect(
      getDisplay(makeToolPart('lookup', completed({ description: 'Find matching records' })))
    ).toEqual({ title: 'lookup', subtitle: 'Find matching records' });
  });

  it('summarizes a question row from its first question text', () => {
    expect(
      getDisplay(
        makeToolPart(
          'question',
          completed({
            questions: [{ header: 'E2E', question: 'Which fields should the sheet show?' }],
          })
        )
      )
    ).toEqual({ title: 'asking you questions', subtitle: 'Which fields should the sheet show?' });
  });

  it('uses the running/completed state title for the generic subtitle', () => {
    expect(
      getDisplay(
        makeToolPart('mcp', {
          status: 'running',
          input: {},
          title: 'Custom title',
          time: { start: 0 },
        })
      )
    ).toEqual({ title: 'mcp', subtitle: 'Custom title' });
  });
});

describe('getToolDisplay badge rules', () => {
  it('builds the read badge from offset and limit', () => {
    expect(
      getDisplay(makeToolPart('read', completed({ filePath: '/a/b.ts', offset: 10, limit: 25 })))
        .badge
    ).toBe('L10 and 25 lines');
    expect(
      getDisplay(makeToolPart('read', completed({ filePath: '/a/b.ts', offset: 10 }))).badge
    ).toBe('L10');
    expect(
      getDisplay(makeToolPart('read', completed({ filePath: '/a/b.ts', limit: 25 }))).badge
    ).toBe('25 lines');
  });

  it('omits the read badge when neither offset nor limit is set', () => {
    expect(
      getDisplay(makeToolPart('read', completed({ filePath: '/a/b.ts' }))).badge
    ).toBeUndefined();
  });

  it('counts non-empty glob output lines as the file badge', () => {
    expect(
      getDisplay(makeToolPart('glob', completed({ pattern: '**/*.ts' }, 'a.ts\n\nb.ts\n'))).badge
    ).toBe('2 files');
  });

  it('marks a glob badge as a lower bound when preview input shortened the output', () => {
    const part = makeToolPart(
      'glob',
      completed({ pattern: '**/*.ts' }, 'a.ts\nb.ts'),
      previewMarker(['output'])
    );
    expect(getDisplay(part).badge).toBe('2+ files');
    const metadataOnly = makeToolPart(
      'glob',
      completed({ pattern: '**/*.ts' }, 'a.ts\nb.ts'),
      previewMarker(['metadata.extra'])
    );
    expect(getDisplay(metadataOnly).badge).toBe('2 files');
    const contentOmitted = makeToolPart(
      'glob',
      completed({ pattern: '**/*.ts' }, 'a.ts\nb.ts'),
      previewMarker(['content.0.text'])
    );
    expect(getDisplay(contentOmitted).badge).toBe('2+ files');
  });

  it('marks a grep badge as a lower bound when preview input shortened the output', () => {
    const part = makeToolPart(
      'grep',
      completed({ pattern: 'x' }, 'a.ts:1\nb.ts:2'),
      previewMarker(['output'])
    );
    expect(getDisplay(part).badge).toBe('2+ matches');
    const contentOmitted = makeToolPart(
      'grep',
      completed({ pattern: 'x' }, 'a.ts:1\nb.ts:2'),
      previewMarker(['content.0.text'])
    );
    expect(getDisplay(contentOmitted).badge).toBe('2+ matches');
  });

  it('omits the glob badge without completed output', () => {
    expect(
      getDisplay(makeToolPart('glob', completed({ pattern: '**/*.ts' }, ''))).badge
    ).toBeUndefined();
    expect(getDisplay(makeToolPart('glob', running({ pattern: '**/*.ts' }))).badge).toBeUndefined();
  });

  it('counts non-empty grep output lines as the matches badge', () => {
    expect(
      getDisplay(makeToolPart('grep', completed({ pattern: 'foo' }, 'a.ts:1\nb.ts:2\nc.ts:3\n')))
        .badge
    ).toBe('3 matches');
  });

  it('omits the grep badge without completed output', () => {
    expect(
      getDisplay(makeToolPart('grep', completed({ pattern: 'foo' }, ''))).badge
    ).toBeUndefined();
    expect(getDisplay(makeToolPart('grep', running({ pattern: 'foo' }))).badge).toBeUndefined();
  });

  it('counts grep sheet rows, not the Found caption', () => {
    expect(
      getDisplay(
        makeToolPart('grep', completed({ pattern: 'x' }, 'Found 1 match\nsrc/a.ts:\n  Line 1: x'))
      ).badge
    ).toBe('2 matches');
  });

  it('omits the grep badge when only a Found caption exists', () => {
    expect(
      getDisplay(makeToolPart('grep', completed({ pattern: 'x' }, 'Found 1 match'))).badge
    ).toBeUndefined();
  });

  it('counts glob sheet rows, not the Found caption', () => {
    expect(
      getDisplay(
        makeToolPart(
          'glob',
          completed(
            { pattern: 'src/**/*.ts' },
            'Found 2 file(s) matching "src/**/*.ts":\nsrc/a.ts\nsrc/b.ts'
          )
        )
      ).badge
    ).toBe('2 files');
  });

  it('omits the glob badge when only a Found caption exists', () => {
    expect(
      getDisplay(makeToolPart('glob', completed({ pattern: 'src/**/*.ts' }, 'Found 1 file'))).badge
    ).toBeUndefined();
  });

  it('counts glob and grep badges without building a result-rows model', () => {
    vi.mocked(buildResultRowsModel).mockClear();
    vi.mocked(countResultRows).mockClear();

    expect(
      getDisplay(makeToolPart('glob', completed({ pattern: '**/*.ts' }, 'a.ts\nb.ts'))).badge
    ).toBe('2 files');
    expect(
      getDisplay(makeToolPart('grep', completed({ pattern: 'x' }, 'a.ts:1\nb.ts:2'))).badge
    ).toBe('2 matches');

    expect(buildResultRowsModel).not.toHaveBeenCalled();
    expect(countResultRows).toHaveBeenCalledWith('a.ts\nb.ts', 'glob');
    expect(countResultRows).toHaveBeenCalledWith('a.ts:1\nb.ts:2', 'grep');
  });

  it('skips result counting and the badge when badges are excluded', () => {
    vi.mocked(countResultRows).mockClear();

    const glob = getToolDisplay(
      makeToolPart('glob', completed({ pattern: '**/*.ts' }, 'a.ts\nb.ts')),
      { includeBadge: false }
    );
    const grep = getToolDisplay(
      makeToolPart('grep', completed({ pattern: 'x' }, 'a.ts:1\nb.ts:2')),
      { includeBadge: false }
    );

    expect(glob).toEqual({
      title: 'glob',
      subtitle: '**/*.ts',
      badge: undefined,
      translatable: true,
    });
    expect(grep).toEqual({ title: 'grep', subtitle: 'x', badge: undefined, translatable: true });
    expect(countResultRows).not.toHaveBeenCalled();
  });

  it('skips the read badge when badges are excluded', () => {
    const read = getToolDisplay(
      makeToolPart('read', completed({ filePath: 'src/a.ts', offset: 10, limit: 20 })),
      { includeBadge: false }
    );

    expect(read).toEqual({
      title: 'read',
      subtitle: 'a.ts',
      badge: undefined,
      translatable: true,
    });
  });
});

describe('getToolDisplay badge rules — live CLI shapes', () => {
  it('omits the glob badge for No files found', () => {
    expect(
      getDisplay(makeToolPart('glob', completed({ pattern: '**/*.ts' }, 'No files found'))).badge
    ).toBeUndefined();
  });

  it('badges a single glob path as 1 file', () => {
    expect(
      getDisplay(
        makeToolPart('glob', completed({ pattern: '**/*.ts' }, '/repo/apps/mobile/AGENTS.md'))
      ).badge
    ).toBe('1 file');
  });

  it('does not count the opencode truncated note as a file', () => {
    const output =
      '/repo/a.ts\n/repo/b.ts\n\n(Results are truncated: showing first 100 results. Consider using a more specific path or pattern.)';
    expect(getDisplay(makeToolPart('glob', completed({ pattern: '**/*.ts' }, output))).badge).toBe(
      '2 files'
    );
  });

  it('does not count the partial note as a file', () => {
    const output = '/repo/a.ts\n/repo/b.ts\n\n(Some discovered files could not be read.)';
    expect(getDisplay(makeToolPart('glob', completed({ pattern: '**/*.ts' }, output))).badge).toBe(
      '2 files'
    );
  });

  it('omits the grep badge for No files found', () => {
    expect(
      getDisplay(makeToolPart('grep', completed({ pattern: 'foo' }, 'No files found'))).badge
    ).toBeUndefined();
  });

  it('badges the live grep hit as 2 matches', () => {
    const output = 'Found 1 matches\n/repo/src/a.ts:\n  Line 1: hello';
    expect(getDisplay(makeToolPart('grep', completed({ pattern: 'foo' }, output))).badge).toBe(
      '2 matches'
    );
  });

  it('does not count a parenthetical grep note as a match', () => {
    const output =
      'Found 1 matches\n/repo/src/a.ts:\n  Line 1: hello\n\n(Some paths were inaccessible.)';
    expect(getDisplay(makeToolPart('grep', completed({ pattern: 'foo' }, output))).badge).toBe(
      '2 matches'
    );
  });
});

describe('getToolDisplay translatable provenance', () => {
  it('keeps the fallback read/edit/write label out of translation', () => {
    expect(getToolDisplay(makeToolPart('read', completed())).translatable).toBe(false);
    expect(getToolDisplay(makeToolPart('edit', completed())).translatable).toBe(false);
    expect(getToolDisplay(makeToolPart('write', completed())).translatable).toBe(false);
    expect(getToolDisplay(makeToolPart('read', completed({ filePath: 'a.ts' }))).translatable).toBe(
      true
    );
    expect(getToolDisplay(makeToolPart('send_file', completed())).translatable).toBe(false);
    expect(
      getToolDisplay(makeToolPart('send_file', completed({ path: '/tmp/random.txt' }))).translatable
    ).toBe(true);
  });

  it('keeps the fallback bash/glob/grep/list/patch labels out of translation', () => {
    expect(getToolDisplay(makeToolPart('bash', completed())).translatable).toBe(false);
    expect(getToolDisplay(makeToolPart('bash', completed({ command: 'ls' }))).translatable).toBe(
      true
    );
    expect(
      getToolDisplay(makeToolPart('bash', completed({ description: 'List files' }))).translatable
    ).toBe(true);
    expect(getToolDisplay(makeToolPart('glob', completed())).translatable).toBe(false);
    expect(
      getToolDisplay(makeToolPart('glob', completed({ pattern: '**/*.ts' }))).translatable
    ).toBe(true);
    expect(getToolDisplay(makeToolPart('grep', completed())).translatable).toBe(false);
    expect(getToolDisplay(makeToolPart('grep', completed({ pattern: 'foo' }))).translatable).toBe(
      true
    );
    expect(getToolDisplay(makeToolPart('list', completed())).translatable).toBe(false);
    expect(
      getToolDisplay(makeToolPart('list', completed({ path: '/repo/src' }))).translatable
    ).toBe(true);
    expect(getToolDisplay(makeToolPart('patch', completed())).translatable).toBe(false);
  });

  it('keeps the web search, code search and web fetch labels out of translation', () => {
    expect(getToolDisplay(makeToolPart('websearch', completed())).translatable).toBe(false);
    expect(
      getToolDisplay(makeToolPart('websearch', completed({ query: 'search terms' }))).translatable
    ).toBe(true);
    expect(
      getToolDisplay(makeToolPart('websearch', completed({ url: 'https://example.com' })))
        .translatable
    ).toBe(true);
    expect(getToolDisplay(makeToolPart('codesearch', completed())).translatable).toBe(false);
    expect(getToolDisplay(makeToolPart('webfetch', completed())).translatable).toBe(false);
  });

  it('never translates the todo read/write UI copy', () => {
    expect(getToolDisplay(makeToolPart('todoread', completed())).translatable).toBe(false);
    expect(getToolDisplay(makeToolPart('todowrite', running())).translatable).toBe(false);
  });

  it('keeps the task and suggestion fallbacks out of translation', () => {
    expect(getToolDisplay(makeToolPart('task', completed())).translatable).toBe(false);
    expect(
      getToolDisplay(makeToolPart('task', completed({ description: 'Do the thing' }))).translatable
    ).toBe(true);
    expect(getToolDisplay(makeToolPart('suggest', completed())).translatable).toBe(false);
    expect(
      getToolDisplay(makeToolPart('suggest', completed({ suggest: 'Review?' }))).translatable
    ).toBe(true);
    expect(getToolDisplay(makeToolPart('suggest', errorState())).translatable).toBe(false);
  });

  it('keeps a multi-file patch count and generic raw ids out of translation', () => {
    const multi =
      '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** Add File: src/b.ts\n+x\n*** End Patch';
    expect(
      getToolDisplay(makeToolPart('apply_patch', completed({ patchText: multi }))).translatable
    ).toBe(false);
    expect(getToolDisplay(makeToolPart('unknown-tool', completed())).translatable).toBe(false);
    expect(
      getToolDisplay(
        makeToolPart('mcp', completed({ server_name: 'filesystem', tool_name: 'read_file' }))
      ).translatable
    ).toBe(false);
  });

  it('translates the projected argument summary that becomes the subtitle', () => {
    expect(
      getToolDisplay(makeToolPart('lookup', completed({ description: 'Find matching records' })))
        .translatable
    ).toBe(true);
    expect(
      getToolDisplay(makeToolPart('question', completed({ question: 'Pick a color' }))).translatable
    ).toBe(true);
  });

  it('keeps a projected name out of translation even when a summary exists', () => {
    // `mcp` resolves to `server/tool`, an identifier, so the summary is not the
    // shown subtitle and neither is agent prose to translate.
    expect(
      getToolDisplay(
        makeToolPart(
          'mcp',
          completed({
            server_name: 'filesystem',
            tool_name: 'read_file',
            arguments: { path: '/a' },
          })
        )
      ).translatable
    ).toBe(false);
    // A summary-less generic tool falls back to its raw id.
    expect(
      getToolDisplay(makeToolPart('lookup', completed({ nested: { a: 1 } }))).translatable
    ).toBe(false);
    // An incomplete envelope has no summary, so its raw fields never reach the
    // translation gateway.
    expect(
      getToolDisplay(makeToolPart('mcp', completed({ server_name: 'github' }))).translatable
    ).toBe(false);
  });

  it('translates the generic state title the tool summarized', () => {
    expect(
      getToolDisplay({
        ...makeToolPart('mcp', completed()),
        state: {
          status: 'completed',
          input: {},
          output: '',
          title: 'Custom title',
          metadata: {},
          time: { start: 0, end: 1 },
        },
      }).translatable
    ).toBe(true);
  });
});

describe('toolPartHasDetails', () => {
  it('opens suggestion details when input or output exists', () => {
    expect(
      toolPartHasDetails(makeToolPart('suggest', completed({ suggest: 'Review the changes?' })))
    ).toBe(true);
    expect(
      toolPartHasDetails(makeToolPart('suggest', completed({}, 'User dismissed the suggestion.')))
    ).toBe(true);
  });

  it('returns false for a running part with empty input and no output', () => {
    expect(toolPartHasDetails(makeToolPart('bash', running()))).toBe(false);
  });

  it('returns false for an empty completed part', () => {
    expect(toolPartHasDetails(makeToolPart('bash', completed()))).toBe(false);
  });

  it('returns true when input exists', () => {
    expect(toolPartHasDetails(makeToolPart('bash', running({ command: 'ls' })))).toBe(true);
  });

  it('returns true when completed output exists', () => {
    expect(toolPartHasDetails(makeToolPart('bash', completed({ command: 'ls' }, 'done')))).toBe(
      true
    );
  });

  it('returns true when error content exists', () => {
    expect(toolPartHasDetails(makeToolPart('bash', errorState({ command: 'ls' }, 'boom')))).toBe(
      true
    );
  });

  it.each(['read', 'bash', 'mcp', 'unknown-tool'])(
    'projects a %s part that arrived without an input or an output',
    tool => {
      const missing = JSON.parse('{"input":null,"output":null}') as {
        input: Record<string, unknown>;
        output: string;
      };
      const part = makeToolPart(tool, { ...completed(), ...missing });

      expect(getToolDisplay(part).title).not.toBe('');
      expect(toolPartHasDetails(part)).toBe(false);
    }
  );

  it('returns true when a completed part has an image attachment', () => {
    const part = makeToolPart('read', {
      status: 'completed',
      input: {},
      output: '',
      title: '',
      metadata: {},
      time: { start: 0, end: 1 },
      attachments: [makeAttachment('image/png')],
    });
    expect(toolPartHasDetails(part)).toBe(true);
  });
});

describe('canonical tool label keys', () => {
  it.each([
    'read',
    'edit',
    'write',
    'bash',
    'glob',
    'grep',
    'list',
    'patch',
    'apply_patch',
    'todoread',
    'todowrite',
    'websearch',
    'codesearch',
    'webfetch',
  ] as const)('titles %s from the shared label key table', tool => {
    expect(getToolDisplay(makeToolPart(tool, completed())).title).toBe(
      i18n.t(TOOL_LABEL_KEYS[tool])
    );
  });
});

describe('getToolRowIcon mapping', () => {
  // Every canonical tool maps to the exact icon its card renders.
  const iconByTool: Record<CanonicalToolName, unknown> = {
    read: Eye,
    edit: Pencil,
    write: FilePlus,
    bash: Terminal,
    glob: Search,
    grep: FileSearch,
    websearch: Globe,
    list: FolderOpen,
    patch: FileDiff,
    todoread: ListTodo,
    task: Cpu,
    suggest: Sparkles,
  };
  const expectedIcons: [CanonicalToolName, unknown][] = CANONICAL_TOOL_NAMES.map(tool => [
    tool,
    iconByTool[tool],
  ]);

  it.each(expectedIcons)('maps %s to its card icon', (tool, icon) => {
    expect(getToolRowIcon(tool)).toBe(icon);
  });

  it('defaults unknown tools to the generic Plug icon', () => {
    expect(getToolRowIcon('unknown-tool')).toBe(Plug);
  });

  it.each(['constructor', 'toString', 'hasOwnProperty', '__proto__'])(
    'defaults prototype-inherited key %s to the generic Plug icon',
    tool => {
      expect(getToolRowIcon(tool)).toBe(Plug);
    }
  );
});

describe('getToolDisplay tolerant input projection', () => {
  it('keeps valid sibling fields when another field has the wrong type', () => {
    const part = makeToolPart('bash', completed({ command: 42, description: 'List files' }));
    expect(getDisplay(part)).toMatchObject({
      title: 'bash',
      subtitle: 'List files',
    });
  });
});
