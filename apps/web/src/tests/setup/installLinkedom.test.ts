import { describe, expect, it, jest } from '@jest/globals';
import { installLinkedom } from './installLinkedom';

describe('installLinkedom', () => {
  it('restores a pre-existing global descriptor verbatim', () => {
    const name = '__installLinkedomExistingGlobal__';
    const globals = globalThis as unknown as Record<string, unknown>;
    const getter = jest.fn(() => 'original');
    const original: PropertyDescriptor = {
      get: getter,
      enumerable: false,
      configurable: true,
    };
    Object.defineProperty(globalThis, name, original);
    try {
      const dom = installLinkedom({ globals: { [name]: 'installed' } });
      expect(globals[name]).toBe('installed');
      expect(globalThis.window).toBe(dom.window);
      expect(globalThis.document).toBe(dom.document);
      expect(dom.container.id).toBe('root');
      dom.cleanup();

      const restored = Object.getOwnPropertyDescriptor(globalThis, name);
      expect(restored?.get).toBe(getter);
      expect(restored?.set).toBeUndefined();
      expect(restored?.enumerable).toBe(false);
      expect(restored?.configurable).toBe(true);
      expect(globals[name]).toBe('original');
    } finally {
      Reflect.deleteProperty(globalThis, name);
    }
  });

  it('deletes globals that did not exist before installation', () => {
    const name = '__installLinkedomAbsentGlobal__';
    Reflect.deleteProperty(globalThis, name);
    const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const actEnvironmentDescriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      'IS_REACT_ACT_ENVIRONMENT'
    );
    expect(Object.getOwnPropertyDescriptor(globalThis, name)).toBeUndefined();

    const dom = installLinkedom({ globals: { [name]: 'installed' } });
    try {
      expect(Object.getOwnPropertyDescriptor(globalThis, name)?.value).toBe('installed');
      expect(Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT')?.value).toBe(
        true
      );
      expect(Object.getOwnPropertyDescriptor(globalThis, 'navigator')?.value).toEqual(
        dom.window.navigator
      );
    } finally {
      dom.cleanup();
    }

    expect(Object.prototype.hasOwnProperty.call(globalThis, name)).toBe(false);
    expect(Object.getOwnPropertyDescriptor(globalThis, name)).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(globalThis, 'navigator')).toEqual(navigatorDescriptor);
    expect(Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT')).toEqual(
      actEnvironmentDescriptor
    );
  });
});
