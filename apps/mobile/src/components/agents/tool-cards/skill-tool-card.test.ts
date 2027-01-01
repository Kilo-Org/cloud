import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import * as React from 'react';
import type * as ReactI18next from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SkillToolCard, SkillToolCardBody } from './skill-tool-card';

// `SelectableText` renders its read-only `TextInput` on iOS only; the walker
// below invokes it directly, so the mock names the platform the assertions read.
const i18nManager = vi.hoisted(() => ({ isRTL: false }));
const selection = vi.hoisted(() => ({ inMessageBubble: false }));
vi.mock('react-native', () => ({
  I18nManager: i18nManager,
  Platform: { OS: 'ios' },
  View: 'View',
  TextInput: 'TextInput',
}));
vi.mock('react-i18next', async importOriginal => {
  const actual = await importOriginal<typeof ReactI18next>();
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => key }),
  };
});
vi.mock('@/components/ui/icons', () => ({ BookOpen: 'BookOpen' }));
// Real context so the shared `SelectableText` can call `useContext(TextClassContext)`.
vi.mock('@/components/ui/text', async () => {
  const { createContext } = await import('react');
  return {
    Text: 'Text',
    TextClassContext: createContext<string | undefined>(undefined),
  };
});
vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof React>();
  return {
    default: actual,
    ...actual,
    useMemo: <T>(fn: () => T): T => fn(),
    // `SelectableText` is invoked directly by the pure walker, outside a React
    // render, so the real `useContext` would throw on the null dispatcher.
    useContext: () => (selection.inMessageBubble ? true : undefined),
  };
});
vi.mock('../fixed-part-row', () => ({ FixedPartRow: 'FixedPartRow' }));

const { useToolDisplay } = vi.hoisted(() => ({ useToolDisplay: vi.fn() }));
vi.mock('../use-tool-display', () => ({ useToolDisplay }));

function makeSkillState(
  status: ToolPart['state']['status'],
  input: Record<string, unknown>,
  overrides: { error?: string; output?: string }
): ToolPart['state'] {
  if (status === 'pending') {
    return { status, input, raw: '' };
  }
  if (status === 'running') {
    return { status, input, metadata: { name: 'code-quality' }, time: { start: 0 } };
  }
  if (status === 'error') {
    return {
      status,
      input,
      error: overrides.error ?? 'boom',
      metadata: { name: 'code-quality' },
      time: { start: 0, end: 1 },
    };
  }
  return {
    status,
    input,
    output: overrides.output ?? '',
    title: 'State title',
    metadata: { name: 'code-quality' },
    time: { start: 0, end: 1 },
  };
}

function makeSkillPart(
  status: ToolPart['state']['status'],
  overrides: { error?: string; output?: string; input?: Record<string, unknown> } = {}
): ToolPart {
  const input = overrides.input ?? { name: 'code-quality' };
  return {
    id: 'skill-1',
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'tool',
    callID: 'call-1',
    tool: 'skill',
    state: makeSkillState(status, input, overrides),
  };
}

function findAll(
  node: unknown,
  predicate: (el: React.ReactElement) => boolean
): React.ReactElement[] {
  const matches: React.ReactElement[] = [];
  function walk(value: unknown): void {
    if (value == null || typeof value === 'string' || typeof value === 'number') {
      return;
    }
    if (Array.isArray(value)) {
      for (const child of value) {
        walk(child);
      }
      return;
    }
    if (React.isValidElement(value)) {
      if (predicate(value)) {
        matches.push(value);
      }
      const props = value.props as { children?: unknown };
      if (typeof value.type === 'function') {
        walk((value.type as React.FunctionComponent<unknown>)(props));
      }
      walk(props.children);
    }
  }
  walk(node);
  return matches;
}

const findByType = (root: React.ReactElement, type: string): React.ReactElement[] =>
  findAll(root, el => el.type === type);

function textValues(root: React.ReactElement): unknown[] {
  return findByType(root, 'TextInput').map(el => (el.props as { value?: unknown }).value);
}

function renderCard(part: ToolPart): React.ReactElement {
  // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
  return SkillToolCard({ part }) as unknown as React.ReactElement;
}

