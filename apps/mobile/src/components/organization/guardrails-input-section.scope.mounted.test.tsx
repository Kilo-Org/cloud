// The input guardrail's scope line, its detectors and the Block notice. The
// scope row states who the guardrail covers even when there is no group to
// pick, so the reader always learns it is everyone; the PII detector offers its
// group choices only while it is on; the notice that blocking scans can delay
// requests shows only while a detector is set to Block.
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { InputGuardrailsSection } from './guardrails-input-section';
import { i18n } from '@/i18n';
import {
  type GuardrailsDraft,
  type OrgGuardrailsGroup,
  type PiiGroup,
} from '@/lib/organization/guardrails-draft';
import { act } from '@/test/renderer';
import { renderWithProviders, type RenderWithProvidersResult } from '@/test/render-with-providers';

const h = vi.hoisted(() => ({
  sheetVisible: false,
}));

vi.mock('react-native', () => ({
  View: 'View',
  Pressable: 'Pressable',
  Switch: 'Switch',
  Platform: { OS: 'android' },
  useColorScheme: () => 'light',
}));
vi.mock('@/lib/haptics', () => ({ selectionHaptic: () => undefined }));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
// The real sheet presents a native window; under test it only has to report
// whether the menu is open, which is what "the picker opened" means here.
vi.mock('@/components/ui/sheet', () => ({
  Sheet: (props: { visible: boolean; children: ReactNode }) => {
    h.sheetVisible = props.visible;
    return createElement('Sheet', { visible: props.visible }, props.children);
  },
}));
vi.mock('@/components/ui/icons', () => ({ Check: 'Check' }));
vi.mock('@/components/ui/directional-icons', () => ({ DirectionalChevronRight: 'Chevron' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ primary: '#0f0', mutedForeground: '#666' }),
}));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/text', async () => {
  // `vi.mock` hoists this factory above the file's imports, so it cannot close
  // over one; the context it needs is built from a fresh react import.
  const { createContext: create } = await import('react');
  return { Text: 'Text', TextClassContext: create(undefined) };
});
// The detector editors have their own suite; this one reads the section around
// them, so each renders its label, its description and, while it is on, its
// children, and nothing more.
vi.mock('@/components/organization/guardrails-detector-editor', () => ({
  DetectorCard: (props: {
    label: string;
    description: string;
    choice: string;
    children?: ReactNode;
  }) =>
    createElement(
      'DetectorCard',
      null,
      props.label,
      props.description,
      props.choice === 'off' ? null : props.children
    ),
  PiiGroupsField: 'PiiGroupsField',
}));

type WidgetProps = Record<string, unknown>;

type TestNode = {
  type: unknown;
  props: WidgetProps;
  children: readonly (TestNode | string)[];
  findAll(predicate: (node: TestNode) => boolean): TestNode[];
};

/** The draft the section edits: input on by default, prompt injection logged, PII off. */
function draftFor(
  groupId: string | null,
  inputEnabled = true,
  piiEnabled = false
): GuardrailsDraft {
  return {
    inputEnabled,
    groupId,
    detectors: {
      injection_attack: { enabled: true, action: 'log' },
      pii: { enabled: piiEnabled, action: 'block', groups: ['api_key', 'credentials'] },
      keyword_detector: { enabled: false, action: 'block', banned_keywords: [] },
      topic_detector: { enabled: false, topic: [] },
      policy_violation: {
        enabled: false,
        action: 'block',
        format: 'rules',
        policy_text: '',
        rules: [],
      },
      toxicity: { enabled: false },
      nsfw: { enabled: false },
      bias: { enabled: false, action: 'log' },
      sponge_attack: { enabled: false },
    },
  };
}

const GROUP = { id: 'group-1', name: 'Group One' };

