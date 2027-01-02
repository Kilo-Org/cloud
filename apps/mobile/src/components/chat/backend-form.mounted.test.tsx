import { createElement, Fragment, Profiler, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  BackendInputError,
  type BackendModel,
  BackendRequestError,
  type ChatBackendDraft,
  type StoredChatBackend,
} from '@/lib/chat/backend-store';
import { act, TestRenderer } from '@/test/renderer';

import { BackendForm } from './backend-form';
import { type BackendFormFields } from './backend-form-state';

const requests = vi.hoisted(() => ({
  check: vi.fn().mockResolvedValue(undefined),
  discover: vi.fn().mockResolvedValue([]),
}));
const alerts = vi.hoisted(() => ({ alert: vi.fn() }));
const translate = vi.hoisted(() => (key: string) => key);
const rowIds = vi.hoisted(() => {
  let next = 0;
  return {
    randomUUID: () => {
      next += 1;
      return `model-row-${next}`;
    },
  };
});
// The mounted viewport keeps only the first window of rows; discovered models
// must be handed to the virtualized list instead of mounting one Button each.
const FLASH_LIST_VIEWPORT_ROWS = 8;
const flashListMock = vi.hoisted(
  () =>
    (props: {
      data?: readonly BackendModel[];
      renderItem?: (info: { item: BackendModel | undefined; index: number }) => ReactNode;
      keyExtractor?: (item: BackendModel | undefined, index: number) => string;
    }) => {
      const visible = (props.data ?? []).slice(0, FLASH_LIST_VIEWPORT_ROWS);
      return createElement(
        'FlashList',
        props,
        ...visible.map((item, index) =>
          createElement(
            Fragment,
            { key: props.keyExtractor?.(item, index) ?? index },
            props.renderItem?.({ item, index }) ?? null
          )
        )
      );
    }
);

vi.mock('react-native', () => ({
  View: 'View',
  Pressable: 'Pressable',
  Alert: alerts,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate }) }));
vi.mock('@/i18n', () => ({ i18n: { t: translate } }));
vi.mock('@shopify/flash-list', () => ({ FlashList: flashListMock }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/choice-row', () => ({ ChoiceRow: 'ChoiceRow' }));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/icons', () => ({ Eye: 'Eye', EyeOff: 'EyeOff' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#888' }),
}));
vi.mock('@/lib/auth/auth-epoch', () => ({
  currentAuthEpoch: () => 0,
  isCurrentAuthEpoch: () => true,
}));
vi.mock('@/lib/chat/backend-transport', () => ({ assertBackendTransport: vi.fn() }));
vi.mock('@/lib/chat/backend-request', () => ({
  checkBackendConnection: requests.check,
  discoverBackendModels: requests.discover,
}));
vi.mock('./backend-model-row', () => ({ BackendModelRow: 'BackendModelRow' }));
vi.mock('expo-crypto', () => ({ randomUUID: rowIds.randomUUID }));
vi.mock('@sentry/react-native', () => ({ captureException: vi.fn() }));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));
vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn().mockResolvedValue(null),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));

const backend: StoredChatBackend = {
  id: 'custom',
  revision: 1,
  name: 'Custom',
  baseUrl: 'https://models.example/v1',
  apiKind: 'chat_completions',
  apiKey: '',
  headers: { Authorization: 'Bearer stored-secret', 'X-API-Key': 'stored-api-key' },
  models: [{ id: 'model', name: 'Model', tools: false, images: false, reasoning: false }],
  allowLocalHttp: false,
};

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
let commitCount = 0;
const save = vi.fn<(draft: ChatBackendDraft) => void>();

function backendFormElement(
  onDirtyChange?: (dirty: boolean) => void,
  currentBackend: StoredChatBackend = backend
) {
  return createElement(
    Profiler,
    {
      id: 'backend-form',
      onRender: () => {
        commitCount += 1;
      },
    },
    createElement(BackendForm, {
      backend: currentBackend,
      onSave: save,
      onDirtyChange,
    })
  );
}