beforeEach(() => {
  i18nManager.isRTL = false;
  selection.inMessageBubble = false;
  useToolDisplay.mockReset();
  useToolDisplay.mockReturnValue({
    title: 'skill loading',
    subtitle: 'code-quality',
    translatable: false,
  });
});

describe('SkillToolCard', () => {
  it.each(['pending', 'running', 'completed', 'error'] as const)(
    'renders a non-interactive BookOpen row for %s',
    status => {
      const root = renderCard(makeSkillPart(status));
      const rows = findByType(root, 'FixedPartRow');
      expect(rows).toHaveLength(1);
      const row = rows[0];
      if (!row) {
        throw new Error('row not found');
      }
      expect(row.props).toMatchObject({
        icon: 'BookOpen',
        label: 'code-quality',
        status,
        translatable: false,
        accessibilityLabel: 'agentChat.toolCard.accessibilityLabel',
      });
      expect((row.props as { onPress?: unknown }).onPress).toBeUndefined();
    }
  );

  it('falls back to the projected skill label when there is no subtitle', () => {
    useToolDisplay.mockReturnValue({
      title: 'agentChat.toolCard.toolSkill',
      translatable: false,
    });
    const root = renderCard(makeSkillPart('completed'));
    const row = findByType(root, 'FixedPartRow')[0];
    if (!row) {
      throw new Error('row not found');
    }
    expect((row.props as { label?: unknown }).label).toBe('agentChat.toolCard.toolSkill');
  });

  it('renders the error message without exposing completed skill output', () => {
    const errorRoot = renderCard(makeSkillPart('error', { error: 'boom' }));
    expect(textValues(errorRoot)).toEqual(['boom']);
    const errorInput = findByType(errorRoot, 'TextInput')[0];
    const errorClassName = (errorInput?.props as { className?: unknown } | undefined)?.className;
    expect(errorClassName).toContain('dark:text-red-300');

    const completedRoot = renderCard(
      makeSkillPart('completed', { output: 'PRIVATE_SKILL_OUTPUT' })
    );
    expect(textValues(completedRoot)).toEqual([]);
    expect(JSON.stringify(completedRoot)).not.toContain('PRIVATE_SKILL_OUTPUT');
  });

  it('aligns the error caption to the interface end edge under RTL', () => {
    i18nManager.isRTL = true;
    const root = renderCard(makeSkillPart('error', { error: 'boom' }));
    const input = findByType(root, 'TextInput')[0];
    const style = (input?.props as { style?: unknown } | undefined)?.style;
    expect(style).toContainEqual({ textAlign: 'right' });
  });

  it('falls back to common.failed when the skill error message is blank', () => {
    const root = renderCard(makeSkillPart('error', { error: '   ' }));
    expect(textValues(root)).toEqual(['common.failed']);
  });

  it('falls back to common.failed when the error field is missing or not a string', () => {
    for (const error of [undefined, null, 42]) {
      const part = makeSkillPart('error');
      (part.state as { error?: unknown }).error = error;
      const root = renderCard(part);
      expect(textValues(root)).toEqual(['common.failed']);
    }
  });

  it('renders non-selectable text inside a message bubble', () => {
    selection.inMessageBubble = true;
    const root = renderCard(makeSkillPart('error', { error: 'boom' }));
    expect(findByType(root, 'TextInput')).toHaveLength(0);
    expect(
      findByType(root, 'Text').some(el => (el.props as { children?: unknown }).children === 'boom')
    ).toBe(true);
  });

  it('renders no error line while the call is pending, running, or completed', () => {
    for (const status of ['pending', 'running', 'completed'] as const) {
      expect(textValues(renderCard(makeSkillPart(status)))).toEqual([]);
    }
  });
});

function renderBody(part: ToolPart): unknown {
  // eslint-disable-next-line new-cap -- direct function call
  return SkillToolCardBody({ part });
}

describe('SkillToolCardBody', () => {
  it('renders nothing even when the skill part carries private input and output', () => {
    const part = makeSkillPart('completed', {
      input: { name: 'code-quality', argument: 'Private argument' },
      output: 'PRIVATE_SKILL_OUTPUT',
    });
    expect(renderBody(part)).toBeNull();
  });
});
