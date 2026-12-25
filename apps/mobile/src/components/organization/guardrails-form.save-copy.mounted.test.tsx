/* eslint-disable max-lines -- one mounted suite for the guardrails form: the localized save-failure line and the draft's seed, ownership, save, and clear rules share one mock harness. */
// The guardrails form's save-failure line. A known server sentence — above all
// the lapsed organization plan — becomes the localized explanation instead of
// echoing the server's English words, and an unrecognized rejection falls back
// to the surface's own failure line; a raw server sentence never shows.
//
// The sections are stubs that forward their `onChange`, the way
// `guardrails-screen.guard.mounted.test.tsx` drives the form: the subject here
// is the save-failure line above the buttons, not the editors' internals.
import { createElement, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GuardrailsForm } from './guardrails-form';
import { i18n } from '@/i18n';
import { resetLeaveSettle } from '@/lib/navigation/leave-settle';
import type * as GuardrailsConfigKey from '@/lib/organization/guardrails-config-key';
import { ORGANIZATION_TRIAL_EXPIRED_MESSAGE } from '@/lib/server-error-copy';
import {
  type GuardrailsDraft,
  type OrgGuardrails,
  toDraft,
} from '@/lib/organization/guardrails-draft';
import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

const h = vi.hoisted(() => ({
  mutateAsync: vi.fn(),
  configKeyCalls: 0,
  /** The edit callback the stubbed input section forwards to the form. */
  sectionOnChange: null as ((update: (current: GuardrailsDraft) => GuardrailsDraft) => void) | null,
  /** The draft the stubbed input section rendered, as the form holds it. */
  sectionDraft: null as GuardrailsDraft | null,
  /** Re-render the harness, so a mocked draft load can land after mount. */
  rerender: null as (() => void) | null,
  /**
   * What the durable draft answers. Both states carry `save`/`clear`: the real
   * hook writes through while it still reports `loading`, before the identity
   * or the store has answered.
   */
  formDraft: {
    kind: 'loading' as 'loading' | 'ready',
    value: null as unknown,
    save: vi.fn(),
    clear: vi.fn(),
  },
}));

vi.mock('expo-router', () => ({ usePreventRemove: () => undefined }));
vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({ userId: 'user-1', isLoading: false }),
}));
// The durable draft is the account-scoped encrypted store, which mounts its own
// providers; this suite drives the form's use of it, not the store.
vi.mock('@/lib/persist/use-form-draft', () => ({
  useFormDraft: () =>
    h.formDraft.kind === 'ready'
      ? {
          kind: 'ready',
          value: h.formDraft.value,
          save: h.formDraft.save,
          clear: h.formDraft.clear,
        }
      : { kind: 'loading', save: h.formDraft.save, clear: h.formDraft.clear },
}));
vi.mock('react-native', () => ({
  View: 'View',
  Pressable: 'Pressable',
  I18nManager: { isRTL: false },
  Platform: { OS: 'android', select: (options: { android: unknown }) => options.android },
  useColorScheme: () => 'light',
}));
vi.mock('@/lib/haptics', () => ({ selectionHaptic: () => undefined }));
vi.mock('expo-battery', () => ({
  BatteryState: { UNPLUGGED: 0, CHARGING: 1, FULL: 2 },
  useBatteryLevel: () => 1,
  useBatteryState: () => 2,
}));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'Animated.View' },
  FadeIn: { duration: () => 0 },
  FadeOut: { duration: () => 0 },
}));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(), dialog: null }),
}));
vi.mock('@/lib/hooks/use-org-settings-queries', () => ({
  useSaveOrgGuardrails: () => ({ mutateAsync: h.mutateAsync, isPending: false }),
}));
vi.mock('@/lib/organization/guardrails-config-key', async importOriginal => {
  const actual = await importOriginal<typeof GuardrailsConfigKey>();
  return {
    ...actual,
    configKey: (config: Parameters<typeof actual.configKey>[0]) => {
      h.configKeyCalls += 1;
      return actual.configKey(config);
    },
  };
});
// The real module opens the encrypted SQLCipher store, which this Node project
// cannot import; the form reads only its key helper.
vi.mock('@/lib/persist/drafts', () => ({
  orgGuardrailsFormDraftKey: (organizationId: string) => `org-guardrails-form:${organizationId}`,
}));
vi.mock('@/components/organization/guardrails-input-section', () => ({
  InputGuardrailsSection: (props: {
    draft: GuardrailsDraft;
    onChange: (update: (current: GuardrailsDraft) => GuardrailsDraft) => void;
  }) => {
    h.sectionOnChange = props.onChange;
    h.sectionDraft = props.draft;
    return createElement('InputGuardrailsSection');
  },
}));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
// The real Button renders the actions the suite presses; its spinner's motion
// read is mocked, and Text is the host stub above.
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/text', async () => {
  const { createContext } = await import('react');
  return { Text: 'Text', TextClassContext: createContext(undefined) };
});

