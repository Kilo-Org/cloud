import { createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { type RemoteModelCatalogV1, type RemoteModelState } from '@kilocode/cloud-agent-sdk';

import { act, TestRenderer } from '@/test/renderer';

import { useSessionModelOptions } from './use-session-model-options';

type HookInput = Parameters<typeof useSessionModelOptions>[0];
type HookResult = ReturnType<typeof useSessionModelOptions>;

type Renderer = TestRenderer.ReactTestRenderer;

const mounted: Renderer[] = [];

afterEach(() => {
  for (const renderer of mounted.splice(0)) {
    renderer.unmount();
  }
});

function Probe({
  input,
  holder,
}: {
  input: HookInput;
  holder: { current: HookResult | undefined };
}) {
  holder.current = useSessionModelOptions(input);
  return null;
}

function remoteState(
  catalog: RemoteModelCatalogV1,
  refresh: RemoteModelState['refresh'] = 'idle'
): RemoteModelState {
  return { ownerConnectionId: 'cli-owner', protocol: 'v1', refresh, catalog };
}

function makeInput(
  catalog: RemoteModelCatalogV1,
  overrides: Partial<Omit<HookInput, 'remoteModelState'>> & {
    refresh?: RemoteModelState['refresh'];
  } = {}
): HookInput {
  const { refresh, ...rest } = overrides;
  return {
    activeSessionType: 'remote',
    remoteModelState: remoteState(catalog, refresh),
    observedModel: null,
    remoteModelOverride: null,
    gatewayModels: [],
    gatewayModelsLoading: false,
    organizationId: 'org-1',
    ...rest,
  };
}

function makeCatalog(
  models: { id: string; onNameRead: () => void }[],
  providerId = 'anthropic'
): RemoteModelCatalogV1 {
  return {
    protocolVersion: 1,
    truncated: false,
    providers: [
      {
        id: providerId,
        name: 'Anthropic',
        models: models.map(model => ({
          id: model.id,
          get name() {
            model.onNameRead();
            return model.id;
          },
          variants: ['fast'],
          capabilities: { attachment: true, reasoning: true },
          limits: { context: 200_000, output: 8192 },
        })),
      },
    ],
  };
}

async function mount(input: HookInput) {
  const holder: { current: HookResult | undefined } = { current: undefined };
  const renderer = await act(() => TestRenderer.create(createElement(Probe, { input, holder })));
  mounted.push(renderer);
  return {
    holder,
    update: (next: HookInput) => {
      act(() => {
        renderer.update(createElement(Probe, { input: next, holder }));
      });
    },
  };
}

describe('useSessionModelOptions remote catalog row reuse', () => {
  it('reuses catalog rows across selection and refresh changes on the same catalog', async () => {
    let nameReads = 0;
    const catalog = makeCatalog([
      {
        id: 'claude-sonnet-4',
        onNameRead: () => {
          nameReads += 1;
        },
      },
    ]);
    const listedSelection = {
      model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
      variant: 'fast',
    };

    const { holder, update } = await mount(makeInput(catalog, { observedModel: listedSelection }));
    const initial = holder.current;
    if (!initial) {
      throw new Error('hook did not render');
    }

    expect(initial.source).toBe('remote-cli-catalog');
    expect(initial.options.map(option => option.id)).toEqual(['remote-model-0']);
    expect(initial.selectedValue).toBe('remote-model-0');
    expect(initial.selectedVariant).toBe('fast');
    expect(nameReads).toBeGreaterThan(0);
    const readsAfterMount = nameReads;

    update(makeInput(catalog, { observedModel: null }));
    expect(holder.current?.options).toBe(initial.options);
    expect(holder.current?.options).toEqual(initial.options);
    expect(holder.current?.selectedValue).toBe('');
    expect(nameReads).toBe(readsAfterMount);

    update(makeInput(catalog, { observedModel: listedSelection }));
    expect(holder.current?.options).toBe(initial.options);
    expect(holder.current?.selectedValue).toBe('remote-model-0');
    expect(nameReads).toBe(readsAfterMount);

    update(
      makeInput(catalog, {
        observedModel: listedSelection,
        refresh: 'loading',
        gatewayModelsLoading: true,
        gatewayModels: [
          { id: 'gateway-model', name: 'Gateway Model', variants: [], isPreferred: false },
        ],
      })
    );
    expect(holder.current?.options).toBe(initial.options);
    expect(holder.current?.options[0]).toBe(initial.options[0]);
    expect(holder.current?.selectedValue).toBe('remote-model-0');
    expect(nameReads).toBe(readsAfterMount);

    update(
      makeInput(catalog, {
        observedModel: { model: { providerID: 'anthropic', modelID: 'missing-model' } },
      })
    );
    expect(holder.current?.options).not.toBe(initial.options);
    expect(holder.current?.options[0]).toMatchObject({
      id: 'remote-unavailable-model',
      displayId: 'missing-model',
      unavailable: true,
    });
    expect(holder.current?.options[1]).toBe(initial.options[0]);
    expect(holder.current?.selectedValue).toBe('remote-unavailable-model');
    expect(nameReads).toBe(readsAfterMount);

    const refreshedCatalog = makeCatalog([
      {
        id: 'claude-opus-4',
        onNameRead: () => {
          nameReads += 1;
        },
      },
    ]);
    update(
      makeInput(refreshedCatalog, {
        observedModel: { model: { providerID: 'anthropic', modelID: 'claude-opus-4' } },
      })
    );
    expect(holder.current?.options).not.toBe(initial.options);
    expect(holder.current?.options).toHaveLength(1);
    expect(holder.current?.options[0]).toMatchObject({
      id: 'remote-model-0',
      displayId: 'claude-opus-4',
    });
    expect(holder.current?.selectedValue).toBe('remote-model-0');
    expect(nameReads).toBeGreaterThan(readsAfterMount);
  });
});