async function mount(
  options: { onDirtyChange?: (dirty: boolean) => void; backend?: StoredChatBackend } = {}
) {
  await act(async () => {
    renderer = TestRenderer.create(backendFormElement(options.onDirtyChange, options.backend));
    await Promise.resolve();
  });
}

async function rerender() {
  await act(async () => {
    renderer?.update(backendFormElement());
    await Promise.resolve();
  });
}

function formField(label: string) {
  return root().find(node => String(node.type) === 'FormField' && node.props.label === label);
}

async function changeText(label: string, value: string) {
  await act(async () => {
    callHandler(formField(label).props.onChangeText, value);
    await Promise.resolve();
  });
}

async function blurField(label: string) {
  await act(async () => {
    callHandler(formField(label).props.onBlur);
    await Promise.resolve();
  });
}

type DiscoveredListProps = {
  data: readonly BackendModel[];
  nestedScrollEnabled: boolean;
  keyboardShouldPersistTaps: string;
  style: { flex: number; height: number };
  keyExtractor: (item: BackendModel | undefined, index: number) => string;
  renderItem: (info: { item: BackendModel | undefined; index: number }) => ReactNode;
  ItemSeparatorComponent: () => ReactNode;
};

function flashList() {
  return root().find(node => String(node.type) === 'FlashList') as unknown as {
    props: DiscoveredListProps;
  };
}

function discoveredButtons() {
  return root().findAll(
    node =>
      String(node.type) === 'Button' &&
      node.findAll(child => child.children.includes('modelChat.backends.addDiscovered')).length > 0
  );
}

function root() {
  if (!renderer) {
    throw new Error('not mounted');
  }
  return renderer.root;
}

function callHandler(handler: unknown, ...args: unknown[]): void {
  if (!isHandler(handler)) {
    throw new TypeError('Expected an event handler');
  }
  handler(...args);
}

function isHandler(value: unknown): value is (...args: unknown[]) => unknown {
  return typeof value === 'function';
}

function headersField() {
  return root().findAll(
    node => String(node.type) === 'FormField' && node.props.label === 'profiles.mcp.headers'
  );
}

async function toggleHeaders() {
  await act(async () => {
    callHandler(root().find(node => String(node.type) === 'Pressable').props.onPress);
    await Promise.resolve();
  });
}

/** The reveal control's accessible and visible copy: the key the shared toggle resolves. */
function revealLabel() {
  return root().find(
    node =>
      String(node.type) === 'Pressable' &&
      /^profiles\.secrets\.(reveal|hide)$/.test(String(node.props.accessibilityLabel))
  ).props.accessibilityLabel;
}

async function pressSave() {
  await act(async () => {
    callHandler(
      root().find(
        node =>
          String(node.type) === 'Button' &&
          node.findAll(child => child.children.includes('common.save')).length > 0
      ).props.onPress
    );
    await Promise.resolve();
  });
}

async function checkModel() {
  await act(async () => {
    callHandler(root().find(node => String(node.type) === 'BackendModelRow').props.onCheck);
    await Promise.resolve();
  });
}

async function editModel(patch: Partial<BackendFormFields['models'][number]>) {
  await act(async () => {
    callHandler(root().find(node => String(node.type) === 'BackendModelRow').props.onChange, patch);
    await Promise.resolve();
  });
}

function modelRow() {
  return root().find(node => String(node.type) === 'BackendModelRow').props
    .model as BackendFormFields['models'][number];
}

async function pressDiscover() {
  await act(async () => {
    callHandler(
      root().find(
        node =>
          String(node.type) === 'Button' &&
          node.findAll(child => child.children.includes('modelChat.backends.discover')).length > 0
      ).props.onPress
    );
    await Promise.resolve();
  });
}

