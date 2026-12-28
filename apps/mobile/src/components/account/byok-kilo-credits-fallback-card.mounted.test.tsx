import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer } from '@/test/renderer';
import { createTestQueryClient, renderWithProviders, waitFor } from '@/test/render-with-providers';

import { ByokKiloCreditsFallbackCard } from './byok-kilo-credits-fallback-card';

type FallbackValue = { enabled: boolean };
type FallbackSwitchProps = {
  value: boolean;
  disabled: boolean;
  onValueChange: (next: boolean) => void;
};

const world = vi.hoisted(() => ({
  queryKey: (organizationId: string) => ['byok', 'getKiloCreditsFallback', { organizationId }],
  queryValue: { enabled: true } satisfies FallbackValue,
  resolvePending: undefined as (() => void) | undefined,
}));

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));
vi.mock('@/components/empty-state', () => ({ StateAction: 'StateAction' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/icons', () => ({ RotateCcw: 'RotateCcw' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/row-trailing', async () => {
  const { createElement: h } = await import('react');
  return {
    renderRowTrailing: (spec: {
      kind: string;
      value: boolean;
      disabled?: boolean;
      accessibilityState?: { busy?: boolean };
      onValueChange: (next: boolean) => void;
    }) =>
      h('FallbackSwitch', {
        value: spec.value,
        disabled: spec.disabled === true,
        busy: spec.accessibilityState?.busy === true,
        onValueChange: spec.onValueChange,
      }),
  };
});
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    byok: {
      getKiloCreditsFallback: {
        queryKey: (input: { organizationId: string }) => world.queryKey(input.organizationId),
        queryOptions: (input: { organizationId: string }) => ({
          queryKey: world.queryKey(input.organizationId),
          queryFn: () => Promise.resolve(world.queryValue),
        }),
      },
      setKiloCreditsFallback: {
        mutationOptions: (options: Record<string, unknown>) => ({
          ...options,
          mutationFn: () =>
            new Promise<void>(resolve => {
              world.resolvePending = resolve;
            }),
        }),
      },
    },
  }),
}));

const ORG_ID = 'org_1';
const queryKey = world.queryKey(ORG_ID);

let cleanup: (() => void) | undefined = undefined;

async function mount() {
  const queryClient = createTestQueryClient();
  queryClient.setQueryData<FallbackValue>(queryKey, { ...world.queryValue });
  const view = await renderWithProviders(
    createElement(ByokKiloCreditsFallbackCard, { organizationId: ORG_ID, canEdit: true }),
    { queryClient }
  );
  cleanup = view.unmount;
  return { root: view.renderer.root, queryClient };
}

function fallbackSwitch(root: ReactTestRenderer['root']): FallbackSwitchProps {
  const [node] = root.findAllByType('FallbackSwitch');
  if (!node) {
    throw new Error('missing the fallback switch');
  }
  return node.props as FallbackSwitchProps;
}

async function toggle(root: ReactTestRenderer['root']) {
  act(() => {
    fallbackSwitch(root).onValueChange(false);
  });
  await waitFor(() => fallbackSwitch(root).disabled);
}

beforeEach(() => {
  world.queryValue = { enabled: true };
  world.resolvePending = undefined;
});

afterEach(() => {
  cleanup?.();
  cleanup = undefined;
});

describe('ByokKiloCreditsFallbackCard', () => {
  it('renders the optimistic query cache value while the write is pending', async () => {
    const { root, queryClient } = await mount();

    expect(fallbackSwitch(root)).toMatchObject({ value: true, disabled: false });

    await toggle(root);

    expect(queryClient.getQueryData<FallbackValue>(queryKey)).toEqual({ enabled: false });
    expect(fallbackSwitch(root)).toMatchObject({ value: false, disabled: true });
  });

  it('keeps rendering the query cache when it changes mid-flight', async () => {
    const { root, queryClient } = await mount();

    await toggle(root);
    expect(fallbackSwitch(root)).toMatchObject({ value: false, disabled: true });
    await waitFor(() => world.resolvePending !== undefined);

    act(() => {
      queryClient.setQueryData<FallbackValue>(queryKey, { enabled: true });
    });

    await waitFor(() => fallbackSwitch(root).value);
    expect(fallbackSwitch(root)).toMatchObject({ value: true, disabled: true });

    world.resolvePending?.();
    await waitFor(() => !fallbackSwitch(root).disabled);
  });
});
