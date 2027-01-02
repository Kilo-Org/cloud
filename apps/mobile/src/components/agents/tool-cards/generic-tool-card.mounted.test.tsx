// oxlint-disable max-lines
import '@/i18n';
import { createElement } from 'react';
import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { MockTextInput } from '@/test/native-input.test-helpers';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { buildToolDetail } from '@kilocode/app-shared/tool-detail';
import type * as ToolDetailModule from '@kilocode/app-shared/tool-detail';

import { normalizeTerminalOutputForDisplay } from '../normalize-terminal-output';
import type * as NormalizeTerminalOutputModule from '../normalize-terminal-output';
import { GenericToolCardBody } from './generic-tool-card';

// The field value's alignment comes from `codeFieldTextStyle`, which reads the
// interface direction; hoisted so a test can flip it per render.
const i18nManager = vi.hoisted(() => ({ isRTL: false }));

vi.mock('react-native', () => ({
  I18nManager: i18nManager,
  // `SelectableText` renders its read-only `TextInput` on iOS only; the
  // assertions here read that host, so the mock names the platform they assume.
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  TextInput: MockTextInput,
  View: 'View',
}));
// `SelectableText` calls `useContext(TextClassContext)`, so the module needs a
// real context even though the renderer is a string element.
vi.mock('@/components/ui/text', async () => {
  const React = await import('react');
  return {
    Text: 'Text',
    TextClassContext: React.createContext<string | undefined>(undefined),
  };
});
vi.mock('@/components/ui/icons', () => ({ Plug: 'Plug' }));
// RNGH ships Flow source the node project cannot parse; the field rows are what
// this suite renders, so the output block is a string element.
vi.mock('../mono-scroll-block', () => ({ MonoScrollBlock: 'MonoScrollBlock' }));
// The card module's row chrome and display projection pull the motion policy
// (expo-battery) and the attachment models, neither of which this body suite
// exercises.
vi.mock('../fixed-part-row', () => ({ FixedPartRow: 'FixedPartRow' }));
vi.mock('../tool-card-display', () => ({ getToolDisplay: vi.fn(), toolPartHasDetails: vi.fn() }));
vi.mock('@kilocode/app-shared/tool-detail', async importOriginal => {
  const actual = await importOriginal<typeof ToolDetailModule>();
  return { ...actual, buildToolDetail: vi.fn(actual.buildToolDetail) };
});
vi.mock('../normalize-terminal-output', async importOriginal => {
  const actual = await importOriginal<typeof NormalizeTerminalOutputModule>();
  return {
    ...actual,
    normalizeTerminalOutputForDisplay: vi.fn(actual.normalizeTerminalOutputForDisplay),
  };
});

type Renderer = TestRenderer.ReactTestRenderer;

function makeQuestionPart(): ToolPart {
  return {
    id: 'question-1',
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'tool',
    callID: 'call-1',
    tool: 'question',
    state: {
      status: 'completed',
      input: {
        questions: [
          {
            header: 'E2E',
            question: 'Which fields should the sheet show?',
            options: [{ label: 'Continue', description: 'Continue the E2E scenario' }],
          },
        ],
      },
      output: '',
      title: '',
      metadata: {},
      time: { start: 0, end: 1 },
    },
  };
}

function makeMcpErrorPart(): ToolPart {
  return {
    id: 'mcp-1',
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'tool',
    callID: 'call-2',
    tool: 'mcp',
    state: {
      status: 'error',
      input: {
        server_name: 'linear',
        tool_name: 'create_issue',
        arguments: { title: 'Fix the sheet', team: 'ENG' },
      },
      error: 'boom',
      time: { start: 0, end: 1 },
    },
  };
}

function makeSendFilePart(): ToolPart {
  return {
    id: 'file-1',
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'tool',
    callID: 'call-file',
    tool: 'send_file',
    state: {
      status: 'completed',
      input: { filePath: '/workspace/report.txt' },
      output: 'File report.txt delivered to the app.',
      title: 'Sent report.txt',
      metadata: {},
      time: { start: 0, end: 1 },
    },
  };
}

function makeEmptyUnknownPart(): ToolPart {
  return {
    id: 'unknown-1',
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'tool',
    callID: 'call-3',
    tool: 'unknown-tool',
    state: {
      status: 'completed',
      input: {},
      output: '',
      title: '',
      metadata: {},
      time: { start: 0, end: 1 },
    },
  };
}