/** The status line's copy, or null while the form shows no status. */
function statusLine(): string | null {
  const line = root().findAll(
    node => String(node.type) === 'Text' && node.props.accessibilityRole === 'alert'
  )[0];
  if (!line) {
    return null;
  }
  return line.children.filter((child): child is string => typeof child === 'string').join('');
}

/** Let a settled request's continuations run inside the renderer's act scope. */
async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

afterEach(() => {
  renderer?.unmount();
  renderer = undefined;
  commitCount = 0;
  vi.clearAllMocks();
});

describe('backend header credentials', () => {
  it('never mounts stored header values before explicit reveal, but retains them for save and check', async () => {
    await mount();
    expect(headersField()).toHaveLength(0);
    expect(JSON.stringify(renderer?.toJSON())).not.toContain('stored-secret');
    expect(JSON.stringify(renderer?.toJSON())).not.toContain('stored-api-key');

    await checkModel();
    expect(requests.check.mock.calls[0]?.[0]).toMatchObject({ headers: backend.headers });
    await pressSave();
    expect(save.mock.calls[0]?.[0]).toMatchObject({ headers: backend.headers });
  });

  it('reveals editable multiline JSON only on request and retains edits after hiding', async () => {
    await mount();
    expect(revealLabel()).toBe('profiles.secrets.reveal');
    await toggleHeaders();
    // The same control now names the action it performs: hiding what it shows.
    expect(revealLabel()).toBe('profiles.secrets.hide');
    expect(headersField()[0]?.props).toMatchObject({
      defaultValue: JSON.stringify(backend.headers, null, 2),
      multiline: true,
    });
    expect(headersField()[0]?.props.secureTextEntry).toBeUndefined();
    const edited = { Authorization: 'Bearer edited-secret', 'X-API-Key': 'edited-api-key' };
    await act(async () => {
      callHandler(headersField()[0]?.props.onChangeText, JSON.stringify(edited, null, 2));
      await Promise.resolve();
    });
    await toggleHeaders();
    expect(headersField()).toHaveLength(0);
    expect(revealLabel()).toBe('profiles.secrets.reveal');
    expect(JSON.stringify(renderer?.toJSON())).not.toContain('edited-secret');
    await checkModel();
    expect(requests.check.mock.calls[0]?.[0]).toMatchObject({ headers: edited });
    await pressSave();
    expect(save.mock.calls[0]?.[0]).toMatchObject({ headers: edited });
    await toggleHeaders();
    expect(headersField()[0]?.props.defaultValue).toBe(JSON.stringify(edited, null, 2));
  });
});

describe('backend request failures', () => {
  it('reports an unauthorized discovery with the request problem copy', async () => {
    requests.discover.mockRejectedValueOnce(new BackendRequestError('unauthorized'));
    await mount();
    await pressDiscover();
    await flush();
    expect(statusLine()).toBe('modelChat.backends.requestUnauthorized');
  });

  it('reports a timed-out connection check with the request problem copy', async () => {
    requests.check.mockRejectedValueOnce(new BackendRequestError('timedOut'));
    await mount();
    await checkModel();
    await flush();
    expect(statusLine()).toBe('modelChat.backends.requestTimedOut');
  });

  it('shows no status when the request reports a cancel', async () => {
    requests.discover.mockRejectedValueOnce(new BackendRequestError('cancelled'));
    await mount();
    await pressDiscover();
    await flush();
    expect(statusLine()).toBeNull();
    expect(alerts.alert).not.toHaveBeenCalled();
  });

  it('ignores an aborted attempt that a newer attempt superseded', async () => {
    const first = Promise.withResolvers<unknown>();
    requests.discover.mockReturnValueOnce(first.promise);
    await mount();
    await pressDiscover();
    await pressDiscover();
    await flush();
    expect(statusLine()).toBe('modelChat.backends.discoverySucceeded');
    await act(async () => {
      first.reject(new BackendRequestError('unreachable'));
      await Promise.resolve();
    });
    await flush();
    expect(statusLine()).toBe('modelChat.backends.discoverySucceeded');
  });

  it('keeps the local HTTP approval dialog when the request needs approval', async () => {
    requests.discover.mockRejectedValueOnce(new BackendInputError('httpApprovalRequired'));
    await mount();
    await pressDiscover();
    await flush();
    expect(alerts.alert).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(alerts.alert.mock.calls[0])).toContain('modelChat.backends.allowHttp');
    expect(statusLine()).toBeNull();
  });
});

