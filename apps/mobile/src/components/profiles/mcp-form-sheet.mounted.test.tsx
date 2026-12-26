/* eslint-disable max-lines -- keeps the mounted MCP sheet behavior and refetch snapshot checks together */
import { createElement, type ReactNode, type Ref } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { McpFormSheet, type McpSaveFailure } from '@/components/profiles/mcp-form-sheet';
import {
  chooseType,
  fieldError,
  fieldText,
} from '@/components/profiles/mcp-form-sheet.test-helpers';
import { type McpServerSource } from '@/components/profiles/profile-mcp-model';
import { i18n } from '@/i18n';
import {
  booleanHandler,
  changeText,
  findAll,
  findOne,
  layoutField,
  pressSheetCancel as pressCancel,
  pressSheetDone as pressDone,
} from '@/test/mounted-tree.test-helpers';
import { act, TestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';
import { MAX_PROFILE_MCP_SERVERS } from '@/lib/agent-profile-forms';
import { resetFormDraftsForTests } from '@/lib/form-draft';

const h = vi.hoisted(() => ({
  onClose: vi.fn(),
  onSave: vi.fn(),
  confirm: vi.fn(),
  scrollTo: vi.fn(),
}));

// A mock factory is hoisted above this file's imports, so React comes in through a
// dynamic import there (the pattern this suite's harness already relies on). The
// stub exposes `scrollTo`, which a refused Save drives, so tests can observe it.
vi.mock('react-native', async () => {
  const {
    createElement: createMockElement,
    forwardRef,
    useImperativeHandle,
  } = await import('react');
  return {
    Platform: { OS: 'ios' },
    useColorScheme: () => 'light',
    View: 'View',
    Switch: 'Switch',
    ScrollView: forwardRef(function ScrollViewStub(
      props: { children?: ReactNode },
      ref: Ref<{ scrollTo: typeof h.scrollTo }>
    ) {
      useImperativeHandle(ref, () => ({ scrollTo: h.scrollTo }));
      return createMockElement('ScrollView', props, props.children);
    }),
  };
});
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('@/components/agents/session-page-sheet', () => ({ SessionPageSheet: 'SessionPageSheet' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/form-field', async () => {
  // Hoisted above this file's imports, so the stub arrives by a dynamic import.
  const { McpFormFieldStub } = await import('@/components/profiles/mcp-form-sheet.test-helpers');
  return { FormField: McpFormFieldStub };
});
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/segmented-control', () => ({ SegmentedControl: 'SegmentedControl' }));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({
    confirm: (request: unknown) => {
      h.confirm(request);
    },
    dialog: null,
  }),
}));

// eslint-disable-next-line typescript-eslint/promise-function-async -- returning the harness promise unchanged
function mountSheet(
  options: {
    existingNames?: readonly string[];
    saveFailure?: McpSaveFailure | null;
    onFieldEdited?: () => void;
  } = {}
) {
  return renderWithProviders(
    createElement(McpFormSheet, {
      server: null,
      existingNames: options.existingNames ?? [],
      isSaving: false,
      saveFailure: options.saveFailure ?? null,
      onFieldEdited: options.onFieldEdited ?? (() => undefined),
      onClose: () => {
        h.onClose();
      },
      onSave: (payload: unknown) => {
        h.onSave(payload);
        return Promise.resolve();
      },
    })
  );
}

describe('McpFormSheet dismissal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFormDraftsForTests();
  });

  it('closes an untouched sheet without asking', async () => {
    const { renderer, unmount } = await mountSheet();

    pressCancel(renderer.root);

    expect(h.onClose).toHaveBeenCalledTimes(1);
    expect(h.confirm).not.toHaveBeenCalled();

    unmount();
  });

  it('asks before Cancel drops a typed server, and refuses Android Back while dirty', async () => {
    const { renderer, unmount } = await mountSheet();

    changeText(renderer.root, 'Server name', 'notes');

    const requestDismiss = booleanHandler(
      findOne(renderer.root, 'SessionPageSheet').props.onRequestDismiss
    );
    expect(requestDismiss()).toBe(false);

    pressCancel(renderer.root);

    expect(h.confirm).toHaveBeenCalledTimes(2);
    expect(h.confirm.mock.calls[1]?.[0]).toMatchObject({
      title: i18n.t('common.discardChangesTitle'),
      message: i18n.t('common.discardChangesMessage'),
      confirmLabel: i18n.t('common.discard'),
      cancelLabel: i18n.t('common.keepEditing'),
    });
    expect(h.onClose).not.toHaveBeenCalled();

    unmount();
  });
});