function makeBlankErrorPart(): ToolPart {
  return {
    id: 'error-blank-1',
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'tool',
    callID: 'call-5',
    tool: 'unknown-tool',
    state: {
      status: 'error',
      input: {},
      error: '',
      time: { start: 0, end: 1 },
    },
  };
}

function makeTerminalOutputPart(output: string, input: Record<string, unknown> = {}): ToolPart {
  return {
    id: 'terminal-output-1',
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'tool',
    callID: 'call-terminal',
    tool: 'deploy_script',
    state: {
      status: 'completed',
      input,
      output,
      title: 'deploy_script',
      metadata: {},
      time: { start: 0, end: 1 },
    },
  };
}

function makeTerminalErrorPart(error: string): ToolPart {
  return {
    id: 'terminal-error-1',
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'tool',
    callID: 'call-terminal-error',
    tool: 'deploy_script',
    state: {
      status: 'error',
      input: {},
      error,
      time: { start: 0, end: 1 },
    },
  };
}

function makeParameterlessMcpPart(): ToolPart {
  return {
    id: 'mcp-empty-1',
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'tool',
    callID: 'call-4',
    tool: 'mcp',
    state: {
      status: 'completed',
      input: { server_name: 'linear', tool_name: 'list_teams', arguments: {} },
      output: '',
      title: '',
      metadata: {},
      time: { start: 0, end: 1 },
    },
  };
}