describe('backend model edits', () => {
  it('keeps an edited model row and saved draft in sync across unrelated renders', async () => {
    await mount();
    await editModel({ name: 'Edited Model', contextWindow: '8192' });
    expect(modelRow()).toMatchObject({ name: 'Edited Model', contextWindow: '8192' });

    // Re-rendering from the parent must keep showing the edit: the draft ref is
    // the only source of truth for the model list.
    await rerender();
    expect(modelRow()).toMatchObject({ name: 'Edited Model', contextWindow: '8192' });

    await pressSave();
    expect(save.mock.calls[0]?.[0]).toMatchObject({
      models: [
        {
          id: 'model',
          name: 'Edited Model',
          contextWindow: 8192,
          tools: false,
          images: false,
          reasoning: false,
        },
      ],
    });
  });

  it('mutates a model row in place without committing or cloning its list', async () => {
    const dirty = vi.fn<(dirty: boolean) => void>();
    await mount({ onDirtyChange: dirty });
    const rowBefore = modelRow();
    const commitsBefore = commitCount;

    await editModel({ name: 'Edited Model' });
    expect(modelRow()).toBe(rowBefore);
    expect(modelRow().name).toBe('Edited Model');
    expect(dirty).toHaveBeenLastCalledWith(true);
    expect(commitCount).toBe(commitsBefore);

    await editModel({ name: 'Model' });
    expect(dirty).toHaveBeenLastCalledWith(false);
    expect(commitCount).toBe(commitsBefore);
  });
});