describe('McpFormSheet refused save', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFormDraftsForTests();
  });

  it('scrolls to the name field when it is missing', async () => {
    const { renderer, unmount } = await mountSheet();
    layoutField(renderer.root, 'Server name', 420);

    pressDone(renderer.root);

    expect(h.scrollTo).toHaveBeenCalledWith({ y: 408, animated: true });
    expect(h.onSave).not.toHaveBeenCalled();

    unmount();
  });

  it('scrolls to a bad config to the config field', async () => {
    const { renderer, unmount } = await mountSheet();
    changeText(renderer.root, 'Server name', 'notes');
    changeText(renderer.root, 'Command line', 'node server.js');
    changeText(renderer.root, 'Environment (JSON)', '{"key":}');
    layoutField(renderer.root, 'Environment (JSON)', 780);

    pressDone(renderer.root);

    expect(h.scrollTo).toHaveBeenCalledWith({ y: 768, animated: true });
    expect(h.onSave).not.toHaveBeenCalled();

    unmount();
  });

  it('refuses a name another server already has, under the name field', async () => {
    const { renderer, unmount } = await mountSheet({ existingNames: ['docs'] });
    changeText(renderer.root, 'Server name', 'docs');
    changeText(renderer.root, 'Command line', 'node server.js');
    layoutField(renderer.root, 'Server name', 420);

    pressDone(renderer.root);

    expect(h.onSave).not.toHaveBeenCalled();
    expect(fieldError(renderer.root, 'Server name')).toBe(i18n.t('profiles.mcp.nameConflict'));
    expect(h.scrollTo).toHaveBeenCalledWith({ y: 408, animated: true });

    unmount();
  });

  it('shows a name conflict the server reported on the name field', async () => {
    const { renderer, unmount } = await mountSheet({ saveFailure: { kind: 'name-conflict' } });

    expect(fieldError(renderer.root, 'Server name')).toBe(i18n.t('profiles.mcp.nameConflict'));

    unmount();
  });

  it('asks the screen to drop a server-reported name conflict once the name changes', async () => {
    const onFieldEdited = vi.fn<() => void>();
    const { renderer, unmount } = await mountSheet({
      saveFailure: { kind: 'name-conflict' },
      onFieldEdited,
    });

    expect(fieldError(renderer.root, 'Server name')).toBe(i18n.t('profiles.mcp.nameConflict'));

    changeText(renderer.root, 'Server name', 'another-name');

    expect(onFieldEdited).toHaveBeenCalledTimes(1);

    unmount();
  });

  it('renders a failed save inside the sheet', async () => {
    const { renderer, unmount } = await mountSheet({ saveFailure: { kind: 'refused' } });

    const failed = i18n.t('profiles.mcp.saveFailed');
    const status = findAll(renderer.root, 'Text').find(node => node.props.children === failed);

    expect(status?.props.className).toContain('text-destructive');

    unmount();
  });

  it('names the cap in the warn tone when a create is refused past it', async () => {
    const { renderer, unmount } = await mountSheet({ saveFailure: { kind: 'limit' } });

    const cap = i18n.t('profiles.mcp.limitReached', { max: MAX_PROFILE_MCP_SERVERS });
    const status = findAll(renderer.root, 'Text').find(node => node.props.children === cap);

    expect(status?.props.className).toContain('text-warn');
    expect(status?.props.className).not.toContain('text-destructive');

    unmount();
  });
});

describe('McpFormSheet enabled row', () => {
  it('reaches a screen reader as the switch alone, without a duplicate label stop', async () => {
    const { renderer, unmount } = await mountSheet();

    const label = i18n.t('common.enabled');
    const labels = findAll(renderer.root, 'Text').filter(node => node.props.children === label);
    expect(labels).toHaveLength(1);
    expect(labels[0]?.props).toMatchObject({
      accessible: false,
      importantForAccessibility: 'no',
    });

    const toggles = findAll(renderer.root, 'Switch');
    expect(toggles.map(node => node.props.accessibilityLabel)).toEqual([label]);

    unmount();
  });
});