/** The saved configuration the form starts from, in the router's output shape. */
function payload(): OrgGuardrails {
  return {
    enabled: true,
    group_id: null,
    // The defaults (`createDefaultEnkryptInputDetectors` in web-shared):
    // the configuration the router answers for an organization that never
    // saved guardrails.
    detectors: {
      injection_attack: { enabled: true, action: 'log' },
      pii: { enabled: false, action: 'log', groups: ['api_key', 'credentials'] },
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
    output: {
      enabled: false,
      detectors: {
        pii: { enabled: false, action: 'block', groups: ['api_key', 'credentials'] },
        toxicity: { enabled: false, action: 'block' },
        nsfw: { enabled: false, action: 'block' },
        bias: { enabled: false, action: 'log' },
        keyword_detector: { enabled: false, action: 'block', banned_keywords: [] },
        topic_detector: { enabled: false, action: 'block', topic: [] },
        policy_violation: {
          enabled: false,
          action: 'block',
          format: 'rules',
          policy_text: '',
          rules: [],
        },
      },
    },
    output_available: false,
    invalid_saved_detectors: false,
    invalid_saved_output_detectors: false,
    groups: [],
  };
}

type WidgetProps = Record<string, unknown>;

type TestNode = {
  type: unknown;
  props: WidgetProps;
  findAll(predicate: (node: TestNode) => boolean): TestNode[];
};

/** The strings a node's Text descendants render, by `children` prop. */
function textOf(node: TestNode): string {
  const parts: string[] = [];
  const visit = (value: unknown): void => {
    if (value === null || value === undefined || typeof value === 'boolean') {
      return;
    }
    if (typeof value === 'string' || typeof value === 'number') {
      parts.push(String(value));
      return;
    }
    if (Array.isArray(value)) {
      for (const child of value) {
        visit(child);
      }
      return;
    }
    // A React element carries its own text one level down.
    if (typeof value === 'object' && 'props' in value) {
      visit((value as { props: { children?: unknown } }).props.children);
    }
  };
  visit((node.props as WidgetProps).children);
  return parts.join(' ').replaceAll(/\s+/g, ' ').trim();
}

function findAll(root: TestNode, type: string): TestNode[] {
  return root.findAll(node => typeof node.type === 'string' && node.type === type);
}

/** The status line the form paints above its buttons. */
function statusText(root: TestNode): string | undefined {
  const status = findAll(root, 'AccessibleStatus')[0];
  if (!status) {
    return undefined;
  }
  const message = (status.props as WidgetProps).message;
  return typeof message === 'string' ? message : undefined;
}

function pressLabelledButton(root: TestNode, label: string): void {
  const node = findAll(root, 'Pressable').find(candidate => textOf(candidate) === label);
  if (!node) {
    throw new Error(`no button labelled ${label}`);
  }
  act(() => {
    ((node.props as WidgetProps).onPress as () => void)();
  });
}

/** Renderers each test left open; a failing assertion still releases its tree. */
const openUnmounts: (() => void)[] = [];

/** One detector edit, so the form is dirty and its save is armed. */
function editInputToggle(): void {
  const onChange = h.sectionOnChange;
  if (!onChange) {
    throw new Error('the input section did not render');
  }
  act(() => {
    onChange(current => ({ ...current, inputEnabled: !current.inputEnabled }));
  });
}

/** Settle the save's promise chain, then let the failure paint. */
async function pressSave(renderer: { root: TestNode }): Promise<void> {
  editInputToggle();
  pressLabelledButton(renderer.root, i18n.t('common.save'));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** The draft the form holds for its server payload, before any edit. */
function serverDraft(): GuardrailsDraft {
  const data = payload();
  return toDraft({
    enabled: data.enabled,
    group_id: data.group_id,
    detectors: data.detectors,
  });
}

async function mountForm(refusedMessage: string) {
  h.mutateAsync.mockReset();
  h.mutateAsync.mockRejectedValue(
    Object.assign(new Error(refusedMessage), {
      data: { code: 'FORBIDDEN', message: refusedMessage },
    })
  );
  function Harness() {
    const [data] = useState(() => payload());
    const [, setRevision] = useState(0);
    h.rerender = () => {
      setRevision(revision => revision + 1);
    };
    // The screen hands the form the reader's role; this harness passes the money
    // role, because this surface's subject is the refusal copy a billing role
    // reads and no billing step is rendered here.
    return createElement(GuardrailsForm, { organizationId: 'org-1', canManageBilling: true, data });
  }
  const { renderer, unmount } = await renderWithProviders(createElement(Harness));
  openUnmounts.push(unmount);
  return renderer;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.configKeyCalls = 0;
  resetLeaveSettle();
  h.mutateAsync.mockReset();
  h.sectionOnChange = null;
  h.sectionDraft = null;
  h.rerender = null;
  h.formDraft.kind = 'loading';
  h.formDraft.value = null;
});

afterEach(() => {
  for (const unmount of openUnmounts.splice(0)) {
    unmount();
  }
});

describe('GuardrailsForm save copy', () => {
  it('shows the localized trial-ended line for the lapsed-plan refusal', async () => {
    const renderer = await mountForm(ORGANIZATION_TRIAL_EXPIRED_MESSAGE);
    await pressSave(renderer);

    // The form renders no billing step beside the failure line, so even the
    // role that can change the plan reads the sentence that names the
    // destination instead of one that claims an owner must act.
    expect(statusText(renderer.root)).toBe(i18n.t('common.organizationTrialEndedBillingAtKiloAi'));
  });

  it('falls back to the status-failed line for an unrecognized refusal', async () => {
    const renderer = await mountForm('Failed to update guardrails');
    await pressSave(renderer);

    expect(statusText(renderer.root)).toBe(i18n.t('organizationGuardrails.statusFailed'));
  });
});

describe('GuardrailsForm rendering', () => {
  it('keeps the server key memoized across edits and unrelated renders', async () => {
    await mountForm('refused');
    h.configKeyCalls = 0;

    editInputToggle();
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      h.rerender?.();
      await Promise.resolve();
    });

    expect(h.configKeyCalls).toBe(0);
  });
});