describe('backend discovered models', () => {
  const largeCatalog = Array.from({ length: 400 }, (_, index) => ({
    id: `discovered-${index}`,
    name: `Discovered ${index}`,
    tools: false,
    images: false,
    reasoning: false,
  }));

  it('virtualizes a large discovered catalog in a bounded inline list', async () => {
    requests.discover.mockResolvedValueOnce(largeCatalog);
    await mount();
    await pressDiscover();
    await flush();

    const list = flashList();
    expect(list.props.data).toHaveLength(largeCatalog.length);
    expect(list.props.nestedScrollEnabled).toBe(true);
    expect(list.props.style).toMatchObject({ flex: 0 });
    expect(typeof list.props.style.height).toBe('number');
    expect(list.props.style.height).toBeGreaterThan(0);
    expect(list.props.style.height).toBeLessThanOrEqual(240);

    const buttons = discoveredButtons();
    expect(buttons.length).toBeGreaterThan(0);
    expect(buttons.length).toBeLessThanOrEqual(FLASH_LIST_VIEWPORT_ROWS);
    expect(buttons.length).toBeLessThan(largeCatalog.length);
  });

  it('keeps discovered buttons tappable while the keyboard is open and spaced like the form', async () => {
    requests.discover.mockResolvedValueOnce(largeCatalog.slice(0, 2));
    await mount();
    await pressDiscover();
    await flush();

    const list = flashList();
    expect(list.props.keyboardShouldPersistTaps).toBe('handled');
    const renderSeparator = list.props.ItemSeparatorComponent;
    expect(renderSeparator()).toMatchObject({
      type: 'View',
      props: { className: 'h-4' },
    });
  });

  it('keeps every discovered model selectable through the list renderer', async () => {
    requests.discover.mockResolvedValueOnce(largeCatalog);
    await mount();
    await pressDiscover();
    await flush();

    const list = flashList();
    const lastIndex = largeCatalog.length - 1;
    const last = largeCatalog[lastIndex];
    if (!last) {
      throw new Error('missing last discovered model');
    }
    expect(list.props.keyExtractor(last, lastIndex)).toBe(last.id);
    const lastButton = list.props.renderItem({
      item: last,
      index: lastIndex,
    }) as ReactElement<{ onPress?: () => void }> | null;
    if (!lastButton) {
      throw new Error('the last discovered model did not render');
    }
    await act(async () => {
      callHandler(lastButton.props.onPress);
      await Promise.resolve();
    });
    const rows = root().findAll(node => String(node.type) === 'BackendModelRow');
    expect(
      rows.some(row => (row.props.model as BackendFormFields['models'][number]).id === last.id)
    ).toBe(true);
  });

  it('keeps the list callbacks stable across unrelated parent renders', async () => {
    requests.discover.mockResolvedValueOnce(largeCatalog);
    await mount();
    await pressDiscover();
    await flush();

    const before = flashList();
    const renderItem = before.props.renderItem;
    const keyExtractor = before.props.keyExtractor;
    await rerender();
    const after = flashList();
    expect(after.props.renderItem).toBe(renderItem);
    expect(after.props.keyExtractor).toBe(keyExtractor);
  });

  it('skips commits for uncontrolled edits while discovery and status are unchanged', async () => {
    const dirty = vi.fn<(dirty: boolean) => void>();
    await mount({ onDirtyChange: dirty });
    const commitsAfterMount = commitCount;

    await changeText('modelChat.backends.name', 'Renamed');
    await changeText('modelChat.backends.baseUrl', 'https://models.example/v1/');
    await changeText('modelChat.backends.apiKey', 'new-key');
    await editModel({ name: 'Edited Model' });
    expect(commitCount).toBe(commitsAfterMount);
    expect(dirty).toHaveBeenLastCalledWith(true);

    await toggleHeaders();
    const commitsAfterToggle = commitCount;
    await act(async () => {
      callHandler(headersField()[0]?.props.onChangeText, '{"X-Test":"value"}');
      await Promise.resolve();
    });
    expect(commitCount).toBe(commitsAfterToggle);
  });

  it('clears a populated discovery list once across repeated connection edits', async () => {
    requests.discover.mockResolvedValueOnce(largeCatalog.slice(0, 2));
    await mount();
    await pressDiscover();
    await flush();
    expect(root().findAll(node => String(node.type) === 'FlashList')).toHaveLength(1);

    await changeText('modelChat.backends.baseUrl', 'https://first.example/v1');
    expect(root().findAll(node => String(node.type) === 'FlashList')).toHaveLength(0);
    expect(statusLine()).toBeNull();
    const commitsAfterClear = commitCount;

    await changeText('modelChat.backends.baseUrl', 'https://second.example/v1');
    await changeText('modelChat.backends.apiKey', 'another-key');
    expect(commitCount).toBe(commitsAfterClear);
  });
});