describe('McpFormSheet refetched server', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFormDraftsForTests();
  });

  it('keeps the mount snapshot when the profile refetches while open', () => {
    const server: McpServerSource = {
      id: 'server-1',
      name: 'docs',
      type: 'local',
      enabled: true,
      timeout: 30000,
      config: { command: ['node', 'server.js'], environment: { KEY: 'value' } },
    };
    /* One host whose `server` prop the case replaces, so the sheet stays mounted
       the way a refetch leaves it. */
    function SheetHost({ refetched }: Readonly<{ refetched: McpServerSource }>) {
      return createElement(McpFormSheet, {
        server: refetched,
        existingNames: [],
        isSaving: false,
        onFieldEdited: () => undefined,
        onClose: () => {
          h.onClose();
        },
        onSave: (payload: unknown) => {
          h.onSave(payload);
          return Promise.resolve();
        },
      });
    }
    const mounted: { renderer?: TestRenderer.ReactTestRenderer } = {};
    act(() => {
      mounted.renderer = TestRenderer.create(createElement(SheetHost, { refetched: server }));
    });
    const renderer = mounted.renderer;
    if (!renderer) {
      throw new Error('the sheet did not mount');
    }

    act(() => {
      renderer.update(
        createElement(SheetHost, {
          refetched: {
            ...server,
            name: 'renamed',
            enabled: false,
            config: { command: ['other'], environment: { OTHER: 'changed' } },
          },
        })
      );
    });

    expect(findOne(renderer.root, 'SheetHeader').props.title).toBe('docs');
    expect(fieldText(renderer.root, 'Server name')).toBe('docs');
    expect(fieldText(renderer.root, 'Command line')).toBe('node server.js');
    expect(fieldText(renderer.root, 'Environment (JSON)')).toBe(
      JSON.stringify({ KEY: 'value' }, null, 2)
    );

    // An untouched sheet is not dirty against the mount snapshot.
    pressCancel(renderer.root);
    expect(h.confirm).not.toHaveBeenCalled();
    expect(h.onClose).toHaveBeenCalledTimes(1);

    pressDone(renderer.root);
    expect(h.onSave).toHaveBeenCalledWith({
      type: 'local',
      name: 'docs',
      enabled: true,
      timeout: 30000,
      config: { command: ['node', 'server.js'], environment: { KEY: 'value' } },
    });

    act(() => {
      renderer.unmount();
    });
  });
});

describe('McpFormSheet server type', () => {
  const COMMAND = 'npx -y carried-command-test --flag=1';

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows an empty URL instead of the typed command when Remote is chosen', async () => {
    const { renderer, unmount } = await mountSheet();
    changeText(renderer.root, 'Command line', COMMAND);

    chooseType(renderer.root, 'remote');

    expect(findAll(renderer.root, 'FormField').map(node => node.props.label)).not.toContain(
      'Command line'
    );
    expect(fieldText(renderer.root, 'URL')).toBe('');

    unmount();
  });

  it('saves the remote URL and no command after a switch from local', async () => {
    const { renderer, unmount } = await mountSheet();
    changeText(renderer.root, 'Server name', 'notes');
    changeText(renderer.root, 'Command line', COMMAND);
    chooseType(renderer.root, 'remote');
    changeText(renderer.root, 'URL', 'https://example.com/mcp');

    pressDone(renderer.root);

    expect(h.onSave).toHaveBeenCalledWith({
      type: 'remote',
      name: 'notes',
      enabled: true,
      config: { url: 'https://example.com/mcp' },
    });

    unmount();
  });

  it('brings back the typed command when Local is chosen again', async () => {
    const { renderer, unmount } = await mountSheet();
    changeText(renderer.root, 'Command line', COMMAND);

    chooseType(renderer.root, 'remote');
    chooseType(renderer.root, 'local');

    expect(fieldText(renderer.root, 'Command line')).toBe(COMMAND);

    unmount();
  });

  it('refuses Save under the URL field when the URL is missing after a switch', async () => {
    const { renderer, unmount } = await mountSheet();
    changeText(renderer.root, 'Server name', 'notes');
    changeText(renderer.root, 'Command line', COMMAND);
    chooseType(renderer.root, 'remote');

    pressDone(renderer.root);

    expect(h.onSave).not.toHaveBeenCalled();
    expect(fieldError(renderer.root, 'URL')).toBe(i18n.t('profiles.mcp.urlRequired'));

    unmount();
  });
});
