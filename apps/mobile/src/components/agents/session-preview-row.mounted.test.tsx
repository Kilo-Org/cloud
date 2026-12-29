/* eslint-disable max-lines -- one mounted suite covers manual port entry, discovery availability, opening state, and refusal paths. */
import { createElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';

import { SessionPreviewRow } from './session-preview-row';

type PreviewStatus = 'running' | 'not_running' | 'not_ready' | 'unsupported';
type PreviewServiceFixture = { port: number; name: string; description?: string };

const harness = vi.hoisted(() => ({
  query: {
    data: undefined as { status: string; services: PreviewServiceFixture[] } | undefined,
    isError: false,
    isPending: false,
    refetch: vi.fn(() => Promise.resolve()),
  },
  calls: [] as { kind: string; input: Record<string, unknown> }[],
  mutate: undefined as
    | undefined
    | ((kind: string, input: Record<string, unknown>) => Promise<{ url: string }>),
  toastError: vi.fn(),
  openExternalUrl: vi.fn(() => Promise.resolve()),
}));

vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  I18nManager: { isRTL: false },
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('sonner-native', () => ({ toast: { error: harness.toastError, success: vi.fn() } }));
vi.mock('@/lib/external-link', () => ({ openExternalUrl: harness.openExternalUrl }));
vi.mock('@/components/agents/session-page-sheet', () => ({
  SessionPageSheet: (props: { visible: boolean; children?: ReactNode }) =>
    props.visible ? createElement('SessionPageSheet', null, props.children) : null,
}));
vi.mock('@/components/sheet-header', () => ({
  SheetHeader: (props: Record<string, unknown>) => createElement('SheetHeader', props),
}));
vi.mock('@/components/ui/row-chevron', () => ({ RowChevron: 'RowChevron' }));
vi.mock('@/components/ui/section-header', () => ({
  SectionHeader: (props: Record<string, unknown>) => createElement('SectionHeader', props),
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/button', () => ({
  Button: (props: Record<string, unknown> & { children?: ReactNode }) =>
    createElement('Button', props, props.children),
}));
vi.mock('@/components/ui/form-field', () => ({
  FormField: (props: Record<string, unknown>) => createElement('FormField', props),
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: () => harness.query,
  useMutation: (options: { kind: string; onError?: (error: unknown) => void }) => ({
    mutateAsync: async (input: Record<string, unknown>) => {
      harness.calls.push({ kind: options.kind, input });
      try {
        return harness.mutate
          ? await harness.mutate(options.kind, input)
          : { url: 'https://preview.example/session' };
      } catch (error) {
        options.onError?.(error);
        throw error;
      }
    },
  }),
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    cloudAgentNext: {
      listPreviewServices: { queryOptions: () => ({}) },
      createPreview: {
        mutationOptions: (options: Record<string, unknown>) => ({ ...options, kind: 'personal' }),
      },
    },
    organizations: {
      cloudAgentNext: {
        listPreviewServices: { queryOptions: () => ({}) },
        createPreview: {
          mutationOptions: (options: Record<string, unknown>) => ({
            ...options,
            kind: 'organization',
          }),
        },
      },
    },
  }),
}));

const SESSION_ID = 'workspace_00000000-0000-4000-8000-000000000002';
const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';

let mounted: TestRenderer.ReactTestRenderer | undefined = undefined;

function setQuery(
  status: PreviewStatus,
  services: PreviewServiceFixture[] = [],
  isError = false
): void {
  harness.query = {
    data: { status, services },
    isError,
    isPending: false,
    refetch: vi.fn(() => Promise.resolve()),
  };
}

function rangeError(): string {
  return i18n.t('cloudAgent.preview.manualPortRangeError', { min: 1024, max: 65535 });
}

function deferred<T>() {
  let settle: (value: T) => void = () => undefined;
  const promise = new Promise<T>(resolve => {
    settle = resolve;
  });
  return { promise, resolve: settle };
}

function findOne(
  root: TestRenderer.ReactTestInstance,
  predicate: (node: TestRenderer.ReactTestInstance) => boolean
): TestRenderer.ReactTestInstance {
  const [node] = root.findAll(predicate);
  if (!node) {
    throw new Error('expected node was not rendered');
  }
  return node;
}

function manualField(root: TestRenderer.ReactTestInstance) {
  return findOne(root, node => node.props.testID === 'session-preview-manual-port-input');
}

