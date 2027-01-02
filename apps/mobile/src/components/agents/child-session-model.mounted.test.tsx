import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { describe, expect, it } from 'vitest';

import { type StoredMessage } from '@kilocode/cloud-agent-sdk';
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

function modelMessage(): StoredMessage {
  return {
    info: {
      id: 'msg-1',
      sessionID: 'ses-1',
      role: 'assistant',
      time: { created: 1 },
      parentID: 'msg-0',
      providerID: 'kilo',
      modelID: 'model',
      mode: 'code',
      agent: 'test',
      path: { cwd: '/', root: '/' },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [],
  };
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
    const messages = [modelMessage()];

    expect(resolver.resolveLabel(messages, options)).toBe('Catalog Model');
    expect(reads.count).toBe(1);
    expect(resolver.resolveLabel(messages, options)).toBe('Catalog Model');
    expect(reads.count).toBe(1);

    act(() => {
      renderer?.update(createElement(Probe, { sessionKey: 'ses-2', slot }));
    });
    expect(slot.current).toBe(resolver);
    expect(resolver.resolveLabel(messages, options)).toBe('Catalog Model');
    expect(reads.count).toBe(2);

    act(() => {
      renderer?.unmount();
    });
    expect(resolver.resolveLabel(messages, options)).toBe('Catalog Model');
    expect(reads.count).toBe(3);
  });
});
