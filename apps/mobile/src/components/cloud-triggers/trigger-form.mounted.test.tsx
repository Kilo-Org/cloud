/* eslint-disable max-lines -- the activation, target and chat-picker cases share one form harness. */
/**
 * The create form's activation switch and the prompt beside it.
 *
 * The prompt is an uncontrolled field: it keeps the value it mounted with until
 * the person types. Switching activation rewrites the draft's prompt to the
 * other activation's default, so the field must remount on that default or the
 * form submits text the person never saw. The field stand-in here reproduces
 * that contract — it keeps its mount value and ignores later `defaultValue`
 * changes — and the suite reads what the field shows, not the draft.
 */

import { createElement, type ElementType, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import {
  createTriggerDraft,
  defaultPrompt,
  type TriggerDraft,
} from '@/lib/cloud-triggers/trigger-draft';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { TriggerFormBasics } from './trigger-form-basics';
import { TriggerFormBehaviour } from './trigger-form-behaviour';

// The scheduled fields' base direction comes from `ltrValueTextStyle`, which
// reads the interface direction; hoisted so a test can flip it per render.
const i18nManager = vi.hoisted(() => ({ isRTL: false }));

vi.mock('react-native', () => ({
  I18nManager: i18nManager,
  Pressable: 'Pressable',
  Switch: 'Switch',
  TextInput: 'TextInput',
  View: 'View',
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({ ChevronDown: 'ChevronDown' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#6f6a61' }),
}));
vi.mock('@/components/ui/form-field', async () => {
  // `vi.mock` factories hoist above this file's imports, so the factory loads
  // React itself instead of closing over the top-level import.
  const { createElement: h, useState: useMountValue } = await import('react');
  return {
    // Mount value only, like the real uncontrolled field: a later `defaultValue`
    // must not move what is on screen.
    FormField: (props: { label: string; defaultValue?: string; onChangeText?: unknown }) => {
      const [shownValue] = useMountValue(props.defaultValue ?? '');
      return h('FormField', { ...props, shownValue });
    },
  };
});
vi.mock('@/components/ui/segmented-control', async () => {
  // Hoisted factory: see the note on the form-field mock above.
  const { createElement: h } = await import('react');
  return {
    SegmentedControl: (props: {
      options: readonly { value: string; label: string }[];
      onChange: (value: string) => void;
    }) =>
      h(
        'SegmentedControl',
        null,
        props.options.map(option =>
          h('Segment', {
            key: option.value,
            value: option.value,
            label: option.label,
            onPress: () => {
              props.onChange(option.value);
            },
          })
        )
      ),
  };
});
vi.mock('./trigger-form-rows', () => ({
  TriggerSelectRow: 'TriggerSelectRow',
  TriggerSwitchRow: 'TriggerSwitchRow',
}));
vi.mock('@/components/profiles/repo-picker-sheet', () => ({ RepoPickerSheet: 'RepoPickerSheet' }));
vi.mock('./trigger-chat-picker-sheet', () => ({
  TriggerChatPickerSheet: 'TriggerChatPickerSheet',
}));
vi.mock('@/lib/cloud-triggers/use-trigger-options', () => ({
  useTriggerRepositories: () => ({
    repositories: [],
    isLoading: false,
    isError: false,
    error: undefined,
    refetch: vi.fn(),
  }),
  useTriggerEnvironments: () => ({
    environments: [],
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
  useTriggerProfiles: () => ({
    profiles: [],
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
  useTriggerChatTargets: () => ({
    chats: [
      {
        id: 'workspace_00000000-0000-4000-8000-000000000001',
        title: 'Investigate the flaky deploy',
        workspaceName: 'kilo/cloud',
      },
    ],
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
}));

const FIELD = 'FormField' as ElementType;
const SEGMENT = 'Segment' as ElementType;
const CHAT_TARGET = 'TriggerChatPickerSheet' as ElementType;
const CHAT_ID = 'workspace_00000000-0000-4000-8000-000000000001';

let renderer: ReactTestRenderer | undefined = undefined;

type HarnessOptions = Readonly<{
  organizationId?: string;
  initial?: Partial<TriggerDraft>;
}>;

/** The two form blocks, driven by the same state a create screen holds. */
function CreateFormHarness({ organizationId, initial }: HarnessOptions = {}) {
  const [draft, setDraft] = useState<TriggerDraft>(() => ({
    ...createTriggerDraft('UTC'),
    ...initial,
  }));
  return createElement(
    'View',
    null,
    createElement(TriggerFormBasics, {
      mode: 'create',
      organizationId,
      draft,
      problems: {},
      onDraftChange: setDraft,
      repositoryPickerOpen: false,
      onRepositoryPickerOpenChange: () => {
        // no picker in this harness
      },
    }),
    createElement(TriggerFormBehaviour, {
      mode: 'create',
      organizationId,
      draft,
      problems: {},
      authConfigured: false,
      secretResetKey: 0,
      onDraftChange: setDraft,
    })
  );
}

async function mount(options: HarnessOptions = {}): Promise<ReactTestRenderer['root']> {
  const view = await renderWithProviders(createElement<HarnessOptions>(CreateFormHarness, options));
  renderer = view.renderer;
  return view.renderer.root;
}

function promptField(root: ReactTestRenderer['root']) {
  const found = root.findAll(node => Object.is(node.type, FIELD) && node.props.label === 'Prompt');
  const [only] = found;
  if (!only || found.length !== 1) {
    throw new Error(`expected one Prompt field, found ${found.length}`);
  }
  return only;
}

function pressActivation(root: ReactTestRenderer['root'], value: string): void {
  pressSegment(root, value);
}

function pressSegment(root: ReactTestRenderer['root'], value: string): void {
  const segment = root.findAll(node => Object.is(node.type, SEGMENT) && node.props.value === value);
  const [only] = segment;
  if (!only || segment.length !== 1) {
    throw new Error(`expected one ${value} segment, found ${segment.length}`);
  }
  act(() => {
    (only.props.onPress as () => void)();
  });
}

function formField(root: ReactTestRenderer['root'], label: string) {
  return root.findAll(node => Object.is(node.type, FIELD) && node.props.label === label);
}

function typePrompt(root: ReactTestRenderer['root'], value: string): void {
  act(() => {
    (promptField(root).props.onChangeText as (value: string) => void)(value);
  });
}

/** The one field a scheduled form labels with `key`. */
function scheduledField(root: ReactTestRenderer['root'], key: string) {
  const found = root.findAll(
    node => Object.is(node.type, FIELD) && node.props.label === i18n.t(key)
  );
  const [only] = found;
  if (!only || found.length !== 1) {
    throw new Error(`expected one ${key} field, found ${found.length}`);
  }
  return only;
}

afterEach(() => {
  act(() => {
    renderer?.unmount();
  });
  renderer = undefined;
  i18nManager.isRTL = false;
});

describe('trigger create form prompt', () => {
  it('shows the scheduled default after switching activation', async () => {
    const root = await mount();
    expect(promptField(root).props.shownValue).toBe(defaultPrompt('webhook'));

    pressActivation(root, 'scheduled');

    expect(promptField(root).props.shownValue).toBe(defaultPrompt('scheduled'));
  });

  it('keeps a typed prompt across an activation switch', async () => {
    const root = await mount();
    typePrompt(root, 'Summarise the payload for me.');

    pressActivation(root, 'scheduled');

    expect(promptField(root).props.shownValue).toBe('Summarise the payload for me.');
  });
});

describe('trigger create form existing chat target', () => {
  it('switches to an existing chat with a compact chat ID field and isolated helper text', async () => {
    const root = await mount({
      initial: {
        repository: 'kilo/org',
        environmentId: 'env-1',
        bodySchemaJson: '{"type":"object"}',
      },
    });
    pressSegment(root, 'cloud_agent_chat');

    const chatIdFields = formField(root, i18n.t('cloudAgent.triggers.chatIdLabel'));
    expect(chatIdFields).toHaveLength(1);
    expect(
      root.findAll(
        node =>
          Object.is(node.type, 'Pressable') &&
          node.props.accessibilityLabel === i18n.t('common.repository')
      )
    ).toHaveLength(0);
    expect(formField(root, i18n.t('cloudAgent.triggers.fieldBodySchema'))).toHaveLength(0);
    const chatField = chatIdFields[0];
    if (!chatField) {
      throw new Error('missing the chat id field');
    }
    expect(String(chatField.props.className)).toContain('pl-2');
    expect(String(chatField.props.className)).toContain('pr-2');
    expect(String(chatField.props.className)).toContain('text-xs');
    expect(chatField.props.style).toEqual({ direction: 'ltr', writingDirection: 'ltr' });
    expect(i18n.t('cloudAgent.triggers.existingChatHelp')).toContain('\u2066workspace_\u2069');
    expect(
      root.findAll(node => Object.is(node.type, 'Text')).map(node => node.props.children)
    ).toContain(i18n.t('cloudAgent.triggers.existingChatHelp'));
  });

  it('remounts the chat ID field with the picked chat', async () => {
    const root = await mount();
    pressSegment(root, 'cloud_agent_chat');
    const recentChats = root
      .findAll(
        node =>
          Object.is(node.type, 'Pressable') &&
          node.props.accessibilityLabel === i18n.t('cloudAgent.triggers.recentChats')
      )
      .at(0);
    if (!recentChats) {
      throw new Error('missing the recent chats picker');
    }
    act(() => {
      (recentChats.props.onPress as () => void)();
    });
    const sheet = root.findAll(node => Object.is(node.type, CHAT_TARGET)).at(0);
    if (!sheet) {
      throw new Error('missing the chat picker sheet');
    }
    expect(sheet.props.chats).toHaveLength(1);
    act(() => {
      (sheet.props.onSelect as (chat: { id: string }) => void)({ id: CHAT_ID });
    });
    const chatField = formField(root, i18n.t('cloudAgent.triggers.chatIdLabel')).at(0);
    expect(chatField?.props.shownValue).toBe(CHAT_ID);
  });

  it('forces creator execution and webhook auth for an organization chat target', async () => {
    const root = await mount({
      organizationId: 'org-1',
      initial: { profileId: 'org-profile', authEnabled: false, runAsCreator: false },
    });
    pressSegment(root, 'cloud_agent_chat');

    const row = (title: string) =>
      root.findAll(node => Object.is(node.type, 'TriggerSwitchRow') && node.props.title === title);
    expect(row(i18n.t('cloudAgent.triggers.runAsCreator')).at(0)?.props).toMatchObject({
      value: true,
      disabled: true,
    });
    expect(row(i18n.t('cloudAgent.triggers.authTitle')).at(0)?.props).toMatchObject({
      value: true,
      disabled: true,
    });
    expect(formField(root, i18n.t('cloudAgent.triggers.authHeaderLabel'))).toHaveLength(1);
  });
});

describe('trigger create form cron direction', () => {
  it('pins the cron field left to right in a left-to-right interface', async () => {
    const root = await mount();
    pressActivation(root, 'scheduled');

    expect(scheduledField(root, 'cloudAgent.triggers.fieldCron').props.style).toEqual({
      direction: 'ltr',
      writingDirection: 'ltr',
    });
  });

  it('keeps it left to right with the interface alignment in a right-to-left interface', async () => {
    i18nManager.isRTL = true;
    try {
      const root = await mount();
      pressActivation(root, 'scheduled');

      expect(scheduledField(root, 'cloudAgent.triggers.fieldCron').props.style).toEqual({
        direction: 'ltr',
        writingDirection: 'ltr',
        textAlign: 'right',
      });
    } finally {
      i18nManager.isRTL = false;
    }
  });
});
