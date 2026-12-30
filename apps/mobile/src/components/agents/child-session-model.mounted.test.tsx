import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { describe, expect, it } from 'vitest';

import { type SessionModelOption } from '@/lib/hooks/use-session-model-options';

import {
  type ChildSessionModelResolver,
  useChildSessionModelResolver,
} from './child-session-model';

type ProbeSlot = { current?: ChildSessionModelResolver };
type ProbeProps = { sessionKey: string | null; slot: ProbeSlot };

function Probe({ sessionKey, slot }: ProbeProps) {
  slot.current = useChildSessionModelResolver(sessionKey);
  return null;
}

function catalogWithReads(reads: { count: number }): SessionModelOption[] {
  const option: SessionModelOption = {
    id: 'kilo/catalog',
    name: 'Catalog Model',
    displayId: 'catalog',
    variants: [],
    isPreferred: false,
    showGatewayMetadata: false,
    provider: { id: 'kilo', name: 'Kilo' },
    modelRef: { providerID: 'kilo', modelID: 'model' },
  };
  Object.defineProperty(option, 'modelRef', {
    get: () => {
      reads.count += 1;
      return { providerID: 'kilo', modelID: 'model' };
    },
  });
  return [option];
}

describe('useChildSessionModelResolver', () => {
  it('invalidates cached state when the session key changes and clears on unmount', () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const slot: ProbeSlot = {};
    let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
    act(() => {
      renderer = TestRenderer.create(createElement(Probe, { sessionKey: 'ses-1', slot }));
    });

    const resolver = slot.current;
    if (!resolver) {
      throw new Error('resolver was not captured');
    }
    const reads = { count: 0 };
    const options = catalogWithReads(reads);
    const model = { providerID: 'kilo', modelID: 'model' };

    expect(resolver.resolveModelLabel(model, options)).toBe('Catalog Model');
    expect(reads.count).toBe(1);
    expect(resolver.resolveModelLabel(model, options)).toBe('Catalog Model');
    expect(reads.count).toBe(1);

    act(() => {
      renderer?.update(createElement(Probe, { sessionKey: 'ses-2', slot }));
    });
    expect(slot.current).toBe(resolver);
    expect(resolver.resolveModelLabel(model, options)).toBe('Catalog Model');
    expect(reads.count).toBe(2);

    act(() => {
      renderer?.unmount();
    });
    expect(resolver.resolveModelLabel(model, options)).toBe('Catalog Model');
    expect(reads.count).toBe(3);
  });
});
