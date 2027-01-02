import { type zipSync as ZipSync } from 'fflate';
import { createElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ProfileConfigImportSheet } from '@/components/profiles/profile-config-import-sheet';
import { act, type ReactTestInstance } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

const h = vi.hoisted(() => ({
  previewMutateAsync: vi.fn(),
  applyMutateAsync: vi.fn(),
  toastSuccess: vi.fn(),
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
  toast: { success: h.toastSuccess, error: vi.fn() },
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
vi.mock('@/components/ui/row-trailing', async () => {
  const { createElement: makeElement } = await import('react');
  return {
    renderRowTrailing: (spec: { onValueChange?: (value: boolean) => void }) =>
      spec.onValueChange === undefined ? null : makeElement('SectionSwitch', spec),
  };
});
vi.mock('@/components/ui/section', async () => {
  const { createElement: makeElement } = await import('react');
  return {
    Section: (props: { label?: string; notice?: ReactNode; children?: ReactNode }) =>
      makeElement('Section', { label: props.label }, props.notice, props.children),
  };
});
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

const CHANGED_PREVIEW = {
  agents: { added: [], changed: [] },
  commands: {
    added: [],
    changed: [
      {
        id: 'release',
        before: { name: 'release', enabled: false },
        after: { name: 'release', enabled: true },
        changes: [
          { field: 'enabled', before: false, after: true },
          { field: 'template', before: 'npm test', after: 'npm run test' },
        ],
      },
      {
        id: 'deploy',
        before: { name: 'deploy', enabled: false },
        after: { name: 'deploy', enabled: true },
        changes: [{ field: 'enabled', before: false, after: true }],
      },
      {
        id: 'many',
        before: { name: 'many', enabled: true },
        after: { name: 'many', enabled: true },
        changes: Array.from({ length: 10 }, (_, index) => ({
          field: `field${String(index)}`,
          before: `old${String(index)}`,
          after: `new${String(index)}`,
        })),
      },
    ],
  },
  skills: {
    added: [],
    changed: [
      {
        id: 'notes',
        before: { name: 'notes', enabled: false },
        after: { name: 'notes', enabled: true },
        changes: [{ field: 'enabled', before: false, after: true }],
      },
    ],
  },
  instructions: { added: [], changed: [] },
  issues: [],
};

const OVERWRITE_PREVIEW = {
  agents: { added: [], changed: [] },
  commands: {
    added: [],
    changed: [
      {
        id: 'deploy',
        before: { name: 'deploy', enabled: true },
        after: { name: 'deploy', enabled: true, template: 'npm test' },
        changes: [{ field: 'template', before: 'npm run test', after: 'npm test' }],
      },
    ],
  },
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

function pressButton(root: ReactTestInstance, label: string): void {
  const node = root
    .findAll(candidate => (candidate.type as string) === 'Button')
    .find(candidate => candidate.findAll(child => child.props.children === label).length > 0);
  if (node === undefined) {
    throw new Error(`${label} button was not rendered`);
  }
  act(() => {
    (node.props.onPress as () => void)();
  });
}

function doneDisabled(root: ReactTestInstance): boolean {
  return findOne(root, 'SheetHeader').props.doneDisabled === true;
}

function findRowFrame(root: ReactTestInstance, title: string): ReactTestInstance {
  const row = root
    .findAll(node => (node.type as string) === 'RowFrame')
    .find(node => node.props.title === title);
  if (row === undefined) {
    throw new Error(`RowFrame for ${title} was not rendered`);
  }
  return row;
}

function collectText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') {
    return '';
  }
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map((child: ReactNode) => collectText(child)).join('\n');
  }
  if (typeof node === 'object' && 'type' in node && 'props' in node) {
    const element = node as { type: unknown; props: Record<string, unknown> };
    if (typeof element.type === 'function') {
      const component = element.type as (props: Record<string, unknown>) => ReactNode;
      return collectText(component(element.props));
    }
    return collectText(element.props.children as ReactNode);
  }
  return '';
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let settle = (): void => {
    throw new Error('deferred resolved before it was captured');
  };
  const promise = new Promise<void>(resolve => {
    settle = resolve;
  });
  return { promise, resolve: settle };
}

async function flushMacrotask(): Promise<void> {
  await act(async () => {
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
  });
}

async function mountSheet() {
  const onClose = vi.fn<() => void>();
  const mounted = await renderWithProviders(
    createElement(ProfileConfigImportSheet, {
      profileId: 'profile-1',
      onClose,
    })
  );
  return { mounted, onClose };
}

async function enterPreview(root: ReactTestInstance): Promise<void> {
  enterText(root, '{"agent":{"review":{}}}');
  pressDone(root);
  await flushMacrotask();
  await waitFor(() => h.previewMutateAsync.mock.calls.length === 1);
  await waitFor(() => !doneDisabled(root));
}

beforeEach(() => {
  h.previewMutateAsync.mockReset();
  h.previewMutateAsync.mockResolvedValue(PREVIEW_RESULT);
  h.applyMutateAsync.mockReset();
  h.applyMutateAsync.mockResolvedValue(undefined);
  h.toastSuccess.mockReset();
  h.confirm.mockReset();
  h.duringZip = null;
  h.zipCalls = 0;
});

describe('ProfileConfigImportSheet preview', () => {
  it('enters the previewing state before archive packaging runs and ignores re-entrant taps', async () => {
    const { mounted } = await mountSheet();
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

    // The success released the preview admission: starting over and pressing
    // Done again starts a second preview instead of silently no-oping.
    pressButton(renderer.root, 'profiles.importConfigStartOver');
    pressDone(renderer.root);
    await flushMacrotask();
    await waitFor(() => h.previewMutateAsync.mock.calls.length === 2);
    await waitFor(() => !doneDisabled(renderer.root));
    mounted.unmount();
  });

  it('shows reactivation warnings and capped field diffs on changed rows', async () => {
    h.previewMutateAsync.mockResolvedValue(CHANGED_PREVIEW);
    const { mounted } = await mountSheet();
    const { renderer } = mounted;
    await enterPreview(renderer.root);

    const release = findRowFrame(renderer.root, 'release');
    expect(release.props.subtitle).toEqual({
      text: 'common.disabled → common.enabled',
      className: 'text-warn',
    });
    const releaseFooter = collectText(release.props.footer as ReactNode);
    expect(releaseFooter).toContain('template: npm test → npm run test');
    expect(releaseFooter).not.toContain('enabled:');

    const deploy = findRowFrame(renderer.root, 'deploy');
    expect(deploy.props.subtitle).toEqual({
      text: 'common.disabled → common.enabled',
      className: 'text-warn',
    });
    expect(deploy.props.footer).toBeUndefined();

    const many = findRowFrame(renderer.root, 'many');
    expect(many.props.subtitle).toBeUndefined();
    const manyFooter = collectText(many.props.footer as ReactNode);
    expect(manyFooter).toContain('field0: old0 → new0');
    expect(manyFooter).toContain('field7: old7 → new7');
    expect(manyFooter).not.toContain('field8');
    expect(manyFooter).toContain('+2');
    mounted.unmount();
  });

  it('lists selected reactivated definitions in the overwrite confirmation', async () => {
    h.previewMutateAsync.mockResolvedValue(CHANGED_PREVIEW);
    const { mounted } = await mountSheet();
    const { renderer } = mounted;
    await enterPreview(renderer.root);

    const skillsSection = renderer.root
      .findAll(node => (node.type as string) === 'Section')
      .find(node => node.props.label === 'profiles.skillsTitle');
    const toggle = skillsSection?.findAll(node => (node.type as string) === 'SectionSwitch')[0];
    if (toggle === undefined) {
      throw new Error('skills section switch was not rendered');
    }
    act(() => {
      (toggle.props.onValueChange as (value: boolean) => void)(false);
    });

    pressDone(renderer.root);
    expect(h.confirm).toHaveBeenCalledTimes(1);
    const request = h.confirm.mock.calls[0]?.[0] as { message: string };
    expect(request.message).toBe(
      'profiles.importConfigOverwriteMessage\n\nrelease: common.disabled → common.enabled\ndeploy: common.disabled → common.enabled'
    );
    expect(request.message).not.toContain('notes');
    expect(h.applyMutateAsync).not.toHaveBeenCalled();
    mounted.unmount();
  });

  it('shows only the overwrite message when no selected definition reactivates', async () => {
    h.previewMutateAsync.mockResolvedValue(OVERWRITE_PREVIEW);
    const { mounted } = await mountSheet();
    const { renderer } = mounted;
    await enterPreview(renderer.root);

    pressDone(renderer.root);
    expect(h.confirm).toHaveBeenCalledTimes(1);
    const request = h.confirm.mock.calls[0]?.[0] as { message: string };
    expect(request.message).toBe('profiles.importConfigOverwriteMessage');
    expect(h.applyMutateAsync).not.toHaveBeenCalled();
    mounted.unmount();
  });

  it('skips the preview call when the sheet unmounts while packaging', async () => {
    const { mounted } = await mountSheet();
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
    const { mounted } = await mountSheet();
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

    // The refusal released the preview admission: a later Preview tap runs.
    pressDone(renderer.root);
    await flushMacrotask();
    await waitFor(() => h.previewMutateAsync.mock.calls.length === 2);
    await waitFor(() => !doneDisabled(renderer.root));
    mounted.unmount();
  });
});

describe('ProfileConfigImportSheet apply', () => {
  it('ignores a second apply tap while pending and publishes the outcome once', async () => {
    const { mounted, onClose } = await mountSheet();
    const { renderer } = mounted;
    await enterPreview(renderer.root);

    const apply = deferred();
    h.applyMutateAsync.mockImplementationOnce(() => apply.promise);

    pressDone(renderer.root);
    expect(doneDisabled(renderer.root)).toBe(true);
    expect(h.applyMutateAsync).toHaveBeenCalledTimes(1);

    // The apply holds the shared admission, so a second tap starts nothing.
    pressDone(renderer.root);
    expect(h.applyMutateAsync).toHaveBeenCalledTimes(1);

    apply.resolve();
    await flushMacrotask();
    await waitFor(() => onClose.mock.calls.length === 1);
    await waitFor(() => !doneDisabled(renderer.root));
    expect(h.toastSuccess).toHaveBeenCalledTimes(1);
    expect(h.applyMutateAsync).toHaveBeenCalledTimes(1);
    mounted.unmount();
  });

  it('does not publish apply success after the sheet unmounts', async () => {
    const { mounted, onClose } = await mountSheet();
    const { renderer } = mounted;
    await enterPreview(renderer.root);

    const apply = deferred();
    h.applyMutateAsync.mockImplementationOnce(() => apply.promise);

    pressDone(renderer.root);
    expect(h.applyMutateAsync).toHaveBeenCalledTimes(1);
    mounted.unmount();
    apply.resolve();
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });

    expect(onClose).not.toHaveBeenCalled();
    expect(h.toastSuccess).not.toHaveBeenCalled();
  });

  it('releases the apply admission after a refusal so a retry runs', async () => {
    h.applyMutateAsync.mockRejectedValueOnce(new Error('Apply failed'));
    const { mounted, onClose } = await mountSheet();
    const { renderer } = mounted;
    await enterPreview(renderer.root);

    pressDone(renderer.root);
    await flushMacrotask();
    await waitFor(() => h.applyMutateAsync.mock.calls.length === 1);
    await waitFor(() =>
      renderer.root
        .findAll(node => (node.type as string) === 'AccessibleStatus')
        .some(node => node.props.message === 'Apply failed')
    );
    await waitFor(() => !doneDisabled(renderer.root));

    pressDone(renderer.root);
    await flushMacrotask();
    await waitFor(() => h.applyMutateAsync.mock.calls.length === 2);
    await waitFor(() => onClose.mock.calls.length === 1);
    expect(h.toastSuccess).toHaveBeenCalledTimes(1);
    mounted.unmount();
  });

  it('shares admission between an in-flight apply and a new preview', async () => {
    const { mounted } = await mountSheet();
    const { renderer } = mounted;
    await enterPreview(renderer.root);

    const apply = deferred();
    h.applyMutateAsync.mockImplementationOnce(() => apply.promise);

    pressDone(renderer.root);
    expect(h.applyMutateAsync).toHaveBeenCalledTimes(1);

    // Start over clears the preview, but the pending apply still owns the
    // single admission entry, so the next Preview tap must not start work.
    pressButton(renderer.root, 'profiles.importConfigStartOver');
    pressDone(renderer.root);
    await flushMacrotask();
    expect(h.zipCalls).toBe(1);
    expect(h.previewMutateAsync).toHaveBeenCalledTimes(1);

    apply.resolve();
    await flushMacrotask();
    mounted.unmount();
  });
});
