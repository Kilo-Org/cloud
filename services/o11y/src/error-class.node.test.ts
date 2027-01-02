import { afterEach, describe, expect, it, vi } from 'vitest';
import { safeErrorClass } from './error-class';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('safeErrorClass', () => {
  it('preserves allowlisted Error names', () => {
    expect(safeErrorClass(new TypeError('bad'))).toBe('TypeError');
    expect(safeErrorClass(new DOMException('aborted', 'AbortError'))).toBe('AbortError');
    expect(safeErrorClass(new DOMException('timed out', 'TimeoutError'))).toBe('TimeoutError');
  });

  it('preserves allowlisted DOMException names when DOMException is not an Error', () => {
    class NonErrorDOMException {
      name: string;

      constructor(name: string) {
        this.name = name;
      }
    }
    vi.stubGlobal('DOMException', NonErrorDOMException);
    const aborted = new NonErrorDOMException('AbortError');
    const timedOut = new NonErrorDOMException('TimeoutError');

    expect(aborted instanceof Error).toBe(false);
    expect(safeErrorClass(aborted)).toBe('AbortError');
    expect(safeErrorClass(timedOut)).toBe('TimeoutError');
  });

  it('collapses invented names and non-error values to safe labels', () => {
    const invented = Object.assign(new Error('request data'), { name: 'UserSuppliedName' });
    const inventedFailure = new DOMException('request data', 'UserSuppliedName');
    expect(safeErrorClass(invented)).toBe('Error');
    expect(safeErrorClass(inventedFailure)).toBe('Error');
    expect(safeErrorClass('request data')).toBe('Error');
    expect(safeErrorClass(undefined, 'NonError')).toBe('NonError');
  });
});
