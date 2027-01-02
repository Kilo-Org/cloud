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
import {
  findLabelledButton,
  pressLabelledButton,
  serverGuardrails,
  statusText,
  type TestNode,
} from './guardrails-form.mounted.test-helpers';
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
  /** Replace the server response the harness hands the form. */
  setData: null as ((data: OrgGuardrails) => void) | null,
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

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** The draft the form holds for its server settings, before any edit. */
function serverDraft(): GuardrailsDraft {
  const data = serverGuardrails();
  return toDraft(
    {
      enabled: data.enabled,
      group_id: data.group_id,
      detectors: data.detectors,
    },
    data.version
  );
}

async function mountForm(
  refusedMessage: string,
  options: {
    data?: OrgGuardrails;
    onReload?: () => Promise<OrgGuardrails | undefined>;
  } = {}
) {
  h.mutateAsync.mockReset();
  h.mutateAsync.mockRejectedValue(
    Object.assign(new Error(refusedMessage), {
      data: { code: 'FORBIDDEN', message: refusedMessage },
    })
  );
  const initialData = options.data ?? serverGuardrails();
  function Harness() {
    const [data, setData] = useState(() => initialData);
    const [, setRevision] = useState(0);
    h.rerender = () => {
      setRevision(revision => revision + 1);
    };
    h.setData = setData;
    // The screen hands the form the reader's role; this harness passes the money
    // role, because this surface's subject is the refusal copy a billing role
    // reads and no billing step is rendered here.
    return createElement(GuardrailsForm, {
      organizationId: 'org-1',
      canManageBilling: true,
      data,
      ...(options.onReload ? { onReload: options.onReload } : {}),
    });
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
  h.setData = null;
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
    h.mutateAsync.mockResolvedValue({ ...serverGuardrails(), enabled: false });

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
    h.mutateAsync.mockResolvedValue({ ...serverGuardrails(), enabled: false });

    await pressSave(renderer);

    expect(h.formDraft.clear).toHaveBeenCalledTimes(1);
  });

  it('sends the version its draft was based on', async () => {
    h.formDraft.kind = 'ready';
    h.formDraft.value = null;
    const renderer = await mountForm('refused');
    h.mutateAsync.mockReset();
    h.mutateAsync.mockResolvedValue(serverGuardrails());

    await pressSave(renderer);

    expect(h.mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ expected_version: serverGuardrails().version })
    );
  });

  it('keeps a restored draft based on the version it was stored with', async () => {
    const olderVersion = '1'.repeat(64);
    h.formDraft.kind = 'ready';
    h.formDraft.value = { ...serverDraft(), inputEnabled: false, version: olderVersion };
    const renderer = await mountForm('refused');
    h.mutateAsync.mockReset();
    await act(async () => {
      await Promise.resolve();
    });

    expect(statusText(renderer.root)).toBe(i18n.t('prReview.mutationError.conflict'));

    // The stale draft cannot overwrite the newer server settings.
    pressLabelledButton(renderer.root, i18n.t('common.save'));
    await act(async () => {
      await Promise.resolve();
    });
    expect(h.mutateAsync).not.toHaveBeenCalled();
  });

  it('treats a stored draft without a version as stale until reload', async () => {
    const { version: _version, ...legacyDraft } = serverDraft();
    h.formDraft.kind = 'ready';
    h.formDraft.value = { ...legacyDraft, inputEnabled: false };
    const renderer = await mountForm('refused');
    await flush();

    expect(statusText(renderer.root)).toBe(i18n.t('prReview.mutationError.conflict'));
    expect(findLabelledButton(renderer.root, i18n.t('common.refresh'))).toBeDefined();

    h.mutateAsync.mockReset();
    h.mutateAsync.mockResolvedValue(serverGuardrails());
    pressLabelledButton(renderer.root, i18n.t('common.save'));
    await flush();
    expect(h.mutateAsync).not.toHaveBeenCalled();
  });

  it('keeps the draft and reports the conflict when the server version moved', async () => {
    h.formDraft.kind = 'ready';
    h.formDraft.value = null;
    const renderer = await mountForm('refused');
    h.mutateAsync.mockReset();
    h.mutateAsync.mockRejectedValue(
      Object.assign(new Error('AI Guardrails changed since you loaded them.'), {
        data: { code: 'CONFLICT' },
      })
    );

    await pressSave(renderer);

    expect(statusText(renderer.root)).toBe(i18n.t('prReview.mutationError.conflict'));
    expect(h.formDraft.clear).not.toHaveBeenCalled();
  });
});

