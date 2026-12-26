import { createElement } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  clearFormDrafts,
  readFormDraft,
  useFormDraftState,
  writeFormDraft,
} from '@/lib/form-draft';
import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

/** The live field value and setter, read back through the mounted probe. */
const field: {
  value: string;
  set: ((next: string) => void) | undefined;
} = { value: '', set: undefined };
const rendered: string[] = [];

function Probe({ scope }: Readonly<{ scope: string }>) {
  const [value, setValue] = useFormDraftState(scope, 'key', 'initial');
  field.value = value;
  field.set = setValue;
  rendered.push(value);
  return null;
}

function mount(scope: string) {
  return renderWithProviders(createElement(Probe, { scope }));
}

function type(next: string): void {
  if (field.set === undefined) {
    throw new Error('the probe never rendered');
  }
  act(() => {
    field.set?.(next);
  });
}

describe('useFormDraftState', () => {
  beforeEach(() => {
    clearFormDrafts();
    field.value = '';
    field.set = undefined;
    rendered.length = 0;
  });

  it('restores the typed text on a remount and seeds fresh once every draft is dropped', async () => {
    const scope = 'profiles:variables:profile-a';
    const first = await mount(scope);
    type('typed-key');
    first.unmount();

    const second = await mount(scope);
    expect(field.value).toBe('typed-key');
    second.unmount();

    clearFormDrafts();

    const third = await mount(scope);
    expect(field.value).toBe('initial');
    third.unmount();
  });

  it('keeps a value written directly in the scope for the next mount', async () => {
    const scope = 'profiles:variables:profile-a';
    writeFormDraft(scope, 'key', 'written');

    const mounted = await mount(scope);
    expect(field.value).toBe('written');
    mounted.unmount();
  });

  it('resets synchronously when the scope changes without leaking the old value into the new scope', async () => {
    const first = await mount('profiles:variables:profile-a');
    type('a-draft');

    rendered.length = 0;
    act(() => {
      first.renderer.update(createElement(Probe, { scope: 'profiles:variables:profile-b' }));
    });
    expect(rendered[0]).toBe('initial');
    expect(field.value).toBe('initial');
    expect(
      readFormDraft<string | undefined>('profiles:variables:profile-b', 'key', undefined)
    ).not.toBe('a-draft');
    type('b-draft');

    rendered.length = 0;
    act(() => {
      first.renderer.update(createElement(Probe, { scope: 'profiles:variables:profile-a' }));
    });
    expect(rendered[0]).toBe('a-draft');
    expect(field.value).toBe('a-draft');

    rendered.length = 0;
    act(() => {
      first.renderer.update(createElement(Probe, { scope: 'profiles:variables:profile-b' }));
    });
    expect(rendered[0]).toBe('b-draft');
    expect(field.value).toBe('b-draft');
    first.unmount();

    const fresh = await mount('profiles:variables:profile-c');
    expect(field.value).toBe('initial');
    fresh.unmount();
  });
});