function manualButton(root: TestRenderer.ReactTestInstance) {
  return findOne(root, node => node.props.testID === 'session-preview-manual-port-submit');
}

function refreshAction(root: TestRenderer.ReactTestInstance) {
  return findOne(root, node => node.props.actionTestID === 'session-preview-refresh');
}

function serviceRow(root: TestRenderer.ReactTestInstance, name: string, port: number) {
  const label = i18n.t('cloudAgent.preview.openService', { name, port });
  return findOne(
    root,
    node => Object.is(node.type, 'Pressable') && node.props.accessibilityLabel === label
  );
}

async function mountRow(organizationId?: string): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    ref.current = TestRenderer.create(
      createElement(SessionPreviewRow, {
        cloudAgentSessionId: SESSION_ID,
        organizationId,
      })
    );
    await Promise.resolve();
  });
  if (!ref.current) {
    throw new Error('row did not render');
  }
  mounted = ref.current;
  return ref.current;
}

async function openSheet(root: TestRenderer.ReactTestInstance): Promise<void> {
  const trigger = findOne(root, node => node.props.testID === 'session-context-sheet-preview');
  await act(async () => {
    (trigger.props.onPress as () => void)();
    await Promise.resolve();
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
  });
}

async function submitManual(root: TestRenderer.ReactTestInstance, value: string): Promise<void> {
  act(() => {
    (manualField(root).props.onChangeText as (value: string) => void)(value);
  });
  await act(async () => {
    (manualButton(root).props.onPress as () => void)();
    await Promise.resolve();
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setQuery('running');
  harness.calls = [];
  harness.mutate = undefined;
  harness.toastError.mockClear();
  harness.openExternalUrl.mockClear();
});

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = undefined;
});