describe('GuardrailsForm reload', () => {
  const olderVersion = '1'.repeat(64);
  const newerVersion = '2'.repeat(64);

  function staleDraft(): GuardrailsDraft {
    return { ...serverDraft(), inputEnabled: false, version: olderVersion };
  }

  function newerSnapshot(): OrgGuardrails {
    return { ...serverGuardrails(), enabled: false, version: newerVersion };
  }

  it('adopts the latest snapshot, clears storage, and saves against its version', async () => {
    h.formDraft.kind = 'ready';
    h.formDraft.value = staleDraft();
    const latest = newerSnapshot();
    const onReload = vi.fn(() => Promise.resolve(latest));
    const renderer = await mountForm('refused', { onReload });
    await flush();
    expect(statusText(renderer.root)).toBe(i18n.t('prReview.mutationError.conflict'));
    expect(findLabelledButton(renderer.root, i18n.t('common.refresh'))).toBeDefined();

    pressLabelledButton(renderer.root, i18n.t('common.refresh'));
    await flush();

    expect(onReload).toHaveBeenCalledTimes(1);
    expect(findLabelledButton(renderer.root, i18n.t('common.refresh'))).toBeUndefined();
    expect(statusText(renderer.root)).not.toBe(i18n.t('prReview.mutationError.conflict'));
    expect(h.sectionDraft).toEqual(
      toDraft(
        { enabled: latest.enabled, group_id: latest.group_id, detectors: latest.detectors },
        latest.version
      )
    );
    expect(h.formDraft.clear).toHaveBeenCalledTimes(1);

    h.mutateAsync.mockReset();
    h.mutateAsync.mockResolvedValue(latest);
    editInputToggle();
    pressLabelledButton(renderer.root, i18n.t('common.save'));
    await flush();
    expect(h.mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ expected_version: newerVersion })
    );
  });

  it('keeps edits made while a reload is in flight', async () => {
    h.formDraft.kind = 'ready';
    h.formDraft.value = staleDraft();
    let resolveReload: ((value: OrgGuardrails) => void) | undefined = undefined;
    const onReload = vi.fn(
      () =>
        new Promise<OrgGuardrails>(resolve => {
          resolveReload = resolve;
        })
    );
    const renderer = await mountForm('refused', { onReload });
    await flush();

    pressLabelledButton(renderer.root, i18n.t('common.refresh'));
    await flush();
    editInputToggle();
    await act(async () => {
      resolveReload?.(newerSnapshot());
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(h.sectionDraft).toEqual({ ...staleDraft(), inputEnabled: true });
    expect(h.sectionDraft?.version).toBe(olderVersion);
    expect(h.formDraft.clear).not.toHaveBeenCalled();
    expect(findLabelledButton(renderer.root, i18n.t('common.refresh'))).toBeDefined();
  });

  it('ignores a newer prop while a save is in flight and keeps the save result', async () => {
    let resolveSave: ((value: OrgGuardrails) => void) | undefined = undefined;
    const renderer = await mountForm('refused');
    h.mutateAsync.mockReset();
    h.mutateAsync.mockImplementationOnce(
      () =>
        new Promise<OrgGuardrails>(resolve => {
          resolveSave = resolve;
        })
    );
    const latest = newerSnapshot();
    editInputToggle();
    pressLabelledButton(renderer.root, i18n.t('common.save'));
    expect(h.mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ expected_version: serverGuardrails().version })
    );

    await act(async () => {
      h.setData?.(latest);
      await Promise.resolve();
    });
    expect(findLabelledButton(renderer.root, i18n.t('common.refresh'))).toBeUndefined();
    expect(statusText(renderer.root)).not.toBe(i18n.t('prReview.mutationError.conflict'));

    await act(async () => {
      resolveSave?.(latest);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(findLabelledButton(renderer.root, i18n.t('common.refresh'))).toBeUndefined();
    expect(statusText(renderer.root)).not.toBe(i18n.t('prReview.mutationError.conflict'));
    expect(h.sectionDraft?.version).toBe(newerVersion);
    expect(h.formDraft.clear).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['returns no snapshot', (): Promise<OrgGuardrails | undefined> => Promise.resolve(undefined)],
    ['rejects', (): Promise<OrgGuardrails | undefined> => Promise.reject(new Error('offline'))],
  ])('keeps the stale draft when the reload %s', async (_case, onReload) => {
    h.formDraft.kind = 'ready';
    h.formDraft.value = staleDraft();
    const renderer = await mountForm('refused', { onReload });
    await flush();

    pressLabelledButton(renderer.root, i18n.t('common.refresh'));
    await flush();

    expect(statusText(renderer.root)).toBe(i18n.t('prReview.mutationError.conflict'));
    expect(findLabelledButton(renderer.root, i18n.t('common.refresh'))).toBeDefined();
    expect(h.sectionDraft).toEqual(staleDraft());
    expect(h.formDraft.clear).not.toHaveBeenCalled();
  });

  it('keeps conflict state when the automatic refresh after a conflict fails', async () => {
    h.formDraft.kind = 'ready';
    h.formDraft.value = null;
    const onReload = vi.fn((): Promise<OrgGuardrails | undefined> =>
      Promise.reject(new Error('offline'))
    );
    const renderer = await mountForm('refused', { onReload });
    h.mutateAsync.mockReset();
    h.mutateAsync.mockRejectedValue(
      Object.assign(new Error('AI Guardrails changed since you loaded them.'), {
        data: { code: 'CONFLICT' },
      })
    );

    await pressSave(renderer);
    await flush();

    expect(onReload).toHaveBeenCalledTimes(1);
    expect(statusText(renderer.root)).toBe(i18n.t('prReview.mutationError.conflict'));
  });
});
