import { type zipSync as ZipSync } from 'fflate';
import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ProfileConfigImportSheet } from '@/components/profiles/profile-config-import-sheet';
import { act, type ReactTestInstance } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

const h = vi.hoisted(() => ({
  previewMutateAsync: vi.fn(),
  applyMutateAsync: vi.fn(),
  confirm: vi.fn(),
  duringZip: null as (() => void) | null,
  zipCalls: 0,
}));

vi.mock('fflate', async importOriginal => {
  const actual = await importOriginal<{ zipSync: typeof ZipSync }>();
  return {
    ...actual,
    zipSync: (...args: Parameters<typeof actual.zipSync>) => {
      h.zipCalls += 1;
      h.duringZip?.();
      return actual.zipSync(...args);
    },
  };
});
vi.mock('react-native', () => ({
  ScrollView: 'ScrollView',
  View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('sonner-native', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock('@/components/agents/session-page-sheet', () => ({ SessionPageSheet: 'SessionPageSheet' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({
    confirm: (request: unknown) => {
      h.confirm(request);
    },
    dialog: null,
  }),
}));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/icons', () => ({ ClipboardPaste: 'ClipboardPaste' }));
vi.mock('@/components/ui/row-frame', () => ({ RowFrame: 'RowFrame' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-trailing', () => ({ renderRowTrailing: () => null }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-config-import-mutations', () => ({
  useConfigImportMutations: () => ({
    previewConfigImport: { mutateAsync: h.previewMutateAsync },
    applyConfigImport: { mutateAsync: h.applyMutateAsync },
  }),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#000000' }),
}));

const PREVIEW_RESULT = {
  agents: {
    added: [{ id: 'a1', item: { slug: 'reviewer' } }],
    changed: [],
  },
  commands: { added: [], changed: [] },
  skills: { added: [], changed: [] },
  instructions: { added: [], changed: [] },
  issues: [],
};

function findOne(root: ReactTestInstance, type: string): ReactTestInstance {
  const node = root.findAll(candidate => candidate.type === type)[0];
  if (node === undefined) {
    throw new Error(`${type} was not rendered`);
  }
  return node;
}

function enterText(root: ReactTestInstance, value: string): void {
  act(() => {
    (findOne(root, 'FormField').props.onChangeText as (next: string) => void)(value);
  });
}

function pressDone(root: ReactTestInstance): void {
  act(() => {
    (findOne(root, 'SheetHeader').props.onDone as () => void)();
  });
}

function doneDisabled(root: ReactTestInstance): boolean {
  return findOne(root, 'SheetHeader').props.doneDisabled === true;
}

async function flushMacrotask(): Promise<void> {
  await act(async () => {
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
  });
}

function mountSheet() {
  return renderWithProviders(
    createElement(ProfileConfigImportSheet, {
      profileId: 'profile-1',
      onClose: vi.fn<() => void>(),
    })
  );
}

beforeEach(() => {
  h.previewMutateAsync.mockReset();
  h.previewMutateAsync.mockResolvedValue(PREVIEW_RESULT);
  h.duringZip = null;
  h.zipCalls = 0;
});

describe('ProfileConfigImportSheet preview', () => {
  it('enters the previewing state before archive packaging runs and ignores re-entrant taps', async () => {
    const mounted = await mountSheet();
    const { renderer } = mounted;
    enterText(renderer.root, '{"agent":{"review":{}}}');

    let busyDuringZip: boolean | null = null;
    h.duringZip = () => {
      busyDuringZip = doneDisabled(renderer.root);
    };

    pressDone(renderer.root);
    expect(doneDisabled(renderer.root)).toBe(true);
    expect(h.zipCalls).toBe(0);

    // A second tap while packaging is pending must not start another run.
    pressDone(renderer.root);
    expect(h.zipCalls).toBe(0);

    await flushMacrotask();
    await waitFor(() => h.previewMutateAsync.mock.calls.length === 1);

    expect(busyDuringZip).toBe(true);
    expect(h.zipCalls).toBe(1);
    expect(h.previewMutateAsync).toHaveBeenCalledTimes(1);
    expect(h.previewMutateAsync.mock.calls[0]?.[0]).toMatchObject({ profileId: 'profile-1' });
    await waitFor(() => !doneDisabled(renderer.root));
    mounted.unmount();
  });

  it('skips the preview call when the sheet unmounts while packaging', async () => {
    const mounted = await mountSheet();
    enterText(mounted.renderer.root, '{"agent":{"review":{}}}');
    pressDone(mounted.renderer.root);

    mounted.unmount();
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });

    expect(h.zipCalls).toBe(1);
    expect(h.previewMutateAsync).not.toHaveBeenCalled();
  });

  it('shows a refused preview and returns to idle', async () => {
    h.previewMutateAsync.mockRejectedValueOnce(new Error('Invalid config'));
    const mounted = await mountSheet();
    const { renderer } = mounted;
    enterText(renderer.root, '{"agent":{"review":{}}}');
    pressDone(renderer.root);

    await flushMacrotask();
    await waitFor(() => h.previewMutateAsync.mock.calls.length === 1);
    await flushMacrotask();

    await waitFor(() =>
      renderer.root
        .findAll(node => (node.type as string) === 'AccessibleStatus')
        .some(node => node.props.message === 'Invalid config')
    );
    await waitFor(() => !doneDisabled(renderer.root));
    mounted.unmount();
  });
});