describe('GuardrailsForm durable draft', () => {
  it('seeds an untouched form from the stored draft', async () => {
    const stored = { ...serverDraft(), inputEnabled: false };
    h.formDraft.kind = 'ready';
    h.formDraft.value = stored;

    await mountForm('refused');
    await act(async () => {
      await Promise.resolve();
    });

    expect(h.sectionDraft).toEqual(stored);
    // Nothing was typed, so nothing is written back over the restored draft.
    expect(h.formDraft.save).not.toHaveBeenCalled();
  });

  it('keeps an edit made before the stored draft lands', async () => {
    await mountForm('refused');
    const onChange = h.sectionOnChange;
    if (!onChange) {
      throw new Error('the input section did not render');
    }
    act(() => {
      onChange(current => ({ ...current, groupId: 'group-1' }));
    });

    // The hook writes through while it still reports `loading`, so the edit
    // reached the store before the load settled.
    expect(h.formDraft.save).toHaveBeenCalledWith(expect.objectContaining({ groupId: 'group-1' }));

    // The load settles after the edit: the person's change wins.
    h.formDraft.kind = 'ready';
    h.formDraft.value = { ...serverDraft(), inputEnabled: false };
    await act(async () => {
      h.rerender?.();
      await Promise.resolve();
    });

    expect(h.sectionDraft).toEqual({ ...serverDraft(), groupId: 'group-1' });
  });

  it('clears the stored draft when a save settles before the draft answers', async () => {
    const renderer = await mountForm('refused');
    h.mutateAsync.mockReset();
    h.mutateAsync.mockResolvedValue({ ...payload(), enabled: false });

    await pressSave(renderer);

    expect(h.formDraft.clear).toHaveBeenCalledTimes(1);
  });

  it('clears the stored draft on Cancel before the draft answers', async () => {
    const renderer = await mountForm('refused');

    editInputToggle();
    pressLabelledButton(renderer.root, i18n.t('common.cancel'));

    expect(h.formDraft.clear).toHaveBeenCalledTimes(1);
  });

  it('saves the whole draft on every edit', async () => {
    h.formDraft.kind = 'ready';
    h.formDraft.value = null;
    await mountForm('refused');

    editInputToggle();

    expect(h.formDraft.save).toHaveBeenCalledTimes(1);
    expect(h.formDraft.save.mock.calls[0]?.[0]).toEqual({
      ...serverDraft(),
      inputEnabled: false,
    });
  });

  it('clears the stored draft once a save settles', async () => {
    h.formDraft.kind = 'ready';
    h.formDraft.value = null;
    const renderer = await mountForm('refused');
    h.mutateAsync.mockReset();
    h.mutateAsync.mockResolvedValue({ ...payload(), enabled: false });

    await pressSave(renderer);

    expect(h.formDraft.clear).toHaveBeenCalledTimes(1);
  });
});