/** The strings a node's text descendants render, in render order. */
function textOf(node: TestNode): string {
  const parts: string[] = [];
  const visit = (value: TestNode | string): void => {
    if (typeof value === 'string') {
      parts.push(value);
      return;
    }
    for (const child of value.children) {
      visit(child);
    }
  };
  visit(node);
  return parts.join(' ').replaceAll(/\s+/g, ' ').trim();
}

function findAll(root: TestNode, type: string): TestNode[] {
  return root.findAll(node => typeof node.type === 'string' && node.type === type);
}

/** The pressables whose own text mentions `text`: a pressable row, if any. */
function pressableMentioning(root: TestNode, text: string): TestNode | undefined {
  return findAll(root, 'Pressable').find(candidate => textOf(candidate).includes(text));
}

function findOne(root: TestNode, type: string): TestNode {
  const [node] = findAll(root, type);
  if (!node) {
    throw new TypeError(`no ${type} node rendered`);
  }
  return node;
}

/** Every Text line the tree renders, in render order. */
function renderedText(root: TestNode): string {
  return findAll(root, 'Text')
    .map(node => textOf(node))
    .join(' ')
    .replaceAll(/\s+/g, ' ')
    .trim();
}

function press(node: TestNode): void {
  const onPress = node.props.onPress;
  if (typeof onPress !== 'function') {
    throw new TypeError('the node has no onPress');
  }
  // A host node's props are untyped data; the row's press is what the suite
  // presses, so its shape is the one thing known here.
  const invoke = onPress as () => void;
  act(() => {
    invoke();
  });
}

const openUnmounts: (() => void)[] = [];

async function mountSection(
  draft: GuardrailsDraft,
  groups: readonly OrgGuardrailsGroup[],
  onChange: (update: (current: GuardrailsDraft) => GuardrailsDraft) => void = () => undefined
): Promise<RenderWithProvidersResult['renderer']> {
  const { renderer, unmount } = await renderWithProviders(
    createElement(InputGuardrailsSection, {
      draft,
      groups,
      disabled: false,
      onChange,
    })
  );
  openUnmounts.push(unmount);
  return renderer;
}

afterEach(() => {
  for (const unmount of openUnmounts.splice(0)) {
    unmount();
  }
});

describe('InputGuardrailsSection scope row', () => {
  it('states All members without a group, as a row the reader cannot press', async () => {
    const renderer = await mountSection(draftFor(null), []);

    expect(renderedText(renderer.root)).toContain(i18n.t('organizationGuardrails.applyTo'));
    expect(renderedText(renderer.root)).toContain(
      i18n.t('organizationGuardrails.applyToAllMembers')
    );
    // No pressable row carries the scope, so no tap can open a picker with
    // nothing to choose; the disclosure glyph is gone for the same reason.
    expect(
      pressableMentioning(renderer.root, i18n.t('organizationGuardrails.applyTo'))
    ).toBeUndefined();
    expect(findAll(renderer.root, 'Chevron')).toEqual([]);
    expect(h.sheetVisible).toBe(false);
  });

  it('hides the scope row with the fields when the input guardrail is off', async () => {
    // The row lives in the section's `intro`, which renders only while the
    // section's fields do. Switching the guardrail off puts nothing in scope,
    // so the row goes with the detectors instead of claiming a scope.
    const renderer = await mountSection(draftFor(null, false), []);

    expect(renderedText(renderer.root)).not.toContain(i18n.t('organizationGuardrails.applyTo'));
    expect(renderedText(renderer.root)).not.toContain(
      i18n.t('organizationGuardrails.applyToAllMembers')
    );
  });

  it('opens the group picker from the scope row when a group exists', async () => {
    const renderer = await mountSection(draftFor(null), [GROUP]);

    const row = pressableMentioning(renderer.root, i18n.t('organizationGuardrails.applyTo'));
    if (!row) {
      throw new TypeError('the scope row is not pressable');
    }
    expect(findAll(renderer.root, 'Chevron')).toHaveLength(1);
    expect(h.sheetVisible).toBe(false);

    press(row);

    expect(h.sheetVisible).toBe(true);
    const pickerText = textOf(findOne(renderer.root, 'Sheet'));
    expect(pickerText).toContain(i18n.t('organizationGuardrails.applyToAllMembers'));
    expect(pickerText).toContain(GROUP.name);
  });
});