async function renderBody(part: ToolPart): Promise<Renderer> {
  const holder: { current?: Renderer } = {};
  await act(async () => {
    await Promise.resolve();
    holder.current = TestRenderer.create(createElement(GenericToolCardBody, { part }));
  });
  const renderer = holder.current;
  if (renderer === undefined) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

function findByType(
  root: TestRenderer.ReactTestInstance,
  type: string
): TestRenderer.ReactTestInstance[] {
  return root.findAll(node => typeof node.type === 'string' && (node.type as string) === type);
}

/** Every visible string: `Text` children and read-only `TextInput` values. */
function textValues(root: TestRenderer.ReactTestInstance): string[] {
  const labels = findByType(root, 'Text')
    .map(node => node.props.children)
    .filter((child): child is string => typeof child === 'string');
  const values = findByType(root, 'TextInput')
    .map(node => node.props.value)
    .filter((value): value is string => typeof value === 'string');
  return [...labels, ...values];
}

describe('GenericToolCardBody mounted', () => {
  it('renders labelled question rows and never dumps the raw input JSON', async () => {
    const renderer = await renderBody(makeQuestionPart());

    const values = textValues(renderer.root);
    expect(values).toContain('Header');
    expect(values).toContain('E2E');
    expect(values).toContain('Question');
    expect(values).toContain('Which fields should the sheet show?');
    expect(values).toContain('Options');
    expect(values).toContain('Continue — Continue the E2E scenario');
    expect(values.some(value => value.includes('"questions"'))).toBe(false);

    act(() => {
      renderer.unmount();
    });
  });

  it('labels a known tool argument instead of showing its raw key', async () => {
    const renderer = await renderBody(makeSendFilePart());

    const values = textValues(renderer.root);
    expect(values).toContain('File path');
    expect(values).toContain('/workspace/report.txt');
    expect(values).not.toContain('filePath');

    act(() => {
      renderer.unmount();
    });
  });

  it('renders the unwrapped mcp arguments and the error with no retry affordance', async () => {
    const renderer = await renderBody(makeMcpErrorPart());

    const values = textValues(renderer.root);
    expect(values).toContain('title');
    expect(values).toContain('Fix the sheet');
    expect(values).toContain('team');
    expect(values).toContain('ENG');
    expect(values).toContain('boom');
    // A failed tool call is retried by the agent, so the sheet offers no
    // user-triggered retry control.
    expect(findByType(renderer.root, 'Pressable')).toHaveLength(0);
    expect(findByType(renderer.root, 'Button')).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });

  it('renders the muted empty state for an empty unknown part instead of a blank sheet', async () => {
    const renderer = await renderBody(makeEmptyUnknownPart());

    expect(findByType(renderer.root, 'View').length).toBeGreaterThan(0);
    // No field labels and no mono block, but the body is not blank: the muted
    // empty line keeps the sheet from opening as an empty region.
    expect(findByType(renderer.root, 'Text')).toHaveLength(0);
    expect(findByType(renderer.root, 'MonoScrollBlock')).toHaveLength(0);
    expect(textValues(renderer.root)).toEqual(['No output.']);

    act(() => {
      renderer.unmount();
    });
  });

  it('leaves the empty state to the dispatcher status line while a part is running', async () => {
    const running: ToolPart = {
      ...makeEmptyUnknownPart(),
      state: { status: 'running', input: {}, time: { start: 0 } },
    };
    const renderer = await renderBody(running);

    // The dispatcher's `Running…` line is the visible state; the body must not
    // stack a second one on top of it.
    expect(textValues(renderer.root)).toEqual([]);

    act(() => {
      renderer.unmount();
    });
  });

  it('shows a failure line for an errored part with a blank message', async () => {
    const renderer = await renderBody(makeBlankErrorPart());

    // The status, not the message, drives the failure line: a blank message
    // must not fall through to the success-looking `No output.` empty state.
    const values = textValues(renderer.root);
    expect(values).toEqual(['Failed']);
    expect(values).not.toContain('No output.');

    act(() => {
      renderer.unmount();
    });
  });

  it('renders the raw envelope for a parameterless mcp call instead of a blank sheet', async () => {
    const renderer = await renderBody(makeParameterlessMcpPart());

    const values = textValues(renderer.root);
    expect(values).toContain('server_name');
    expect(values).toContain('linear');
    expect(values).toContain('tool_name');
    expect(values).toContain('list_teams');
    expect(values).toContain('arguments');
    expect(values).toContain('{}');

    act(() => {
      renderer.unmount();
    });
  });

  // Tool argument values are code-like (commands, paths, script names), so
  // they keep their left edge in a right-to-left interface, matching the mono
  // output block below.
  it('keeps the argument value at the left edge in a right-to-left interface', async () => {
    i18nManager.isRTL = true;
    try {
      const renderer = await renderBody(makeSendFilePart());
      const value = findByType(renderer.root, 'TextInput').find(
        node => node.props.value === '/workspace/report.txt'
      );

      expect(value?.props.style).toEqual({
        direction: 'ltr',
        writingDirection: 'ltr',
        textAlign: 'left',
        fontVariant: ['no-common-ligatures', 'no-discretionary-ligatures', 'no-contextual'],
      });

      act(() => {
        renderer.unmount();
      });
    } finally {
      i18nManager.isRTL = false;
    }
  });

  it('keeps the argument value at the left edge in a left-to-right interface', async () => {
    const renderer = await renderBody(makeSendFilePart());
    const value = findByType(renderer.root, 'TextInput').find(
      node => node.props.value === '/workspace/report.txt'
    );

    expect(value?.props.style).toEqual({
      direction: 'ltr',
      writingDirection: 'ltr',
      textAlign: 'left',
      fontVariant: ['no-common-ligatures', 'no-discretionary-ligatures', 'no-contextual'],
    });

    act(() => {
      renderer.unmount();
    });
  });

  it('normalizes terminal output and error while leaving argument fields untouched', async () => {
    const rawField = '\u001B[31mraw\u001B[0m\rfield';
    const renderer = await renderBody(
      makeTerminalOutputPart('10%\r\u001B[32m100%\u001B[0m\n', { script: rawField })
    );

    const monoBlocks = findByType(renderer.root, 'MonoScrollBlock');
    expect(monoBlocks).toHaveLength(1);
    const monoBlock = monoBlocks[0];
    if (!monoBlock) {
      throw new Error('output block not found');
    }
    expect(monoBlock.props.content).toBe('100%\n');
    expect(textValues(renderer.root)).toContain(rawField);

    act(() => {
      renderer.unmount();
    });

    const errorRenderer = await renderBody(
      makeTerminalErrorPart('\u001B[31mfirst\u001B[0m\r\u001B[32msecond\u001B[0m')
    );
    const values = textValues(errorRenderer.root);
    expect(values).toContain('second');
    expect(values.some(value => value.includes('\u001B'))).toBe(false);

    act(() => {
      errorRenderer.unmount();
    });
  });

  it('leaves pretty-printed JSON output unchanged', async () => {
    const jsonOutput = JSON.stringify({ status: '\u001B[31mdone\u001B[0m' });
    const pretty = JSON.stringify(JSON.parse(jsonOutput), null, 2);
    const renderer = await renderBody(makeTerminalOutputPart(jsonOutput));

    const monoBlocks = findByType(renderer.root, 'MonoScrollBlock');
    expect(monoBlocks).toHaveLength(1);
    const monoBlock = monoBlocks[0];
    if (!monoBlock) {
      throw new Error('output block not found');
    }
    expect(monoBlock.props.content).toBe(pretty);

    act(() => {
      renderer.unmount();
    });
  });

  it('shows No output. when completed output is only escape codes or carriage returns', async () => {
    const renderer = await renderBody(makeTerminalOutputPart('\u001B[31m\u001B[0m\r\u001B[0m'));

    expect(findByType(renderer.root, 'MonoScrollBlock')).toHaveLength(0);
    expect(textValues(renderer.root)).toEqual(['No output.']);

    act(() => {
      renderer.unmount();
    });
  });

  it('shows Failed when an error is only escape codes or carriage returns', async () => {
    const renderer = await renderBody(makeTerminalErrorPart('\u001B[31m\u001B[0m\r\u001B[0m'));

    const values = textValues(renderer.root);
    expect(values).toEqual(['Failed']);
    expect(values).not.toContain('No output.');

    act(() => {
      renderer.unmount();
    });
  });
});

describe('GenericToolCardBody live updates', () => {
  beforeEach(() => {
    vi.mocked(buildToolDetail).mockClear();
    vi.mocked(normalizeTerminalOutputForDisplay).mockClear();
  });

  function makeLargeTerminalPart(output: string): ToolPart {
    return {
      id: 'terminal-live-1',
      sessionID: 'session-1',
      messageID: 'message-1',
      type: 'tool',
      callID: 'call-live',
      tool: 'deploy_script',
      state: {
        status: 'completed',
        input: { command: 'deploy' },
        output,
        title: 'deploy_script',
        metadata: {},
        time: { start: 0, end: 1 },
      },
    };
  }

  function updatePart(renderer: Renderer, part: ToolPart): void {
    act(() => {
      renderer.update(createElement(GenericToolCardBody, { part }));
    });
  }

  it('reuses detail and normalized display for unrelated updates, recomputing on status changes', async () => {
    const output = `${'\u001B[32mcompiling module\u001B[0m\rprogress 50%\n'.repeat(4000)}\u001B[32mdone\u001B[0m`;
    const part = makeLargeTerminalPart(output);
    const renderer = await renderBody(part);

    expect(buildToolDetail).toHaveBeenCalledTimes(1);
    expect(normalizeTerminalOutputForDisplay).toHaveBeenCalledTimes(1);
    let blocks = findByType(renderer.root, 'MonoScrollBlock');
    expect(blocks).toHaveLength(1);
    const initialContent = blocks[0]?.props.content as string;
    expect(initialContent.length).toBeLessThanOrEqual(20_000);
    expect(blocks[0]?.props.truncated).toBe(true);

    const baseState = part.state as Extract<ToolPart['state'], { status: 'completed' }>;
    const unrelatedState = {
      ...baseState,
      metadata: { unrelated: true },
      time: { start: 2, end: 3 },
    };
    const unrelated: ToolPart = {
      ...part,
      id: 'terminal-live-2',
      state: unrelatedState,
    };
    updatePart(renderer, unrelated);

    expect(buildToolDetail).toHaveBeenCalledTimes(1);
    expect(normalizeTerminalOutputForDisplay).toHaveBeenCalledTimes(1);
    blocks = findByType(renderer.root, 'MonoScrollBlock');
    expect(blocks[0]?.props.content).toBe(initialContent);
    expect(blocks[0]?.props.truncated).toBe(true);

    const changedState = {
      ...unrelatedState,
      output: '10%\r\u001B[32m100%\u001B[0m\n',
    };
    const changedOutput: ToolPart = {
      ...unrelated,
      id: 'terminal-live-3',
      state: changedState,
    };
    updatePart(renderer, changedOutput);

    expect(buildToolDetail).toHaveBeenCalledTimes(2);
    expect(normalizeTerminalOutputForDisplay).toHaveBeenCalledTimes(2);
    blocks = findByType(renderer.root, 'MonoScrollBlock');
    expect(blocks[0]?.props.content).toBe('100%\n');
    expect(blocks[0]?.props.truncated).toBe(false);

    const errored: ToolPart = {
      ...changedOutput,
      id: 'terminal-live-4',
      state: {
        status: 'error',
        input: { command: 'deploy' },
        error: 'boom',
        time: { start: 3, end: 4 },
      },
    };
    updatePart(renderer, errored);
    expect(buildToolDetail).toHaveBeenCalledTimes(3);
    expect(normalizeTerminalOutputForDisplay).toHaveBeenCalledTimes(3);
    expect(textValues(renderer.root)).toContain('boom');

    act(() => {
      renderer.unmount();
    });
  });
});