describe('backend credentials on URL changes', () => {
  const credentialedBackend: StoredChatBackend = {
    ...backend,
    apiKey: 'stored-api-key',
  };

  it('clears saved API key and headers for requests and reveal after the base URL moves', async () => {
    await mount({ backend: credentialedBackend });
    await changeText('modelChat.backends.baseUrl', 'https://other.example/v1');

    await pressDiscover();
    await flush();
    expect(requests.discover.mock.calls[0]?.[0]).toMatchObject({ apiKey: '', headers: {} });

    await checkModel();
    await flush();
    expect(requests.check.mock.calls[0]?.[0]).toMatchObject({ apiKey: '', headers: {} });

    await pressSave();
    expect(save.mock.calls[0]?.[0]).toMatchObject({ apiKey: '', headers: {} });

    await toggleHeaders();
    expect(headersField()[0]?.props.defaultValue).toBe('{}');
    expect(formField('modelChat.backends.apiKey').props.defaultValue).toBe('');
    expect(JSON.stringify(renderer?.toJSON())).not.toContain('stored-secret');
  });

  it('clears credentials when the base URL is unparseable or rejected', async () => {
    await mount({ backend: credentialedBackend });
    await changeText('modelChat.backends.baseUrl', 'http://public.example/v1');
    await toggleHeaders();
    expect(headersField()[0]?.props.defaultValue).toBe('{}');
    expect(formField('modelChat.backends.apiKey').props.defaultValue).toBe('');

    await changeText('modelChat.backends.baseUrl', 'https://other.example/v1');
    await pressSave();
    expect(save.mock.calls[0]?.[0]).toMatchObject({ apiKey: '', headers: {} });
  });

  it('keeps saved credentials for same-endpoint respellings without extra commits', async () => {
    await mount({ backend: credentialedBackend });
    const commitsAfterMount = commitCount;
    await changeText('modelChat.backends.baseUrl', 'HTTPS://MODELS.EXAMPLE:443/v1/');
    expect(commitCount).toBe(commitsAfterMount);

    await pressSave();
    expect(save.mock.calls[0]?.[0]).toMatchObject({
      apiKey: 'stored-api-key',
      headers: credentialedBackend.headers,
    });
  });

  it('restores saved credentials on returning to the saved URL, but not over typed credentials', async () => {
    await mount({ backend: credentialedBackend });
    await changeText('modelChat.backends.baseUrl', 'https://other.example/v1');
    await changeText('modelChat.backends.baseUrl', 'https://models.example/v1');
    await pressSave();
    expect(save.mock.calls[0]?.[0]).toMatchObject({
      apiKey: 'stored-api-key',
      headers: credentialedBackend.headers,
    });
    save.mockClear();

    await changeText('modelChat.backends.baseUrl', 'https://other.example/v1');
    await changeText('modelChat.backends.apiKey', 'other-key');
    await toggleHeaders();
    await act(async () => {
      callHandler(headersField()[0]?.props.onChangeText, '{"X-Other":"other"}');
      await Promise.resolve();
    });
    await changeText('modelChat.backends.baseUrl', 'https://models.example/v1');
    await pressSave();
    expect(save.mock.calls[0]?.[0]).toMatchObject({ apiKey: '', headers: {} });
  });

  it('keeps credentials typed before a URL unbound until an action binds them', async () => {
    const emptyBackend: StoredChatBackend = { ...backend, baseUrl: '', apiKey: '', headers: {} };
    await mount({ backend: emptyBackend });
    await changeText('modelChat.backends.apiKey', 'prebound-key');
    await changeText('modelChat.backends.baseUrl', 'https://first.example/v1');
    await pressDiscover();
    await flush();
    expect(requests.discover.mock.calls[0]?.[0]).toMatchObject({ apiKey: 'prebound-key' });

    await changeText('modelChat.backends.baseUrl', 'https://second.example/v1');
    await pressSave();
    expect(save.mock.calls[0]?.[0]).toMatchObject({ apiKey: '' });
  });

  it('binds typed credentials when the base URL blurs', async () => {
    const emptyBackend: StoredChatBackend = { ...backend, baseUrl: '', apiKey: '', headers: {} };
    await mount({ backend: emptyBackend });
    await changeText('modelChat.backends.apiKey', 'prebound-key');
    await changeText('modelChat.backends.baseUrl', 'https://first.example/v1');
    await blurField('modelChat.backends.baseUrl');
    await changeText('modelChat.backends.baseUrl', 'https://second.example/v1');
    await pressSave();
    expect(save.mock.calls[0]?.[0]).toMatchObject({ apiKey: '' });
  });

  it('does not remount empty fields or add commits on repeated URL edits', async () => {
    const emptyBackend: StoredChatBackend = { ...backend, apiKey: '', headers: {} };
    await mount({ backend: emptyBackend });
    const commitsAfterMount = commitCount;
    await changeText('modelChat.backends.baseUrl', 'https://first.example/v1');
    await changeText('modelChat.backends.baseUrl', 'https://second.example/v1');
    expect(commitCount).toBe(commitsAfterMount);
  });
});