describe('InputGuardrailsSection detectors', () => {
  it('lists prompt injection and PII, and no policy violation', async () => {
    const renderer = await mountSection(draftFor(null), []);

    const detectors = findAll(renderer.root, 'DetectorCard').map(node => textOf(node));
    expect(detectors).toHaveLength(2);
    expect(detectors[0]).toContain(i18n.t('organizationGuardrails.detector.promptInjection.label'));
    expect(detectors[1]).toContain(i18n.t('organizationGuardrails.detector.pii.label'));
    expect(detectors[1]).toContain(i18n.t('organizationGuardrails.pii.personalData.description'));
    expect(detectors[1]).toContain(i18n.t('organizationGuardrails.pii.secrets.description'));
  });

  it('offers the group choices only while PII detection is on', async () => {
    const off = await mountSection(draftFor(null), []);
    expect(findAll(off.root, 'PiiGroupsField')).toEqual([]);

    const on = await mountSection(draftFor(null, true, true), []);
    expect(findAll(on.root, 'PiiGroupsField')).toHaveLength(1);
  });

  it('toggles each group independently against the latest draft', async () => {
    let draft = draftFor(null, true, true);
    const on = await mountSection(draft, [], update => {
      draft = update(draft);
    });
    const field = findOne(on.root, 'PiiGroupsField');
    expect(field.props.groups).toEqual(['api_key', 'credentials']);
    const { onToggle } = field.props;
    if (typeof onToggle !== 'function') {
      throw new TypeError('the group field has no onToggle');
    }
    const toggle = onToggle as (group: PiiGroup) => void;
    act(() => {
      toggle('api_key');
      toggle('personal_info');
      toggle('contact_info');
    });
    expect(draft.detectors.pii.groups).toEqual(['credentials', 'personal_info', 'contact_info']);
  });
});

describe('InputGuardrailsSection Block notice', () => {
  const notice = () => i18n.t('organizationGuardrails.blockingDelayNotice');

  it('stays hidden while no detector blocks', async () => {
    const logOnly = await mountSection(draftFor(null, true, false), []);
    expect(renderedText(logOnly.root)).not.toContain(notice());

    const draft = draftFor(null);
    draft.detectors.pii = { enabled: true, action: 'log', groups: ['api_key', 'credentials'] };
    const piiLogged = await mountSection(draft, []);
    expect(renderedText(piiLogged.root)).not.toContain(notice());
  });

  it('shows under the detectors while prompt injection blocks', async () => {
    const draft = draftFor(null);
    draft.detectors.injection_attack = { enabled: true, action: 'block' };
    const renderer = await mountSection(draft, []);

    // After the cards, so choosing Block never moves the control just pressed.
    const text = textOf(renderer.root);
    expect(text).toContain(notice());
    expect(text.indexOf(notice())).toBeGreaterThan(
      text.indexOf(i18n.t('organizationGuardrails.pii.secrets.description'))
    );
  });

  it('shows while PII detection blocks', async () => {
    const renderer = await mountSection(draftFor(null, true, true), []);

    expect(renderedText(renderer.root)).toContain(notice());
  });

  it('stays hidden with the detectors while the input guardrail is off', async () => {
    const draft = draftFor(null, false, true);
    const renderer = await mountSection(draft, []);

    expect(renderedText(renderer.root)).not.toContain(notice());
  });

  it('offers no preset action', async () => {
    const renderer = await mountSection(draftFor(null), []);

    expect(findAll(renderer.root, 'Pressable').map(node => textOf(node))).not.toContain(
      'Apply Kilo Default'
    );
  });
});