describe('SessionPreviewRow manual port entry', () => {
  it.each(['80', '1023', '65536', 'abc', '5173.5', ''])(
    'shows the range error for manual port %j without opening',
    async value => {
      setQuery('running');
      const renderer = await mountRow();
      await openSheet(renderer.root);
      await submitManual(renderer.root, value);

      expect(harness.calls).toEqual([]);
      expect(manualField(renderer.root).props.error).toBe(rangeError());
      expect(harness.openExternalUrl).not.toHaveBeenCalled();
    }
  );

  it.each(['not_running', 'unsupported'] as const)(
    'disables manual entry without a spinner for a settled %s sandbox',
    async status => {
      setQuery(status);
      const renderer = await mountRow();
      await openSheet(renderer.root);

      expect(manualField(renderer.root).props.disabled).toBe(true);
      expect(manualButton(renderer.root).props.disabled).toBe(true);
      expect(manualButton(renderer.root).props.loading).toBe(false);
    }
  );

  it('keeps manual entry enabled for a not-ready sandbox', async () => {
    setQuery('not_ready');
    const renderer = await mountRow();
    await openSheet(renderer.root);

    expect(manualField(renderer.root).props.disabled).toBe(false);
    expect(manualButton(renderer.root).props.disabled).toBe(false);
    expect(manualButton(renderer.root).props.loading).toBe(false);
  });

  it('keeps manual entry enabled when a refresh fails after a stopped scan', async () => {
    setQuery('not_running');
    const renderer = await mountRow();
    await openSheet(renderer.root);
    expect(manualField(renderer.root).props.disabled).toBe(true);

    harness.query = {
      data: { status: 'not_running', services: [] },
      isError: true,
      isPending: false,
      refetch: vi.fn(() => Promise.resolve()),
    };
    act(() => {
      renderer.update(
        createElement(SessionPreviewRow, {
          cloudAgentSessionId: SESSION_ID,
          organizationId: undefined,
        })
      );
    });

    expect(manualField(renderer.root).props.disabled).toBe(false);
    expect(manualButton(renderer.root).props.loading).toBe(false);
  });

  it('opens a manually entered port through the personal createPreview mutation', async () => {
    setQuery('running');
    const renderer = await mountRow();
    await openSheet(renderer.root);
    await submitManual(renderer.root, ' 5173 ');
    await flush();

    expect(harness.calls).toEqual([
      { kind: 'personal', input: { cloudAgentSessionId: SESSION_ID, port: 5173 } },
    ]);
    expect(harness.openExternalUrl).toHaveBeenCalledWith('https://preview.example/session', {
      label: i18n.t('cloudAgent.preview.portLabel', { port: 5173 }),
      retryOnError: true,
    });
    expect(manualField(renderer.root).props.disabled).toBe(false);
  });

  it('opens a manually entered port through the organization createPreview mutation', async () => {
    setQuery('running');
    const renderer = await mountRow(ORGANIZATION_ID);
    await openSheet(renderer.root);
    await submitManual(renderer.root, '3000');
    await flush();

    expect(harness.calls).toEqual([
      {
        kind: 'organization',
        input: { organizationId: ORGANIZATION_ID, cloudAgentSessionId: SESSION_ID, port: 3000 },
      },
    ]);
    expect(harness.openExternalUrl).toHaveBeenCalledWith('https://preview.example/session', {
      label: i18n.t('cloudAgent.preview.portLabel', { port: 3000 }),
      retryOnError: true,
    });
  });

  it('keeps the sheet open and reports a refusal through the mutation toast', async () => {
    setQuery('running');
    harness.mutate = () => Promise.reject(new Error('server refused'));
    const renderer = await mountRow();
    await openSheet(renderer.root);
    await submitManual(renderer.root, '5173');
    await flush();

    expect(harness.toastError).toHaveBeenCalledWith(i18n.t('common.somethingWentWrong'));
    expect(harness.openExternalUrl).not.toHaveBeenCalled();
    expect(manualField(renderer.root).props.disabled).toBe(false);
  });

  it('spins only the manual submit while a manual port matches a discovered service', async () => {
    setQuery('running', [{ port: 5173, name: 'web' }]);
    const pending = deferred<{ url: string }>();
    harness.mutate = () => pending.promise;
    const renderer = await mountRow();
    await openSheet(renderer.root);
    await submitManual(renderer.root, '5173');

    expect(manualButton(renderer.root).props.loading).toBe(true);
    expect(manualField(renderer.root).props.disabled).toBe(true);
    expect(manualButton(renderer.root).props.disabled).toBe(true);
    expect(refreshAction(renderer.root).props.actionDisabled).toBe(true);
    const service = serviceRow(renderer.root, 'web', 5173);
    expect(service.props.disabled).toBe(true);
    expect(service.findAll(node => Object.is(node.type, 'ActivityIndicator'))).toHaveLength(0);
    expect(service.findAll(node => Object.is(node.type, 'RowChevron'))).toHaveLength(1);

    await act(async () => {
      pending.resolve({ url: 'https://preview.example/manual' });
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
    });

    expect(manualButton(renderer.root).props.loading).toBe(false);
    expect(harness.openExternalUrl).toHaveBeenCalledWith('https://preview.example/manual', {
      label: i18n.t('cloudAgent.preview.portLabel', { port: 5173 }),
      retryOnError: true,
    });
  });

  it('spins only the pressed service row while a service preview opens', async () => {
    setQuery('running', [
      { port: 5173, name: 'web' },
      { port: 3000, name: 'api' },
    ]);
    const pending = deferred<{ url: string }>();
    harness.mutate = () => pending.promise;
    const renderer = await mountRow();
    await openSheet(renderer.root);
    const service = serviceRow(renderer.root, 'web', 5173);
    await act(async () => {
      (service.props.onPress as () => void)();
      await Promise.resolve();
    });

    expect(manualButton(renderer.root).props.loading).toBe(false);
    expect(manualButton(renderer.root).props.disabled).toBe(true);
    expect(manualField(renderer.root).props.disabled).toBe(true);
    expect(refreshAction(renderer.root).props.actionDisabled).toBe(true);
    const opened = serviceRow(renderer.root, 'web', 5173);
    expect(opened.props.disabled).toBe(true);
    expect(opened.findAll(node => Object.is(node.type, 'ActivityIndicator'))).toHaveLength(1);
    const other = serviceRow(renderer.root, 'api', 3000);
    expect(other.props.disabled).toBe(true);
    expect(other.findAll(node => Object.is(node.type, 'ActivityIndicator'))).toHaveLength(0);

    await act(async () => {
      pending.resolve({ url: 'https://preview.example/service' });
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
    });

    expect(harness.openExternalUrl).toHaveBeenCalledWith('https://preview.example/service', {
      label: 'web',
      retryOnError: true,
    });
  });
});
